// The Atlas extension's background process: one run at a time, the gallery
// data and pictures for the page, and the validation of every appmap version
// an agent publishes. It answers only PiCode's relay (the proxy secret).

import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import https from "node:https";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAppmap } from "./lib/appmap.mjs";
import { parseFilter } from "./lib/registry.mjs";
import { gallery, run } from "./lib/runner.mjs";
import { targetFor } from "./lib/targets.mjs";
import { killAll } from "./lib/world.mjs";

const env = process.env;
const dataDir = env.PICODE_EXT_DATA || join(process.cwd(), "data");
const secret = env.PICODE_EXT_PROXY_SECRET || "";
// Fail closed: without PiCode's relay secret nothing here answers.
if (!secret) throw new Error("no PICODE_EXT_PROXY_SECRET: start the extension through PiCode");
const secretBuf = Buffer.from(secret);
const fromRelay = (h) => typeof h === "string" && h.length === secret.length && timingSafeEqual(Buffer.from(h), secretBuf);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { killAll(); process.exit(0); });
process.on("exit", killAll);
const log = (m) => console.error("[atlas]", m);
const base = env.PICODE_URL ? new URL(env.PICODE_URL) : null;
if (base && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) throw new Error("the Host API must be on loopback");

function host(method, path) {
  return new Promise((resolve, reject) => {
    if (!base) return reject(new Error("no PICODE_URL: start the extension through PiCode"));
    const target = new URL(path, base);
    const client = target.protocol === "https:" ? https : http;
    // PiCode's own certificate on loopback; nothing else is fetched here.
    const req = client.request(target, { method, rejectUnauthorized: false, headers: { "X-PiCode-Extension-Token": env.PICODE_EXT_TOKEN || "" } }, (res) => {
      const chunks = [];
      res.on("data", (b) => chunks.push(b));
      res.on("error", reject);
      res.on("end", () => {
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { parsed = { error: "unreadable answer" }; }
        if (res.statusCode >= 400) return reject(new Error(parsed.error || `Host API ${res.statusCode}`));
        resolve(parsed);
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error("Host API timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function workspace(id) {
  const r = await host("GET", "/api/ext/v1/workspaces");
  const list = Array.isArray(r) ? r : r.workspaces || [];
  const ws = list.find((w) => w.id === id);
  if (!ws) throw new Error("workspace not found, or the extension is off in it");
  return ws;
}

async function settings() {
  try {
    const r = await host("GET", "/api/ext/v1/settings");
    return r.values || {};
  } catch {
    return {};
  }
}

async function picturesRoot() {
  const dir = String((await settings()).pictures_dir || "").trim();
  return dir || join(dataDir, "pictures");
}

// One run at a time; a workspace waits in the queue once.
const queue = [];
let current = null;
const last = {};
async function pump() {
  if (current || !queue.length) return;
  const job = queue.shift();
  current = job;
  last[job.ws.id] = { state: "running", at: new Date().toISOString() };
  try {
    const workers = job.workers || Number((await settings()).workers) || undefined;
    const result = await run({ projectDir: job.ws.path, project: job.ws.id, picturesRoot: await picturesRoot(), dataDir, filter: job.filter, workers, log });
    last[job.ws.id] = { state: "done", at: new Date().toISOString(), written: result.written.length, kept: result.kept, failed: result.failed.length, seconds: result.seconds };
  } catch (e) {
    last[job.ws.id] = { state: "failed", at: new Date().toISOString(), error: e.message.split("\n")[0] };
    log(`run failed: ${e.message}`);
  } finally {
    current = null;
    pump();
  }
}

const SHOT = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*\.(?:light|dark)\.(png|webp)$/;
const CHUNK = 576_000; // 750 KiB after base64 encoding
const SNAPSHOT_TTL = 60_000;
const snapshots = new Map();
let snapshotDir;
let snapshotBytes = 0;
process.on("exit", () => {
  for (const id of snapshots.keys()) dropSnapshot(id);
  if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
});

function dropSnapshot(id) {
  const snapshot = snapshots.get(id);
  if (!snapshot) return;
  clearTimeout(snapshot.timer);
  snapshotBytes -= snapshot.size;
  closeSync(snapshot.fd);
  snapshots.delete(id);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  try {
    if (!fromRelay(req.headers["x-picode-proxy-secret"])) return send(res, 403, { error: "only PiCode's relay reaches this process" });
    const url = new URL(req.url, "http://localhost");
    const q = url.searchParams;
    if (req.method === "POST" && url.pathname === "/__picode/artifact/validate") {
      const b = await readBody(req);
      // PiCode sends the stored kind (ext:atlas/appmap); the declared one is appmap.
      if (String(b.kind || "").replace(/^ext:atlas\//, "") !== "appmap") return send(res, 200, { ok: false, error: `unknown kind ${b.kind}` });
      if (!(b.files || []).some((f) => f.path === "appmap.json")) return send(res, 200, { ok: false, error: "the version holds no appmap.json" });
      if (typeof b.entryText !== "string") return send(res, 200, { ok: false, error: "appmap.json is larger than 1 MiB or not text" });
      let map;
      try { map = JSON.parse(b.entryText); } catch (e) { return send(res, 200, { ok: false, error: "appmap.json is not JSON: " + e.message }); }
      let err;
      try { err = validateAppmap(map); } catch (e) { err = "appmap.json does not follow the contract: " + e.message; }
      return send(res, 200, err ? { ok: false, error: err } : { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/status") {
      return send(res, 200, { busy: current ? current.ws.id : null, queue: queue.map((j) => j.ws.id), last });
    }
    if (req.method === "POST" && url.pathname === "/run") {
      const b = await readBody(req);
      const ws = await workspace(String(b.workspace || ""));
      if (!existsSync(join(ws.path, "atlas.json"))) return send(res, 409, { error: "this workspace's folder has no atlas.json" });
      if (current?.ws.id === ws.id || queue.some((j) => j.ws.id === ws.id)) return send(res, 200, { queued: true, already: true });
      queue.push({ ws, filter: parseFilter(b.filter || {}), workers: Number(b.workers) || undefined });
      last[ws.id] = { state: "queued", at: new Date().toISOString() };
      pump();
      return send(res, 202, { queued: true });
    }
    const wsId = q.get("workspace") || "";
    if (req.method === "GET" && url.pathname === "/gallery") {
      const ws = await workspace(wsId);
      const g = gallery({ projectDir: ws.path, project: ws.id, picturesRoot: await picturesRoot() });
      return send(res, 200, { ...g, target: undefined, workspace: { id: ws.id, name: ws.name }, status: last[ws.id] || null, busy: current?.ws.id === ws.id });
    }
    if (req.method === "GET" && (url.pathname === "/thumb" || url.pathname === "/shot")) {
      const file = q.get("file") || "";
      const isThumb = url.pathname === "/thumb";
      if (!SHOT.test(file) || !file.endsWith(isThumb ? ".webp" : ".png")) {
        return send(res, 400, { error: "not a picture name" });
      }
      const ws = await workspace(wsId);
      const chunk = Number(q.get("chunk") || 0);
      if (!Number.isSafeInteger(chunk) || chunk < 0) return send(res, 400, { error: "invalid picture chunk" });
      let id = isThumb ? null : q.get("snapshot");
      let snapshot = snapshots.get(id);
      if (!isThumb && (chunk > 0 || id)) {
        if (!snapshot || snapshot.workspace !== wsId || snapshot.file !== file) {
          return send(res, 404, { error: "picture download expired, open it again" });
        }
      } else {
        const target = targetFor({ projectDir: ws.path, project: ws.id, picturesRoot: await picturesRoot() });
        const path = join(target, isThumb ? "thumbs" : "shots", file);
        if (isThumb) {
          let bytes;
          try { bytes = readFileSync(path); } catch (e) {
            if (e.code !== "ENOENT") throw e;
            return send(res, 404, { error: "no such picture yet" });
          }
          const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK));
          if (chunk >= chunks) return send(res, 400, { error: "invalid picture chunk" });
          return send(res, 200, { data: bytes.subarray(chunk * CHUNK, (chunk + 1) * CHUNK).toString("base64"), chunk, chunks });
        }
        if (snapshots.size >= 64) return send(res, 503, { error: "too many picture downloads, try again shortly" });
        snapshotDir ??= mkdtempSync(join(tmpdir(), "atlas-downloads-"));
        id = randomUUID();
        const copy = join(snapshotDir, id);
        let source;
        let fd;
        try {
          source = openSync(path, "r");
          const size = fstatSync(source).size;
          const storage = statfsSync(snapshotDir);
          const available = storage.bavail * storage.bsize;
          // Keep half of the space that would be free without these downloads.
          if (snapshotBytes + size > (available + snapshotBytes) / 2) {
            return send(res, 503, { error: "insufficient temporary space for this picture download" });
          }
          fd = openSync(copy, "wx+");
          // An open, unlinked copy releases its storage even if the relay is killed.
          rmSync(copy);
          const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
          for (let remaining = size; remaining > 0;) {
            const n = readSync(source, buffer, 0, Math.min(buffer.length, remaining), null);
            if (n === 0) throw new Error("picture changed while copying");
            writeFileSync(fd, buffer.subarray(0, n));
            remaining -= n;
          }
          const timer = setTimeout(() => dropSnapshot(id), SNAPSHOT_TTL).unref();
          snapshot = { workspace: wsId, file, fd, size, timer };
          snapshots.set(id, snapshot);
          snapshotBytes += size;
        } catch (e) {
          if (fd !== undefined) closeSync(fd);
          rmSync(copy, { force: true });
          if (e.code !== "ENOENT") throw e;
          return send(res, 404, { error: "no such picture yet" });
        } finally {
          if (source !== undefined) closeSync(source);
        }
      }
      const chunks = Math.max(1, Math.ceil(snapshot.size / CHUNK));
      if (chunk >= chunks) return send(res, 400, { error: "invalid picture chunk" });
      const offset = chunk * CHUNK;
      const bytes = Buffer.alloc(Math.min(CHUNK, snapshot.size - offset));
      for (let received = 0; received < bytes.length;) {
        const n = readSync(snapshot.fd, bytes, received, bytes.length - received, offset + received);
        if (n === 0) throw new Error("picture snapshot is incomplete");
        received += n;
      }
      if (chunk === chunks - 1) dropSnapshot(id);
      else snapshot.timer.refresh();
      return send(res, 200, { data: bytes.toString("base64"), chunk, chunks, snapshot: chunks > 1 ? id : undefined });
    }
    return send(res, 404, { error: "unknown route" });
  } catch (e) {
    return send(res, 500, { error: e.message.split("\n")[0] });
  }
});

server.listen(Number(env.PICODE_EXT_PORT || 0), "127.0.0.1", () => log(`listening on ${server.address().port}`));
