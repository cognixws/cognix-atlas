import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function git(dir, args, allowMissing = false) {
  try {
    const output = execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    return output.subarray(0, output.length - Number(output.at(-1) === 10));
  } catch (e) {
    if (allowMissing && e.status === 1) return Buffer.alloc(0);
    throw new Error("Git could not identify this checkout; check that Git is available and can read the repository");
  }
}

function projectLabel(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "") || "project";
}

function branchLabel(name) {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function keyed(label, identity) {
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return label.slice(0, 80) + "~" + digest;
}

function hasGitMetadata(projectDir) {
  let dir = realpathSync(projectDir);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function targetFor(options) {
  return locate(options).target;
}

export function locate({ projectDir, project, picturesRoot }) {
  const identity = project || realpathSync(projectDir);
  const label = projectLabel(project || basename(identity));
  const key = keyed(label, [project ? "explicit" : "directory", identity]);
  let repository = false;
  try {
    git(projectDir, ["rev-parse", "--git-dir"]);
    repository = true;
  } catch (e) {
    if (hasGitMetadata(projectDir)) throw e;
  }
  const ref = repository ? git(projectDir, ["symbolic-ref", "--quiet", "HEAD"], true) : Buffer.alloc(0);
  const refName = ref.toString();
  const rev = repository ? git(projectDir, ["rev-parse", "--verify", "--quiet", refName || "HEAD"], true).toString() : "";
  if (repository && !ref.length && git(projectDir, ["symbolic-ref", "--quiet", "HEAD"], true).length) {
    throw new Error("the checkout changed while Git was identifying it");
  }
  if (repository && !ref.length && !rev) throw new Error("Git could not identify this checkout");
  const branch = ref.length ? refName.replace(/^refs\/heads\//, "") : (rev ? "HEAD" : "");
  const base = join(picturesRoot, ".atlas-v2", key);
  let target;
  if (branch === "main") target = join(base, "main");
  else if (!ref.length) target = join(base, "detached", rev || "unknown");
  else target = join(base, "branches", keyed(branchLabel(branch), ref.toString("hex")));
  return { branch, rev, refName, key, label, target };
}

// The legacy manifest lost the original project identity. Only an operator
// who verified ownership can migrate it. Reject mixed branch provenance.
export function migrateLegacy(options) {
  const { projectDir, project, picturesRoot } = options;
  const { target, rev, refName } = locate(options);
  if (existsSync(target)) throw new Error("the new atlas folder already exists");
  // Reproduce the 0.1.1 lookup, including its behavior on an unborn branch.
  let oldBranch = "";
  if (rev) oldBranch = refName ? git(projectDir, ["rev-parse", "--abbrev-ref", refName]).toString().trim() : "HEAD";
  const base = join(picturesRoot, projectLabel(project || basename(projectDir)));
  let legacy;
  if (oldBranch === "main" || oldBranch === "master") legacy = join(base, "main");
  else if (!oldBranch || oldBranch === "HEAD") legacy = join(base, "branches", "detached-" + (rev.slice(0, 9) || "unknown"));
  else legacy = join(base, "branches", branchLabel(oldBranch));
  const manifest = JSON.parse(readFileSync(join(legacy, "manifest.json"), "utf8"));
  if (!manifest?.shots || typeof manifest.shots !== "object" || Array.isArray(manifest.shots)) {
    throw new Error("the legacy manifest has no picture index");
  }
  const shots = Object.values(manifest.shots);
  if (shots.some((shot) => shot?.branch !== oldBranch || (oldBranch === "HEAD" && shot.rev !== rev))) {
    throw new Error("the legacy manifest contains pictures from another checkout");
  }
  for (const [folder, suffix] of [["shots", ".png"], ["thumbs", ".webp"]]) {
    const directory = join(legacy, folder);
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      if (file.endsWith(suffix) && !Object.hasOwn(manifest.shots, file.slice(0, -suffix.length) + ".png")) {
        throw new Error("the legacy folder contains pictures without checkout provenance");
      }
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  renameSync(legacy, target);
  return target;
}
