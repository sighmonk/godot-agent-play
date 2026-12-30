extends RefCounted

## Shared protocol limits and version constants for godot-agent-play.

const CURRENT_VERSION := 1
const LINE_PREFIX := "@agent-play "
const MAX_STEP_TICKS := 1200
const DEFAULT_RUN_UNTIL_TIMEOUT_MS := 10000
const MIN_RUN_UNTIL_TIMEOUT_MS := 100
const MAX_RUN_UNTIL_TIMEOUT_MS := 60000
const MAX_RUN_UNTIL_TICKS := 36000
const MAX_REPLAY_TICKS := 36000
const MAX_SAFE_INTEGER := 9007199254740991
