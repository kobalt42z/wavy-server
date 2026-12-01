/**
 * Pod-to-pod forwarding: any pod can answer for any session.
 *
 * A session (its FFmpeg process and segments) lives on the pod that created it. Sticky
 * cookies route most requests there, but only when the browser actually sends the cookie
 * on every request. When it doesn't (credentials off, a cross-site page with a
 * SameSite=Lax cookie, a proxy that hashes on the connection), the proxy picks a pod per
 * connection, and a request on a new connection lands on a pod without the session.
 *
 * With PEER_SECRET set, a session id names its pod: `<random>.<pod address>.<mac>`. A pod
 * that gets a request for a session it doesn't hold checks the MAC and forwards the
 * request to that address. The MAC (HMAC-SHA256 with the shared secret) means a client
 * can't make a pod call an address of its choosing.
 */
import type { MiddlewareHandler } from "hono";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "./log.ts";
import type { Metrics } from "./metrics.ts";

export interface PeerConfig {
  /** Shared by every pod of the deployment. */
  secret: string;
  /** host:port the other pods reach this one at (the pod IP and PORT). */
  self: string;
}

/** Marks a request one pod forwarded to another, so it is never forwarded twice. */
export const FORWARDED_HEADER = "x-wavy-forwarded";
const MAC_LENGTH = 22; // base64url chars, 132 bits

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

function mac(secret: string, data: string): string {
  return createHmac("sha256", secret).update(data).digest("base64url").slice(0, MAC_LENGTH);
}

/** A new session id; it names this pod when forwarding is on. */
export function newSessionId(peer: PeerConfig | undefined): string {
  const rand = randomBytes(18).toString("base64url");
  if (!peer) return rand;
  const addr = b64(peer.self);
  return `${rand}.${addr}.${mac(peer.secret, `${rand}.${addr}`)}`;
}

/** The pod address in a session id, or undefined when the id isn't one of ours. */
export function sessionHome(peer: PeerConfig, id: string): string | undefined {
  const parts = id.split(".");
  if (parts.length !== 3) return undefined;
  const [rand, addr, given] = parts as [string, string, string];
  const want = mac(peer.secret, `${rand}.${addr}`);
  if (given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) return undefined;
  const home = Buffer.from(addr, "base64url").toString("utf8");
  return /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):\d{1,5}$/i.test(home) ? home : undefined;
}

/** `host:port` for an IP (v4 or v6) and port. */
export function peerAddress(ip: string, port: number): string {
  return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

// Hop-by-hop headers never pass through a proxy.
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host"];

export interface ForwarderOptions {
  peer: PeerConfig | undefined;
  /** True when this pod holds the session. */
  hasSession: (id: string) => boolean;
  metrics: Metrics;
  /** How long to wait for the other pod's response headers (a playlist may wait for FFmpeg). */
  headersTimeoutMs: number;
  /** The reply when the owning pod can't be reached: the same 404 as a missing session. */
  gone: () => Response;
}

/**
 * Middleware for /api/sessions/:id/... : passes requests for sessions held here to the
 * routes, and forwards the rest to the pod named in the id.
 */
export function sessionForwarder(o: ForwarderOptions): MiddlewareHandler {
  return async (c, next) => {
    const peer = o.peer;
    if (!peer) return next();
    // /api/sessions/<id>[/...]
    const id = c.req.path.split("/")[3];
    if (!id || o.hasSession(id)) return next();
    const home = sessionHome(peer, id);
    // Unknown id, our own (ended) session, or already forwarded once: the routes answer 404.
    if (!home || home === peer.self || c.req.header(FORWARDED_HEADER)) return next();

    const src = new URL(c.req.url);
    const headers = new Headers(c.req.raw.headers);
    for (const h of HOP_BY_HOP) headers.delete(h);
    headers.set(FORWARDED_HEADER, "1");
    const method = c.req.method;
    const body = method === "GET" || method === "HEAD" ? undefined : await c.req.raw.arrayBuffer();

    // Give up if the other pod doesn't answer in time; once headers arrive, the body
    // streams for as long as the viewer keeps reading.
    const abort = new AbortController();
    const onClientAbort = () => abort.abort();
    c.req.raw.signal?.addEventListener("abort", onClientAbort, { once: true });
    const timer = setTimeout(() => abort.abort(), o.headersTimeoutMs);
    let res: Response;
    try {
      res = await fetch(`http://${home}${src.pathname}${src.search}`, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: abort.signal,
        // Pass the bytes through as they are.
        decompress: false,
      } as RequestInit);
    } catch (err) {
      o.metrics.sessionsForwarded.inc({ result: "unreachable" });
      log("warn", "forward_failed", { session: id.split(".")[0], to: home, error: String(err) });
      // The pod is gone (restarted or scaled down), and its sessions with it. A 404 makes
      // the player start a new session at the same position.
      return o.gone();
    } finally {
      clearTimeout(timer);
    }
    o.metrics.sessionsForwarded.inc({ result: "ok" });

    const out = new Headers(res.headers);
    for (const h of HOP_BY_HOP) out.delete(h);
    // This pod's CORS middleware sets them for the browser.
    for (const h of [...out.keys()]) if (h.startsWith("access-control-")) out.delete(h);
    out.delete("vary");
    return new Response(method === "HEAD" ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
  };
}
