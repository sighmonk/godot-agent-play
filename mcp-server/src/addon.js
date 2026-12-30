import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PACKAGE_ROOT } from "./clients.js";
import { featureIds } from "./capabilities.js";
import { PROTOCOL_VERSION, RUNTIME_KIND, SERVER_NAME, SERVER_VERSION } from "./protocol.js";

export const ADDON_DIR_NAME = "agent_play";
export const ADDON_MANIFEST_FILE = "agent_play_install.json";
export const ADDON_MANIFEST_SCHEMA_VERSION = 1;
export const REQUIRED_ADDON_FILES = [
  "agent_play_bridge.gd",
  "agent_play_bridge_main.gd",
  "agent_play_condition.gd",
  "agent_play_harness.gd",
  "agent_play_json.gd",
  "agent_play_manifest.gd",
  "agent_play_protocol.gd",
  "agent_play_replay_format.gd",
  "agent_play_runner.gd",
  "agent_play_runner_main.gd",
];

export class AddonError extends Error {}

function packageAddonDir() {
  return resolve(PACKAGE_ROOT, "addons", ADDON_DIR_NAME);
}

function sortNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function collectAddonFiles(rootDir, currentDir = rootDir, files = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => sortNames(a.name, b.name));
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    const relativePath = relative(rootDir, fullPath).split(sep).join("/");
    if (relativePath === ADDON_MANIFEST_FILE) {
      continue;
    }
    if (entry.isDirectory()) {
      collectAddonFiles(rootDir, fullPath, files);
    } else if (entry.isFile()) {
      files.push({
        path: relativePath,
        sha256: sha256File(fullPath),
        bytes: statSync(fullPath).size,
      });
    }
  }
  return files;
}

export function computeAddonFiles(rootDir) {
  return collectAddonFiles(rootDir).sort((a, b) => sortNames(a.path, b.path));
}

function assertGodotProject(projectDir) {
  const projectFile = resolve(projectDir, "project.godot");
  if (!existsSync(projectFile) || !statSync(projectFile).isFile()) {
    throw new AddonError(`Not a Godot project (project.godot not found): ${projectDir}`);
  }
}

export function validateAddonSource(sourceDir = packageAddonDir()) {
  const resolved = resolve(sourceDir);
  const issues = [];
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    return {
      sourceDir: resolved,
      valid: false,
      issues: [`Packaged addon directory not found: ${resolved}`],
      files: [],
    };
  }
  for (const file of REQUIRED_ADDON_FILES) {
    const path = join(resolved, file);
    if (!existsSync(path) || !statSync(path).isFile()) {
      issues.push(`Missing required runtime file: ${file}`);
    }
  }
  const files = issues.length === 0 ? computeAddonFiles(resolved) : [];
  return { sourceDir: resolved, valid: issues.length === 0, issues, files };
}

export function buildAddonManifest(rootDir, { version = SERVER_VERSION } = {}) {
  return {
    schemaVersion: ADDON_MANIFEST_SCHEMA_VERSION,
    name: SERVER_NAME,
    version,
    protocolVersion: PROTOCOL_VERSION,
    runtime: RUNTIME_KIND,
    features: featureIds(),
    files: computeAddonFiles(rootDir),
  };
}

function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function isSafeManifestPath(value) {
  if (typeof value !== "string" || value === "" || value.startsWith("/") || value.includes("\\")) {
    return false;
  }
  const segments = value.split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function validateManifestShape(manifest, issues) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    issues.push("Install manifest must be a JSON object.");
    return false;
  }
  let shapeValid = true;
  if (manifest.schemaVersion !== ADDON_MANIFEST_SCHEMA_VERSION) {
    issues.push(
      `Install manifest schemaVersion ${manifest.schemaVersion} is not supported (expected ${ADDON_MANIFEST_SCHEMA_VERSION}).`,
    );
    shapeValid = false;
  }
  if (manifest.name !== SERVER_NAME) {
    issues.push(`Install manifest name '${manifest.name}' is not '${SERVER_NAME}'.`);
    shapeValid = false;
  }
  if (typeof manifest.version !== "string" || manifest.version.trim() === "") {
    issues.push("Install manifest has no valid version.");
    shapeValid = false;
  }
  if (manifest.protocolVersion !== PROTOCOL_VERSION) {
    issues.push(
      `Install manifest protocolVersion ${manifest.protocolVersion} does not match server protocol ${PROTOCOL_VERSION}.`,
    );
    shapeValid = false;
  }
  if (
    manifest.features !== undefined &&
    (!Array.isArray(manifest.features) ||
      manifest.features.some((feature) => typeof feature !== "string" || feature.trim() === ""))
  ) {
    issues.push("Install manifest features must be an array of strings.");
    shapeValid = false;
  }
  if (!Array.isArray(manifest.files)) {
    issues.push("Install manifest files must be an array.");
    return false;
  }
  for (const entry of manifest.files) {
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      !isSafeManifestPath(entry.path) ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      issues.push("Install manifest contains an invalid file entry.");
      shapeValid = false;
      break;
    }
  }
  return shapeValid;
}

export function inspectAddonDirectory(addonDir, { targetVersion = SERVER_VERSION } = {}) {
  const targetDir = resolve(addonDir);
  const manifestPath = join(targetDir, ADDON_MANIFEST_FILE);
  const result = {
    present: false,
    targetDir,
    manifestPath,
    installedVersion: null,
    targetVersion,
    protocolVersion: null,
    fileCount: 0,
    valid: false,
    upToDate: false,
    issues: [],
    missing: [],
    modified: [],
    extra: [],
  };
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return result;
  }
  result.present = true;

  let manifest = null;
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    result.issues.push(`Install manifest ${ADDON_MANIFEST_FILE} is missing.`);
  } else {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      result.issues.push(`Install manifest is not valid JSON: ${error.message}`);
    }
  }

  let shapeValid = false;
  if (manifest !== null) {
    shapeValid = validateManifestShape(manifest, result.issues);
    if (typeof manifest.version === "string" && manifest.version.trim() !== "") {
      result.installedVersion = manifest.version;
    }
    if (Number.isInteger(manifest.protocolVersion)) {
      result.protocolVersion = manifest.protocolVersion;
    }
  }

  const actualFiles = computeAddonFiles(targetDir);
  const actualByPath = new Map(actualFiles.map((entry) => [entry.path, entry]));
  if (shapeValid) {
    const expectedByPath = new Map(manifest.files.map((entry) => [entry.path, entry]));
    result.fileCount = expectedByPath.size;
    for (const [path, expected] of expectedByPath) {
      const actual = actualByPath.get(path);
      if (!actual) {
        result.missing.push(path);
        result.issues.push(`Missing addon file: ${path}`);
      } else if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
        result.modified.push(path);
        result.issues.push(`Modified addon file (checksum mismatch): ${path}`);
      }
    }
    for (const path of actualByPath.keys()) {
      if (!expectedByPath.has(path)) {
        result.extra.push(path);
        result.issues.push(`Unexpected addon file: ${path}`);
      }
    }
    for (const required of REQUIRED_ADDON_FILES) {
      if (!expectedByPath.has(required) && !actualByPath.has(required)) {
        result.issues.push(`Missing required runtime file: ${required}`);
      }
    }
  } else if (manifest === null) {
    const present = new Set(actualFiles.map((entry) => entry.path));
    for (const required of REQUIRED_ADDON_FILES) {
      if (!present.has(required)) {
        result.missing.push(required);
      }
    }
    result.fileCount = actualFiles.length;
  }

  result.valid = result.issues.length === 0;
  result.upToDate = result.valid && result.installedVersion === targetVersion;
  return result;
}

export function inspectInstalledAddon(projectDir, options = {}) {
  return inspectAddonDirectory(resolve(projectDir, "addons", ADDON_DIR_NAME), options);
}

function uniqueSiblingPath(targetDir, tag) {
  const parent = dirname(targetDir);
  const base = basename(targetDir);
  for (let attempt = 0; attempt < 1000; attempt++) {
    const candidate = join(parent, `.${base}-${tag}-${process.pid}-${attempt}`);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  throw new AddonError(`Could not allocate a temporary path next to ${targetDir}.`);
}

function stageAddonCopy(sourceDir, targetDir, version) {
  const source = validateAddonSource(sourceDir);
  if (!source.valid) {
    throw new AddonError(`Bundled addon source is incomplete: ${source.issues.join("; ")}`);
  }
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const stageDir = mkdtempSync(join(parent, `.${basename(targetDir)}-staging-`));
  try {
    const sourceManifest = resolve(source.sourceDir, ADDON_MANIFEST_FILE);
    cpSync(source.sourceDir, stageDir, {
      recursive: true,
      filter: (path) => resolve(path) !== sourceManifest,
    });
    const manifest = buildAddonManifest(stageDir, { version });
    writeFileSync(join(stageDir, ADDON_MANIFEST_FILE), serializeManifest(manifest), "utf8");
    const staged = inspectAddonDirectory(stageDir, { targetVersion: version });
    if (!staged.valid) {
      throw new AddonError(`Staged addon failed validation: ${staged.issues.join("; ")}`);
    }
    return { stageDir, manifest };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

function replaceDirectoryAtomically(stageDir, targetDir) {
  const backupDir = existsSync(targetDir) ? uniqueSiblingPath(targetDir, "backup") : null;
  if (backupDir) {
    renameSync(targetDir, backupDir);
  }
  try {
    renameSync(stageDir, targetDir);
  } catch (error) {
    if (backupDir) {
      try {
        renameSync(backupDir, targetDir);
      } catch {
        // Keep the original error; the backup directory stays next to the target for recovery.
      }
    }
    throw error;
  }
  if (backupDir) {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

function listSiblingAddons(projectDir) {
  const addonsDir = resolve(projectDir, "addons");
  if (!existsSync(addonsDir) || !statSync(addonsDir).isDirectory()) {
    return [];
  }
  return readdirSync(addonsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== ADDON_DIR_NAME)
    .map((entry) => entry.name)
    .sort(sortNames);
}

export function installAddonCopy({
  projectDir,
  sourceDir = packageAddonDir(),
  force = false,
  version = SERVER_VERSION,
} = {}) {
  const resolvedProject = resolve(projectDir);
  assertGodotProject(resolvedProject);
  const targetDir = resolve(resolvedProject, "addons", ADDON_DIR_NAME);
  if (existsSync(targetDir) && !force) {
    throw new AddonError(`${targetDir} already exists; rerun with --force to replace it.`);
  }
  const { stageDir, manifest } = stageAddonCopy(sourceDir, targetDir, version);
  const replaced = existsSync(targetDir);
  try {
    replaceDirectoryAtomically(stageDir, targetDir);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
  return {
    source: resolve(sourceDir),
    target: targetDir,
    projectDir: resolvedProject,
    version: manifest.version,
    manifestPath: join(targetDir, ADDON_MANIFEST_FILE),
    fileCount: manifest.files.length,
    replaced,
  };
}

function updateNextSteps(projectDir, action) {
  if (action === "update-available" || action === "repair-needed" || action === "would-update" || action === "would-repair") {
    return [
      `Apply the bundled version: godot-agent-play update-addon "${projectDir}"`,
      `Verify the setup: godot-agent-play doctor --project "${projectDir}" --adapter res://AgentPlay/GameAdapter.gd`,
    ];
  }
  return [
    `Check the setup: godot-agent-play doctor --project "${projectDir}" --adapter res://AgentPlay/GameAdapter.gd`,
    `Run the headless runner: godot --headless --path "${projectDir}" --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=idle-2s`,
    "Run list_scenarios and save_replay/load_replay through your MCP client and require matches: true with firstDifference: null.",
  ];
}

export function updateInstalledAddon({
  projectDir,
  version = SERVER_VERSION,
  sourceDir = packageAddonDir(),
  check = false,
  dryRun = false,
} = {}) {
  const resolvedProject = resolve(projectDir);
  assertGodotProject(resolvedProject);
  if (version !== SERVER_VERSION) {
    throw new AddonError(
      `Requested addon version ${version} is not available offline; this package bundles ${SERVER_VERSION}. ` +
        `Omit --version to use the bundled version, or run update-addon from godot-agent-play@${version}.`,
    );
  }
  const source = validateAddonSource(sourceDir);
  if (!source.valid) {
    throw new AddonError(`Bundled addon source is invalid: ${source.issues.join("; ")}`);
  }
  const targetDir = resolve(resolvedProject, "addons", ADDON_DIR_NAME);
  const before = inspectInstalledAddon(resolvedProject, { targetVersion: version });
  if (!before.present) {
    throw new AddonError(
      `No addon installed at ${targetDir}; run godot-agent-play install-addon "${resolvedProject}" first.`,
    );
  }
  const preservedAddons = listSiblingAddons(resolvedProject);
  const base = {
    command: "update-addon",
    version: SERVER_VERSION,
    projectDir: resolvedProject,
    targetDir,
    sourceDir: resolve(sourceDir),
    targetVersion: version,
    installedVersion: before.installedVersion,
    previousVersion: before.installedVersion,
    before,
    updated: false,
    check: Boolean(check),
    dryRun: Boolean(dryRun),
    preservedAddons,
  };

  if (check) {
    const action = before.upToDate
      ? "up-to-date"
      : before.valid
        ? "update-available"
        : "repair-needed";
    return {
      ...base,
      ok: before.upToDate,
      action,
      after: before,
      nextSteps: updateNextSteps(resolvedProject, action),
    };
  }

  if (dryRun) {
    const action = before.upToDate
      ? "up-to-date"
      : before.valid
        ? "would-update"
        : "would-repair";
    return {
      ...base,
      ok: true,
      action,
      after: before,
      nextSteps: updateNextSteps(resolvedProject, action),
    };
  }

  if (before.upToDate) {
    return {
      ...base,
      ok: true,
      action: "up-to-date",
      after: before,
      nextSteps: updateNextSteps(resolvedProject, "up-to-date"),
    };
  }

  const { stageDir } = stageAddonCopy(sourceDir, targetDir, version);
  try {
    replaceDirectoryAtomically(stageDir, targetDir);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
  const after = inspectInstalledAddon(resolvedProject, { targetVersion: version });
  if (!after.upToDate) {
    throw new AddonError(
      `Updated addon failed post-install validation: ${after.issues.join("; ") || "unknown validation error"}`,
    );
  }
  return {
    ...base,
    ok: true,
    action: "updated",
    updated: true,
    installedVersion: after.installedVersion,
    after,
    preservedAddons: listSiblingAddons(resolvedProject),
    nextSteps: updateNextSteps(resolvedProject, "updated"),
  };
}
