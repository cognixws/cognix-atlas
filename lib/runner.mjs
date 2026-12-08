// runner — one atlas run of a project: set it up, start a fresh world for each
// surface state, photograph each theme, keep a picture only when its bytes
// changed, and write the manifest, the run log, the gallery data and the
// appmap.json an agent can publish.

import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { buildAppmap } from "./appmap.mjs";
import { adapter, readConfig, statesOf } from "./config.mjs";
import { clockShift, shootScene, warmUp } from "./engine.mjs";
import { filtered, jobs, loadSurfaces, parseFilter, shotName, surfaceErrors, THEMES } from "./registry.mjs";
import { ensureRuntime } from "./runtime.mjs";
import { locate } from "./targets.mjs";
import { boot, fillCommand, projectEnv } from "./world.mjs";

function hasPendingPublication(stage) {
  return existsSync(join(stage, "publication.json")) && existsSync(join(stage, "manifest.json"));
}

function restorePublication(target, stage) {
  if (!hasPendingPublication(stage)) return;
  const journal = join(stage, "publication.json");
  const entries = JSON.parse(readFileSync(journal, "utf8"));
  for (const { file, saved } of entries) {
    const [directory, ...parts] = file.split(sep);
    const picture = ["shots", "thumbs"].includes(directory) && parts.length > 0
      && parts.every((part) => part && part !== "." && part !== "..");
    const appmap = directory === "appmap" && parts.length === 1 && ["appmap.json", "thumbs.json"].includes(parts[0]);
    if ((!picture && !appmap) || typeof saved !== "boolean") {
      throw new Error("the interrupted publication journal is invalid");
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const { file, saved } = entries[i];
    const path = join(target, file);
    const backup = join(stage, `previous-${i}`);
    if (!saved) rmSync(path, { force: true });
    else if (existsSync(backup)) renameSync(backup, path);
  }
  rmSync(journal);
}

export function recoverCapture({ confirmCaptureStopped, ...options }) {
  if (!confirmCaptureStopped) throw new Error("verify that capture is stopped and pass --confirm-capture-stopped");
  const { target } = locate(options);
  const stage = join(target, ".capture-lock");
  restorePublication(target, stage);
  rmSync(stage, { recursive: true, force: true });
  return target;
}

function publishPictures(target, stage, changes, manifestPath, manifest) {
  const stagedManifest = join(stage, "manifest.json");
  writeFileSync(stagedManifest, JSON.stringify(manifest, null, 1) + "\n");
  const entries = changes.map(({ path }, i) => {
    let saved = true;
    try { linkSync(path, join(stage, `previous-${i}`)); } catch (e) {
      if (e.code !== "ENOENT") throw e;
      saved = false;
    }
    return { file: relative(target, path), saved };
  });
  const journal = join(stage, "publication.json");
  writeFileSync(journal + ".tmp", JSON.stringify(entries));
  renameSync(journal + ".tmp", journal);
  try {
    for (const { path, replacement } of changes) {
      if (replacement) renameSync(replacement, path);
      else rmSync(path, { force: true });
    }
    // A missing staged manifest marks a completed publication.
    renameSync(stagedManifest, manifestPath);
  } catch (e) {
    restorePublication(target, stage);
    throw e;
  }
}

function lastRun(target) {
  try {
    const lines = readFileSync(join(target, "runs.jsonl"), "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* a torn line */ } }
  } catch { /* no runs yet */ }
  return null;
}

function prunePictures({ shotsDir, thumbsDir, shots, keep, selected }) {
  const paths = [];
  function scan(directory, extension, nested = false) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!selected) scan(path, extension, true);
        continue;
      }
      if (!/\.(png|webp)$/i.test(entry.name)) continue;
      if (nested || !entry.name.endsWith(extension)) {
        if (!selected) paths.push(path);
        continue;
      }
      const file = entry.name.slice(0, -extension.length) + ".png";
      if ((!selected || selected(file)) && (!Object.hasOwn(shots, file) || !keep.has(file))) paths.push(path);
    }
  }
  scan(shotsDir, ".png");
  scan(thumbsDir, ".webp");
  for (const file of Object.keys(shots)) {
    if ((!selected || selected(file)) && !keep.has(file)) delete shots[file];
  }
  return paths;
}

const worldTmp = () => (existsSync("/var/tmp") ? "/var/tmp" : tmpdir());

async function thumbnail(page, png) {
  const url = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = Math.round((img.height * 640) / img.width);
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/webp", 0.82);
  }, png.toString("base64"));
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

// run answers {target, written, kept, failed, broken, owed, seconds} or throws
// with a message a person can act on.
export async function run({ projectDir, project, picturesRoot, dataDir, filter = parseFilter(), workers, prepareGuard, log = () => {} }) {
  const targetOptions = { projectDir, project, picturesRoot, trackCheckout: true };
  const location = locate(targetOptions);
  const { config, error } = readConfig(projectDir);
  if (error) throw new Error(error);
  const lock = join(location.target, ".capture-lock");
  mkdirSync(location.target, { recursive: true });
  try {
    mkdirSync(lock);
  } catch (e) {
    if (e.code === "EEXIST") throw new Error("this atlas target is already being captured");
    throw e;
  }
  const unlock = () => {
    if (!hasPendingPublication(lock)) rmSync(lock, { recursive: true, force: true });
  };
  process.once("exit", unlock);
  try {
    return await capture({ projectDir, dataDir, filter, workers, prepareGuard, log, config, stage: lock, targetOptions }, location);
  } finally {
    process.off("exit", unlock);
    unlock();
  }
}

async function capture({ projectDir, dataDir, filter, workers, prepareGuard, log, config, stage, targetOptions }, { branch, rev, key, label, target, checkoutStamp }) {
  const t0 = Date.now();
  const a = adapter(config, projectDir);
  const states = statesOf(config);
  const surfaces = loadSurfaces(config, projectDir);
  const errs = surfaceErrors(surfaces, states);
  if (errs.length) throw new Error("surfaces: " + errs.slice(0, 5).join("; ") + (errs.length > 5 ? `; and ${errs.length - 5} more` : ""));
  const themes = [...new Set(config.themes || THEMES)];
  const { run: todo, broken, owed } = jobs(surfaces, states, themes, a.defaultWait, filter);
  const shotsDir = join(target, "shots");
  const thumbsDir = join(target, "thumbs");
  mkdirSync(shotsDir, { recursive: true });
  mkdirSync(thumbsDir, { recursive: true });
  const manifestPath = join(target, "manifest.json");
  const partial = filtered(filter);
  let manifest = { v: 1, shots: {} };
  try {
    if (existsSync(manifestPath)) {
      const previous = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!previous?.shots || typeof previous.shots !== "object" || Array.isArray(previous.shots)) throw new Error("invalid shots");
      manifest = previous;
    } else if (partial && (readdirSync(shotsDir).some((file) => file.endsWith(".png"))
      || readdirSync(thumbsDir).some((file) => file.endsWith(".webp")))) {
      throw new Error("missing manifest for existing pictures");
    }
  } catch {
    if (partial) throw new Error("manifest.json is missing or unreadable; run a full capture to rebuild it");
    log("manifest.json was unreadable; starting it again");
  }
  const runAt = new Date().toISOString();
  const written = [];
  const kept = [];
  const failed = [];
  const pending = [];
  let version = "";
  const tmp = mkdtempSync(join(worldTmp(), "atlas-"));
  const removeWorld = () => rmSync(tmp, { recursive: true, force: true });
  process.once("exit", removeWorld);
  try {
    if (todo.length) {
      for (const cmd of config.setup || []) {
        log(`setup: ${cmd}`);
        execSync(fillCommand(cmd, { tmp, project: projectDir, port: 0, world: "" }), { cwd: projectDir, stdio: ["ignore", "ignore", "pipe"], shell: "/bin/sh", maxBuffer: 64 << 20, timeout: 30 * 60_000, env: projectEnv() });
      }
      const guard = prepareGuard && await prepareGuard({ projectDir, tmp });
      if (prepareGuard && typeof guard !== "function") throw new Error("prepareGuard must return a capture check function");
      const { chromium, version: v } = await ensureRuntime(dataDir, log);
      version = v;
      const browser = await chromium.launch();
      version = `Chromium ${browser.version()}`;
      const queue = todo.slice();
      const n = Math.max(1, Math.min(workers || Math.min(4, Math.max(1, Math.floor(availableParallelism() / 3))), queue.length));
      log(`${todo.reduce((s, j) => s + j.themes.length, 0)} pictures of ${new Set(todo.map((j) => j.surface.id)).size} surfaces, ${n} at a time, into ${target}`);
      const worker = async (thumbPage) => {
        try {
          for (let job = queue.shift(); job; job = queue.shift()) {
            const { surface, state, world, themes: th, scene } = job;
            let w;
            try {
              w = await boot(config.worlds[world], world, { projectDir, tmp, log });
              const shift = a.clock.apiPrefix ? clockShift(w.seededAt, a.clock.seededAt) : null;
              await warmUp(browser, w.base, a, scene, shift);
              for (const theme of th) {
                const file = shotName(surface.id, state, theme);
                try {
                  const png = await shootScene(browser, w.base, a, scene, theme, shift, {
                    hash: !surface.steps && surface.route?.startsWith("#") ? surface.route : undefined,
                    guard,
                  });
                  const sha256 = createHash("sha256").update(png).digest("hex");
                  const out = join(shotsDir, file);
                  const thumb = file.replace(/\.png$/, ".webp");
                  const unchanged = manifest.shots[file]?.sha256 === sha256 && existsSync(out) && readFileSync(out).equals(png);
                  if (unchanged && existsSync(join(thumbsDir, thumb))) {
                    kept.push(file);
                    continue;
                  }
                  writeFileSync(join(stage, thumb), await thumbnail(thumbPage, png));
                  if (!unchanged) writeFileSync(join(stage, file), png);
                  pending.push({
                    file, thumb, unchanged, size: png.length,
                    metadata: { surface: surface.id, state, theme, sha256, rev, branch, viewport: `${a.viewport.width}x${a.viewport.height}@${a.scale}`, changedAt: runAt },
                  });
                } catch (e) {
                  failed.push({ surface: surface.id, state, theme, error: e.message.split("\n")[0] });
                  log(`${file}: ${e.message.split("\n")[0]}`);
                }
              }
            } catch (e) {
              for (const theme of th) failed.push({ surface: surface.id, state, theme, error: e.message.split("\n")[0] });
              log(`${surface.id} (${state}): ${e.message.split("\n")[0]}`);
            } finally {
              await w?.release().catch((e) => log(`world cleanup: ${e.message.split("\n")[0]}`));
            }
          }
        } finally {
          await thumbPage.close().catch(() => {});
        }
      };
      try {
        const pages = await Promise.all(Array.from({ length: n }, () => browser.newPage()));
        const results = await Promise.allSettled(pages.map(worker));
        const aborted = results.find((result) => result.status === "rejected");
        if (aborted) throw aborted.reason;
      } finally {
        await browser.close().catch((e) => log(`browser cleanup: ${e.message.split("\n")[0]}`));
      }
    }
  } finally {
    process.off("exit", removeWorld);
    removeWorld();
  }
  const checkout = locate(targetOptions);
  if (checkout.target !== target || checkout.rev !== rev || checkout.checkoutStamp !== checkoutStamp) {
    throw new Error("the checkout changed during capture; run Atlas again");
  }
  const changes = [];
  for (const { file, thumb, unchanged, metadata } of pending) {
    if (unchanged) kept.push(file);
    else {
      changes.push({ path: join(shotsDir, file), replacement: join(stage, file) });
      manifest.shots[file] = metadata;
      written.push(file);
    }
    changes.push({ path: join(thumbsDir, thumb), replacement: join(stage, thumb) });
  }
  const keep = new Set([...written, ...kept]);
  const surfacesById = new Map(surfaces.map((surface) => [surface.id, surface]));
  // Refresh selector metadata even when the pixels and their provenance are unchanged.
  for (const shot of Object.values(manifest.shots)) {
    const surface = surfacesById.get(shot?.surface);
    if (surface) {
      shot.area = surface.area;
      shot.kind = surface.kind;
    }
  }
  const matches = (field, value) => !filter[field].length || filter[field].includes(value);
  const selected = partial ? (file) => {
    const [id, state, theme, ext, extra] = file.split(".");
    if (!id || !state || !theme || ext !== "png" || extra !== undefined) return false;
    const surface = surfacesById.get(id) ?? manifest.shots[file];
    return matches("id", id) && matches("state", state) && matches("theme", theme)
      && matches("area", surface?.area) && matches("kind", surface?.kind);
  } : null;
  const stale = prunePictures({ shotsDir, thumbsDir, shots: manifest.shots, keep, selected });
  for (const path of stale) changes.push({ path });
  manifest.v = 1;
  manifest.project = key;
  manifest.updated = runAt;
  if (version) manifest.browser = version;
  manifest.shots = Object.fromEntries(Object.entries(manifest.shots).sort());
  const seconds = Math.round((Date.now() - t0) / 1000);
  const line = { at: runAt, rev, branch, filter: partial ? filter : null, pictures: written.length + kept.length, written, kept: kept.length, failed, broken, owed: owed.length, seconds };
  // The map an agent publishes as ext:atlas/appmap holds every thumbnail in
  // one file (an artifact version holds at most 255 files).
  const appDir = join(target, "appmap");
  mkdirSync(appDir, { recursive: true });
  const app = { name: config.name || label, platform: config.platform || "web", base: a.path };
  const map = buildAppmap({ app, surfaces, states, shots: manifest.shots, run: { at: runAt, rev, branch, browser: manifest.browser || "" } });
  const thumbs = {};
  const stagedThumbs = new Set(pending.map(({ thumb }) => thumb));
  for (const file of Object.keys(manifest.shots)) {
    const thumb = file.replace(/\.png$/, ".webp");
    const path = join(stagedThumbs.has(thumb) ? stage : thumbsDir, thumb);
    if (existsSync(path)) thumbs[thumb] = readFileSync(path).toString("base64");
  }
  for (const [file, contents] of [["appmap.json", JSON.stringify(map, null, 1)], ["thumbs.json", JSON.stringify(thumbs)]]) {
    const replacement = join(stage, file);
    writeFileSync(replacement, contents + "\n");
    changes.push({ path: join(appDir, file), replacement });
  }
  // Keep live files untouched until the manifest can be staged. Once the
  // synchronous publish begins, it either replaces the manifest or rolls back.
  publishPictures(target, stage, changes, manifestPath, manifest);
  for (const { file, unchanged, size } of pending) {
    if (!unchanged) log(`${file} (${(size / 1024).toFixed(0)} KB)`);
  }
  appendFileSync(join(target, "runs.jsonl"), JSON.stringify(line) + "\n");
  return { target, written, kept: kept.length, failed, broken, owed, seconds };
}

// gallery answers what the page draws for a project's current target.
export function gallery({ projectDir, project, picturesRoot }) {
  const { config, error } = readConfig(projectDir);
  if (error) return { error };
  const { branch, target } = locate({ projectDir, project, picturesRoot });
  let manifest = { shots: {} };
  try { if (existsSync(join(target, "manifest.json"))) manifest = JSON.parse(readFileSync(join(target, "manifest.json"), "utf8")); } catch { /* shown as empty until the next run */ }
  const last = lastRun(target);
  let surfaces = [];
  let surfacesError = "";
  try {
    surfaces = loadSurfaces(config, projectDir).map(({ id, title, area, kind, route, states, broken, owed }) => ({ id, title, area: area || "app", kind: kind || "route", route: route || "", states, broken: broken || {}, owed: owed || "" }));
  } catch (e) {
    surfacesError = e.message;
  }
  return { project: config.name || basename(projectDir), branch, target, surfaces, surfacesError, shots: manifest.shots, browser: manifest.browser || "", run: last };
}
