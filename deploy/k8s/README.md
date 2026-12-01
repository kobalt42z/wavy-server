# Kubernetes deployment

Kustomize manifests for running the playback service on the CPU-only cluster:
the SMB share mounted read-only, `/metrics` scraping, autoscaling on active
transcodes, and sticky routing so each playback session stays on its pod.

```
deploy/k8s/
  base/                         Deployment, Service, Ingress, PDB, SMB PV/PVC, ConfigMaps
  components/hpa/               HPA on wavy_active_transcodes (via prometheus-adapter)
  components/keda/              KEDA ScaledObject on the same metric (alternative to hpa)
  components/prometheus-operator/  ServiceMonitor for /metrics
  components/contour/           HTTPProxy with cookie stickiness, replacing the Ingress
  overlays/hpa, overlays/keda   Example environments (ingress-nginx): copy one per cluster
  overlays/contour              Example environment for a Contour cluster
  validate.sh                   Schema + rule checks (runs in CI)
```

## Prerequisites on the cluster

- [SMB CSI driver](https://github.com/kubernetes-csi/csi-driver-smb) (`smb.csi.k8s.io`).
- [ingress-nginx](https://kubernetes.github.io/ingress-nginx/) for cookie affinity, or
  [Contour](https://projectcontour.io) with `components/contour` (see `overlays/contour`).
- Prometheus. With the Prometheus Operator the overlays add a ServiceMonitor;
  otherwise drop that component and rely on the `prometheus.io/*` pod annotations.
- One autoscaler backend: [prometheus-adapter](https://github.com/kubernetes-sigs/prometheus-adapter)
  (for `components/hpa`, rule in `components/hpa/prometheus-adapter-values.yaml`)
  or [KEDA](https://keda.sh) (for `components/keda`).

## Deploy

1. Copy an overlay, for example `cp -r deploy/k8s/overlays/hpa deploy/k8s/overlays/prod`,
   and set the share path (`//server/share`), the public host and the image tag.
   Set `CORS_ORIGINS` to your web app's origin (see "Sticky sessions" below).
   If your Prometheus isn't at `prometheus-operated.monitoring.svc:9090`, fix the
   address in the adapter values or the ScaledObject.
2. Create the namespace and the SMB credentials, using a **read-only** account on
   the file server. The Secret is never committed:

   ```bash
   kubectl create namespace wavy
   kubectl -n wavy create secret generic wavy-smb-credentials \
     --from-literal=username='svc-wavy-ro' --from-literal=password='...'
   # public keys of the main server's token signing key (scripts/gen-token-keys.ts):
   kubectl -n wavy create secret generic wavy-token-keys --from-file=jwks.json=keys/jwks.json
   # optional, for TLS on the ingress:
   kubectl -n wavy create secret tls wavy-server-tls --cert=tls.crt --key=tls.key
   # pod-to-pod forwarding, so a lost sticky cookie doesn't lose the session:
   kubectl -n wavy create secret generic wavy-peer-secret --from-literal=secret="$(openssl rand -hex 32)"
   ```

3. Apply: `kubectl apply -k deploy/k8s/overlays/prod`.

## How it maps to the spec

| Spec requirement | Where |
| --- | --- |
| Share mounted read-only at `/media` | `base/smb-storage.yaml` (PV `csi.readOnly`, `ReadOnlyMany`, `0444` file mode) and the pod volume and mount, both `readOnly` |
| Credentials in a Secret, read-only account | `wavy-smb-credentials`, created by hand (step 2) |
| Temp segments in `/tmp/sessions` (`emptyDir`) | `scratch` volume on `/tmp`, local disk with a 20 Gi cap |
| CPU requests = limits, ~600 MB per transcode + 200 MB | 4 CPU / 3 Gi per pod, sized for `MAX_TRANSCODES=4` |
| Autoscale on active transcodes, not CPU | `components/hpa` or `components/keda`, target 3 per pod |
| Sticky sessions | Ingress cookie `WAVY_AFFINITY` (or the HTTPProxy's `Cookie` strategy); Service `ClientIP` for in-cluster callers |
| Readiness and liveness on `/healthz` | `base/deployment.yaml` |
| Non-root | uid 1000, read-only root filesystem, all capabilities dropped |
| Rules in config, not code | `wavy-playback-rules` ConfigMap at `/etc/wavy/playback-rules.json` |
| Playback only with the main server's grant | `AUTH_MODE=jwt` in `wavy-server-env` (checked by `check-invariants.ts`), keys from Secret `wavy-token-keys` |

## Contract with the service

The manifests expect the service image to:

- listen on `PORT` (8080) and serve `/healthz` and `/metrics` there;
- read `MEDIA_ROOT`, `SESSIONS_DIR`, `PLAYBACK_RULES`, `MAX_TRANSCODES`,
  `MAX_SESSIONS`, `SESSION_IDLE_TIMEOUT_MS`, `PLAYLIST_WAIT_MS`, `HLS_SEGMENT_TYPE`,
  `CORS_ORIGINS`, `LOG_LEVEL` and the `AUTH_MODE` / `JWT_*` token settings from the
  environment (`base/kustomization.yaml`), and the public keys from
  `/etc/wavy-token-keys/jwks.json` (Secret `wavy-token-keys`);
- export the gauge `wavy_active_transcodes` (full transcodes running on the pod);
- run as uid 1000 and write only under `/tmp`.

## Decision table

`base/playback-rules.json` is a copy of `config/playback-rules.json` because
kustomize can't read files outside its folder. CI fails if they differ; after
changing the rules run `cp config/playback-rules.json deploy/k8s/base/`. Applying a
changed table rolls the pods (the ConfigMap name carries a content hash); no image
rebuild is needed. An overlay can override it with its own `configMapGenerator`
entry using `behavior: replace`.

## Sticky sessions and scaling

- A session's FFmpeg process and segments live on the pod that created it. The
  ingress sets the `WAVY_AFFINITY` cookie on the first response and routes the
  browser back to that pod. `affinity-mode: persistent` keeps existing browsers in
  place when new pods start, so new pods take new viewers.
- With Contour (`components/contour`), Envoy sets the `X-Contour-Session-Affinity`
  cookie instead and routes on it. Envoy reaches the pods directly, so the Service's
  `ClientIP` affinity doesn't apply. The HTTPProxy raises the response timeout to
  120 s (Contour's default of 15 s is the same as the first playlist's wait) and
  retries only connections that never opened. Envoy's cookie is a hash key, not a
  pod name, so it never moves to another pod: a 503 is not retried there (see the
  note below).
- On the same origin as the web app (wavy under a path of its host), the cookie comes
  back on its own. On another origin, set `CORS_ORIGINS` to the web app's origin in
  your overlay: with a list of origins the service answers
  `Access-Control-Allow-Credentials: true` (never with `*`, which browsers reject for
  credentialed requests anyway). Then turn on credentials in the player:
  `withCredentials: true` in `WavyPlayer`, `[streamCredentials]="true"` on the
  Angular directive.
- Envoy's cookie has no SameSite attribute, so browsers treat it as Lax and block it
  when the web app is on another site. The HTTPProxy's `cookieRewritePolicies` adds
  `SameSite=None; Secure` (HTTPS only).
- **Pod-to-pod forwarding** (Secret `wavy-peer-secret`, step 2): the cookie only
  works when the browser sends it on every request. When it doesn't (credentials
  off, a cross-site page, the video element loading a direct file), Envoy picks a pod
  per connection, so requests on a new connection land on a random pod and get 404.
  With `PEER_SECRET` set, each session id names its pod (signed with the secret), and
  a pod that gets a request for a session it doesn't hold forwards it there. The
  cookie still saves that extra hop when it works. `wavy_session_requests_forwarded_total`
  counts forwarded requests: a high rate means the cookie isn't reaching the proxy.
- If a session is lost anyway (its pod restarted, or a request reached another pod),
  `WavyPlayer` starts a new one at the same position.
- A pod at its transcode cap returns `503`. ingress-nginx retries that request on
  another pod (up to 3 tries) and moves the cookie there. Contour can't: its cookie
  keeps hashing the viewer to the same pod, so the viewer gets the 503 (with
  `Retry-After`) until that pod has room. Leave headroom in `MAX_TRANSCODES` and the
  replica count. Changing the pod count also reassigns some Contour cookies to
  other pods; those viewers' sessions return 404 and `WavyPlayer` starts a new one.
- Scale-down is slow (one pod per 5 minutes after 10 quiet minutes) because a
  removed pod ends its sessions. The player recovers by starting a new session.

## Validate locally

Needs `kustomize`, `kubeconform` and `bun`:

```bash
deploy/k8s/validate.sh
```

It checks the rules copy, validates every build with kubeconform (strict, with CRD
schemas for KEDA and the ServiceMonitor) and checks the spec's rules (read-only
media, requests = limits, probes, cookie affinity, one autoscaler on
`wavy_active_transcodes`). CI also runs a server-side dry run on a kind cluster.
