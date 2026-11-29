// Interaktív terminál egy pod konténerében (kubectl exec -it), WebSocketen keresztül.
//
// Opt-in: csak ENABLE_EXEC=true esetén él. Védelem:
//   - szigorú Origin ellenőrzés (a böngésző a basic auth-ot a WebSocket upgrade-hez is
//     automatikusan küldi, egyedi fejlécet viszont nem lehet rá tenni, ezért a CSRF fejléc itt nem véd)
//   - a parancs nem jöhet a kliensből: a shell csak auto | bash | sh lehet
//   - a konténernek a pod spec nem-init konténerei közül kell kikerülnie, a pod legyen Running
//
// Protokoll: bináris frame = nyers stdin / stdout; szöveges frame = JSON vezérlő üzenet
// ({"type":"resize","cols":N,"rows":N} a kliens felől, {"type":"exit"|"error"} a szerver felől).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/httpstream"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"
)

type execConfig struct {
	Enabled     bool
	MaxSessions int
	IdleTimeout time.Duration
}

// execSessions: az aktív sessionök (a graceful shutdownhoz és a limithez).
type execSessions struct {
	mu     sync.Mutex
	nextID int
	active map[int]context.CancelFunc
}

func (e *execSessions) add(cancel context.CancelFunc, limit int) (int, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.active) >= limit {
		return 0, false
	}
	if e.active == nil {
		e.active = map[int]context.CancelFunc{}
	}
	e.nextID++
	e.active[e.nextID] = cancel
	return e.nextID, true
}

func (e *execSessions) remove(id int) {
	e.mu.Lock()
	delete(e.active, id)
	e.mu.Unlock()
}

func (e *execSessions) closeAll() {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, cancel := range e.active {
		cancel()
	}
}

// shellCommands: whitelist. Tetszőleges parancsot nem fogadunk el a kérésből.
var shellCommands = map[string][]string{
	"auto": {"/bin/sh", "-c", "command -v bash >/dev/null && exec bash || exec sh"},
	"bash": {"/bin/bash"},
	"sh":   {"/bin/sh"},
}

func (s *server) getConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"exec": s.exec.Enabled})
}

// sameOrigin: az Origin hostja egyezzen a Host-tal (vagy az Ingress által átírt X-Forwarded-Host-tal).
// Hiányzó Origin esetén elutasít.
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return false
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	if fh, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Host"), ","); fh != "" {
		return strings.EqualFold(u.Host, strings.TrimSpace(fh))
	}
	return false
}

type wsWriter struct {
	mu   *sync.Mutex
	conn *websocket.Conn
}

func (w wsWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.conn.WriteMessage(websocket.BinaryMessage, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

type sizeQueue struct {
	ch  chan remotecommand.TerminalSize
	ctx context.Context
}

func (q *sizeQueue) Next() *remotecommand.TerminalSize {
	select {
	case sz := <-q.ch:
		return &sz
	case <-q.ctx.Done():
		return nil
	}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 32 * 1024,
	// Az Origin ellenőrzést a handler végzi az upgrade előtt (hogy 403-at adhasson).
	CheckOrigin: func(*http.Request) bool { return true },
}

func (s *server) execPod(w http.ResponseWriter, r *http.Request) {
	if !s.exec.Enabled {
		writeErr(w, http.StatusNotFound, "exec is disabled (set ENABLE_EXEC=true)")
		return
	}
	isWS := websocket.IsWebSocketUpgrade(r)
	if isWS && !sameOrigin(r) {
		writeErr(w, http.StatusForbidden, "origin not allowed")
		return
	}
	ns, name := r.PathValue("ns"), r.PathValue("pod")
	q := r.URL.Query()
	shell := q.Get("shell")
	if shell == "" {
		shell = "auto"
	}
	command, ok := shellCommands[shell]
	if !ok {
		writeErr(w, http.StatusBadRequest, "shell must be auto, bash or sh")
		return
	}

	pod, err := s.cs.CoreV1().Pods(ns).Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		writeK8sErr(w, err)
		return
	}
	container := q.Get("container")
	if container == "" && len(pod.Spec.Containers) > 0 {
		container = pod.Spec.Containers[0].Name
	}
	found := false
	for _, c := range pod.Spec.Containers {
		found = found || c.Name == container
	}
	if !found {
		writeErr(w, http.StatusBadRequest, "unknown container (init and ephemeral containers are not supported)")
		return
	}
	if pod.Status.Phase != corev1.PodRunning || pod.DeletionTimestamp != nil {
		writeErr(w, http.StatusConflict, "pod is not running (phase: "+string(pod.Status.Phase)+")")
		return
	}
	if !isWS {
		// Előellenőrzés: a frontend ezzel kér érthető hibaüzenetet, ha a WebSocket nem nyílt meg.
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	id, ok := s.sessions.add(cancel, s.exec.MaxSessions)
	if !ok {
		writeErr(w, http.StatusTooManyRequests, "too many terminal sessions")
		return
	}
	defer s.sessions.remove(id)

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // az Upgrade már válaszolt
	}
	defer conn.Close()

	start := time.Now()
	remote, fwd := r.RemoteAddr, r.Header.Get("X-Forwarded-For")
	slog.Info("exec start", "namespace", ns, "pod", name, "container", container, "shell", shell, "remote", remote, "forwarded_for", fwd)
	exitCode := -1
	defer func() {
		slog.Info("exec end", "namespace", ns, "pod", name, "container", container, "remote", remote,
			"forwarded_for", fwd, "duration", time.Since(start).Round(time.Second).String(), "exit_code", exitCode)
	}()

	var wmu sync.Mutex
	sendJSON := func(v any) {
		wmu.Lock()
		defer wmu.Unlock()
		_ = conn.WriteJSON(v)
	}

	req := s.cs.CoreV1().RESTClient().Post().Resource("pods").Namespace(ns).Name(name).SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: container, Command: command, Stdin: true, Stdout: true, Stderr: false, TTY: true,
		}, scheme.ParameterCodec)
	wsExec, err := remotecommand.NewWebSocketExecutor(s.cfg, http.MethodGet, req.URL().String())
	if err == nil {
		var spdyExec remotecommand.Executor
		spdyExec, err = remotecommand.NewSPDYExecutor(s.cfg, http.MethodPost, req.URL())
		if err == nil {
			var ex remotecommand.Executor
			ex, err = remotecommand.NewFallbackExecutor(wsExec, spdyExec, func(err error) bool {
				return httpstream.IsUpgradeFailure(err) || httpstream.IsHTTPSProxyError(err)
			})
			if err == nil {
				s.streamExec(ctx, cancel, ex, conn, &wmu, sendJSON, &exitCode)
				return
			}
		}
	}
	sendJSON(map[string]string{"type": "error", "message": err.Error()})
}

func (s *server) streamExec(ctx context.Context, cancel context.CancelFunc, ex remotecommand.Executor,
	conn *websocket.Conn, wmu *sync.Mutex, sendJSON func(any), exitCode *int) {

	stdinR, stdinW := io.Pipe()
	sizes := &sizeQueue{ch: make(chan remotecommand.TerminalSize, 8), ctx: ctx}
	var lastInput atomic.Int64
	lastInput.Store(time.Now().UnixNano())

	// böngésző -> konténer
	go func() {
		defer cancel()
		defer stdinW.Close()
		conn.SetReadLimit(1 << 20)
		for {
			typ, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			switch typ {
			case websocket.BinaryMessage:
				lastInput.Store(time.Now().UnixNano())
				if _, err := stdinW.Write(data); err != nil {
					return
				}
			case websocket.TextMessage:
				var m struct {
					Type string `json:"type"`
					Cols uint16 `json:"cols"`
					Rows uint16 `json:"rows"`
				}
				if json.Unmarshal(data, &m) == nil && m.Type == "resize" && m.Cols > 0 && m.Rows > 0 {
					select {
					case sizes.ch <- remotecommand.TerminalSize{Width: m.Cols, Height: m.Rows}:
					default: // tele a sor: a következő resize úgyis felülírja
					}
				}
			}
		}
	}()

	// keepalive (proxyk idle timeoutja ellen) + idle timeout
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				_ = conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(10*time.Second))
				if s.exec.IdleTimeout > 0 && time.Since(time.Unix(0, lastInput.Load())) > s.exec.IdleTimeout {
					sendJSON(map[string]string{"type": "error", "message": "idle timeout, session closed"})
					cancel()
					return
				}
			}
		}
	}()

	err := ex.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin: stdinR, Stdout: wsWriter{wmu, conn}, Tty: true, TerminalSizeQueue: sizes,
	})
	cancel()

	var ee utilexec.ExitError
	switch {
	case err == nil:
		*exitCode = 0
		sendJSON(map[string]any{"type": "exit", "code": 0})
	case errors.As(err, &ee):
		*exitCode = ee.ExitStatus()
		sendJSON(map[string]any{"type": "exit", "code": *exitCode})
	case strings.Contains(err.Error(), "executable file not found"), strings.Contains(err.Error(), "no such file or directory"):
		sendJSON(map[string]string{"type": "error", "message": "No shell in container (distroless?)"})
	case errors.Is(err, context.Canceled):
		// a böngésző bezárta a kapcsolatot
	default:
		sendJSON(map[string]string{"type": "error", "message": err.Error()})
	}
	wmu.Lock()
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
	wmu.Unlock()
}
