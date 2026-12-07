import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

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

export function locate({ projectDir, project, picturesRoot, trackCheckout = false }) {
  const directory = realpathSync(projectDir);
  const label = projectLabel(project || basename(directory));
  const key = keyed(label, [project || null, directory]);
  let repository = false;
  try {
    git(projectDir, ["rev-parse", "--git-dir"]);
    repository = true;
  } catch (e) {
    if (hasGitMetadata(projectDir)) throw e;
  }
  let checkoutStamp = "";
  if (repository && trackCheckout) {
    const headPath = resolve(projectDir, git(projectDir, ["rev-parse", "--git-path", "HEAD"]).toString());
    const head = lstatSync(headPath, { bigint: true });
    // Git replaces HEAD on checkout, even when the checkout later returns to the same branch.
    checkoutStamp = [headPath, head.dev, head.ino, head.mtimeNs, head.ctimeNs].join(":");
  }
  const ref = repository ? git(projectDir, ["symbolic-ref", "--quiet", "HEAD"], true) : Buffer.alloc(0);
  const refName = ref.toString();
  let legacyBranch;
  let rev = "";
  if (repository && Buffer.from(refName).equals(ref)) {
    rev = git(projectDir, ["rev-parse", "--verify", "--quiet", refName || "HEAD"], true).toString();
  } else if (repository) {
    // execFile accepts strings as arguments. Match uncommon non-UTF-8 ref
    // names in Git's byte output without passing a decoded name back to Git.
    const refs = git(projectDir, ["for-each-ref", "--format=%(refname)%00%(refname:short)%00%(objectname)"]);
    const binaryName = ref.toString("latin1");
    for (const line of refs.toString("latin1").split("\n")) {
      const [name, short, oid] = line.split("\0");
      if (name !== binaryName) continue;
      rev = oid;
      legacyBranch = Buffer.from(short, "latin1").toString().trim();
      break;
    }
  }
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
  return { branch, rev, refName, legacyBranch, key, label, target, checkoutStamp };
}

function checkDirectories(root, directory, allowMissing = false) {
  let path = root;
  for (const part of relative(root, directory).split(sep)) {
    path = join(path, part);
    try {
      if (!lstatSync(path).isDirectory()) throw new Error("migration requires regular picture directories");
    } catch (e) {
      if (allowMissing && e.code === "ENOENT") return;
      throw e;
    }
  }
}

function checkLegacyTree(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) checkLegacyTree(path);
    else if (!entry.isFile() || lstatSync(path).nlink !== 1) {
      throw new Error("migration requires regular files and directories without links");
    }
  }
}

// The legacy manifest lost the original project identity. Only an operator
// who verified ownership can migrate it. Reject mixed branch provenance.
export function migrateLegacy(options) {
  const { projectDir, project, confirmLegacyOwner } = options;
  if (confirmLegacyOwner !== true) throw new Error("verify ownership of the legacy folder and pass --confirm-legacy-owner");
  const picturesRoot = realpathSync(options.picturesRoot);
  const { target, rev, refName, legacyBranch } = locate({ ...options, picturesRoot });
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("the new atlas folder already exists");
  // Reproduce the 0.1.1 lookup, including its behavior on an unborn branch.
  let oldBranch = "";
  if (rev) {
    oldBranch = legacyBranch ?? (refName ? git(projectDir, ["rev-parse", "--abbrev-ref", refName]).toString().trim() : "HEAD");
  }
  const base = join(picturesRoot, projectLabel(project || basename(projectDir)));
  let legacy;
  if (oldBranch === "main" || oldBranch === "master") legacy = join(base, "main");
  else if (!oldBranch || oldBranch === "HEAD") legacy = join(base, "branches", "detached-" + (rev.slice(0, 9) || "unknown"));
  else legacy = join(base, "branches", branchLabel(oldBranch));
  checkDirectories(picturesRoot, legacy);
  checkLegacyTree(legacy);
  checkDirectories(picturesRoot, dirname(target), true);
  const manifest = JSON.parse(readFileSync(join(legacy, "manifest.json"), "utf8"));
  if (!manifest?.shots || typeof manifest.shots !== "object" || Array.isArray(manifest.shots)) {
    throw new Error("the legacy manifest has no picture index");
  }
  const shots = Object.values(manifest.shots);
  if (shots.some((shot) => shot?.branch !== oldBranch || (oldBranch === "HEAD" && shot.rev !== rev))) {
    throw new Error("the legacy manifest contains pictures from another checkout");
  }
  const verified = new Set();
  for (const [folder, suffix] of [["shots", ".png"], ["thumbs", ".webp"]]) {
    const directory = join(legacy, folder);
    if (!existsSync(directory)) continue;
    if (!lstatSync(directory).isDirectory()) throw new Error("the legacy pictures directory is not a regular directory");
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) throw new Error("the legacy folder contains nested picture directories");
      if (!entry.name.endsWith(suffix)) throw new Error("the legacy folder contains an unexpected picture file type");
      const filename = entry.name.slice(0, -suffix.length) + ".png";
      if (!entry.isFile() || !Object.hasOwn(manifest.shots, filename)) {
        throw new Error("the legacy folder contains pictures without checkout provenance");
      }
      if (suffix === ".webp" && !existsSync(join(legacy, "shots", filename))) {
        throw new Error("the legacy thumbnail has no corresponding PNG");
      }
      if (suffix === ".png") {
        const digest = createHash("sha256").update(readFileSync(join(directory, entry.name))).digest("hex");
        if (manifest.shots[filename].sha256 !== digest) throw new Error("the legacy picture does not match its recorded digest");
        verified.add(filename);
      }
    }
  }
  if (verified.size !== shots.length) throw new Error("the legacy manifest references missing PNGs");
  mkdirSync(dirname(target), { recursive: true });
  // Legacy thumbnails and thumbnail bundles have no digest. Retain only
  // verified pictures, then regenerate their derived files on the next run.
  // The old run history may also represent more than one checkout.
  const derived = mkdtempSync(join(dirname(legacy), ".atlas-derived-"));
  const moved = [];
  try {
    for (const name of ["thumbs", "appmap", "runs.jsonl"]) {
      const path = join(legacy, name);
      if (!existsSync(path)) continue;
      renameSync(path, join(derived, name));
      moved.push(name);
    }
    renameSync(legacy, target);
  } catch (e) {
    for (const name of moved) renameSync(join(derived, name), join(legacy, name));
    throw e;
  } finally {
    rmSync(derived, { recursive: true, force: true });
  }
  return target;
}
