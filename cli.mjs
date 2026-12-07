#!/usr/bin/env node
// The atlas without PiCode, for a project's own scripts and CI:
//
//   node cli.mjs run <project> [--out <folder>] [--data <folder>] [--workers n]
//                              [--id a,b] [--area x] [--kind tab] [--state empty] [--theme dark]
//   node cli.mjs validate <appmap.json>

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateAppmap } from "./lib/appmap.mjs";
import { parseFilter } from "./lib/registry.mjs";
import { migrateLegacy } from "./lib/targets.mjs";
import { recoverCapture, run } from "./lib/runner.mjs";
import { killAll } from "./lib/world.mjs";

process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
process.on("exit", killAll);

function flag(argv, name) {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(argv) {
  const [cmd, target] = argv;
  if (cmd === "validate" && target) {
    const err = validateAppmap(JSON.parse(readFileSync(target, "utf8")));
    console.log(err ? `invalid: ${err}` : "valid");
    return err ? 1 : 0;
  }
  if (!["run", "migrate", "recover"].includes(cmd) || !target) {
    console.error("usage: node cli.mjs run <project> [--out <folder>] [--data <folder>] [--workers n] [--id …] [--area …] [--kind …] [--state …] [--theme …] [--capture-guard <module>]\n       node cli.mjs migrate <project> [--out <folder>] [--data <folder>] [--project <id>] --confirm-legacy-owner\n       node cli.mjs recover <project> [--out <folder>] [--data <folder>] [--project <id>] --confirm-capture-stopped\n       node cli.mjs validate <appmap.json>");
    return 2;
  }
  const projectDir = resolve(target);
  const dataDir = resolve(flag(argv, "data") || join(homedir(), ".local", "share", "picode-atlas"));
  const picturesRoot = resolve(flag(argv, "out") || join(dataDir, "pictures"));
  const project = flag(argv, "project");
  if (cmd === "migrate") {
    const confirmLegacyOwner = argv.includes("--confirm-legacy-owner");
    console.log(migrateLegacy({ projectDir, project, picturesRoot, confirmLegacyOwner }));
    return 0;
  }
  if (cmd === "recover") {
    const confirmCaptureStopped = argv.includes("--confirm-capture-stopped");
    console.log(recoverCapture({ projectDir, project, picturesRoot, confirmCaptureStopped }));
    return 0;
  }
  const filter = parseFilter({ id: flag(argv, "id"), area: flag(argv, "area"), kind: flag(argv, "kind"), state: flag(argv, "state"), theme: flag(argv, "theme") });
  let prepareGuard;
  if (argv.includes("--capture-guard")) {
    const guardPath = flag(argv, "capture-guard");
    if (!guardPath || guardPath.startsWith("--")) throw new Error("--capture-guard needs a local module path");
    ({ prepareGuard } = await import(pathToFileURL(resolve(guardPath)).href));
    if (typeof prepareGuard !== "function") throw new Error("capture guard module must export prepareGuard");
  }
  const r = await run({ projectDir, project, picturesRoot, dataDir, filter, prepareGuard, workers: Number(flag(argv, "workers")) || undefined, log: (m) => console.log(`atlas: ${m}`) });
  console.log(`atlas: ${r.written.length} written, ${r.kept} unchanged, ${r.failed.length} failed, ${r.broken.length} broken and ${r.owed.length} owed in ${r.seconds} s`);
  console.log(`atlas: ${r.target}`);
  return r.failed.length ? 1 : 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`atlas: ${e.message}`); process.exit(1); });
