# Terv: Pod Details + Pod Terminal

Ág: `feature/poddetails` · Dátum: 2026-11-28 · Állapot: **terv, még nincs implementálva**

Két új funkció:

1. **Pod Details**: a pod nevére kattintva a `kubectl describe pod`-hoz hasonló részletes nézet.
2. **Terminal**: interaktív shell a pod egy konténerében (`kubectl exec -it`), betűméret-csúszkával,
   kijelöléskor automatikus vágólapra másolással és jobb egérgombos beillesztéssel.

> ⚠️ A terminál új jogosultsági szint: aki eléri az UI-t, az **a cluster bármely podjában parancsot
> futtathat**. Ez túlmegy a CLAUDE.md eddigi „pods only, csak delete/restart/scale” keretén. Ezért a
> terv szerint kapcsolóval (`ENABLE_EXEC`) bekapcsolható, alapból **ki van kapcsolva**, és külön RBAC
> fájlban kapja a jogot. Implementálás előtt ezt jóvá kell hagyni.

---

## 1. Pod Details

### 1.1 Backend (`main.go`)

Új végpontok (csak GET, tehát CSRF-mentesek, nem mutálnak):

| Metódus | Útvonal | Leírás |
|---|---|---|
| GET | `/api/namespaces/{ns}/pods/{pod}` | Pod részletei, összefésült, describe-szerű JSON |
| GET | `/api/namespaces/{ns}/pods/{pod}/events` | A podhoz tartozó eventek (opcionálisan összevonva az előzővel) |
| GET | `/api/namespaces/{ns}/pods/{pod}/yaml` | *(opcionális)* nyers manifest YAML-ban, `managedFields` nélkül |

Javaslat: az első végpont adja vissza az eventeket is (`events` mező), így a frontend egy hívással
dolgozik, és a 5 s-os auto-refresh is egy kérés marad.

**Lekérések:**

- `Pods(ns).Get(pod)`: már meglévő `get` jog.
- `Events(ns).List(fieldSelector: involvedObject.kind=Pod,involvedObject.name=<pod>,involvedObject.uid=<uid>)`:
  **új API hívás**, ezért kell az RBAC (`events`: `list`) és mindkét README RBAC listája (3. szabály).
  Opcionálisan az `events.k8s.io/v1` is, de a core `v1` events elég és egyszerűbb.

**Válasz struktúra (`podDetail`)**, a `kubectl describe pod` szekciói szerint:

- **Fejléc:** name, namespace, uid, node, startTime, created, status (a meglévő `podStatus()`), phase,
  reason/message, podIP(s), hostIP, QoS class, serviceAccount, priorityClassName/priority, restartPolicy,
  terminationGracePeriodSeconds, deletionTimestamp (Terminating esetén)
- **Labels, annotations** (az annotációknál a `kubectl.kubernetes.io/last-applied-configuration`
  csonkolva vagy kihagyva, mert hatalmas)
- **Controlled by:** ownerReferences (kind/name), ha Deployment → ReplicaSet → kattintható link a
  workload nézetre (a ReplicaSet → Deployment feloldás a meglévő logika alapján, ha van; különben csak szöveg)
- **Conditions:** type, status, lastTransitionTime, reason, message
- **Init containers / containers / ephemeral containers**, konténerenként:
  - image, imageID, ports, command/args
  - state + lastState (running since / waiting reason+message / terminated exitCode+reason+signal+
    started/finished), ready, started, restartCount
  - resources (requests/limits)
  - env: literál értékek (ahogy a `kubectl describe` is mutatja), `valueFrom` csak hivatkozásként
    (`secretKeyRef: mysecret/key`), **a Secret tartalmát nem olvassuk ki** (nincs is jogunk)
  - envFrom, volumeMounts (név, mountPath, ro, subPath)
  - liveness/readiness/startup probe tömören (pl. `http-get :8080/healthz delay=10s timeout=1s period=10s`)
  - native sidecar jelölés (init + `restartPolicy: Always`, mint a `podStatus()`-ban)
- **Volumes:** név + típus + röviden a forrás (configMap neve, secret neve, PVC claimName, emptyDir, hostPath…)
- **Node-Selectors, Tolerations, Affinity** (az affinity tömörítve vagy nyers JSON-ként összecsukva)
- **Events:** type, reason, age (lastTimestamp/eventTime), count, from (source/reportingController), message,
  időrendben, a legfrissebb alul (mint a kubectl)

Megvalósítás: egy `buildPodDetail(*corev1.Pod, []corev1.Event) podDetail` függvény, a JSON-t a Go oldal
állítja elő, a frontend csak megjelenít. A probe/volume formázást Go-ban érdemes csinálni (egy helyen,
tesztelhetően).

YAML végpont (opcionális): `sigs.k8s.io/yaml` már ott van a modulgráfban (client-go indirekt függősége),
tehát nem új függőség. A `managedFields`-et kinullázzuk.

### 1.2 Frontend (`web/app.js`)

- **Új route:** `#/ns/{ns}/pod/{name}`, a `route()`-ban a workload route **előtt** kell vizsgálni
  (`parts[2] === 'pod'`), különben `viewWorkload(ns, 'pod', name)` lenne belőle.
- **`podTable()`:** a pod neve link lesz: `<a href="#/ns/${enc(ns)}/pod/${enc(p.name)}" class="mono">`.
  Link és nem `data-act`, így a középső kattintás / új fül is működik.
- **`viewPod(ns, name)`:** a megszokott minta: skeleton egyszer, `{ load }` a 5 s-os frissítéshez.
  - Breadcrumb: Namespaces › ns › (owner workload, ha van) › pod
  - Felül akciógombok: **Logs** (meglévő `openLogs()`), **Terminal** (ha engedélyezett), **Delete**
    (a meglévő confirm logika újrahasznosítva, törlés után vissza a namespace nézetre)
  - Szekciók kártyákként: Overview (kulcs-érték rács), Labels/Annotations (chipek), Conditions (tábla),
    Containers (konténerenként kártya, state badge a `statusClass`-szal konzisztens színekkel),
    Volumes, Scheduling (nodeSelector, tolerations), Events (tábla, Warning sárga/piros)
  - *(opcionális)* "YAML" fül vagy gomb: `<pre>`-ben, másolás gombbal
- Minden API adat `esc()`-en megy át, URL szegmens `enc()`-en (6. szabály).
- Mobil: a kulcs-érték rács egy oszlopba törik, a táblák vízszintesen görgethetők (a meglévő CSS mintára).

### 1.3 Tesztek / smoke

- `GET /api/namespaces/x/pods/y` → 500 (eléri a k8s klienst, nem 404/405, tehát a route él, és nincs
  mux ütközés a `/pods/{pod}/logs`-szal)
- `GET .../pods/y/events` → 500 (ha külön végpont)
- `node --check web/app.js`, `scripts/check.sh` → ALL OK

---

## 2. Terminal (pod exec)

### 2.1 Architektúra

```
Böngésző (xterm.js)  ⇄ WebSocket ⇄  pod-manager (Go)  ⇄ remotecommand (WebSocket/SPDY) ⇄  kube-apiserver ⇄ kubelet ⇄ konténer
```

- Böngésző ↔ szerver: **WebSocket**, mert kétirányú, interaktív kapcsolat kell. Fetch streammel nem
  megoldható.
- Szerver ↔ API szerver: `k8s.io/client-go/tools/remotecommand`, a
  `NewFallbackExecutor(NewWebSocketExecutor(...), NewSPDYExecutor(...))` ugyanúgy, ahogy az újabb kubectl
  is csinálja. TTY módban, `TerminalSizeQueue`-val az átméretezéshez.

### 2.2 Backend (`main.go`)

**Kapcsoló:** `ENABLE_EXEC=true` env változó. Ha nincs bekapcsolva:
- a WS végpont 404-et vagy 403-at ad,
- a `GET /api/config` (új, apró végpont) `{"exec": false}`-t ad vissza, és a frontend nem mutatja a
  Terminal gombot.

**Végpont:**

| Metódus | Útvonal | Leírás |
|---|---|---|
| GET (WS upgrade) | `/api/namespaces/{ns}/pods/{pod}/exec?container=<c>&shell=<auto\|bash\|sh>` | interaktív shell |
| GET | `/api/config` | feature flagek a frontendnek (`exec`) |

**CSRF / Cross-Site WebSocket Hijacking: ez a legfontosabb rész.**
A WebSocket upgrade GET kérés, és a böngésző **a basic auth fejlécet automatikusan küldi**, egyedi
fejlécet (`X-Requested-With`) viszont nem lehet rátenni. Ezért a meglévő CSRF middleware itt nem véd.
Védekezés:

1. **Szigorú Origin ellenőrzés:** az `Origin` fejléc hostja egyezzen a `Host`-tal (illetve az
   `X-Forwarded-Host`-tal, ha az Ingress átírja). Hiányzó vagy eltérő Origin → 403. Ez a WebSocket lib
   alapértelmezett `CheckOrigin`-je is, de explicit legyen, és smoke teszt fedje.
2. **Egyszer használatos token** *(ajánlott, második réteg)*: `POST /api/namespaces/{ns}/pods/{pod}/exec-token`
   (CSRF fejléc kötelező, a middleware logolja), ami 30 s-ig érvényes, egyszer felhasználható, a
   ns/pod/containerhez kötött véletlen tokent ad. A WS URL-be `?token=` kerül. Memóriában tárolva
   (`sync.Map` + lejárat), ami egy replikánál elég. Több replikánál sticky session vagy HMAC-aláírt token kell.

**Validáció a szerveren (5. szabály szellemében):**
- `container` csak a pod spec létező konténere lehet (Get pod → ellenőrzés), üresen az első nem-init konténer
- a pod `Running` fázisban legyen, különben értelmes hibaüzenet a terminálba
- `shell` whitelist: `auto` | `bash` | `sh`. **Tetszőleges parancsot nem fogadunk el URL-ből.**
  `auto` = `["/bin/sh", "-c", "command -v bash >/dev/null && exec bash || exec sh"]`
- distroless / shell nélküli konténernél (exec hiba: "executable file not found") olvasható üzenet a
  terminálba: `No shell in container (distroless?)`. Ephemeral debug konténer **nincs** a terv
  hatókörében (az `pods/ephemeralcontainers` patch lenne, mutáció).

**Üzenetprotokoll (böngésző ↔ szerver):**
- bináris frame: nyers stdin (böngésző→szerver) / stdout (szerver→böngésző); TTY módban a stderr
  össze van fésülve a stdout-tal
- szöveges frame JSON vezérlő üzenet: `{"type":"resize","cols":120,"rows":40}`, illetve a szerver felől
  `{"type":"exit","code":0}` vagy `{"type":"error","message":"..."}`
- szerver oldali ping 30 s-onként (keepalive a HAProxy és egyéb proxyk idle timeoutja ellen)

**Életciklus, erőforrások:**
- WS bezárás → context cancel → `StreamWithContext` leáll → a shell SIGHUP-ot kap
- a shell kilépése → `exit` üzenet, majd WS close
- max. egyidejű session (pl. `EXEC_MAX_SESSIONS=20`) és opcionális idle timeout (pl. 30 perc input nélkül)
- graceful shutdown: aktív sessionök lezárása

**Audit log:** a middleware csak a nem-GET kéréseket logolja, ezért a session indulását és végét
explicit kell logolni: `slog.Info("exec", "ns", "pod", "container", "remote", "forwarded_for", "duration", "exit_code")`.
A begépelt parancsokat **nem** logoljuk (jelszavak kerülhetnek bele). Ezt döntsük el közösen.

**Függőség (7. szabály):**
- A `remotecommand` csomag behúzza a `github.com/gorilla/websocket`-et és a `github.com/moby/spdystream`-et
  (most még nincsenek a `go.sum`-ban, mert eddig nem használtuk). Mivel a gorilla/websocket így úgyis
  bekerül, **a böngésző oldali WS szerverhez is azt használjuk**. Nem kerül be új, a client-go-n kívüli
  modul, így ez megfelel a szabálynak.
- `scripts/check.sh tidy` futtatása kell utána.

**RBAC: külön fájl, hogy opcionális maradjon:** `deploy/01b-rbac-exec.yaml`:

```yaml
kind: ClusterRole
metadata: { name: pod-manager-exec }
rules:
  - apiGroups: [""]
    resources: ["pods/exec"]
    verbs: ["create", "get"]   # WebSocket executor GET-tel nyit, SPDY POST-tal; verziófüggő, mindkettő kell
---
kind: ClusterRoleBinding
metadata: { name: pod-manager-exec }
roleRef: { kind: ClusterRole, name: pod-manager-exec }
subjects: [{ kind: ServiceAccount, name: pod-manager, namespace: pod-manager }]
```

A `kustomization.yaml`-ba kommentben, opcionálisként kerül be. A READMEs-ben külön „Enabling the
terminal” szakasz (EN/HU) írja le, és benne lesz az RBAC listában is (3. szabály).
*(Alternatíva: namespace-szintű RoleBinding csak bizonyos namespace-ekre. Érdemes megemlíteni a doksiban.)*

**Ingress / HAProxy:**
- HAProxy WebSocketnél a `timeout tunnel` értéket használja. A `haproxy.org/timeout-server: "1h"` mellé
  valószínűleg a `timeout-tunnel` beállítás is kell (annotációként vagy a controller ConfigMap-jében).
  **Clusteren ellenőrizendő**, ahogy a log follow timeoutja is.
- A basic auth a WS upgrade kérésre is érvényes, mert a böngésző küldi, így nincs teendő.

**CSP:** `connect-src` jelenleg `default-src 'self'`-ből öröklődik. A CSP3-at követő böngészőkben a
`'self'` lefedi az azonos hostra menő `ws:`/`wss:`-t is. Régebbi Safari esetén lehet, hogy explicit
`connect-src 'self' wss:` kell, ezt teszteljük. Az xterm.js inline style-okat használ, ami a meglévő
`style-src 'unsafe-inline'` miatt rendben van. Inline script nem kell.

### 2.3 Frontend

**xterm.js beágyazása build lépés nélkül (7. szabály):**
- vendorolt fájlok: `web/vendor/xterm/xterm.js`, `xterm.css`, `addon-fit.js` (UMD buildek, MIT licenc,
  `LICENSE` fájllal együtt), rögzített verzióval. Egy `scripts/vendor-xterm.sh` töltse le őket
  (docker/curl-lel), és ellenőrizze a SHA256-ot, így reprodukálható.
- `index.html`: `<link rel="stylesheet" href="vendor/xterm/xterm.css">` és `<script src="vendor/xterm/...">`
  (külső fájl, tehát a CSP rendben van). Alternatíva: lazy-load a terminál első megnyitásakor, hogy a
  ~300 KB ne terhelje a fő oldalt. **Javasolt a lazy-load**, dinamikus `<script>` elemmel ugyanarról az
  originről.

**UI:**
- **Terminal** gomb: a pod táblában (`data-act="terminal"`, a `bindPodActions()`-ben kezelve) és a Pod
  Details nézet fejlécében; csak akkor látszik, ha `/api/config` szerint `exec: true` és a pod Running.
- Modális ablak (a log modal mintájára) vagy teljes képernyős panel:
  - fejléc: `ns / pod`, **konténerválasztó** (csak nem-init, futó konténerek), shell választó
    (auto/bash/sh), **betűméret csúszka**, Reconnect, Close
  - törzs: az xterm konténer, ami kitölti a rendelkezésre álló helyet
  - státusz sor: Connecting… / Connected / Disconnected (exit code)
- Esc **nem** zárja be a modalt (a shellben kell, pl. vim). Bezárás csak a Close gombbal, illetve
  route váltáskor (`route()` → `closeTerminal()`, ahogy a `closeLogs()` is).
- Az auto-refresh fusson tovább a háttérben (a modal alatt), de a terminált ne bántsa.

**Betűméret csúszka:**
- `<input type="range" id="termFont" min="10" max="24" step="1">` + a kiírt érték (pl. `14px`)
- `input` eseményre: `term.options.fontSize = v; fitAddon.fit();`, ami után a `term.onResize` küldi a
  `resize` üzenetet a szervernek, így a shell is megkapja az új cols/rows értéket
- az érték `localStorage`-ben tárolva (`termFontSize`), alapból 14
- ablak átméretezésre (`ResizeObserver` a konténeren) szintén `fit()`
- *(bónusz)* Ctrl + egérgörgő a terminál felett ugyanígy állítja a méretet, a csúszkát szinkronban tartva

**Kijelölés automatikusan vágólapra (mint PuTTY / Linux terminálok):**
```js
term.onSelectionChange(() => {
  const sel = term.getSelection();
  if (sel) copyText(sel);           // debounce ~150 ms, hogy húzás közben ne fusson folyamatosan
});
```
- `copyText()`: `navigator.clipboard.writeText()`, ami secure contextet (HTTPS) igényel. Az Ingress
  TLS-sel megy, tehát rendben. Fallback (http/localhost dev): rejtett `<textarea>` +
  `document.execCommand('copy')`.
- vizuális visszajelzés: rövid „Copied” jelzés a státusz sorban (nem toast, hogy ne legyen zavaró)

**Jobb egérgomb beillesztés:**
```js
termEl.addEventListener('contextmenu', async (e) => {
  e.preventDefault();
  try { term.paste(await navigator.clipboard.readText()); }
  catch { setStatus('Paste blocked by browser – use Ctrl+Shift+V'); }
});
```
- a `term.paste()` kezeli a bracketed paste módot (pl. vim/bash multi-line paste biztonságosan érkezik)
- böngészőfüggés: Chrome engedélyt kér az első `readText()`-nél. Firefoxban (125+) egy kis „Paste”
  popup jelenik meg. Ha elutasítják, a hibaüzenet utal a Ctrl+Shift+V-re (az xterm a natív paste
  eseményt is kezeli).
- a böngésző saját context menüje így nem jelenik meg a terminál felett. Ez szándékos.

**Billentyűk:** Ctrl+C a shellnek megy (SIGINT), nem másol, hiszen a másolás a kijelöléssel történik.
Ctrl+Shift+C / Ctrl+Shift+V a szokásos terminál viselkedés szerint működik.

**Mobil:** a terminál használható, de korlátozottan (virtuális billentyűzet). Nem cél optimalizálni,
de ne törjön el: a csúszka és a gombok törjenek sorba.

### 2.4 Tesztek / smoke (`scripts/smoke-test.sh`)

Exec kikapcsolva (alapértelmezés):
- `GET /api/config` → 200, `"exec":false`
- WS upgrade a `.../exec` végpontra → 404 (vagy 403)

Exec bekapcsolva (második container futtatás `-e ENABLE_EXEC=true`-val):
- `POST .../exec-token` CSRF fejléc nélkül → 403
- WS upgrade `Origin` nélkül → 403
- WS upgrade idegen `Origin: https://evil.example` → 403
- WS upgrade érvénytelen/lejárt tokennel → 403
- érvénytelen `shell=zsh` → 400
- helyes Origin + token → eljut a k8s kliensig (a Get pod hívás hibázik) → 500 vagy hibaüzenet frame
  (curl-lel a `Connection: Upgrade` / `Sec-WebSocket-*` fejlécekkel a handshake HTTP kódja ellenőrizhető)

---

## 3. Dokumentáció és egyéb teendők

- `README.md` + `README.hu.md` (szinkronban, 4. szabály): Features, API tábla (új végpontok), RBAC lista
  (`events: list`, `pods/exec: create,get`), „Enabling the terminal” szakasz biztonsági figyelmeztetéssel,
  a `ENABLE_EXEC` / `EXEC_MAX_SESSIONS` env változók
- `deploy/02-deployment.yaml`: `ENABLE_EXEC` env kommentben
- `deploy/05-ingress.yaml`: `timeout-tunnel` annotáció (kommenttel, hogy ellenőrizendő)
- `CLAUDE.md`: a hard rule 1 kiegészítése (exec engedélyezve, opt-in, csak whitelistelt shell), új
  architektúra jegyzetek (WS + Origin/token védelem, xterm vendor), History bejegyzés
- `scripts/check.sh`: `node --check` csak a saját `app.js`-re fusson, a vendor fájlokra ne

## 4. Javasolt sorrend

1. Pod Details backend + events RBAC + smoke → frontend nézet → doksi. **Önálló commit/PR**, alacsony kockázat.
2. Exec backend (flag, Origin + token, validáció, remotecommand) + RBAC fájl + smoke
3. xterm vendorolás + terminál modal (csúszka, auto-copy, jobb klikk paste)
4. Doksi, CLAUDE.md, check.sh → ALL OK
5. **Clusteren tesztelendő** (itt nincs cluster): describe adatok valós podokon, events field selector,
   exec WebSocket vs. SPDY fallback, HAProxy tunnel timeout, vágólap viselkedés Chrome/Firefox/Safari alatt

## 5. Nyitott kérdések (döntés kell)

1. Jóváhagyod-e az exec funkciót a „pods only” szabály kiterjesztéseként, opt-in kapcsolóval?
Igen, jóvá hagyon
2. Kell-e az egyszer használatos token, vagy elég az Origin ellenőrzés? (A token ajánlott.)
Elég az origin
3. Kell-e YAML nézet a Pod Details-ben?
Kell.
4. Terminál: modal vagy külön route (`#/ns/{ns}/pod/{name}/terminal`, így új fülön is megnyitható)?
Lehessen külön fülön nyitni
5. Session audit: csak indulás/vége, vagy a teljes kimenet rögzítése is (ez utóbbi nem javasolt)?
csak indulás/vége
