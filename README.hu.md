# Pod Manager

Kis webes felület Kubernetes POD-ok kezelésére (Go + client-go, beágyazott statikus frontend). A felület nyelve angol.

*English version: [README.md](README.md)*

## Funkciók

- Namespace lista élő kereséssel (Enter → első találat megnyitása), namespace-enként Running / Pending / hibás POD szám (a Pending szám pirosra vált és `!` jelet kap, ha egy pod 5 percnél régebb óta nem indult el), a keresőmező alatt magyarázat a számokhoz, és szűrő azokra a namespace-ekre, ahol van nem egészséges pod (nem Running, vagy nem minden container ready; a Completed podokat figyelmen kívül hagyja)
- Namespace nézet
  - **List all pods** / **Delete all pods** (megerősítő kérdéssel)
  - Deployment / StatefulSet / DaemonSet lista Ready-állapottal
  - Soronként: **Delete pods**, **Rollout restart**, Deploymentnél **Scale to 0** / **Scale to 1**
- **Clean**: a namespace összes Completed (Succeeded) POD-jának törlése
- **Clean all completed pods** a főoldalon: előbb kilistázza az összes namespace Completed podjait, és megerősítés után pontosan csak ezt a listát törli
- Workload nézet: a hozzá tartozó POD-ok (label selector alapján), POD törlése, Terminating POD-nál force törlés
- POD státusz (`kubectl get pods`-szal azonos STATUS logika), Ready, restartok, kor, node, IP, konténerállapotok
- Logok: konténerválasztó, tail, follow (élő stream), előző konténer (`--previous`), időbélyeg, szűrés, letöltés
- **Pod részletek**: a pod nevére kattintva `kubectl describe pod` jellegű nézet (áttekintés, label/annotáció, conditionök, konténerenként állapot/probe/erőforrás/env/mount, volume-ok, ütemezés, események) és **YAML** fül
- **Terminal** (opt-in, alapból kikapcsolva): interaktív shell egy konténerben (`kubectl exec -it`), betűméret-csúszkával, kijelöléskor másolással és jobb gombos beillesztéssel. Lásd [A terminál bekapcsolása](#a-terminál-bekapcsolása)
- Auto-frissítés 5 másodpercenként

A Deploymentet/STS-t/DS-t az app nem törli. Módosítás csak kettő van: a Scale to 0/1 (csak Deployment, a scale subresource-on át), és a rollout restart, ami
pontosan azt csinálja, mint a `kubectl rollout restart`: a `kubectl.kubernetes.io/restartedAt` annotációt patch-eli a pod template-re.

## Build

```bash
docker build -t my.registry/pod-manager:1.0.0 .
docker push my.registry/pod-manager:1.0.0
```

Multi-arch: `docker buildx build --platform linux/amd64,linux/arm64 -t my.registry/pod-manager:1.0.0 --push .`

## Telepítés

1. Állítsd be az image-et a `deploy/02-deployment.yaml`-ban, a hostot pedig a `deploy/05-ingress.yaml`-ban.
2. Namespace + basic auth secret:

   ```bash
   kubectl apply -f deploy/00-namespace.yaml
   kubectl -n pod-manager create secret generic pod-manager-auth \
     --from-literal=admin="$(openssl passwd -6 'ErosJelszo')"
   # több felhasználó: további --from-literal=user2="$(openssl passwd -6 '...')"
   ```

3. A többi erőforrás:

   ```bash
   kubectl apply -k deploy/
   ```

### HAProxy ingress controller

A manifest a **haproxytech/kubernetes-ingress** annotációit használja (`haproxy.org/auth-*`); itt a secret
kulcsa a felhasználónév, az értéke pedig crypt hash.

Ha **jcmoraisjr/haproxy-ingress**-t használsz, kapcsold át az Ingressben a kikommentezett
`haproxy-ingress.github.io/*` annotációkra, a secretet pedig htpasswd formátumban, `auth` kulccsal hozd létre:

```bash
htpasswd -nbB admin 'ErosJelszo' > auth
kubectl -n pod-manager create secret generic pod-manager-auth --from-file=auth
```

Élesben érdemes TLS-t bekapcsolni (az Ingress `tls` blokkja), mert a basic auth jelszava egyébként titkosítatlanul utazik.

## Biztonság

- Az alkalmazás **nem** hitelesít, ezt az Ingress végzi. A Service-t ne tedd ki máshogy (NodePort/LoadBalancer)!
- RBAC (ClusterRole): `namespaces` get/list; `pods` get/list/delete; `pods/log` get; `events` list (pod részletek); `pods/exec` create/get (**opcionális**, csak a `deploy/01b-rbac-exec.yaml`-ban);
  `deployments/statefulsets/daemonsets` get/list/patch; `deployments/scale` patch. Ha csak bizonyos namespace-ekhez kell hozzáférés,
  a namespace-listához tartsd meg a ClusterRole-t, a többi jogot pedig Role/RoleBinding párokkal add meg namespace-enként.
- CSRF védelem: minden módosító kérés csak `X-Requested-With: pod-manager` fejléccel megy át.
- A módosító műveletek JSON formátumban a stdout-ra logolódnak.

### A terminál bekapcsolása

> **Figyelem:** aki eléri a felületet, az a cluster **bármely podjában** parancsot futtathat. Csak akkor kapcsold be,
> ha ezt vállalod, és az Ingress hitelesítése legyen erős.

Alapból ki van kapcsolva. Bekapcsolás:

1. Extra RBAC: `kubectl apply -f deploy/01b-rbac-exec.yaml` (vagy namespace-enként Role/RoleBinding a `pods/exec`-re).
2. `ENABLE_EXEC=true` a Deploymenten (lásd a kikommentezett env-t a `deploy/02-deployment.yaml`-ban).

| Változó | Alapérték | Jelentés |
|---|---|---|
| `ENABLE_EXEC` | `false` | Bekapcsolja a terminál végpontot és a Terminal gombokat |
| `EXEC_MAX_SESSIONS` | `20` | Egyidejű terminál sessionök maximuma |
| `EXEC_IDLE_TIMEOUT` | `30m` | Ennyi bemenet nélküli idő után a session lezárul (`0` = soha) |

Védelem: a WebSocket kézfogásnak a `Host`-tal (vagy `X-Forwarded-Host`-tal) egyező `Origin` fejlécet kell hordoznia,
mert a böngésző a basic auth-ot a WebSocket kérésekhez is elküldi, egyedi CSRF fejlécet viszont nem lehet rátenni.
A shell csak whitelistelt lehet (`auto`, `bash`, `sh`), a kliens nem adhat meg parancsot. A konténernek a pod
specből kell kikerülnie, és a pod legyen Running. Auditálva csak a session indulása és vége van (pod, konténer,
távoli cím, időtartam, exit code), a begépelt szöveg és a kimenet soha.

A terminál saját route-on nyílik (`#/ns/{ns}/pod/{pod}/terminal`), így új fülön is megnyitható. Kijelöléskor a szöveg a
vágólapra kerül, jobb gomb beilleszt (Ctrl+Shift+V is működik), Ctrl+egérgörgő a betűméretet állítja. A Ctrl+C a shellnek
megy. Shell nélküli (distroless) konténernél `No shell in container` üzenet jelenik meg.

A HAProxy WebSocketnél a `timeout tunnel`-t használja, ezért valószínűleg a `haproxy.org/timeout-tunnel` is kell
(kikommentezve a `deploy/05-ingress.yaml`-ban). Valós clusteren még nincs ellenőrizve.

## Helyi futtatás

```bash
go run .        # a ~/.kube/config-ot (vagy a KUBECONFIG-ot) használja, a felület: http://localhost:8080
```

Az ellenőrzéshez nem kell helyben Go, minden Dockerben fut:

```bash
scripts/check.sh         # go vet + gofmt, JS szintaxis, image build, smoke teszt
scripts/check.sh tidy    # go mod tidy
scripts/smoke-test.sh    # csak a smoke teszt (cluster nélkül, elérhetetlen API szerver ellen)
```

## Telepítés telefonra (PWA)

Az app PWA-ként telepíthető (Android Chrome: menü → „Alkalmazás telepítése” / „Hozzáadás a kezdőképernyőhöz”). Feltételek:

- **HTTPS kötelező**: kapcsold be a TLS-t az Ingressben. Sima HTTP-n a böngésző nem engedi telepíteni.
- Először jelentkezz be a böngészőben (basic auth), utána telepíts. A manifestet `crossorigin="use-credentials"`
  attribútummal töltöm be, így a böngésző a hitelesítési adatokat erre a kérésre is elküldi.
- Offline módot nem támogat (service worker nincs), hiszen élő cluster-adatok nélkül úgysem lenne használható.
