import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function git(dir, ...args) {
  try { return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim(); } catch { return ""; }
}

function legacyProjectKey(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "") || "project";
}

function keyed(label, identity) {
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return label.slice(0, 80) + "~" + digest;
}

export function targetFor(options) {
  return locate(options).target;
}

export function locate({ projectDir, project, picturesRoot }) {
  const identity = project || realpathSync(projectDir);
  const key = keyed(legacyProjectKey(project || basename(identity)), [project ? "explicit" : "directory", identity]);
  const rev = git(projectDir, "rev-parse", "HEAD");
  const branch = git(projectDir, "symbolic-ref", "--quiet", "HEAD").replace(/^refs\/heads\//, "") || (rev ? "HEAD" : "");
  const base = join(picturesRoot, ".atlas-v2", key);
  const oldBase = join(picturesRoot, legacyProjectKey(project || basename(projectDir)));
  if (branch === "main") return { key, branch, rev, target: join(base, "main"), legacy: join(oldBase, "main") };
  if (!branch || branch === "HEAD") {
    return {
      key, branch, rev,
      target: join(base, "detached", rev || "unknown"),
      legacy: join(oldBase, "branches", "detached-" + (rev.slice(0, 9) || "unknown")),
    };
  }
  const slug = branch.replace(/[^a-zA-Z0-9._-]+/g, "-");
  return {
    key, branch, rev,
    target: join(base, "branches", keyed(slug, branch)),
    legacy: branch === "master" ? join(oldBase, "main") : join(oldBase, "branches", slug),
  };
}

// The legacy manifest lost the original project identity. Only an operator
// who verified ownership can migrate it. Reject mixed branch provenance.
export function migrateLegacy(options) {
  const { target, legacy, branch, rev } = locate(options);
  if (existsSync(target)) throw new Error("the new atlas folder already exists");
  const manifest = JSON.parse(readFileSync(join(legacy, "manifest.json"), "utf8"));
  const shots = Object.values(manifest.shots);
  if (shots.some((shot) => shot.branch !== branch || (branch === "HEAD" && shot.rev !== rev))) {
    throw new Error("the legacy manifest contains pictures from another checkout");
  }
  mkdirSync(dirname(target), { recursive: true });
  renameSync(legacy, target);
  return target;
}
