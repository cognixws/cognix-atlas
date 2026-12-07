import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAppmap, validateAppmap } from "../lib/appmap.mjs";
import { adapter, builtInRewrites, configErrors, DEFAULT_STATES, statesOf } from "../lib/config.mjs";
import { jobs, parseFilter, sceneFor, shotName, surfaceErrors } from "../lib/registry.mjs";
import { run } from "../lib/runner.mjs";
import { locate, migrateLegacy, targetFor } from "../lib/targets.mjs";
import { clockShift, fill, pick, shiftTimes } from "../lib/scene.mjs";
import { fillCommand } from "../lib/world.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const kepler = JSON.parse(readFileSync(join(root, "examples", "kepler", "atlas.json"), "utf8"));

test("the manifest declares the doors the extension uses", () => {
  const m = JSON.parse(readFileSync(join(root, "picode-extension.json"), "utf8"));
  assert.equal(m.id, "atlas");
  assert.deepEqual(m.contributes.artifactKinds.map((k) => `${k.kind}:${k.entry}:${k.page}`), ["appmap:appmap.json:atlas"]);
  assert.equal(m.contributes.workspace.page, "atlas");
  assert.ok(m.ui.pages.some((p) => p.id === "atlas" && p.path === "ui/atlas.html"));
  assert.deepEqual(m.activation.files, ["atlas.json"]);
  assert.equal(m.settings.find((s) => s.key === "pictures_dir").default, "");
});

test("the Kepler example is a valid atlas.json", () => {
  assert.deepEqual(configErrors(kepler), []);
  assert.deepEqual(surfaceErrors(kepler.surfaces, statesOf(kepler)), []);
});

test("configErrors names what a hand edit gets wrong", () => {
  const errs = configErrors({ v: 2, surfaces: 3, worlds: { "Bad Name": { command: "serve" } }, states: { x: { world: "nowhere" } }, capture: { path: "app", viewport: { width: 0 }, clock: { at: "soon" }, rewrites: [["a"]] }, themes: ["sepia"] }).join("\n");
  for (const want of ["v must be 1", "surfaces is a file", "world Bad Name: the name", "command starts the app on {port}", "state x: world nowhere", "capture.path starts", "capture.viewport", "capture.clock.at", "capture.rewrites", "themes is a list"]) assert.ok(errs.includes(want), `missing ${want}\n${errs}`);
});

test("the adapter fills defaults and keeps the built-in rewrites", () => {
  const a = adapter({ v: 1, surfaces: [], worlds: { w: { command: "x {port}" } } }, root);
  assert.equal(a.path, "/");
  assert.deepEqual(a.viewport, { width: 1440, height: 900 });
  assert.equal(a.clock.apiPrefix, null);
  assert.ok(a.rewrites.length >= 2);
  const rules = builtInRewrites("kepler-host", "vega").map(([s, f, t]) => [new RegExp(s, f), t]);
  const swap = (x) => rules.reduce((acc, [re, t]) => acc.replace(re, t), x);
  assert.equal(swap("http://127.0.0.1:52442/x"), "http://127.0.0.1:3000/x");
  assert.equal(swap("lan 192.168.1.40, chrome 141.0.7390.54, bind 0.0.0.0"), "lan 192.168.50.24, chrome 141.0.7390.54, bind 0.0.0.0");
  assert.equal(swap("kepler-host at /home/vega/app, vega@kepler-host"), "atlas-host at /home/atlas-user/app, atlas-user@atlas-host");
  // The user name is a word of the app's own text elsewhere, never rewritten.
  assert.equal(swap("a vega launch"), "a vega launch");
});

test("jobs expand states into worlds and themes; owed and broken are listed", () => {
  const states = statesOf({});
  const surfaces = [
    { id: "inbox", title: "Inbox", area: "inbox", route: "#/inbox", states: ["empty", "populated"] },
    { id: "prefs", title: "Prefs", area: "settings", route: "#/prefs", states: ["default"] },
    { id: "dlg", title: "A dialog", kind: "dialog", area: "app", states: ["default"], owed: "the scene comes later" },
    { id: "keys", title: "Keys", area: "app", route: "#/keys", states: ["empty"], broken: { empty: "no vault in this world" } },
  ];
  assert.deepEqual(surfaceErrors(surfaces, states), []);
  const all = jobs(surfaces, states, ["light", "dark"], { css: "body" });
  assert.deepEqual(all.run.map((j) => `${j.surface.id}.${j.state}@${j.world}`), ["inbox.empty@empty", "inbox.populated@populated", "prefs.default@populated"]);
  assert.equal(all.owed.length, 1);
  assert.equal(all.broken[0].why, "no vault in this world");
  const some = jobs(surfaces, states, ["light", "dark"], { css: "body" }, parseFilter({ id: "inbox", theme: "dark" }));
  assert.deepEqual(some.run.map((j) => `${j.state}:${j.themes}`), ["empty:dark", "populated:dark"]);
  assert.deepEqual(sceneFor(surfaces[0], "empty", { css: "body" }), { id: "inbox--empty", title: "Inbox", wait: { css: "body" }, route: "#/inbox" });
  assert.equal(shotName("inbox", "empty", "dark"), "inbox.empty.dark.png");
});

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "atlas-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("branch and project identities have separate folders; confirmed migration preserves pictures", (t) => {
  const dir = temp(t);
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  const opts = { projectDir: dir, project: "My App!", picturesRoot: join(dir, "pictures"), confirmLegacyOwner: true };
  const main = targetFor(opts);
  const unborn = join(opts.picturesRoot, "my-app", "branches", "detached-unknown");
  mkdirSync(unborn, { recursive: true });
  writeFileSync(join(unborn, "manifest.json"), JSON.stringify({ shots: {} }));
  assert.throws(() => migrateLegacy({ ...opts, confirmLegacyOwner: undefined }), /verify ownership/);
  assert.ok(existsSync(unborn));
  assert.ok(!existsSync(main));
  const outside = join(dir, "outside");
  mkdirSync(outside);
  for (const [link, destination] of [["appmap", outside], ["shots", join(outside, "missing")]]) {
    const path = join(unborn, link);
    symlinkSync(destination, path, "junction");
    assert.throws(() => migrateLegacy(opts), /regular files and directories/);
    assert.ok(existsSync(unborn));
    assert.ok(!existsSync(main));
    unlinkSync(path);
  }
  mkdirSync(join(unborn, "appmap"));
  const outsideMap = join(outside, "appmap.json");
  const migratedMap = join(unborn, "appmap", "appmap.json");
  writeFileSync(outsideMap, "original");
  linkSync(outsideMap, migratedMap);
  assert.throws(() => migrateLegacy(opts), /without links/);
  assert.equal(readFileSync(outsideMap, "utf8"), "original");
  assert.ok(!existsSync(main));
  rmSync(migratedMap);
  assert.equal(migrateLegacy(opts), main);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "seed");
  assert.equal(main, targetFor(opts));
  assert.notEqual(main, targetFor({ ...opts, project: "my-app" }));
  const otherCheckout = join(dir, "checkout");
  git("clone", "--quiet", dir, otherCheckout);
  assert.notEqual(main, targetFor({ ...opts, projectDir: otherCheckout }));
  git("switch", "-c", "main\u00a0");
  assert.notEqual(main, targetFor(opts));
  const originalCheckout = locate({ ...opts, trackCheckout: true });
  git("switch", "-c", "switch-check");
  git("switch", "main\u00a0");
  const returnedCheckout = locate({ ...opts, trackCheckout: true });
  assert.equal(originalCheckout.target, returnedCheckout.target);
  assert.equal(originalCheckout.rev, returnedCheckout.rev);
  assert.notEqual(originalCheckout.checkoutStamp, returnedCheckout.checkoutStamp);
  git("switch", "-c", "master");
  assert.notEqual(main, targetFor(opts));
  git("switch", "-c", "a-b");
  const flat = targetFor(opts);
  git("switch", "-c", "a/b");
  const nested = targetFor(opts);
  assert.notEqual(flat, nested);
  const legacy = join(opts.picturesRoot, "my-app", "branches", "a-b");
  mkdirSync(legacy, { recursive: true });
  const manifest = join(legacy, "manifest.json");
  const file = "page.empty.light.png";
  const bytes = "legacy bytes";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(manifest, JSON.stringify({ shots: { [file]: { branch: "a-b", sha256 } } }));
  assert.throws(() => migrateLegacy(opts), /another checkout/);
  writeFileSync(manifest, JSON.stringify({ shots: { [file]: { branch: "a/b", sha256 } } }));
  mkdirSync(join(legacy, "shots"));
  const nestedPictures = join(legacy, "shots", "archive");
  mkdirSync(nestedPictures);
  writeFileSync(join(nestedPictures, file), bytes);
  assert.throws(() => migrateLegacy(opts), /nested picture directories/);
  rmSync(nestedPictures, { recursive: true });
  const wrongType = join(legacy, "shots", "page.empty.light.webp");
  writeFileSync(wrongType, bytes);
  assert.throws(() => migrateLegacy(opts), /unexpected picture file type/);
  rmSync(wrongType);
  const orphan = join(legacy, "shots", "orphan.empty.light.png");
  writeFileSync(orphan, bytes);
  assert.throws(() => migrateLegacy(opts), /without checkout provenance/);
  assert.ok(existsSync(orphan));
  assert.ok(!existsSync(nested));
  rmSync(orphan);
  assert.throws(() => migrateLegacy(opts), /references missing PNGs/);
  const picture = join(legacy, "shots", file);
  writeFileSync(picture, "wrong bytes");
  assert.throws(() => migrateLegacy(opts), /does not match its recorded digest/);
  assert.ok(!existsSync(nested));
  writeFileSync(picture, bytes);
  mkdirSync(join(legacy, "thumbs"));
  mkdirSync(join(legacy, "appmap"));
  writeFileSync(join(legacy, "thumbs", "page.empty.light.webp"), "unverified thumbnail");
  writeFileSync(join(legacy, "appmap", "thumbs.json"), "{}");
  writeFileSync(join(legacy, "runs.jsonl"), JSON.stringify({branch: "a-b"}) + "\n");
  assert.equal(migrateLegacy(opts), nested);
  assert.equal(readFileSync(join(nested, "shots", file), "utf8"), bytes);
  assert.ok(!existsSync(join(nested, "thumbs")));
  assert.ok(!existsSync(join(nested, "appmap")));
  assert.ok(!existsSync(join(nested, "runs.jsonl")));
  assert.ok(existsSync(join(nested, "manifest.json")));
  assert.ok(!existsSync(legacy));
  assert.throws(() => migrateLegacy(opts), /already exists/);
  const linkedOpts = { ...opts, project: "linked-project" };
  const backing = join(dir, "backing");
  mkdirSync(join(backing, "branches", "a-b"), { recursive: true });
  symlinkSync(backing, join(opts.picturesRoot, "linked-project"), "junction");
  assert.throws(() => migrateLegacy(linkedOpts), /regular picture directories/);
  assert.ok(existsSync(join(backing, "branches", "a-b")));
  assert.ok(!existsSync(targetFor(linkedOpts)));
  git("checkout", "--detach");
  assert.notEqual(targetFor(opts), nested);
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = "";
    assert.throws(() => targetFor(opts), /Git could not identify this checkout/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
  assert.equal(fillCommand("serve {port} {tmp}/x {world}", { port: 9, tmp: "/t", world: "empty" }), "serve 9 '/t'/x 'empty'");
  assert.equal(fillCommand("cd {project}", { project: "/a b/$(x)'y" }), "cd '/a b/$(x)'\\''y'");
});

test("runs prune failed, broken and owed pictures, and disk orphans", async (t) => {
  const dir = temp(t);
  const dataDir = join(dir, "data");
  const projectDir = join(dir, "project");
  mkdirSync(projectDir);
  // A stub browser lets the runner reach a failing world without downloading Chromium.
  const runtime = join(dataDir, "runtime", "node_modules", "playwright-core");
  mkdirSync(runtime, { recursive: true });
  mkdirSync(join(dataDir, "browsers", "chromium_headless_shell-test"), { recursive: true });
  writeFileSync(join(runtime, "package.json"), "{}");
  writeFileSync(join(runtime, "index.js"), `exports.chromium = {launch: async () => ({
    version: () => "test", close: async () => {}, newPage: async () => ({close: async () => {}})
  })};`);
  const config = {
    v: 1,
    surfaces: [
      { id: "failed", title: "Failed", route: "#/fail", states: ["empty", "empty"] },
      { id: "broken", title: "Broken", route: "#/broken", states: ["empty"], broken: { empty: "broken" } },
      { id: "owed", title: "Owed", states: ["empty"], owed: "no scene" },
      { id: "other", title: "Other", area: "other", kind: "route", route: "#/other", states: ["empty"] },
    ],
    worlds: { empty: { command: "exit 1 # {port}" }, populated: { command: "exit 1 # {port}" } },
    themes: ["light", "light"],
  };
  writeFileSync(join(projectDir, "atlas.json"), JSON.stringify(config));
  const opts = { projectDir, picturesRoot: join(dir, "pictures"), dataDir, filter: parseFilter({ id: "failed,broken,owed" }) };
  const target = targetFor(opts);
  const shots = {};
  mkdirSync(join(target, "shots"), { recursive: true });
  mkdirSync(join(target, "thumbs"), { recursive: true });
  for (const id of ["failed", "broken", "owed", "other", "orphan"]) {
    const file = shotName(id, "empty", "light");
    if (id !== "orphan") shots[file] = { surface: id, state: "empty", theme: "light", branch: "HEAD" };
    writeFileSync(join(target, "shots", file), "");
    writeFileSync(join(target, "thumbs", file.replace(".png", ".webp")), "");
  }
  const manifest = join(target, "manifest.json");
  shots["broken.empty.dark.png"] = { surface: "broken", state: "empty", theme: "dark" };
  writeFileSync(join(target, "shots", "broken.empty.dark.png"), "");
  writeFileSync(join(target, "thumbs", "broken.empty.dark.webp"), "");
  writeFileSync(manifest, JSON.stringify({ shots }));
  const result = await run(opts);
  assert.deepEqual(result.failed.map((entry) => entry.surface), ["failed"]);
  assert.deepEqual(result.broken.map((entry) => entry.surface), ["broken"]);
  assert.deepEqual(result.owed.map((entry) => entry.surface), ["owed"]);
  const remaining = JSON.parse(readFileSync(manifest)).shots;
  assert.deepEqual(Object.keys(remaining), ["other.empty.light.png"]);
  assert.equal(remaining["other.empty.light.png"].area, "other");
  assert.equal(remaining["other.empty.light.png"].kind, "route");
  const remainingShots = ["orphan.empty.light.png", "other.empty.light.png"];
  const remainingThumbs = ["orphan.empty.light.webp", "other.empty.light.webp"];
  assert.deepEqual(readdirSync(join(target, "shots")).sort(), remainingShots);
  assert.deepEqual(readdirSync(join(target, "thumbs")).sort(), remainingThumbs);
  writeFileSync(manifest, "{");
  await assert.rejects(run(opts), /manifest.json is missing or unreadable/);
  rmSync(manifest);
  await assert.rejects(run(opts), /manifest.json is missing or unreadable/);
  assert.deepEqual(readdirSync(join(target, "shots")).sort(), remainingShots);
  assert.deepEqual(readdirSync(join(target, "thumbs")).sort(), remainingThumbs);
  writeFileSync(manifest, JSON.stringify({ shots: remaining }));
  config.surfaces = config.surfaces.filter(({ id }) => id === "broken");
  writeFileSync(join(projectDir, "atlas.json"), JSON.stringify(config));
  await run({ ...opts, filter: parseFilter({ area: "other" }) });
  assert.deepEqual(readdirSync(join(target, "shots")), ["orphan.empty.light.png"]);
  const nestedShots = join(target, "shots", "archive");
  const nestedThumbs = join(target, "thumbs", "archive");
  mkdirSync(nestedShots);
  mkdirSync(nestedThumbs);
  writeFileSync(join(nestedShots, "old.empty.light.PNG"), "");
  writeFileSync(join(nestedThumbs, "old.empty.light.webp"), "");
  writeFileSync(join(target, "thumbs", "old.empty.light.WebP"), "");
  await run({ ...opts, filter: parseFilter() });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(manifest)).shots), []);
  assert.deepEqual(readdirSync(join(target, "shots")), ["archive"]);
  assert.deepEqual(readdirSync(join(target, "thumbs")), ["archive"]);
  assert.deepEqual(readdirSync(nestedShots), []);
  assert.deepEqual(readdirSync(nestedThumbs), []);
});

test("relay serves concurrent downloads from separate snapshots after a rewrite", async (t) => {
  const dir = temp(t);
  const host = http.createServer((req, res) => {
    res.end(JSON.stringify(req.url.endsWith("workspaces")
      ? [{ id: "one", path: dir }, { id: "two", path: dir }]
      : {}));
  }).listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => host.close());
  const relaySecret = "test-relay";
  const proc = spawn(process.execPath, [join(root, "process.mjs")], {
    env: { ...process.env, PICODE_EXT_DATA: dir, PICODE_EXT_PORT: "0", PICODE_EXT_PROXY_SECRET: relaySecret, PICODE_URL: `http://127.0.0.1:${host.address().port}` },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
      await once(proc, "exit");
    }
  });
  const lines = createInterface({ input: proc.stderr });
  const [line] = await once(lines, "line");
  const port = line.match(/listening on (\d+)$/)[1];
  const shots = join(targetFor({ projectDir: dir, project: "one", picturesRoot: join(dir, "pictures") }), "shots");
  mkdirSync(shots, { recursive: true });
  const file = "page.empty.light.png";
  const path = join(shots, file);
  const original = Buffer.alloc(800_000, 1);
  const rewritten = Buffer.alloc(800_000, 2);
  const get = (chunk, snapshot = "", workspace = "one") => fetch(`http://127.0.0.1:${port}/shot?workspace=${workspace}&file=${file}&chunk=${chunk}&snapshot=${snapshot}`, { headers: { "X-PiCode-Proxy-Secret": relaySecret } });
  writeFileSync(path, original);
  const first = await (await get(0)).json();
  writeFileSync(path, rewritten);
  const second = await (await get(0)).json();
  assert.notEqual(first.snapshot, second.snapshot);
  assert.equal((await get(1, first.snapshot, "two")).status, 404);
  rmSync(path);
  for (const [start, expected] of [[first, original], [second, rewritten]]) {
    assert.equal(start.chunks, 2);
    const end = await (await get(1, start.snapshot)).json();
    assert.deepEqual(Buffer.from(start.data + end.data, "base64"), expected);
    assert.equal((await get(1, start.snapshot)).status, 404);
  }
  writeFileSync(path, "");
  truncateSync(path, 50 * 1024 * 1024);
  const large = await (await get(0)).json();
  assert.ok(large.chunks > 90);
  assert.equal((await get(large.chunks - 1, large.snapshot)).status, 200);
});

test("appmap: built from a run, every capture names its provenance", () => {
  const surfaces = [{ id: "inbox", title: "Inbox", area: "inbox", route: "#/inbox", states: ["empty", "populated"] }];
  const shots = {
    "inbox.empty.light.png": { surface: "inbox", state: "empty", theme: "light", sha256: "a", rev: "abc", branch: "main", viewport: "1600x1000@2" },
    "inbox.populated.light.png": { surface: "inbox", state: "populated", theme: "light", sha256: "b", rev: "abc", branch: "main", viewport: "1600x1000@2" },
  };
  const map = buildAppmap({ app: { name: "X", platform: "web", base: "/" }, surfaces, states: DEFAULT_STATES, shots, run: { at: "t", rev: "abc", branch: "main", browser: "b" } });
  assert.equal(validateAppmap(map), null);
  assert.deepEqual(map.screens[0].states.map((s) => `${s.id}:${s.world}:${s.captures.length}`), ["empty:empty:1", "full:populated:1"]);
  const bad = structuredClone(map);
  delete bad.screens[0].states[0].captures[0].commit;
  assert.match(validateAppmap(bad), /lacks commit/);
  bad.screens[0].states[0].captures[0].commit = "abc";
  bad.edges = [{ from: { screen: "inbox" }, to: { screen: "nowhere" }, kind: "declared" }];
  assert.match(validateAppmap(bad), /names a screen/);
  assert.match(validateAppmap({ v: 1, app: { name: "x" }, screens: [{ id: "a", states: [] }, { id: "a", states: [] }] }), /twice/);
  // Provenance is text, not merely truthy; malformed parts are refused, never thrown.
  const odd = structuredClone(map);
  odd.screens[0].states[0].captures[0].commit = true;
  assert.match(validateAppmap(odd), /lacks commit/);
  odd.screens[0].states[0].captures[0].commit = "abc";
  odd.screens[0].states[0].captures[0].file = "../x.png";
  assert.match(validateAppmap(odd), /picture name/);
  odd.screens[0].states[0].captures = 3;
  assert.match(validateAppmap(odd), /captures is a list/);
  assert.match(validateAppmap({ ...map, edges: [null] }), /edge is an object/);
  assert.match(validateAppmap({ ...map, edges: 0 }), /edges is a list/);
});

test("the scene helpers keep their rules", () => {
  assert.equal(pick([{ name: "a", id: 1 }, { name: "b", id: 2 }], "[name=b].id"), 2);
  assert.equal(fill("#/x/{id}", { id: "7" }), "#/x/7");
  assert.throws(() => fill("{nope}", {}), /unknown placeholder/);
  const s = clockShift(Date.parse("2026-10-27T10:00:00Z"), Date.parse("2026-10-07T14:00:30Z"));
  assert.equal(shiftTimes({ createdAt: "2026-10-27T09:59:00Z" }, s.deltaMs, s.dayDelta).createdAt, "2026-10-07T13:59:00.000Z");
});
