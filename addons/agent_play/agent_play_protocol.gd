extends RefCounted

## Shared protocol limits and version constants for godot-agent-play.

const CURRENT_VERSION := 1
const RUNTIME_KIND := "gdscript"
## Register additive runtime features here (keep in sync with RUNTIME_FEATURES in
## mcp-server/src/protocol.js); the bridge advertises them in its ready handshake.
const FEATURE_IDS := ["choices", "maxTicks", "policyOptions", "bundledRuntime"]
const LINE_PREFIX := "@agent-play "
const MAX_STEP_TICKS := 1200
const DEFAULT_RUN_UNTIL_TIMEOUT_MS := 10000
const MIN_RUN_UNTIL_TIMEOUT_MS := 100
const MAX_RUN_UNTIL_TIMEOUT_MS := 60000
const MAX_RUN_UNTIL_TICKS := 36000
const MAX_REPLAY_TICKS := 36000
const MAX_SAFE_INTEGER := 9007199254740991
