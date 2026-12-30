export const SERVER_NAME = "godot-agent-play";
export const SERVER_VERSION = "0.1.1";
export const PROTOCOL_VERSION = 1;
export const REPLAY_SCHEMA_VERSION = 2;
export const OLDEST_REPLAY_SCHEMA_VERSION = 1;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
export const BRIDGE_PREFIX = "@agent-play ";

export const RUNTIME_KIND = "gdscript";

// Register each additive runtime feature here once (with the first package version that shipped it)
// and expose the same id in the bridge ready handshake, MCP initialize metadata, doctor output and
// `godot-agent-play capabilities`.
export const RUNTIME_FEATURES = Object.freeze([
  { id: "choices", since: "0.1.1" },
  { id: "maxTicks", since: "0.1.1" },
  { id: "policyOptions", since: "0.1.0" },
  { id: "bundledRuntime", since: "0.1.0" },
]);

export const MAX_STEP_TICKS = 1200;
export const MAX_REPLAY_TICKS = 36000;
export const MAX_VERIFY_REPEATS = 1000;
export const MIN_RUN_UNTIL_TIMEOUT_MS = 100;
export const MAX_RUN_UNTIL_TIMEOUT_MS = 60000;
export const DEFAULT_RUN_UNTIL_TIMEOUT_MS = 10000;
export const MAX_RUN_UNTIL_TICKS = 36000;

export const BRIDGE_READY_TIMEOUT_MS = 45000;
export const BRIDGE_CLOSE_GRACE_MS = 1500;
export const REPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_SAFE_SEED = Number.MAX_SAFE_INTEGER;
