/**
 * Pod-to-pod forwarding (src/peers.ts): two real servers stand in for two pods. A session
 * made on one must play through the other, as when the proxy routes a request without
 * the sticky cookie to the wrong pod.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { newSessionId, sessionHome } from "../src/peers.ts";
import { postJson, probeStreams, samplesDir, startServer, type TestServer } from "./helpers/server.ts";

const SECRET = "test-peer-secret-0123456789";

async function forwarded(s: TestServer, result: string): Promise<number> {
  const m = await s.metrics.sessionsForwarded.get();
  return m.values.find((v) => v.labels.result === result)?.value ?? 0;
}

describe("session ids", () => {
  const peer = { secret: SECRET, self: "10.1.2.3:8080" };

  test("name their pod, checked by the MAC", () => {
    const id = newSessionId(peer);
    expect(id).toMatch(/^[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
    expect(sessionHome(peer, id)).toBe("10.1.2.3:8080");
  });

  test("a forged or altered id names no pod", () => {
    const [rand, , m] = newSessionId(peer).split(".");
    const evil = Buffer.from("169.254.169.254:80").toString("base64url");
    expect(sessionHome(peer, `${rand}.${evil}.${m}`)).toBeUndefined();
    expect(sessionHome({ ...peer, secret: "another-secret-abcdefgh" }, newSessionId(peer))).toBeUndefined();
    expect(sessionHome(peer, "plainid")).toBeUndefined();
  });

  test("stay plain without PEER_SECRET", () => {
    expect(newSessionId(undefined)).toMatch(/^[A-Za-z0-9_-]{24}$/);
  });

  test("config needs the pod address with a secret", () => {
    expect(() => loadConfig({ PEER_SECRET: SECRET })).toThrow(/POD_IP/);
    expect(() => loadConfig({ PEER_SECRET: "short", POD_IP: "10.0.0.1" })).toThrow(/16/);
    expect(loadConfig({ PEER_SECRET: SECRET, POD_IP: "10.0.0.1", PORT: "8080" }).peer).toEqual({ secret: SECRET, self: "10.0.0.1:8080" });
    expect(loadConfig({ PEER_SECRET: SECRET, POD_IP: "fd00::1", PORT: "8080" }).peer?.self).toBe("[fd00::1]:8080");
    expect(loadConfig({}).peer).toBeUndefined();
  });
});

describe("two pods", () => {
  let a: TestServer;
  let b: TestServer;
  const portOf = (s: TestServer) => new URL(s.base).port;

  beforeAll(async () => {
    const media = await samplesDir();
    // Each pod must know its own address before it starts, so take two free ports first.
    const ports = [0, 1].map(() => {
      const s = Bun.serve({ port: 0, fetch: () => new Response() });
      const p = s.port;
      s.stop(true);
      return p;
    });
    a = await startServer(media, { port: ports[0], peer: { secret: SECRET, self: `127.0.0.1:${ports[0]}` }, corsOrigins: ["https://app.example.com"] });
    b = await startServer(media, { port: ports[1], peer: { secret: SECRET, self: `127.0.0.1:${ports[1]}` }, corsOrigins: ["https://app.example.com"] });
    expect(portOf(a)).toBe(String(ports[0]));
  }, 180_000);
  afterAll(async () => {
    await a?.close();
    await b?.close();
  });

  test("an HLS session made on A plays, seeks and stops through B", async () => {
    const res = await postJson(`${a.base}/api/sessions`, { path: "video/avi_h264_g711.avi" });
    expect(res.status).toBe(201);
    const s = (await res.json()) as { sessionId: string; url: string };
    expect(a.sessions.get(s.sessionId)).toBeDefined();
    expect(b.sessions.get(s.sessionId)).toBeUndefined();

    const pl = await fetch(b.base + s.url, { headers: { Origin: "https://app.example.com" } });
    expect(pl.status).toBe(200);
    expect(pl.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    // One set of CORS headers, from B.
    expect(pl.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(pl.headers.get("access-control-allow-credentials")).toBe("true");
    const text = await pl.text();
    expect(text).toContain("#EXTINF");

    // Segments through B too: ffprobe reads the playlist and the segments it names.
    const streams = await probeStreams(b.base + s.url);
    expect(streams.some((x) => x.codec_type === "video")).toBe(true);

    const seek = await postJson(`${b.base}/api/sessions/${s.sessionId}/seek`, { position: 1 });
    expect(seek.status).toBe(200);
    expect(((await seek.json()) as { url: string }).url).toContain("v=2");
    expect(a.sessions.get(s.sessionId)?.generation).toBe(2);

    const del = await fetch(`${b.base}/api/sessions/${s.sessionId}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(a.sessions.get(s.sessionId)).toBeUndefined();
    expect((await fetch(b.base + s.url)).status).toBe(404);
    expect(await forwarded(b, "ok")).toBeGreaterThan(0);
  }, 60_000);

  test("a direct session's byte ranges come through B", async () => {
    const res = await postJson(`${a.base}/api/sessions`, { path: "video/mp4_h264_aac.mp4" });
    const s = (await res.json()) as { sessionId: string; url: string; mode: string };
    expect(s.mode).toBe("direct");
    const viaA = await fetch(a.base + s.url, { headers: { Range: "bytes=0-99" } });
    const viaB = await fetch(b.base + s.url, { headers: { Range: "bytes=0-99" } });
    expect(viaB.status).toBe(206);
    expect(viaB.headers.get("content-range")).toBe(viaA.headers.get("content-range"));
    expect(Buffer.from(await viaB.arrayBuffer())).toEqual(Buffer.from(await viaA.arrayBuffer()));
  }, 30_000);

  test("a session whose pod is gone is a plain 404", async () => {
    const gone = { secret: SECRET, self: "127.0.0.1:1" }; // nothing listens on port 1
    const res = await fetch(`${b.base}/api/sessions/${newSessionId(gone)}/index.m3u8`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found", reason: "The session does not exist or has ended." });
  });

  test("an id with a bad MAC is not forwarded", async () => {
    const before = await forwarded(b, "unreachable");
    const res = await fetch(`${b.base}/api/sessions/${newSessionId({ secret: "wrong-secret-0123456789", self: `127.0.0.1:${portOf(a)}` })}`);
    expect(res.status).toBe(404);
    expect(await forwarded(b, "unreachable")).toBe(before);
  });
});
