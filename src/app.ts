import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { join } from "node:path";
import { authenticate, canUseSession, createAuth, grantLabel, type AppEnv } from "./auth.ts";
import type { Config } from "./config.ts";
import { serveFile } from "./files.ts";
import { PLAYLIST_NAME, SEGMENT_NAME, segmentContentType } from "./hls.ts";
import { ApiError, badRequest, notFound } from "./http/errors.ts";
import { log } from "./log.ts";
import { resolveMediaPath, stripRootPrefix, type MediaFile } from "./media-path.ts";
import { isRemoteUrl, openRemote, redactRemote, redactUrl, remoteInputArgs, serveRemote } from "./remote.ts";
import type { Metrics } from "./metrics.ts";
import { computePeaks } from "./peaks.ts";
import { sessionForwarder } from "./peers.ts";
import { PlaybackAnalyzer, unsupportedError } from "./playback.ts";
import type { PlaybackRules } from "./rules.ts";
import type { Session, SessionManager } from "./sessions.ts";

export interface AppDeps {
  config: Config;
  rules: PlaybackRules;
  metrics: Metrics;
  sessions: SessionManager;
}

const FILES_PREFIX = "/api/files/";
/** How long a waveform request waits for a free decode slot before a 503. */
const PEAKS_QUEUE_WAIT_MS = 15_000;
/** Path segment of a direct session's file. Can't clash with SEGMENT_NAME or the playlist. */
const SESSION_FILE_NAME = "file";
const SESSION_GONE = "The session does not exist or has ended.";

export function createApp({ config, rules, metrics, sessions }: AppDeps) {
  const analyzer = new PlaybackAnalyzer(
    rules,
    metrics,
    config.ffprobePath,
    1000,
    (url) => remoteInputArgs(config.remote, url),
    sessions.store,
  );
  const auth = createAuth(config.auth, config.mediaPathPrefixes);
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return c.json({ error: err.code, reason: err.reason }, err.status);
    }
    log("error", "request_failed", { method: c.req.method, path: c.req.path, error: String(err) });
    return c.json({ error: "internal", reason: "Something went wrong on the server." }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found", reason: "No such endpoint." }, 404));

  app.get("/healthz", (c) => c.json({ status: "ok", sessions: sessions.list().length }));
  app.get("/metrics", async (c) => {
    c.header("Content-Type", metrics.registry.contentType);
    return c.body(await metrics.registry.metrics());
  });

  app.use(
    "/api/*",
    cors({
      origin: config.corsOrigins.includes("*") ? "*" : config.corsOrigins,
      // With a list of origins, browsers may send cookies (the load balancer's
      // sticky-session cookie). Never with "*": any site could then use them.
      credentials: !config.corsOrigins.includes("*"),
      allowMethods: ["GET", "HEAD", "POST", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Range", "Authorization"],
      exposeHeaders: ["Content-Range", "Content-Length", "Accept-Ranges", "Retry-After"],
      maxAge: 600,
    }),
  );
  // A session lives on one pod. With PEER_SECRET, a pod that gets a request for a session
  // it doesn't hold forwards it to the session's pod (src/peers.ts), so viewers don't
  // depend on the load balancer's sticky cookie. Before authentication: that pod checks.
  app.use(
    "/api/sessions/*",
    sessionForwarder({
      peer: config.peer,
      hasSession: (id) => sessions.get(id) !== undefined,
      metrics,
      headersTimeoutMs: config.playlistWaitMs + 15_000,
      gone: () => Response.json({ error: "not_found", reason: SESSION_GONE }, { status: 404 }),
    }),
  );
  // Access tokens: see src/auth.ts. Only the endpoints that take a path check one;
  // session URLs are their own credential.
  app.use("/api/*", authenticate);
  app.use("/api/probe", auth.requireGrant);
  app.use("/api/peaks", auth.requireGrant);
  app.on("POST", "/api/sessions", auth.requireGrant);
  app.use(`${FILES_PREFIX}*`, auth.requireGrant);

  /**
   * Resolves a client path (a share path, or an http(s) URL from a URL grant) and
   * checks the viewer's token covers it.
   */
  const openFile = async (c: Context<AppEnv>, path: string | undefined): Promise<MediaFile> => {
    const user = c.get("user");
    // A share grant never opens a URL, so a URL is only fetched when the token names it.
    // Checked before anything is fetched.
    if (isRemoteUrl(path) && auth.enabled && !(user?.grant?.remote && sameUrl(path, user.grant.path))) {
      log("warn", "access_denied", { user: user?.id, grant: grantLabel(user?.grant), path: redactUrl(path) });
      throw new ApiError(403, "forbidden", "Your access token does not cover this file.");
    }
    const file = isRemoteUrl(path)
      ? await openRemote(path, config.remote)
      : await resolveMediaPath(config.mediaRoot, path === undefined ? path : stripRootPrefix(path, config.mediaPathPrefixes));
    if (!auth.allows(user, file)) {
      log("warn", "access_denied", { user: user?.id, grant: grantLabel(user?.grant), path: file.relPath });
      throw new ApiError(403, "forbidden", "Your access token does not cover this file.");
    }
    return file;
  };

  /** The path in the request, or the token's file (or URL) when the request has none. */
  const requestedPath = (c: Context<AppEnv>, given: unknown): string | undefined => {
    if (typeof given === "string") return given;
    const grant = c.get("user")?.grant;
    return grant && (grant.remote || !grant.path.endsWith("/")) ? grant.path : undefined;
  };

  const sessionFor = (c: Context<AppEnv>): Session => {
    const s = sessions.get(c.req.param("id") ?? "");
    // Someone else's session looks the same as a missing one.
    if (!s || !canUseSession(c.get("user"), s.ownerId)) throw notFound(SESSION_GONE);
    return s;
  };

  const playlistUrl = (s: Session) => `/api/sessions/${s.id}/${PLAYLIST_NAME}?v=${s.generation}`;
  // Direct files are served under the session too, so <video src> needs no token.
  const fileUrl = (s: Session) => `/api/sessions/${s.id}/${SESSION_FILE_NAME}`;
  const sessionUrl = (s: Session) => (s.mode === "direct" ? fileUrl(s) : playlistUrl(s));

  app.get("/api/probe", async (c) => {
    const file = await openFile(c, requestedPath(c, c.req.query("path")));
    const analysis = await analyzer.analyze(file);
    return c.json(analyzer.toResponse(file, analysis));
  });

  // Waveform for audio players: the loudest sample in each of `count` equal slices.
  const peaksCache = new Map<string, { duration: number; peaks: number[] }>();
  let peaksRunning = 0;
  app.get("/api/peaks", async (c) => {
    const count = queryInt(c.req.query("count"), "count", 100, 1, 1000);
    const audioTrack = queryInt(c.req.query("audioTrack"), "audioTrack", 0, 0, 1000);
    const file = await openFile(c, requestedPath(c, c.req.query("path")));
    const analysis = await analyzer.analyze(file);
    if (analysis.decision.mode === "unsupported" || !analysis.probe) throw unsupportedError(analysis.decision.reason);
    const probe = analysis.probe;
    if (!probe.audio[audioTrack]) {
      throw new ApiError(422, "no_audio", probe.audio.length ? `The file has no audio track ${audioTrack}.` : "The file has no audio.");
    }
    if ((probe.duration ?? 0) > config.peaksMaxDurationSec) {
      throw new ApiError(422, "too_long", `Waveforms are only made for files up to ${config.peaksMaxDurationSec} seconds long.`);
    }

    const key = `${file.remote ? file.relPath : file.absPath}\0${file.size}\0${file.mtimeMs}\0${file.etag ?? ""}\0${audioTrack}\0${count}`;
    let result = peaksCache.get(key);
    if (result) {
      peaksCache.delete(key);
      peaksCache.set(key, result);
    } else {
      // A page of voice messages asks for all its waveforms at once: wait for a free slot
      // for a while before answering busy.
      const deadline = Date.now() + PEAKS_QUEUE_WAIT_MS;
      while (peaksRunning >= config.peaksConcurrency) {
        if (Date.now() >= deadline || config.peaksConcurrency === 0) {
          throw new ApiError(503, "busy", "The server is busy making other waveforms. Try again shortly.", {
            "Retry-After": String(config.retryAfterSec),
          });
        }
        await Bun.sleep(50);
      }
      peaksRunning++;
      // Remote files are read through the byte store (src/byte-store.ts).
      const handle = file.remote ? sessions.store.open(file) : undefined;
      const input = handle?.url ?? file.absPath;
      try {
        result = await computePeaks({
          ffmpegPath: config.ffmpegPath,
          input,
          inputProtocolArgs: file.remote ? remoteInputArgs(config.remote, input) : undefined,
          probe,
          audioTrack,
          count,
          timeoutMs: config.peaksTimeoutMs,
        });
      } catch (err) {
        const reason = redactRemote(String(err), file);
        log("warn", "peaks_failed", { path: redactUrl(file.relPath), error: reason });
        throw new ApiError(502, "ffmpeg_failed", "FFmpeg could not read the audio of this file.");
      } finally {
        sessions.store.release(handle?.id);
        peaksRunning--;
      }
      peaksCache.set(key, result);
      if (peaksCache.size > 500) peaksCache.delete(peaksCache.keys().next().value!);
    }
    c.header("Cache-Control", "private, max-age=3600");
    return c.json({
      path: file.relPath,
      duration: probe.duration ?? result.duration,
      count,
      peaks: result.peaks,
    });
  });

  app.post("/api/sessions", async (c) => {
    const body = await readJson(c);
    const start = optionalNumber(body.start, "start", 0);
    const audioTrack = optionalNumber(body.audioTrack, "audioTrack", 0);
    if (audioTrack !== undefined && !Number.isInteger(audioTrack)) throw badRequest("audioTrack must be an integer.");
    const file = await openFile(c, requestedPath(c, body.path));

    const analysis = await analyzer.analyze(file);
    if (analysis.decision.mode === "unsupported" || !analysis.probe) {
      metrics.sessionsRejected.inc({ reason: "unsupported", extension: analyzer.label(analysis.extension) });
      throw unsupportedError(analysis.decision.reason);
    }
    const { decision, probe } = analyzer.decideForSession(analysis, audioTrack);
    if (decision.mode === "unsupported" || !probe) throw unsupportedError(decision.reason);

    const user = c.get("user");
    const session = await sessions.create({
      ownerId: user?.id ?? null,
      tokenId: user?.grant?.tokenId ?? null,
      relPath: file.relPath,
      absPath: file.absPath,
      remoteFile: file.remote ? file : undefined,
      extension: analyzer.label(analysis.extension),
      decision,
      probe,
      start: start ?? 0,
    });
    return c.json(
      {
        sessionId: session.id,
        mode: session.mode,
        url: sessionUrl(session),
        start: session.start,
        duration: probe.duration ?? null,
        reason: decision.reason,
      },
      201,
    );
  });

  app.get("/api/sessions/:id", (c) => {
    const s = sessionFor(c);
    return c.json({
      sessionId: s.id,
      mode: s.mode,
      url: sessionUrl(s),
      path: s.relPath,
      start: s.start,
      duration: s.probe.duration ?? null,
      encoder: s.encoder,
      error: s.error ?? null,
    });
  });

  app.get(`/api/sessions/:id/${PLAYLIST_NAME}`, async (c) => {
    const s = sessionFor(c);
    if (s.mode === "direct") throw notFound("Direct sessions have no playlist; use the file URL.");
    sessions.touch(s);
    const text = await sessions.waitForPlaylist(s);
    sessions.touch(s);
    return c.body(text, 200, {
      "Content-Type": "application/vnd.apple.mpegurl",
      "Cache-Control": "no-store",
    });
  });

  // The original file of a direct session, with Range support.
  app.on(["GET", "HEAD"], `/api/sessions/:id/${SESSION_FILE_NAME}`, async (c) => {
    const s = sessionFor(c);
    if (s.mode !== "direct") throw notFound("HLS sessions serve a playlist, not the file.");
    sessions.touch(s);
    if (s.remoteFile) return serveRemote(s.remoteFile, c.req.raw, config.remote);
    // Resolved again so a file that was moved or replaced is never served stale.
    return serveFile(await resolveMediaPath(config.mediaRoot, s.relPath), c.req.raw);
  });

  app.get("/api/sessions/:id/:segment", async (c) => {
    const s = sessionFor(c);
    const name = c.req.param("segment");
    if (!SEGMENT_NAME.test(name) || s.mode === "direct") throw notFound("No such segment.");
    sessions.touch(s);
    const f = Bun.file(join(s.dir, name));
    if (!(await f.exists())) throw notFound("The segment is not ready or no longer exists.");
    return new Response(f, {
      headers: { "Content-Type": segmentContentType(name), "Cache-Control": "private, max-age=3600" },
    });
  });

  app.post("/api/sessions/:id/seek", async (c) => {
    const s = sessionFor(c);
    const body = await readJson(c);
    const position = optionalNumber(body.position, "position", 0);
    if (position === undefined) throw badRequest("position (seconds) is required.");
    await sessions.seek(s, position);
    return c.json({ url: sessionUrl(s), start: s.mode === "direct" ? position : s.start });
  });

  const stop = async (c: Context<AppEnv>) => {
    const s = sessions.get(c.req.param("id") ?? "");
    if (s && canUseSession(c.get("user"), s.ownerId)) await sessions.stop(s, "deleted");
    // Idempotent: stopping an ended session is not an error.
    return c.body(null, 204);
  };
  app.delete("/api/sessions/:id", stop);
  // navigator.sendBeacon can only POST, so the player's unload handler uses this.
  app.post("/api/sessions/:id/stop", stop);

  const filesHandler = async (c: Context<AppEnv>) => {
    const raw = new URL(c.req.url).pathname.slice(FILES_PREFIX.length);
    let rel: string;
    try {
      rel = decodeURIComponent(raw);
    } catch {
      throw badRequest("The file path is not valid URL encoding.");
    }
    const file = await openFile(c, rel);
    const analysis = await analyzer.analyze(file);
    // Only files the browser can play as-is are served raw.
    if (analysis.decision.mode !== "direct") {
      throw new ApiError(
        409,
        "not_direct",
        analysis.decision.mode === "unsupported"
          ? analysis.decision.reason
          : `This file needs ${analysis.decision.mode}; start a session with POST /api/sessions.`,
      );
    }
    const user = c.get("user");
    if (user && c.req.method === "GET") {
      log("info", "file_served", { user: user.id, tokenId: user.grant?.tokenId, path: file.relPath, range: c.req.header("range") ?? null });
    }
    return serveFile(file, c.req.raw);
  };
  app.on(["GET", "HEAD"], `${FILES_PREFIX}*`, filesHandler);

  return app;
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).toString() === new URL(b.trim()).toString();
  } catch {
    return false;
  }
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw badRequest("The request body must be JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("The request body must be a JSON object.");
  return body as Record<string, unknown>;
}

function queryInt(raw: string | undefined, field: string, def: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${field} must be a whole number from ${min} to ${max}.`);
  return n;
}

function optionalNumber(v: unknown, field: string, min: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min) throw badRequest(`${field} must be a number >= ${min}.`);
  return v;
}
