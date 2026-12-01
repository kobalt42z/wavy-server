# wavy-server

An audio/video server for the web. It lets Chrome play the media files on our share
(CCTV exports, camcorder footage, edit exports, audio) without VLC. Each file is
probed with `ffprobe` and gets the cheapest playback mode that works. See the dev
spec ("Web Media Playback Service — Dev Spec") for the full design.

Contents: the playback API (`src/`), sample files and a scan tool (`scripts/`),
Kubernetes manifests (`deploy/k8s/`), a test player (`player/`) and the Angular package
`@wavy/angular` with a video player and a voice-message audio player
([`clients/angular/`](clients/angular/projects/wavy/README.md)).

## Requirements

- [Bun](https://bun.sh) 1.4+
- FFmpeg and ffprobe on the `PATH` (`apt install ffmpeg`)

```bash
bun install
bun run typecheck
bun test        # generates samples in a temp folder and checks every mode
MEDIA_ROOT=./samples bun run start   # API on :8080
```

## Playback API

All paths are relative to the media root (`MEDIA_ROOT`, `/media` in the container).
Errors are `{ "error": "<code>", "reason": "<sentence for the user>" }`.

| Endpoint | Purpose | Response |
| --- | --- | --- |
| `GET /api/probe?path=` 🔑 | ffprobe + decision table | `{ path, mode, reason, duration, container, size, video, audio: [{ track, codec, channels, lang }], subtitles, plan }` |
| `GET /api/peaks?path=&count=100&audioTrack=0` 🔑 | Waveform: the loudest sample in each of `count` (1 to 1000) equal slices of the audio, from 0 to 1. Decoded once per file and cached; `path` defaults to the token's file. | `{ path, duration, count, peaks: number[] }`. `422 no_audio` / `too_long`, `503 busy` with `Retry-After`. |
| `POST /api/sessions` 🔑 `{ path?, start?, audioTrack? }` | Start playback. `path` defaults to the token's file. | `201 { sessionId, mode, url, start, duration, reason }`. `url` is `/api/sessions/{id}/file` for `direct`, else the HLS playlist. |
| `GET /api/sessions/{id}` | Session state | `{ sessionId, mode, url, path, start, duration, encoder, error }` |
| `GET /api/sessions/{id}/index.m3u8` | HLS playlist (waits for the first segment) | `application/vnd.apple.mpegurl` |
| `GET /api/sessions/{id}/{segment}` | HLS segment | `video/mp4` (fMP4) or `video/mp2t` |
| `GET`/`HEAD /api/sessions/{id}/file` | Original file of a `direct` session, with Range support | `200` / `206` / `416` |
| `POST /api/sessions/{id}/seek` `{ position }` | Restart FFmpeg at `position` seconds | `{ url, start }` |
| `DELETE /api/sessions/{id}` | Stop: kill FFmpeg, delete segments (idempotent) | `204` |
| `POST /api/sessions/{id}/stop` | Same as DELETE, for `navigator.sendBeacon` | `204` |
| `GET`/`HEAD /api/files/{path}` 🔑 | Original file with Range support, `direct` files only (downloads; players use the session URL) | `200` / `206` / `416` |
| `GET /healthz`, `GET /metrics` | Liveness, Prometheus metrics | |

🔑 needs an access token when `AUTH_MODE=jwt` (see "Access tokens"). The session
endpoints don't: the session id is the credential.

Status codes: `400` bad input or `invalid_path`, `401 unauthorized` missing, invalid
or expired token, `403 forbidden` the token doesn't cover the file, `404` missing file or session,
`409 not_direct` when `/api/files` is asked for a file that needs conversion,
`422 unsupported` with the reason to show, `502 ffmpeg_failed`, and `503` with
`Retry-After` when the pod is at `MAX_TRANSCODES` / `MAX_SESSIONS` (`capacity`) or the
first segment isn't ready in time (`not_ready`).

Behaviour:

- One temp folder and one FFmpeg process per HLS session. A session with no playlist
  or segment request for `SESSION_IDLE_TIMEOUT_MS` (60 s) is stopped and its folder
  deleted; so is any session older than `SESSION_MAX_AGE_MS`.
- Seeking restarts FFmpeg with `-ss`. The new playlist's timestamps start at 0, so the
  player adds the returned `start` to `currentTime`. Segment names carry a generation
  (`g2_00000.m4s`) so old and new segments never mix.
- Picking `audioTrack` other than 0 always goes through HLS, since the browser can't
  choose the track of a directly served file.
- Paths are normalized; `..`, absolute paths, NUL bytes and symlinks that leave the
  media root are rejected. FFmpeg gets an argument array, never a shell string.
- Unsupported and failed files are logged (JSON lines on stdout) with their probe
  result. Session start and end are logged with user, token id, file, mode and time
  open (the audit trail); rejected tokens (`token_rejected`) and denied paths
  (`access_denied`) are logged too.
- HLS sessions end after `SESSION_IDLE_TIMEOUT_MS` without requests. Direct sessions
  don't idle out (a paused `<video>` sends nothing, and they hold no FFmpeg); they
  end on stop or at `SESSION_MAX_AGE_MS`.

### Access tokens

The main server decides who may watch what; wavy only checks its answer. When a user
may watch a file, the main server signs a short-lived JWT with its private key, and the
browser sends it to wavy as `Authorization: Bearer <token>` (never in a URL):

```json
header  { "alg": "EdDSA", "kid": "k1" }
payload { "sub": "user-42", "path": "cases/12/cam3.mp4", "iss": "main", "aud": "wavy",
          "iat": 1767000000, "exp": 1767000600, "jti": "7d0c…" }
```

- `path` is relative to the media root. A file grant matches exactly (after both
  paths are normalized); a folder grant ends in `/` and matches what's inside it
  (`cases/12/` does not match `cases/123/…`). A symlink inside a granted folder that
  leads out of it is refused.
- Checked: signature against the public keys (`JWT_JWKS_FILE`, `JWT_JWKS` or
  `JWT_JWKS_URL`, picked by `kid`), `alg` in `JWT_ALGORITHMS` (asymmetric only), `iss`,
  `aud`, `exp` with `JWT_CLOCK_TOLERANCE_SEC` of slack, `iat` no older than
  `JWT_MAX_TOKEN_AGE_SEC`, and `sub`, `jti`, `path` present.
- The token is checked once, at `GET /api/probe`, `GET /api/peaks`, `POST /api/sessions`
  and `/api/files`. From then on the session URL (`/api/sessions/{id}/…`, 144 random bits)
  carries the playlist, segments, seeks and Range requests, so hls.js and `<video src>`
  need no token, and a token that expires mid-video doesn't stop playback.
- Wavy holds only public keys: it can't mint tokens. A JWKS that contains a private
  key is refused at startup.
- `bun scripts/gen-token-keys.ts keys k1` makes an Ed25519 key pair: the private key
  for the main server, `keys/jwks.json` for wavy.

- A token whose `path` is an `http(s)` URL (an S3 presigned link, for example) plays
  from that URL instead of the share; see "Remote sources".

`AUTH_MODE=none` (the default, for development and tests) leaves the API open and logs
a warning at startup. The Kubernetes base sets `AUTH_MODE=jwt`.
[docs/access-tokens.md](docs/access-tokens.md) walks through the setup on both sides.

### Remote sources

With `REMOTE_ALLOWED_HOSTS` set, a token's `path` may be an `http(s)` URL. Wavy then
probes and plays that URL instead of a file on the share: FFmpeg reads it directly for
HLS modes, and `direct` files are proxied through `/api/sessions/{id}/file` with the
browser's Range requests passed on.

- Only hosts on the list are fetched (`bucket.s3.eu-west-1.amazonaws.com`,
  `*.amazonaws.com`, `minio.internal:9000`). https only unless `REMOTE_ALLOW_HTTP=true`.
  No credentials in the URL, no redirects. A share grant never opens a URL, and a URL
  grant opens exactly its URL, checked before anything is fetched.
- FFmpeg gets `-protocol_whitelist https,tls,tcp` (a remote file can't make it open local
  paths) and `-tls_verify 1` against `REMOTE_CA_FILE` (FFmpeg doesn't verify by default).
- Wavy reads the size with a one-byte range GET, because presigned URLs aren't valid for
  HEAD. The URL's query (the signature) is never logged or returned; logs and
  responses show origin + path.
- Remote AVI files are read with `-use_odml 0`. DVR/NVR and camera recordings split their
  OpenDML index into small chunks through the file, and FFmpeg seeks to each one on open:
  cheap on the share, but one HTTP request per chunk on S3, so a 1-hour 4 GB file timed
  out the probe.
- Without that index FFmpeg would seek by reading the file up to the target (gigabytes
  for a seek late in a long file). So for a playback session wavy reads the index itself,
  once per file (super index from the header, then every chunk with ~96 parallel range
  requests: about 4 s for an hour of video at 50 ms per request), merges it into one chunk per stream and
  hands FFmpeg a virtual copy of the file from a loopback server on 127.0.0.1: the header
  and merged index from memory, the media bytes from S3 (or the cache). Seeks then jump
  straight to the right byte. The build starts with the session; a seek waits for it (up
  to 20 s) instead of scanning. Indexes of the last 16 files are kept in memory, and every built index is saved in the block store for the other pods.
- The link must stay valid until the file is fully fetched: until then a seek may need
  blocks that aren't stored yet. Presigning for `SESSION_MAX_AGE_MS` is always safe.

### Remote block store

FFmpeg and ffprobe never read a remote file from its URL. They read a loopback address
inside the pod, served by wavy's byte store (`src/byte-store.ts`), which decides how the
bytes are fetched and kept:

- The file is cut into blocks (`REMOTE_STORE_BLOCK_MB`, 4 MB). Each block is fetched
  once and kept as a file under `REMOTE_STORE_DIR`.
- Every read warms the next blocks, so a file FFmpeg reads at two places at once
  (audio stored far from video) costs two sequential streams, not a request per packet.
- While a session is open, the rest of the file is fetched in the background
  (`REMOTE_STORE_FILL` requests at a time), nearest to the play position first. After
  that, seeks read nothing from the origin.
- Rebuilt AVI indexes are kept there too, so only the first pod to open a file builds it.
- When the folder is over `REMOTE_STORE_MAX_GB`, the least recently used files are
  dropped. A file that would take more than half of it is read on demand, without the
  background fill.

Put `REMOTE_STORE_DIR` on a volume shared by all pods (`ReadWriteMany`) and every pod
uses the blocks any pod fetched, including for a newly signed link to the same object.
The folder must be writable by the container's user (set `fsGroup` on the pod). If it
can't be written, playback still works: blocks are served straight from the fetch.

```yaml
# Deployment: mount the shared volume and point wavy at it
env:
  - { name: REMOTE_STORE_DIR, value: /var/cache/wavy }
  - { name: REMOTE_STORE_MAX_GB, value: "90" }   # leave headroom under the volume's size
volumeMounts:
  - { name: remote-store, mountPath: /var/cache/wavy }
volumes:
  - name: remote-store
    persistentVolumeClaim: { claimName: <your shared PVC> }
```

Wavy still sends the origin one 1-byte request each time a file is opened. That request
refuses an expired or forged link even when every block is already stored. Each release
of a file logs `remote_read` with the requests FFmpeg made and the blocks fetched: many
requests for few bytes means a layout that seeks a lot.

### S3 slice cache

Over S3 every seek is a new HTTP request, so files that make FFmpeg jump around (AVI
indexes, an MP4 `moov` at the end, non-interleaved files) are slow to open and to seek,
and every view downloads the same bytes again. `deploy/cache` is a shared nginx cache
(stock nginx image + one config file, plain Kubernetes YAML) in front of S3, and
`REMOTE_CACHE_URL` points wavy at it. Deploy guide: [deploy/cache/README.md](deploy/cache/README.md).

```
FFmpeg / direct play ──> wavy-cache (nginx, 100 Gi volume) ──> S3
   http://wavy-cache:8080/https/<bucket host>/<version>/<key>?<signature>
```

- nginx's `slice` module splits each object into 4 MB slices and fetches only the
  slices that are read, with exact ranges. A seek inside a cached slice costs nothing;
  a second view of a file reads nothing from S3.
- Slices are keyed by object, not by link: a re-signed link for the same object hits the
  same slices. `<version>` is a hash of the object's ETag, so an overwritten object gets
  new slices.
- Wavy still checks every link against S3 first (its one-byte size GET goes to the
  origin), so an expired or forged link is refused even when the file is cached.
- The cache evicts the least recently used slices: it stays under `WAVY_CACHE_MAX_SIZE`
  (90g) and drops slices nobody read for `WAVY_CACHE_INACTIVE` (24h). Nothing queues
  or fails when it's full; old slices make room. Keep the cap about 10% under the
  volume, because nginx evicts in the background and can briefly go over.
- If the cache is down, wavy reads S3 directly and tries the cache again after 30 s.
  Running sessions switch on their next seek or restart.
- Only wavy-server pods may reach the cache (NetworkPolicy), and it only fetches from
  `WAVY_CACHE_HOSTS`, so it is never an open proxy.

### Share-root prefixes

`MEDIA_PATH_PREFIXES` lists other spellings of the share root that clients may put in
front of a path, comma-separated: `\\fileserver\media\,smb://fileserver/media/,/mnt/media/`.
A matching prefix (ignoring case, longest first) is removed before the path is checked,
in requests and in token paths. Anything that matches no prefix is checked as is;
wavy never guesses a missing folder.

### Metrics

| Metric | Meaning |
| --- | --- |
| `wavy_active_transcodes` | Full transcodes open on this pod: the autoscaling signal. |
| `wavy_transcode_capacity` | `MAX_TRANSCODES` for this pod. |
| `wavy_active_sessions{mode}` | Open sessions by mode. |
| `wavy_sessions_started_total{mode,extension}` | Sessions started. |
| `wavy_sessions_rejected_total{reason,extension}` | `unsupported` or `capacity`. |
| `wavy_sessions_ended_total{cause}` | `deleted`, `idle`, `expired`, `shutdown`. |
| `wavy_ffmpeg_failures_total{mode,extension}` | FFmpeg exits with an error. |
| `wavy_ffmpeg_speed{mode}` | Histogram of FFmpeg speed (x real time); below 1 stalls. |
| `wavy_probe_duration_seconds`, `wavy_probe_results_total{mode,extension}` | ffprobe timing and outcomes. |
| `wavy_remote_blocks_total{source}` | Blocks of remote files read: `origin` (fetched) or `store` (already kept). |
| `wavy_remote_bytes_fetched_total` | Bytes fetched from remote origins. |
| `wavy_remote_store_bytes` | Size of `REMOTE_STORE_DIR` at the last check. |

Plus the default process metrics, prefixed `wavy_`.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port. |
| `MEDIA_ROOT` | `/media` | Read-only share. |
| `SESSIONS_DIR` | `$TMPDIR/sessions` (`/tmp/sessions` in the image) | HLS temp folders; wiped at startup. |
| `PLAYBACK_RULES` | `config/playback-rules.json` | Decision table. |
| `MAX_TRANSCODES` | `4` | Concurrent full transcodes per pod. |
| `MAX_SESSIONS` | `50` | Concurrent HLS sessions per pod. |
| `SESSION_IDLE_TIMEOUT_MS` | `60000` | Stop a session after this long without requests. |
| `SESSION_MAX_AGE_MS` | `14400000` | Hard session lifetime (4 h). |
| `SESSION_REAP_INTERVAL_MS` | `5000` | How often idle sessions are checked. |
| `PLAYLIST_WAIT_MS` | `15000` | How long a playlist request waits for the first segment. |
| `HLS_TIME` | `4` | Segment length in seconds. |
| `HLS_SEGMENT_TYPE` | `fmp4` | `fmp4` or `mpegts`. |
| `X264_PRESET`, `X264_CRF` | `veryfast`, `23` | Full transcode quality. |
| `AUDIO_BITRATE` | `160k` | AAC bitrate. |
| `RETRY_AFTER_SEC` | `5` | `Retry-After` on 503. |
| `PEAKS_CONCURRENCY` | `2` | Waveform decodes (`GET /api/peaks`) running at once per pod. Others wait up to 15 s, then get `503`. |
| `PEAKS_MAX_DURATION_SEC` | `7200` | Files longer than this get no waveform (`422 too_long`). |
| `PEAKS_TIMEOUT_MS` | `60000` | A waveform decode running longer than this is killed (`502`). |
| `CORS_ORIGINS` | `*` | Allowed browser origins, comma-separated. A list (not `*`) also allows credentials, so a load balancer's sticky-session cookie works cross-origin. |
| `PEER_SECRET` | | Turns on pod-to-pod forwarding: session ids name their pod, and a pod that gets a request for a session it doesn't hold forwards it there, so playback doesn't depend on a sticky cookie. Same value on every pod, at least 16 characters. |
| `POD_IP` / `PEER_ADDRESS` | | With `PEER_SECRET`: this pod's IP (Kubernetes `status.podIP`; the port is `PORT`), or a full `host:port` the other pods can reach. |
| `AUTH_MODE` | `none` | `jwt` requires an access token to start playback; `none` is open. |
| `JWT_JWKS_FILE` / `JWT_JWKS` / `JWT_JWKS_URL` | | The main server's public keys: a JWKS file, inline JWKS JSON, or a URL (cached 10 min, refetched for an unknown `kid`). |
| `JWT_ALGORITHMS` | `EdDSA` | Accepted `alg` values, comma-separated: `EdDSA`, `Ed25519`, `ES256`, `ES384`, `ES512`, `RS256`, `PS256`. |
| `JWT_ISSUER`, `JWT_AUDIENCE` | `main`, `wavy` | Required `iss` and `aud`. |
| `JWT_CLOCK_TOLERANCE_SEC` | `60` | Allowed clock difference with the main server. |
| `JWT_MAX_TOKEN_AGE_SEC` | `900` | Tokens issued longer ago than this are refused, whatever `exp` says. |
| `JWT_JWKS_COOLDOWN_SEC` | `30` | With `JWT_JWKS_URL`: minimum time between two fetches. |
| `REMOTE_ALLOWED_HOSTS` | | Hosts a token URL may point to: `host`, `host:port` or `*.suffix`, comma-separated. Empty turns remote sources off. |
| `REMOTE_ALLOW_HTTP` | `false` | Also allow plain `http://` URLs (an in-cluster MinIO, for example). |
| `REMOTE_TIMEOUT_MS` | `15000` | Timeout for opening a remote file and for each stalled read. |
| `REMOTE_CA_FILE` | `/etc/ssl/certs/ca-certificates.crt` | CA bundle for https sources. Set it for a private CA. |
| `REMOTE_STORE_DIR` | `<tmp>/wavy-remote-store` | Folder for the blocks of remote files ("Remote block store" above). Use a volume shared by all pods. |
| `REMOTE_STORE_MAX_GB` | `10` | The folder is kept under this size; least recently used files go first. |
| `REMOTE_STORE_BLOCK_MB` | `4` | Block size. Don't change it on a folder that already holds blocks. |
| `REMOTE_STORE_READ_AHEAD` | `4` | Blocks warmed after the one being read, at most. |
| `REMOTE_STORE_FILL` | `4` | Background requests fetching the rest of an open file. `0` turns the fill off. |
| `REMOTE_CACHE_URL` | | Slice cache for remote files, e.g. `http://wavy-cache:8080` ("S3 slice cache" below). Empty reads the origin directly. |
| `REMOTE_CACHE_TIMEOUT_MS` | `5000` | How long to wait for the cache before reading the origin instead. |
| `MEDIA_PATH_PREFIXES` | | Other spellings of the share root, stripped from the front of paths. |
| `FFMPEG_PATH`, `FFPROBE_PATH` | `ffmpeg`, `ffprobe` | Binaries. |
| `LOG_LEVEL` | | `silent` turns logs off. |

### Docker

```bash
docker build -t wavy-server .
docker run -p 8080:8080 -v /path/to/media:/media:ro --read-only --tmpfs /tmp wavy-server
```

The image is distroless (`gcr.io/distroless/base-nossl-debian13`: glibc only, no shell
or package manager) with the Bun binary, a static FFmpeg 8.0 build
(`mwader/static-ffmpeg`) and a static `tini`. It runs as uid 1000 under `tini` and works
with a read-only root filesystem as long as `/tmp` is writable. Base images are pinned
by digest and kept current by Dependabot; CI fails the build on any HIGH or CRITICAL
finding from Trivy. With no shell in the image, debug with `docker exec <c> bun -e '…'`
or an ephemeral debug container (`kubectl debug`).

Prebuilt images (linux/amd64 and linux/arm64) are published to GHCR by
`.github/workflows/release.yml`:

```bash
docker pull ghcr.io/kobalt42z/wavy-server:0.2.0   # a release (also :0.2, :latest)
docker pull ghcr.io/kobalt42z/wavy-server:dev     # tip of dev (also :main, :sha-<short>)
```

To cut a release, push a `v*` tag, for example `git tag v0.2.0 && git push origin v0.2.0`.

## Playback modes

| Mode | Meaning |
| --- | --- |
| `direct` | Chrome plays the original file as-is (HTTP Range). |
| `remux` | Codecs are fine, only the container changes (stream copy into HLS). |
| `transcode-audio` | Video is copied (or there is none); audio is converted to AAC. |
| `transcode` | Video is re-encoded to H.264 (max 1080p). |
| `unsupported` | Blocked, not on the allowed list, or FFmpeg can't read it. |

Video and audio are decided independently, by codec, never by extension alone.

## Sample files

```bash
bun run samples            # writes ./samples (kept out of git)
bun run samples -- --force --duration 30
```

Generates 41 short files covering the format inventory: H.264 (8-bit and 10-bit),
HEVC, ProRes, DNxHR, MPEG-1/2, Xvid, MJPEG, WMV, VP9, raw H.264/HEVC CCTV streams,
AC3, G.711, ADPCM, ALAC, WMA and the common audio formats, plus blocked, unknown and
corrupt files. `samples/manifest.json` lists each file with its expected mode.

FFmpeg can read but not write two inventory formats, so they need real files:
Dahua `.dav` and `.tak`.

## Scanning a folder

```bash
bun run scan -- /media --out inventory.csv
```

Probes every file under the folder (symlinks are skipped) and writes a CSV with
path, extension, size, container, video codec, resolution, fps, pixel format, audio
codec, channels, duration, mode, the per-stream action (`copy`, `encode`, `none`) and
the reason. A summary by mode goes to stderr:

```
42 files
  direct               12   28.6%     7.0 MB  mp3 2, mp4 2, aac 1, ...
  remux                 3    7.1%     6.9 MB  264 1, mov 1, ts 1
  transcode-audio       9   21.4%    12.4 MB  wav 2, avi 2, ...
  transcode            11   26.2%    45.4 MB  avi 2, mov 2, mp4 2, ...
  unsupported           7   16.7%    19.1 KB  g64x 1, prproj 1, ...
```

Running it on the real share gives the remux/transcode ratio needed to size the cluster.

## Playback rules

The decision table lives in [`config/playback-rules.json`](config/playback-rules.json).
Point `PLAYBACK_RULES` (or `scan --rules`) at another file to change it without a code
change.

| Field | Purpose |
| --- | --- |
| `allowedExtensions` | Only these extensions are probed at all. |
| `blockedExtensions` | Extension → message shown to the user (g64x, prproj, pkf, sys). |
| `inputOverrides` | Extra FFmpeg input options per extension, e.g. raw `.264` needs `-f h264 -framerate 25`. |
| `probeFallbackFormats` | Formats to force when auto-detection fails (`mpeg` for Hikvision-style files). |
| `direct` | Container + codec combinations Chrome plays natively. `formats` match ffprobe's `format_name`. |
| `copy` | Codecs that can be copied into HLS without re-encoding, with pixel format, height and channel limits. |
| `allowHevcPassthrough` | Treat HEVC like H.264. Only turn on if every PC has a hardware HEVC decoder. |
| `transcode.maxHeight` | Re-encoded video is scaled down to this height (never up). |
