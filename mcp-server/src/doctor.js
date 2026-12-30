import { spawnSync as nodeSpawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ADDON_DIR_NAME,
  ADDON_MANIFEST_FILE,
  computeAddonFiles,
  inspectInstalledAddon,
  validateAddonSource,
} from "./addon.js";
import { AgentPlayBridge } from "./bridge.js";
import { buildCapabilities } from "./capabilities.js";
import { PACKAGE_ROOT } from "./clients.js";
import { isPathIgnored } from "./ignore.js";
import { SERVER_VERSION } from "./protocol.js";
import { buildTools, validateManifest } from "./server.js";

const MIN_NODE_MAJOR = 22;
const MIN_GODOT_MAJOR = 4;
const MIN_GODOT_MINOR = 3;
const BRIDGE_SCENE_EDITOR_STEPS =
  "In the Godot editor open the project, choose Scene -> New Scene, select Other Node -> Node " +
  "as the root, attach res://addons/agent_play/agent_play_bridge.gd, add a child Node with your " +
  "adapter script and save the scene.";

let probeCounter = 0;

function makeCheck(id, status, message, fix) {
  return fix ? { id, status, message, fix } : { id, status, message };
}

function pathsEqual(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveResPath(projectDir, resPath) {
  if (typeof resPath !== "string" || !resPath.startsWith("res://")) {
    return { error: `${resPath} is not a res:// path.` };
  }
  const base = resolve(projectDir);
  const rel = resPath.slice("res://".length).replace(/\\/g, "/");
  const target = resolve(base, rel);
  const relCheck = relative(base, target);
  if (relCheck === "" || relCheck.startsWith("..") || isAbsolute(relCheck)) {
    return { error: `${resPath} resolves outside the project directory.` };
  }
  return { path: target };
}

function compactOutput(value) {
  return String(value)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 6)
    .join(" | ");
}

export function checkNodeVersion(version = process.versions.node) {
  const text = String(version).trim().replace(/^v/, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  if (!match) {
    return makeCheck(
      "node",
      "fail",
      `Could not determine the Node.js version from '${version}'.`,
      `Install Node.js ${MIN_NODE_MAJOR} or newer (22 and 24 are tested) and rerun doctor.`,
    );
  }
  const major = Number(match[1]);
  if (major < MIN_NODE_MAJOR) {
    return makeCheck(
      "node",
      "fail",
      `Node.js v${text} is older than the required ${MIN_NODE_MAJOR}.`,
      `Install Node.js ${MIN_NODE_MAJOR} or newer (22 and 24 are tested) and rerun doctor.`,
    );
  }
  return makeCheck("node", "ok", `Node.js v${text} meets the >= ${MIN_NODE_MAJOR} requirement.`);
}

export function parseGodotVersionOutput(output) {
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(line);
    if (match) {
      return {
        line,
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: match[3] === undefined ? null : Number(match[3]),
      };
    }
  }
  return null;
}

export function checkGodotExecutable({ godotPath, spawnSyncImpl = nodeSpawnSync } = {}) {
  const executable = String(godotPath ?? "").trim();
  if (!executable) {
    return makeCheck(
      "godot",
      "fail",
      "No Godot executable configured.",
      "Pass --godot <path> or set GODOT_BIN to a Godot 4.3+ executable (on Windows use the console executable).",
    );
  }
  let result;
  try {
    result = spawnSyncImpl(executable, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
  } catch (error) {
    return makeCheck(
      "godot",
      "fail",
      `Could not run Godot executable '${executable}': ${error instanceof Error ? error.message : String(error)}`,
      "Pass --godot <path> or set GODOT_BIN to a working Godot 4.3+ executable (on Windows use the console executable).",
    );
  }
  if (result.error) {
    const code = result.error.code;
    if (code === "ENOENT") {
      return makeCheck(
        "godot",
        "fail",
        `Godot executable not found: ${executable}`,
        "Install Godot 4.3 or newer and pass --godot <path> or set GODOT_BIN to the executable (on Windows use the console executable).",
      );
    }
    return makeCheck(
      "godot",
      "fail",
      `Could not run Godot executable '${executable}': ${result.error.message}`,
      "Pass --godot <path> or set GODOT_BIN to a working Godot 4.3+ console executable.",
    );
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const detail = compactOutput(output) || "no output";
    const signal = result.signal ? `, signal ${result.signal}` : "";
    return makeCheck(
      "godot",
      "fail",
      `Godot --version failed (exit ${result.status ?? "none"}${signal}): ${detail}`,
      "Pass --godot <path> to a working Godot 4.3+ executable (on Windows use the console executable) or set GODOT_BIN.",
    );
  }
  const parsed = parseGodotVersionOutput(output);
  if (!parsed) {
    const detail = compactOutput(output) || "no output";
    return makeCheck(
      "godot",
      "fail",
      `Could not read a Godot version from '${executable} --version': ${detail}`,
      "Pass --godot <path> to a Godot 4.3+ executable (on Windows use the console executable) or set GODOT_BIN.",
    );
  }
  const supported =
    parsed.major > MIN_GODOT_MAJOR ||
    (parsed.major === MIN_GODOT_MAJOR && parsed.minor >= MIN_GODOT_MINOR);
  if (!supported) {
    return makeCheck(
      "godot",
      "fail",
      `Godot ${parsed.line} is older than the supported ${MIN_GODOT_MAJOR}.${MIN_GODOT_MINOR} floor.`,
      `Install Godot ${MIN_GODOT_MAJOR}.${MIN_GODOT_MINOR} or newer (4.8 primary; standard or .NET) and pass its executable with --godot or GODOT_BIN.`,
    );
  }
  return makeCheck(
    "godot",
    "ok",
    `Godot ${parsed.line} at ${executable} meets the >= ${MIN_GODOT_MAJOR}.${MIN_GODOT_MINOR} requirement.`,
  );
}

export function checkProject(projectDir) {
  const resolved = resolve(projectDir);
  const projectFile = join(resolved, "project.godot");
  if (existsSync(projectFile) && statSync(projectFile).isFile()) {
    return makeCheck("project", "ok", `project.godot found in ${resolved}.`);
  }
  return makeCheck(
    "project",
    "fail",
    `Not a Godot project: project.godot not found in ${resolved}.`,
    "Pass --project <dir> pointing at the Godot project directory that contains project.godot.",
  );
}

export function checkBridgeTarget({ projectDir, adapterPath = "", bridgeScene = "" }) {
  if (adapterPath) {
    const resolved = resolveResPath(projectDir, adapterPath);
    if (resolved.error) {
      return makeCheck(
        "adapter",
        "fail",
        `Invalid adapter path: ${resolved.error}`,
        `Pass --adapter res://AgentPlay/GameAdapter.gd (a res:// path inside the project), or create it with godot-agent-play init --project "${resolve(projectDir)}".`,
      );
    }
    if (!existsSync(resolved.path) || !statSync(resolved.path).isFile()) {
      return makeCheck(
        "adapter",
        "fail",
        `Adapter script not found: ${adapterPath} (${resolved.path}).`,
        `Create it with godot-agent-play init --project "${resolve(projectDir)}" (or init-adapter), or correct --adapter.`,
      );
    }
    return makeCheck("adapter", "ok", `Adapter script found: ${adapterPath}`);
  }

  const resolved = resolveResPath(projectDir, bridgeScene);
  if (resolved.error) {
    return makeCheck(
      "bridge-scene",
      "fail",
      `Invalid bridge scene path: ${resolved.error}`,
      `Pass a res:// path inside the project (for example res://AgentPlay/Bridge.tscn), or use --adapter res://AgentPlay/GameAdapter.gd.`,
    );
  }
  if (!existsSync(resolved.path) || !statSync(resolved.path).isFile()) {
    return makeCheck(
      "bridge-scene",
      "fail",
      `Bridge scene not found: ${bridgeScene} (${resolved.path}).`,
      `Author it in the Godot editor (${BRIDGE_SCENE_EDITOR_STEPS}) at ${bridgeScene}, or use --adapter res://AgentPlay/GameAdapter.gd (the default runtime needs no scene).`,
    );
  }
  let sceneText = "";
  try {
    sceneText = readFileSync(resolved.path, "utf8");
  } catch (error) {
    return makeCheck(
      "bridge-scene",
      "fail",
      `Could not read bridge scene ${bridgeScene}: ${error.message}`,
      `Re-save ${bridgeScene} from the Godot editor and rerun doctor.`,
    );
  }
  if (!sceneText.includes("agent_play_bridge.gd")) {
    return makeCheck(
      "bridge-scene",
      "fail",
      `Bridge scene ${bridgeScene} does not reference res://addons/agent_play/agent_play_bridge.gd.`,
      `Fix it in the Godot editor: ${BRIDGE_SCENE_EDITOR_STEPS}`,
    );
  }
  return makeCheck("bridge-scene", "ok", `Bridge scene found: ${bridgeScene}`);
}

export function checkRuntimeLauncher({ projectDir, adapterPath = "", runtimePath = "" }) {
  if (!adapterPath || !runtimePath) {
    return null;
  }
  const resolved = resolveResPath(projectDir, runtimePath);
  if (resolved.error) {
    return makeCheck(
      "runtime",
      "fail",
      `Invalid runtime path: ${resolved.error}`,
      `Pass --runtime res://addons/agent_play/agent_play_bridge_main.gd after installing the addon, or omit --runtime to use the bundled runtime.`,
    );
  }
  if (!existsSync(resolved.path) || !statSync(resolved.path).isFile()) {
    return makeCheck(
      "runtime",
      "fail",
      `Runtime launcher not found: ${runtimePath} (${resolved.path}).`,
      `Install it with godot-agent-play install-addon "${resolve(projectDir)}" (or update it with update-addon), or omit --runtime to use the bundled no-addon runtime.`,
    );
  }
  return makeCheck("runtime", "ok", `Runtime launcher found: ${runtimePath}`);
}

export function checkAddon({ projectDir, runtimePath = "" }) {
  const resolvedProject = resolve(projectDir);
  const addonDir = resolve(resolvedProject, "addons", ADDON_DIR_NAME);
  const inspection = inspectInstalledAddon(resolvedProject, { targetVersion: SERVER_VERSION });
  if (!inspection.present) {
    if (runtimePath) {
      return {
        check: makeCheck(
          "addon",
          "fail",
          `Addon folder not found at ${addonDir}, but --runtime ${runtimePath} requires it.`,
          `Install the addon: godot-agent-play install-addon "${resolvedProject}"`,
        ),
        addon: { ...inspection, optional: false },
      };
    }
    return {
      check: makeCheck(
        "addon",
        "ok",
        `Addon not installed at ${addonDir} (optional; using the bundled no-addon runtime).`,
      ),
      addon: { ...inspection, optional: true },
    };
  }

  const packageSourceDir = resolve(PACKAGE_ROOT, "addons", ADDON_DIR_NAME);
  const isPackageSource =
    pathsEqual(addonDir, packageSourceDir) && !existsSync(join(addonDir, ADDON_MANIFEST_FILE));
  if (isPackageSource) {
    const source = validateAddonSource(addonDir);
    if (source.valid) {
      return {
        check: makeCheck(
          "addon",
          "ok",
          `Addon folder is the package source checkout (${SERVER_VERSION}) at ${addonDir}; no install manifest is required here.`,
        ),
        addon: {
          ...inspection,
          installedVersion: SERVER_VERSION,
          valid: true,
          upToDate: true,
          fileCount: source.files.length,
          issues: [],
          sourceCheckout: true,
        },
      };
    }
    return {
      check: makeCheck(
        "addon",
        "fail",
        `Package source addon is incomplete: ${source.issues.join("; ")}`,
        "Restore addons/agent_play from the repository checkout and rerun doctor.",
      ),
      addon: { ...inspection, sourceCheckout: true, issues: source.issues },
    };
  }

  if (!inspection.valid) {
    const manifestOnlyMissing =
      inspection.issues.length === 1 &&
      inspection.issues[0].includes("Install manifest") &&
      inspection.issues[0].includes("missing");
    if (manifestOnlyMissing) {
      const bundled = validateAddonSource(packageSourceDir);
      if (bundled.valid) {
        const actualFiles = computeAddonFiles(addonDir);
        const matchesBundled =
          JSON.stringify(actualFiles) === JSON.stringify(bundled.files);
        if (matchesBundled) {
          return {
            check: makeCheck(
              "addon",
              "warn",
              `Addon files at ${addonDir} match the bundled ${SERVER_VERSION} runtime, but ${ADDON_MANIFEST_FILE} is missing.`,
              `Record the pin and manifest with: godot-agent-play update-addon "${resolvedProject}"`,
            ),
            addon: { ...inspection, matchingBundledFiles: true },
          };
        }
      }
    }
    const shown = inspection.issues.slice(0, 3).join("; ");
    const remainder = inspection.issues.length > 3 ? `; +${inspection.issues.length - 3} more` : "";
    return {
      check: makeCheck(
        "addon",
        "fail",
        `Addon folder at ${addonDir} failed validation: ${shown}${remainder}`,
        `Replace the installed copy with the bundled runtime: godot-agent-play update-addon "${resolvedProject}" (or install-addon "${resolvedProject}" --force).`,
      ),
      addon: inspection,
    };
  }
  if (inspection.installedVersion !== SERVER_VERSION) {
    return {
      check: makeCheck(
        "addon",
        "fail",
        `Installed addon version ${inspection.installedVersion} does not match the bundled server version ${SERVER_VERSION}.`,
        `Update the pinned copy: godot-agent-play update-addon "${resolvedProject}"`,
      ),
      addon: inspection,
    };
  }
  return {
    check: makeCheck(
      "addon",
      "ok",
      `Addon ${inspection.installedVersion} installed at ${addonDir}; checksums and layout match (${inspection.fileCount} files).`,
    ),
    addon: inspection,
  };
}

function probeDirectoryWrite(directory) {
  const probeName = `.godot-agent-play-write-test-${process.pid}-${probeCounter++}.tmp`;
  const probePath = join(directory, probeName);
  try {
    writeFileSync(probePath, "probe", { encoding: "utf8", flag: "wx" });
    unlinkSync(probePath);
    return { ok: true };
  } catch (error) {
    try {
      if (existsSync(probePath)) {
        unlinkSync(probePath);
      }
    } catch {
      // Best effort cleanup.
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function nearestExistingPath(path) {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

export function checkReplayDirectory({ replaysDir }) {
  const resolved = resolve(replaysDir);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) {
      return makeCheck(
        "replays",
        "fail",
        `Replay path exists but is not a directory: ${resolved}.`,
        "Pass --replays-dir <dir> pointing at a directory, or remove the file at that path.",
      );
    }
    const probe = probeDirectoryWrite(resolved);
    if (!probe.ok) {
      return makeCheck(
        "replays",
        "fail",
        `Replay directory is not writable: ${resolved} (${probe.error}).`,
        "Fix directory permissions or pass --replays-dir <dir> pointing at a writable directory.",
      );
    }
    return makeCheck("replays", "ok", `Replay directory ${resolved} is writable.`);
  }
  const ancestor = nearestExistingPath(resolved);
  if (!existsSync(ancestor) || !statSync(ancestor).isDirectory()) {
    return makeCheck(
      "replays",
      "fail",
      `Cannot create replay directory ${resolved}: ${ancestor} is not a directory.`,
      `Remove the file at ${ancestor} or pass --replays-dir <dir> pointing at a directory path.`,
    );
  }
  const probe = probeDirectoryWrite(ancestor);
  if (!probe.ok) {
    return makeCheck(
      "replays",
      "fail",
      `Cannot create replay directory ${resolved}: ${ancestor} is not writable (${probe.error}).`,
      `Fix permissions for ${ancestor} or pass --replays-dir <dir> pointing at a writable directory.`,
    );
  }
  return makeCheck(
    "replays",
    "ok",
    `Replay directory ${resolved} does not exist yet; ${ancestor} is writable and save_replay will create it.`,
  );
}

export function checkReplayGitIgnore({ projectDir, replaysDir }) {
  const resolvedProject = resolve(projectDir);
  const resolvedReplays = resolve(replaysDir);
  const rel = relative(resolvedProject, resolvedReplays);
  if (rel === "") {
    return makeCheck(
      "git-ignore",
      "warn",
      "Replay directory is the project root; saved replays would sit next to tracked project files.",
      `Pass --replays-dir "${join(resolvedProject, ".agent-play", "replays")}" or another directory outside the project.`,
    );
  }
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return makeCheck(
      "git-ignore",
      "ok",
      `Replay directory ${resolvedReplays} is outside the project; no git-ignore entry is needed.`,
    );
  }
  const relPosix = rel.split(sep).join("/");
  const gitignorePath = join(resolvedProject, ".gitignore");
  if (existsSync(gitignorePath) && statSync(gitignorePath).isFile()) {
    if (isPathIgnored(relPosix, readFileSync(gitignorePath, "utf8"))) {
      return makeCheck("git-ignore", "ok", `Replay directory ${relPosix} is ignored by .gitignore.`);
    }
  }
  const excludePath = join(resolvedProject, ".git", "info", "exclude");
  if (existsSync(excludePath) && statSync(excludePath).isFile()) {
    if (isPathIgnored(relPosix, readFileSync(excludePath, "utf8"))) {
      return makeCheck(
        "git-ignore",
        "ok",
        `Replay directory ${relPosix} is ignored by .git/info/exclude.`,
      );
    }
  }
  const firstSegment = relPosix.split("/")[0];
  const suggested = `${firstSegment}/`;
  const fix =
    suggested === ".agent-play/"
      ? `Add .agent-play/ to .gitignore, or run godot-agent-play init --project "${resolvedProject}" to add it.`
      : `Add ${suggested} to .gitignore or pass --replays-dir outside the project.`;
  return makeCheck(
    "git-ignore",
    "warn",
    `Replay directory ${relPosix} inside the project is not ignored by .gitignore or .git/info/exclude.`,
    fix,
  );
}

function parseExportExcludes(text) {
  const presets = new Map();
  const outsidePatterns = [];
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith(";")) {
      continue;
    }
    const header = /^\[preset\.(\d+)(?:\.options)?\]$/.exec(line);
    if (header) {
      current = header[1];
      if (!presets.has(current)) {
        presets.set(current, []);
      }
      continue;
    }
    if (/^\[.+\]$/.test(line)) {
      current = null;
      continue;
    }
    const match = /^exclude_filter\s*=\s*"(.*)"\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const patterns = match[1]
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (current === null) {
      outsidePatterns.push(...patterns);
    } else {
      presets.get(current).push(...patterns);
    }
  }
  if (presets.size === 0 && outsidePatterns.length > 0) {
    presets.set("0", outsidePatterns);
  }
  return presets;
}

export function checkExportPresets({ projectDir, bridgeScene = "", addonPresent = false }) {
  const resolvedProject = resolve(projectDir);
  const presetsPath = join(resolvedProject, "export_presets.cfg");
  const required = [{ label: "AgentPlay/*", path: "AgentPlay/GameAdapter.gd" }];
  if (addonPresent) {
    required.push({
      label: "addons/agent_play/*",
      path: "addons/agent_play/agent_play_bridge.gd",
    });
  }
  if (bridgeScene) {
    const resolvedScene = resolveResPath(resolvedProject, bridgeScene);
    if (!resolvedScene.error) {
      const rel = relative(resolvedProject, resolvedScene.path);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        const relPosix = rel.split(sep).join("/");
        if (!relPosix.startsWith("AgentPlay/")) {
          required.push({ label: `bridge scene ${bridgeScene}`, path: relPosix });
        }
      }
    }
  }
  const labels = required.map((entry) => entry.label).join(", ");
  if (!existsSync(presetsPath)) {
    return makeCheck(
      "export",
      "warn",
      `No export_presets.cfg found; when export presets are added, exclude ${labels} from exported builds.`,
      `In the Godot editor's Export -> Resources -> Filters to Exclude, add ${labels}; see docs/adapting.md#keeping-tooling-out-of-exports.`,
    );
  }
  let text;
  try {
    text = readFileSync(presetsPath, "utf8");
  } catch (error) {
    return makeCheck(
      "export",
      "warn",
      `Could not read export_presets.cfg: ${error.message}`,
      `Open the export preset in the Godot editor and exclude ${labels}; see docs/adapting.md#keeping-tooling-out-of-exports.`,
    );
  }
  const presets = parseExportExcludes(text);
  if (presets.size === 0) {
    return makeCheck(
      "export",
      "warn",
      `No export presets found in export_presets.cfg; exclude ${labels} when presets are added.`,
      `In the Godot editor's Export -> Resources -> Filters to Exclude, add ${labels}; see docs/adapting.md#keeping-tooling-out-of-exports.`,
    );
  }
  const missingByPreset = [];
  for (const [id, patterns] of presets) {
    const ignoreText = patterns.join("\n");
    const missing = required.filter((entry) => !isPathIgnored(entry.path, ignoreText));
    if (missing.length > 0) {
      missingByPreset.push({ id, labels: missing.map((entry) => entry.label) });
    }
  }
  if (missingByPreset.length === 0) {
    return makeCheck(
      "export",
      "ok",
      `Export presets exclude development tooling (${labels}).`,
    );
  }
  const ids = missingByPreset.map((entry) => entry.id).join(", ");
  const missingLabels = [...new Set(missingByPreset.flatMap((entry) => entry.labels))];
  return makeCheck(
    "export",
    "warn",
    `Export preset(s) ${ids} do not exclude: ${missingLabels.join(", ")}.`,
    `In the Godot editor's Export -> Resources -> Filters to Exclude, add ${missingLabels.join(", ")} for each preset; see docs/adapting.md#keeping-tooling-out-of-exports.`,
  );
}

function bridgeFixForError(message, projectDir) {
  if (/Bridge protocolVersion .* does not match server protocol/i.test(message)) {
    return `Update the pinned addon to match the server: godot-agent-play update-addon "${projectDir}" (or omit --runtime to use the bundled runtime).`;
  }
  if (/Unsupported protocolVersion|protocolVersion .* (?:is not supported|expected|does not match)/i.test(message)) {
    return "Set protocolVersion to 1 in the adapter manifest (or update the adapter/runtime together); see docs/protocol.md#versioning.";
  }
  if (/has no adapter|missing required method|Could not load adapter script|Adapter script must extend Node/i.test(message)) {
    return `Fix the adapter or bridge scene (${BRIDGE_SCENE_EDITOR_STEPS} or use --adapter res://AgentPlay/GameAdapter.gd) and verify the adapter implements the contract in docs/adapting.md.`;
  }
  if (/manifest/i.test(message)) {
    return "Fix the adapter manifest returned by get_manifest() (metrics, policies, scenarios and conditions); see docs/adapting.md#manifest.";
  }
  if (/Failed to start Godot|did not become ready within|exited \(code=|timed out/i.test(message)) {
    return "Verify --godot points at a working Godot 4.3+ console executable, then rerun doctor and review the bridge output above.";
  }
  return `Inspect the bridge error above, verify the adapter or bridge scene and Godot executable, then rerun godot-agent-play doctor.`;
}

export async function checkBridgeHandshake(options, deps = {}) {
  const factory = deps.bridgeFactory ?? ((bridgeOptions) => new AgentPlayBridge(bridgeOptions));
  let bridge = null;
  try {
    bridge = factory({
      projectDir: options.projectDir,
      godotPath: options.godotPath,
      adapterPath: options.adapterPath ?? "",
      runtimePath: options.runtimePath ?? "",
      bridgeScene: options.bridgeScene ?? "",
      godotArgs: options.godotArgs ?? [],
      verbose: false,
    });
    const response = await bridge.request("manifest", {}, deps.bridgeTimeoutMs ?? 30000);
    const manifest = validateManifest(response.manifest);
    const tools = buildTools(manifest).map((tool) => tool.name);
    const policies = manifest.policies.map((policy) => policy.name);
    const scenarios = manifest.scenarios.map((scenario) => scenario.id);
    const bridgeData = {
      ready: true,
      protocolVersion: manifest.protocolVersion,
      runtime: bridge.runtimeKind ?? "gdscript",
      features: Array.isArray(bridge.features) ? bridge.features.slice() : [],
      manifest,
      tools,
      policies,
      scenarios,
    };
    return {
      check: makeCheck(
        "bridge",
        "ok",
        `Bridge handshake succeeded: manifest '${manifest.name}' (protocol ${manifest.protocolVersion}, ` +
          `observation schema ${manifest.observationSchemaVersion}); ${tools.length} tools, ` +
          `${policies.length} policies, ${scenarios.length} scenarios.`,
      ),
      bridge: bridgeData,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      check: makeCheck(
        "bridge",
        "fail",
        `Bridge handshake or manifest validation failed: ${message}`,
        bridgeFixForError(message, options.projectDir),
      ),
      bridge: { ready: false, error: message },
    };
  } finally {
    if (bridge && typeof bridge.close === "function") {
      try {
        await bridge.close();
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

export async function runDoctor(options, deps = {}) {
  const projectDir = resolve(options.projectDir);
  const adapterPath = options.adapterPath ?? "";
  const runtimePath = options.runtimePath ?? "";
  const bridgeScene = options.bridgeScene ?? "";
  const replaysDir = resolve(
    options.replaysDir ?? resolve(projectDir, ".agent-play", "replays"),
  );
  const checks = [];

  checks.push(checkNodeVersion(deps.nodeVersion ?? process.versions.node));
  const godotCheck = checkGodotExecutable({
    godotPath: options.godotPath,
    spawnSyncImpl: deps.spawnSyncImpl ?? nodeSpawnSync,
  });
  checks.push(godotCheck);
  const projectCheck = checkProject(projectDir);
  checks.push(projectCheck);
  const targetCheck = checkBridgeTarget({ projectDir, adapterPath, bridgeScene });
  checks.push(targetCheck);
  const runtimeCheck = checkRuntimeLauncher({ projectDir, adapterPath, runtimePath });
  if (runtimeCheck) {
    checks.push(runtimeCheck);
  }
  const { check: addonCheck, addon } = checkAddon({ projectDir, runtimePath });
  checks.push(addonCheck);

  const prereqs = [godotCheck, projectCheck, targetCheck, ...(runtimeCheck ? [runtimeCheck] : [])];
  const failedPrereqs = prereqs.filter((check) => check.status === "fail");
  let bridge = null;
  if (failedPrereqs.length > 0) {
    checks.push(
      makeCheck(
        "bridge",
        "fail",
        `Bridge handshake skipped because earlier checks failed: ${failedPrereqs.map((check) => check.id).join(", ")}.`,
        "Fix the failed checks above, then rerun godot-agent-play doctor.",
      ),
    );
  } else {
    const bridgeResult = await checkBridgeHandshake(
      {
        projectDir,
        godotPath: options.godotPath,
        adapterPath,
        runtimePath,
        bridgeScene,
        godotArgs: options.godotArgs ?? [],
      },
      deps,
    );
    checks.push(bridgeResult.check);
    bridge = bridgeResult.bridge;
  }

  checks.push(checkReplayDirectory({ projectDir, replaysDir }));
  checks.push(checkReplayGitIgnore({ projectDir, replaysDir }));
  checks.push(
    checkExportPresets({
      projectDir,
      bridgeScene,
      addonPresent: Boolean(addon.present || runtimePath),
    }),
  );

  const summary = { ok: 0, warn: 0, fail: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }
  return {
    ok: summary.fail === 0,
    command: "doctor",
    version: SERVER_VERSION,
    capabilities: buildCapabilities(),
    projectDir,
    mode: adapterPath ? "adapter" : "bridge-scene",
    godotPath: options.godotPath,
    adapterPath,
    runtimePath,
    bridgeScene,
    replaysDir,
    checks,
    summary,
    addon,
    bridge,
  };
}

const CHECK_LABELS = {
  node: "Node.js",
  godot: "Godot",
  project: "Project",
  adapter: "Adapter",
  "bridge-scene": "Bridge scene",
  runtime: "Runtime",
  addon: "Addon",
  bridge: "Bridge handshake",
  replays: "Replay directory",
  "git-ignore": "Git ignore",
  export: "Export presets",
};

function indentFollowingLines(text, prefix) {
  return String(text)
    .split(/\r?\n/)
    .map((line, index) => (index === 0 ? line : `${prefix}${line}`))
    .join("\n");
}

export function formatDoctorReport(result) {
  const lines = [
    `godot-agent-play doctor ${result.version}`,
    `Project: ${result.projectDir}`,
    result.mode === "adapter"
      ? `Mode: adapter ${result.adapterPath}${result.runtimePath ? ` (runtime ${result.runtimePath})` : " (bundled no-addon runtime)"}`
      : `Mode: bridge scene ${result.bridgeScene}`,
    "",
  ];
  for (const check of result.checks) {
    const marker = check.status === "ok" ? "[ok]  " : check.status === "warn" ? "[warn]" : "[fail]";
    const label = CHECK_LABELS[check.id] ?? check.id;
    lines.push(`${marker} ${label}: ${indentFollowingLines(check.message, "       ")}`);
    if (check.fix) {
      lines.push(`       Fix: ${indentFollowingLines(check.fix, "            ")}`);
    }
  }
  if (result.capabilities) {
    lines.push(
      "",
      "Capabilities:",
      `  Version: ${result.capabilities.version}, protocol: ${result.capabilities.protocolVersion}, replay schema: ${result.capabilities.replaySchemaVersion} (reads ${result.capabilities.oldestReplaySchemaVersion}), runtime: ${result.capabilities.runtime}`,
      `  Features (${result.capabilities.features.length}): ${result.capabilities.features.join(", ")}`,
    );
  }
  if (result.bridge?.ready) {
    const { manifest, tools, policies, scenarios } = result.bridge;
    lines.push(
      "",
      "Bridge details:",
      `  Manifest: ${manifest.name} - ${manifest.description}`,
      `  Protocol: ${manifest.protocolVersion}, observation schema: ${manifest.observationSchemaVersion}, default policy: ${manifest.defaultPolicy ?? "none"}`,
      `  Runtime: ${result.bridge.runtime ?? "gdscript"}, features (${(result.bridge.features ?? []).length}): ${(result.bridge.features ?? []).join(", ")}`,
      `  Tools (${tools.length}): ${tools.join(", ")}`,
      `  Policies (${policies.length}): ${policies.join(", ")}`,
      `  Scenarios (${scenarios.length}): ${scenarios.join(", ")}`,
    );
  }
  lines.push(
    "",
    `Summary: ${result.summary.ok} ok, ${result.summary.warn} warning(s), ${result.summary.fail} failure(s)`,
  );
  if (result.ok) {
    lines.push(
      result.summary.warn > 0
        ? "Doctor passed with warnings; review the warnings above."
        : "Doctor checks passed.",
    );
  } else {
    lines.push("Doctor found failures. Apply the fixes above and rerun godot-agent-play doctor.");
  }
  return `${lines.join("\n")}\n`;
}
