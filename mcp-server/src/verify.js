import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { AgentPlayBridge, parseFixedFps } from "./bridge.js";
import { MAX_REPLAY_TICKS, REPLAY_NAME_PATTERN } from "./protocol.js";

export class VerifyReplayError extends Error {}

export function resolveReplayFile(target, options) {
  const value = String(target ?? "").trim();
  if (!value) {
    throw new VerifyReplayError("verify-replay requires a replay name or path.");
  }
  const cwd = options.cwd ?? process.cwd();
  const direct = resolve(cwd, value);
  const looksLikePath =
    value.includes("/") || value.includes("\\") || value.endsWith(".json") || existsSync(direct);
  if (looksLikePath) {
    if (!existsSync(direct)) {
      throw new VerifyReplayError(`Replay not found: ${direct}`);
    }
    return direct;
  }
  if (!REPLAY_NAME_PATTERN.test(value)) {
    throw new VerifyReplayError(
      "'name' must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ (no path separators).",
    );
  }
  const base = resolve(options.replaysDir);
  const file = resolve(base, `${value}.json`);
  if (!file.startsWith(base + sep)) {
    throw new VerifyReplayError("Replay path escapes the replay directory.");
  }
  if (!existsSync(file)) {
    throw new VerifyReplayError(`Replay not found: ${file}`);
  }
  return file;
}

export function buildVerifyGodotArgs(godotArgs, realtime) {
  const args = Array.isArray(godotArgs) ? godotArgs.slice() : [];
  if (!realtime && parseFixedFps(args) === null) {
    args.push("--fixed-fps", "60");
  }
  return args;
}

function replayTimeoutMs(ticks) {
  const safeTicks = Number.isInteger(ticks) && ticks > 0 ? Math.min(ticks, MAX_REPLAY_TICKS) : 0;
  return Math.min(240000, Math.max(30000, Math.ceil((safeTicks / 60) * 1000) + 20000));
}

function formatAuditWarnings(warnings) {
  return warnings
    .map((warning) => {
      if (warning && typeof warning === "object") {
        return `[${warning.code ?? "warning"}] ${warning.message ?? ""}`.trim();
      }
      return String(warning);
    })
    .join("; ");
}

export async function verifyReplay(options) {
  const file = resolveReplayFile(options.target, {
    cwd: options.cwd,
    replaysDir: options.replaysDir,
  });
  const replayText = readFileSync(file, "utf8");
  let header;
  try {
    header = JSON.parse(replayText);
  } catch (error) {
    throw new VerifyReplayError(`Replay file is not valid JSON: ${error.message}`);
  }
  if (header === null || typeof header !== "object" || Array.isArray(header)) {
    throw new VerifyReplayError("Replay must be a JSON object.");
  }
  const timeoutMs = replayTimeoutMs(header.ticks);
  const godotArgs = buildVerifyGodotArgs(options.godotArgs, options.realtime);
  const bridge = new AgentPlayBridge({
    projectDir: options.projectDir,
    godotPath: options.godotPath,
    adapterPath: options.adapterPath,
    runtimePath: options.runtimePath,
    bridgeScene: options.bridgeScene,
    godotArgs,
    verbose: options.verbose,
    strictAudit: options.strictAudit,
  });
  const mode = options.realtime ? "realtime" : "fast";
  try {
    let lastResponse = null;
    for (let repeat = 1; repeat <= options.repeat; repeat++) {
      const response = await bridge.request("replay_verify", { replay: replayText }, timeoutMs);
      lastResponse = response;
      if (!response.matches) {
        return {
          matches: false,
          file,
          seed: response.seed,
          ticks: response.ticks,
          observations: response.observations,
          repeats: options.repeat,
          repeat,
          mode,
          firstDifference: response.firstDifference ?? null,
          auditWarnings: bridge.auditWarnings,
        };
      }
    }
    let auditWarnings = [];
    try {
      const audit = await bridge.request("audit", {}, 10000);
      auditWarnings = Array.isArray(audit.warnings) ? audit.warnings : [];
    } catch {
      auditWarnings = [];
    }
    if (options.strictAudit && auditWarnings.length > 0) {
      throw new VerifyReplayError(
        `Determinism audit failed in strict mode: ${formatAuditWarnings(auditWarnings)}`,
      );
    }
    return {
      matches: true,
      file,
      seed: lastResponse.seed,
      ticks: lastResponse.ticks,
      observations: lastResponse.observations,
      repeats: options.repeat,
      repeat: options.repeat,
      mode,
      firstDifference: null,
      auditWarnings,
    };
  } finally {
    await bridge.close();
  }
}
