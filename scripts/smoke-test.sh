#!/usr/bin/env bash
# Smoke test without a real cluster: runs the image against an unreachable API
# server and checks static assets, health, CSRF protection and input validation.
# Usage: scripts/smoke-test.sh [image]   (default: pod-manager:dev)
set -euo pipefail

IMAGE="${1:-pod-manager:dev}"
PORT="${PORT:-18080}"
NAME="pod-manager-smoke-$$"
TMP="$(mktemp -d)"
trap 'docker rm -f "$NAME" "$NAME-exec" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

cat > "$TMP/kubeconfig" <<'KC'
apiVersion: v1
kind: Config
clusters: [{name: x, cluster: {server: "https://127.0.0.1:1"}}]
users: [{name: x, user: {token: t}}]
contexts: [{name: x, context: {cluster: x, user: x}}]
current-context: x
KC
chmod 644 "$TMP/kubeconfig"

docker run -d --name "$NAME" -p "$PORT:8080" -v "$TMP/kubeconfig:/kc:ro" -e KUBECONFIG=/kc "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -sf "localhost:$PORT/healthz" >/dev/null && break; sleep 0.2; done

BASE="http://localhost:$PORT"
H='X-Requested-With: pod-manager'
fail=0
check() { # name expected_code curl-args...
  local name="$1" want="$2"; shift 2
  local got; got="$(curl -s -o /dev/null -w '%{http_code}' "$@")"
  if [[ "$got" == "$want" ]]; then echo "ok   $name ($got)"; else echo "FAIL $name: want $want, got $got"; fail=1; fi
}

check "healthz"                    200 "$BASE/healthz"
check "index.html"                 200 "$BASE/"
check "app.js"                     200 "$BASE/app.js"
check "manifest.json"              200 "$BASE/manifest.json"
check "icon-512"                   200 "$BASE/icons/icon-512.png"
check "API reaches k8s client"     500 "$BASE/api/namespaces"
check "CSRF: POST without header"  403 -X POST "$BASE/api/namespaces/x/clean-completed"
check "delete-all needs confirm"   400 -X DELETE -H "$H" "$BASE/api/namespaces/x/pods"
check "bad workload kind"          400 -X POST -H "$H" "$BASE/api/namespaces/x/workloads/foo/y/restart"
check "scale only 0/1"             400 -X POST -H "$H" "$BASE/api/namespaces/x/workloads/deployment/y/scale?replicas=5"
check "scale only deployments"     405 -X POST -H "$H" "$BASE/api/namespaces/x/workloads/statefulset/y/scale?replicas=0"

check "completed preview reaches k8s" 500 "$BASE/api/completed-pods"
check "clean-all: CSRF"            403 -X POST "$BASE/api/clean-completed"
check "clean-all needs confirm"    400 -X POST -H "$H" "$BASE/api/clean-completed"
check "clean-all needs list"       400 -X POST -H "$H" "$BASE/api/clean-completed?confirm=all-namespaces"
check "clean-all reaches k8s"      500 -X POST -H "$H" -H 'Content-Type: application/json' -d '{"pods":[{"namespace":"x","name":"y","uid":"u"}]}' "$BASE/api/clean-completed?confirm=all-namespaces"
check "pod detail reaches k8s"     500 "$BASE/api/namespaces/x/pods/y"
check "pod yaml reaches k8s"       500 "$BASE/api/namespaces/x/pods/y/yaml"
check "config"                     200 "$BASE/api/config"
if [[ "$(curl -s "$BASE/api/config")" != *'"exec":false'* ]]; then echo "FAIL config: exec should be false"; fail=1; fi
WS=(-m 5 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')
check "exec disabled by default"   404 "${WS[@]}" -H "Origin: $BASE" "$BASE/api/namespaces/x/pods/y/exec"

# --- exec bekapcsolva (második példány) ---
EPORT=$((PORT + 1)); EBASE="http://localhost:$EPORT"
docker run -d --name "$NAME-exec" -p "$EPORT:8080" -v "$TMP/kubeconfig:/kc:ro" -e KUBECONFIG=/kc -e ENABLE_EXEC=true "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -sf "$EBASE/healthz" >/dev/null && break; sleep 0.2; done
EX="$EBASE/api/namespaces/x/pods/y/exec"
if [[ "$(curl -s "$EBASE/api/config")" != *'"exec":true'* ]]; then echo "FAIL config: exec should be true"; fail=1; fi
check "exec: no Origin"            403 "${WS[@]}" "$EX"
check "exec: foreign Origin"       403 "${WS[@]}" -H "Origin: https://evil.example" "$EX"
check "exec: Origin = X-Fwd-Host"  500 "${WS[@]}" -H "Origin: https://pm.example" -H "X-Forwarded-Host: pm.example" "$EX"
check "exec: bad shell"            400 "${WS[@]}" -H "Origin: $EBASE" "$EX?shell=zsh"
check "exec: bad shell (no WS)"    400 "$EX?shell=zsh"
check "exec: reaches k8s client"   500 "${WS[@]}" -H "Origin: $EBASE" "$EX"
if docker logs "$NAME-exec" 2>&1 | grep -qi panic; then echo "FAIL panic in exec logs"; fail=1; fi

if docker logs "$NAME" 2>&1 | grep -qi panic; then echo "FAIL panic in logs"; fail=1; fi
exit "$fail"
