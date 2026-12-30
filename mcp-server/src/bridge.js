import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_CLOSE_GRACE_MS,
  BRIDGE_PREFIX,
  BRIDGE_READY_TIMEOUT_MS,
  PROTOCOL_VERSION,
} from "./protocol.js";

const PACKAGE_BRIDGE_MAIN = fileURLToPath(
  new URL("../../addons/agent_play/agent_play_bridge_main.gd", import.meta.url),
);

export function parseFixedFps(godotArgs) {
  for (let i = 0; i < godotArgs.length; i++) {
    const arg = godotArgs[i];
    if (arg === "--fixed-fps") {
      const value = godotArgs[i + 1];
      return value !== undefined && /^\d+$/.test(value) ? Number(value) : 0;
    }
    if (arg.startsWith("--fixed-fps=")) {
      const value = arg.slice("--fixed-fps=".length);
      return /^\d+$/.test(value) ? Number(value) : 0;
    }
  }
  return null;
}

/**
 * Client for the Godot headless bridge process. Godot runs the runtime launcher (no-addon by
 * default, or the addon launcher pinned with --runtime) or an authored bridge scene, and speaks
 * the line protocol on stdin/stdout: requests are JSON lines with an id and cmd, responses are
 * `@agent-play {...}` JSON lines; other stdout lines are game logs and kept for error context.
 */
export class AgentPlayBridge {
  constructor(options) {
    this.projectDir = options.projectDir;
    this.godotPath = options.godotPath;
    this.bridgeScene = options.bridgeScene ?? "";
    this.adapterPath = options.adapterPath ?? "";
    this.runtimePath = options.runtimePath ?? "";
    this.godotArgs = Array.isArray(options.godotArgs) ? options.godotArgs.slice() : [];
    this.verbose = Boolean(options.verbose);
    this.strictAudit = Boolean(options.strictAudit);
    this.auditWarnings = [];
    this.runtimeKind = null;
    this.features = [];
    this.child = null;
    this.ready = null;
    this.closing = false;
    this.nextId = 1;
    this.pending = new Map();
    this.outputTail = [];
    this.readyResolve = null;
    this.readyReject = null;
    this.readyTimer = null;
  }

  log(message) {
    if (this.verbose) {
      process.stderr.write(`[godot-agent-play] ${message}\n`);
    }
  }

  rememberOutput(line) {
    const trimmed = line.trimEnd();
    if (!trimmed) {
      return;
    }
    this.outputTail.push(trimmed);
    if (this.outputTail.length > 40) {
      this.outputTail.shift();
    }
  }

  tailText() {
    return this.outputTail.length > 0
      ? `\n--- last bridge output ---\n${this.outputTail.join("\n")}`
      : "";
  }

  describeTarget() {
    if (this.adapterPath) {
      const runtime = this.runtimePath ? `addon ${this.runtimePath}` : "bundled package runtime";
      return `adapter: ${this.adapterPath}, runtime: ${runtime}`;
    }
    return `scene: ${this.bridgeScene}`;
  }

  buildGodotArgs() {
    const args = ["--headless", "--path", this.projectDir, ...this.godotArgs];
    if (!this.adapterPath) {
      args.push(this.bridgeScene);
      return args;
    }
    let scriptPath = PACKAGE_BRIDGE_MAIN;
    if (this.runtimePath) {
      const relative = this.runtimePath.slice("res://".length);
      scriptPath = resolve(this.projectDir, relative);
      if (!existsSync(scriptPath)) {
        throw new Error(
          `Agent play addon runtime not found at ${scriptPath} (${this.runtimePath}). ` +
            "Install it with godot-agent-play install-addon <project>.",
        );
      }
    }
    args.push("--script", scriptPath, "--", `--adapter=${this.adapterPath}`);
    return args;
  }

  buildEnvironment() {
    const env = { ...process.env };
    if (this.strictAudit) {
      env.AGENT_PLAY_STRICT_AUDIT = "1";
    }
    const fixedFps = parseFixedFps(this.godotArgs);
    if (fixedFps !== null) {
      env.AGENT_PLAY_FIXED_FPS = String(fixedFps);
    }
    return env;
  }

  spawnBridge() {
    this.closing = false;
    this.outputTail = [];
    this.auditWarnings = [];
    this.runtimeKind = null;
    this.features = [];
    let godotArgs;
    try {
      godotArgs = this.buildGodotArgs();
    } catch (error) {
      this.ready = Promise.reject(error);
      this.ready.catch(() => {});
      return;
    }
    const child = spawn(this.godotPath, godotArgs, {
      cwd: this.projectDir,
      env: this.buildEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.readyResolve = resolveReady;
      this.readyReject = rejectReady;
    });
    // Rejections are surfaced through awaited requests; avoid unhandled rejection warnings.
    this.ready.catch(() => {});
    this.readyTimer = setTimeout(() => {
      this.fail(
        new Error(
          `Agent play bridge did not become ready within ${BRIDGE_READY_TIMEOUT_MS} ms ` +
            `(godot: ${this.godotPath}, ${this.describeTarget()}).${this.tailText()}`,
        ),
      );
      this.kill();
    }, BRIDGE_READY_TIMEOUT_MS);

    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => this.handleBridgeLine(line));
    const stderr = createInterface({ input: child.stderr });
    stderr.on("line", (line) => this.rememberOutput(line));
    // Stream errors surface through the child exit event and request callbacks; keep them from
    // becoming uncaught 'error' events when the bridge dies mid-request.
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      clearTimeout(this.readyTimer);
      if (!this.closing) {
        this.fail(new Error(`Failed to start Godot (${this.godotPath}): ${error.message}`));
      }
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) {
        // A stale process from before a kill/restart must not disturb the current bridge state.
        return;
      }
      this.child = null;
      clearTimeout(this.readyTimer);
      if (!this.closing) {
        this.fail(new Error(`Agent play bridge exited (code=${code}, signal=${signal}).${this.tailText()}`));
      }
    });
  }

  handleBridgeLine(line) {
    if (!line.startsWith(BRIDGE_PREFIX)) {
      this.rememberOutput(line);
      return;
    }
    let message;
    try {
      message = JSON.parse(line.slice(BRIDGE_PREFIX.length));
    } catch {
      this.rememberOutput(line);
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      this.rememberOutput(line);
      return;
    }
    if (message.ready === true) {
      if (message.protocolVersion !== PROTOCOL_VERSION) {
        this.fail(
          new Error(
            `Bridge protocolVersion ${message.protocolVersion} does not match server protocol ` +
              `${PROTOCOL_VERSION}; update godot-agent-play and addons/agent_play together.`,
          ),
        );
        this.kill();
        return;
      }
      if (typeof message.runtime === "string" && message.runtime.trim() !== "") {
        this.runtimeKind = message.runtime;
      }
      if (Array.isArray(message.features)) {
        this.features = message.features.filter((feature) => typeof feature === "string");
      }
      if (Array.isArray(message.warnings)) {
        this.auditWarnings = message.warnings;
        for (const warning of message.warnings) {
          const code = warning && typeof warning.code === "string" ? warning.code : "warning";
          const text =
            warning && typeof warning.message === "string" ? warning.message : JSON.stringify(warning);
          process.stderr.write(`[godot-agent-play] audit warning [${code}]: ${text}\n`);
        }
      }
      clearTimeout(this.readyTimer);
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
      return;
    }
    if (message.ready === false) {
      const detail = String(message.error ?? "unknown error");
      const suffix = detail.endsWith(".") ? "" : ".";
      this.fail(new Error(`Agent play bridge failed to start: ${detail}${suffix}${this.tailText()}`));
      this.kill();
      return;
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === true) {
        entry.resolve(message);
      } else {
        entry.reject(new Error(String(message.error ?? "Agent play bridge command failed.")));
      }
    }
  }

  fail(error) {
    clearTimeout(this.readyTimer);
    const rejectReady = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    if (rejectReady) {
      rejectReady(error);
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  kill() {
    this.closing = true;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Process already gone.
      }
    }
  }

  async request(command, params = {}, timeoutMs = 30000) {
    if (!this.child) {
      this.spawnBridge();
    }
    const ready = this.ready;
    await ready;
    const child = this.child;
    if (!child) {
      throw new Error("Agent play bridge is not running.");
    }
    const id = this.nextId++;
    const line = JSON.stringify({ id, cmd: command, ...params });
    this.log(`-> ${line.length > 200 ? `${line.slice(0, 200)}...` : line}`);
    return await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        const error = new Error(`Agent play bridge command '${command}' timed out after ${timeoutMs} ms.`);
        // A timed-out command would keep running in the bridge; reject every pending request and
        // restart it so state stays in sync.
        this.fail(error);
        this.kill();
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      child.stdin.write(`${line}\n`, (error) => {
        if (!error) {
          return;
        }
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(`Failed to send '${command}' to the agent play bridge: ${error.message}`));
        }
      });
    });
  }

  async close() {
    const child = this.child;
    this.closing = true;
    this.child = null;
    if (!child) {
      return;
    }
    await new Promise((resolveClose) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolveClose();
        }
      };
      child.once("exit", done);
      try {
        child.stdin.end();
      } catch {
        done();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Process already gone.
        }
        done();
      }, BRIDGE_CLOSE_GRACE_MS);
      timer.unref?.();
    });
  }
}
