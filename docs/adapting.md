# Adapting your game

`godot-agent-play` is generic: the harness, bridge, condition parser, replay format and MCP server
know nothing about your game. Your GDScript adapter owns the rules and decides how to start a seeded
run, normalize actions, apply one action per physics tick, capture an observation and create
policies.

## Supported Godot versions

The runtime is GDScript and requires Godot 4.3 or newer, with standard Godot or Godot .NET builds
on Windows, Linux and macOS. No .NET SDK or C# project is required for GDScript adapters; .NET/C#
projects can keep game rules in C# behind a GDScript adapter (see [C#/.NET games](#csharpnet-games)).

| Godot | Status | Notes |
| --- | --- | --- |
| 4.8.x standard or .NET | Supported (primary) | `Build & Test` runs 4.8.0 standard; the compatibility matrix also runs 4.8.0 standard and .NET. |
| 4.3.x – 4.7.x standard or .NET | Supported | 4.3 is the minimum floor and runs in CI (4.3.0 standard, Node 22 and 24); 4.4–4.7 are above the floor but not in CI. |
| 4.2.x and older 4.x | Not supported | Below the floor; the stdio bridge needs piped stdin support that Godot 4.2 lacks on Windows and rejects older engines at startup. |
| 3.x (legacy Mono) | Not supported | Different engine module and API. |

## Two launch paths, one code base

The runtime lives in `addons/agent_play/` and is never required to live inside your project:

- **No-addon runtime (default).** The MCP server launches the package copy of
  `agent_play_bridge_main.gd` with `godot --headless --path <project> --script <package>/addons/agent_play/agent_play_bridge_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd`.
  Only your adapter script and `project.godot` are touched in the project; no addon folder is added
  to the repository or export preset. The runner works the same way with
  `<package>/addons/agent_play/agent_play_runner_main.gd`.
- **Addon mode (optional).** `godot-agent-play install-addon <project>` copies the same GDScript
  files into `res://addons/agent_play/`. Pass
  `--runtime res://addons/agent_play/agent_play_bridge_main.gd` with `--adapter`, or author a bridge
  scene with `res://addons/agent_play/agent_play_bridge.gd` and use `--bridge-scene`.

Runtime modules load siblings dynamically from `get_script().resource_path.get_base_dir()` instead
of `preload("res://addons/...")`, which is what lets the same files run from either location. Follow
the same rule if you copy or extend runtime code.

## The adapter boundary

An adapter is a `Node` script implementing these methods (GDScript duck typing, no base class):

```gdscript
extends Node

func _ready() -> void:
    process_mode = Node.PROCESS_MODE_PAUSABLE

func get_manifest() -> Dictionary: ...
func is_run_active() -> bool: ...
func is_run_running() -> bool: ...
func start_run(seed: int) -> void: ...
func stop_run() -> void: ...
func release_inputs() -> void: ...
func normalize_action(action_json: String) -> Dictionary: ...
func apply_action(normalized_action_json: String) -> void: ...
func observe(tick: int) -> Dictionary: ...
func create_policy(name: String, options_json) -> Dictionary: ...
```

Result dictionaries:

- `normalize_action` returns `{"ok": true, "value": "<normalized action JSON>"}` or
  `{"ok": false, "error": "<user-facing message>"}`.
- `observe` returns `{"json": "<canonical observation JSON>", "numbers": {<metric>: <number>}, "texts": {<metric>: <string>}}`.
  `numbers` and `texts` default to `{}` when omitted but must provide every manifest metric.
  Adapters may also return an optional `"view"` value: an adapter-defined lightweight payload (for
  example already-rounded positions) that the harness forwards unchanged to policies. Policies
  should read `numbers`, `texts` and the optional `view` instead of re-parsing `json` on every tick;
  conditions only use `numbers` and `texts`. When a modal choice such as a level-up draft is
  pending, the canonical observation JSON may include a top-level `choices` array (see
  [Choices and drafts](#choices-and-drafts)); the harness validates it and exposes the parsed list
  to policies as `observation["choices"]`.
- `create_policy` receives `options_json` as a JSON string or `null` and returns
  `{"ok": true, "value": <policy object>}` or `{"ok": false, "error": "<message>"}`. A policy object
  has `decide(observation: Dictionary) -> String` returning action JSON (optionally normalized by
  the bridge through `normalize_action`).

### Lifecycle contract

- **`start_run(seed)`** resets all gameplay state deterministically for the seed and makes
  `is_run_active()` true. Set the running state true when the run accepts gameplay ticks (for
  example a `Running` state). The harness pauses the scene tree between calls, so `start_run` runs
  while the tree is paused and its game nodes may be paused.
- **`stop_run()`** tears down the active run and releases injected inputs. The harness calls it on
  `reset`, on `replay_verify`, on bridge shutdown and when a run is stopped.
- **`release_inputs()`** is idempotent and clears any pressed inputs / edge-trigger state between
  steps and on stop. The harness calls it while idle.
- **`is_run_running()`** is the harness pause gate. While it is false the harness keeps the tree
  paused and `run_until` reports the run as halted (`outcome: "halted"`), unless the observation has
  pending `choices` (a draft can report false while waiting for a pick and still be stepped by a
  policy). If a game pauses itself by toggling this state, resume by making it true again through
  the next action.
- **`normalize_action(action_json)`** validates one action JSON object and returns canonical JSON
  (fixed key order, normalized numbers, defaults filled in). Return `{"ok": false, "error": ...}`
  for invalid input. The bridge passes normalized actions back to `apply_action`, stores them in
  the replay and re-normalizes replay inputs during `replay_verify`, so normalization must be
  idempotent: normalizing an already normalized action must return identical JSON. The fixture
  quantizes components to six decimals and allows for that quantization noise (unit length tolerance
  `0.000002`) when checking the movement vector length so re-normalization is a no-op. Adapters that
  support choices accept the canonical top-level `choice` field here (zero-based index or option
  id) and may canonicalize it to the option id.
- **`apply_action(normalized)`** runs on the harness before the tick's physics frame and must not
  advance simulation state itself; gameplay nodes advance in their own `_physics_process` during
  the resulting fixed tick. Edge-triggered inputs such as a pause toggle belong here, using a
  previous-action flag that `release_inputs` clears. A pending choice is resolved here (clear the
  pending options, apply the selected option and resume `is_run_running()`); `release_inputs` must
  not clear a pending draft, which is game state rather than an input.
- **`observe(tick)`** returns canonical observation JSON plus the exact metric names declared in
  the manifest. Call it at tick 0 after `start_run`, then at the start of the physics frame after
  each applied tick. It must be a pure read of current state.
- **`create_policy(name, options_json)`** resolves the named policy with optional raw JSON options
  (an object or `null`). Reject unknown policies or invalid options with an error result string.

### Choices and drafts

Games with modal decisions (level-up augment drafts, item picks, upgrade menus) expose them through
two optional fields instead of a separate command:

- **Observation `choices`:** while a choice is pending, include a top-level `"choices"` array in the
  canonical observation JSON. Each entry is an object with a unique `"id"` (non-empty string, or
  non-negative integer) and optional string `"label"` and `"description"`; extra fields are allowed.
  Omit `choices` (or return `[]`) when nothing is pending. The harness validates the array and passes
  the parsed list to policies as `observation["choices"]`; the canonical JSON (including `choices`)
  is also stored in the replay trace. Bump the adapter's manifest `observationSchemaVersion` when
  you add choice fields.
- **Action `choice`:** declare a top-level `"choice"` property in the manifest `actionSchema` whose
  value is a zero-based integer index into the pending `choices` array or a string matching an
  option `id`. Normalize it in `normalize_action` (recommended: resolve indexes to the option id so
  the normalized action is stable and idempotent; reject unknown values with `{"ok": false,
  "error": ...}`) and resolve it in `apply_action` when the draft is pending.
- **Policy handling:** policies receive `observation["choices"]` and return an action with
  `"choice"` when the list is non-empty (the fixture's `chase_attack` policy has a `draftChoice`
  option defaulting to index `0`). `run_until` keeps stepping while choices are pending even when
  `is_run_running()` is false, so the policy can pick and the run continues. An action without
  `choice` is left to the adapter—the fixture keeps the draft pending and freezes simulation time
  until an option is chosen; an action with a `choice` that does not match a pending option fails
  the step with a clear error.
- **Replays:** normalized actions (with `choice`) and observation JSON (with `choices`) are already
  part of the replay envelope, so drafts replay and verify byte-for-byte without a schema change.
  Keep `choices` ordering and labels deterministic; the selected option should be recorded/canonical
  in normalized actions, not in nondeterministic fields.

The reference fixture triggers a one-time draft after the first kill: observation `state` becomes
`"Draft"` with `choices` `power`/`rapid`, `is_run_running()` is false until an option is chosen, and
the `first-draft` scenario picks `rapid` and continues to `kills >= 2` under a `maxTicks` budget.

### Timing and ordering

- `agent_play_harness.gd` is a `Node` with `process_mode = PROCESS_MODE_ALWAYS`. On `configure()`
  it reparents a `Node` adapter under itself, so the harness processes before the adapter and
  gameplay descendants in tree order.
- Make the adapter node (and its simulation descendants) `Pausable` so waiting between steps never
  advances the simulation. Do not use `Always` for gameplay nodes.
- Each harness step applies one normalized action, unpauses the tree when `is_run_running()` is
  true, lets the fixed physics tick run, then captures the observation at the start of the next
  physics frame. `step_completed` completes after that capture.
- The tree is paused while idle. Start/stop saves and restores the pause state that was active
  before `start`.
- Godot physics flushes overlapping `Area3D` callbacks before the node `_physics_process` phase. If
  your rules resolve competing hits, area damage or target selection, collect candidates and
  resolve them at `SceneTree.PhysicsFrame` (or equivalent deterministic point) with stable
  tie-breakers (combat order, sequence number, scene path) so replay results do not depend on
  physics overlap order.
- If gameplay also advances in `_process` or `SceneTreeTimer`s (session clocks, spawn timers, AI
  state, pickups), launch the bridge with a fixed process step by passing
  `--godot-arg=--fixed-fps --godot-arg=60` to the server (or `--fixed-fps 60` before `--script` for
  a headless runner). Without it process deltas follow wall-clock frame pacing and replay
  verification can diverge even when physics ticks are fixed; prefer moving gameplay timing into
  `_physics_process` or an injected tick clock where practical.

### Deterministic ordering checklist

Use this checklist when gameplay resolves hits, overlaps, damage, targeting or any other competing
event, and when you review replay failures:

- [ ] **Resolve competing hits at `SceneTree.PhysicsFrame`.** Godot flushes `Area3D`/`Area2D`
  overlap signals before the node `_physics_process` phase, in physics-engine order. Collect
  candidates during callbacks and resolve them at `SceneTree.PhysicsFrame` (or another explicitly
  ordered point) instead of acting immediately on overlap arrival order.
- [ ] **Sort candidates by stable keys.** Use combat/team order, a monotonic sequence number, scene
  path/name or another deterministic key. Never use instance IDs, hash/set/dictionary iteration
  order, physics overlap order or file-system order as tie-breakers; keep collections ordered and
  sort explicitly before resolving.
- [ ] **Use seeded RNG only.** Seed every `RandomNumberGenerator` (and any gameplay RNG state) in
  `start_run(seed)` and reset it in `stop_run()`/`release_inputs()`; never call unseeded
  `randf()`/`randi()` or rely on global RNG state that leaks between runs.
- [ ] **No `_Process`, frame delta or wall-clock gameplay.** Advance rules only in fixed
  `_physics_process` ticks with fixed values; do not use `_process`, `delta`-scaled rules,
  `Time.get_ticks_*`, `Time.get_datetime_*`, `OS.get_ticks_*` or `Engine.time_scale` for gameplay.
  If `_process` must remain, run with a fixed process step matching physics ticks (`--fixed-fps`).
- [ ] **Keep the fixed tick fixed.** Keep `Engine.physics_ticks_per_second` at the project setting
  and do not change `Engine.time_scale` at runtime; all gameplay timers/counters derive from ticks
  (or fixed `1.0 / physics_ticks_per_second` steps), and `SceneTreeTimer`s do not run while paused
  (`process_always = false` when used at all).
- [ ] **Emit canonical JSON from a pure `observe`.** Fixed key order, rounded numbers with invariant
  formatting (`agent_play_json.gd` or the fixture formatter), no unordered map/array output, and
  no state mutation in `observe(tick)`. Observations must stay byte-identical across Godot 4.3+
  and repeated runs.
- [ ] **Stress-check in CI.** Save a replay and run `verify-replay --repeat 10` in fast and
  real `--realtime` modes; a clean run must have no audit warnings and exit 0.

## Determinism audit

`AgentPlayHarness` audits the adapter subtree when it is configured and again at `start()`; the
bridge performs the same audit during startup and reports the warnings in its ready handshake and
through the `audit` command. Traversal is deterministic (siblings sorted by node name, full paths
relative to the adapter), warnings are deduplicated and keep their first-seen order, and no
wall-clock value is used for simulation logic. The MCP server prints startup warnings to stderr
and `agent_play_runner.gd` prints them as `AUDIT <code>: <message>` lines.

| Warning code | Trigger | Fix |
| --- | --- | --- |
| `adapter_not_pausable` | The adapter node is not `Node.PROCESS_MODE_PAUSABLE` (an `INHERIT` adapter inherits the harness `PROCESS_MODE_ALWAYS`). | Set `process_mode = Node.PROCESS_MODE_PAUSABLE` in the adapter's `_ready()`. |
| `always_process_mode` | A descendant of the adapter explicitly uses `PROCESS_MODE_ALWAYS`. | Make every gameplay node `PROCESS_MODE_PAUSABLE` (or `DISABLED`); only the harness and bridge need `Always`. |
| `process_gameplay` | A node in the adapter subtree (including the adapter) overrides `_process()` and no fixed process step is configured. | Move gameplay to `_physics_process`, or launch with `--godot-arg=--fixed-fps --godot-arg=<physics-ticks-per-second>` (equal to `Engine.physics_ticks_per_second`). |
| `time_scale` | `Engine.time_scale` is not `1.0`. | Restore `Engine.time_scale = 1.0` before agent play starts; do not animate time scale in gameplay rules. |
| `physics_ticks_override` | `Engine.physics_ticks_per_second` differs from the project setting `physics/common/physics_ticks_per_second`. | Keep the project's fixed physics rate; derive timing from ticks instead of changing the rate at runtime. |
| `fixed_fps_mismatch` | A fixed process FPS (for example from `--fixed-fps`) is set but differs from `Engine.physics_ticks_per_second`. | Use the same value for `--fixed-fps` and the project physics rate so `_process` and physics advance in lockstep. |
| `fixed_fps_invalid` / `fixed_fps_ignored` | The fixed-FPS argument has a non-positive/invalid value, or `--fixed-fps` appears after `--` where Godot ignores it as a user argument. | Pass a positive integer via `--godot-arg=--fixed-fps --godot-arg=60` (before the launcher/scene), matching physics ticks per second. |
| `observe_not_pure` (heuristic) | Calling `observe(0)` twice at the start of a run returns different JSON. | Make `observe(tick)` a pure read of current state; never mutate counters, timers or RNG in it. |
| `state_changed_while_paused` (heuristic) | The observation changes across idle paused physics frames after a step completes. | Remove `Always` gameplay nodes, `_process` mutations, `SceneTreeTimer`s with `process_always = true` and wall-clock/random fields from observations. |

The last two checks are best-effort heuristics sampled at tick 0 and during idle paused frames, not
on every tick; they complement the documented contract rather than replacing deterministic design
and replay checks. Warnings are advisory by default. Pass `--strict-audit` to the server or set
`AGENT_PLAY_STRICT_AUDIT=1` to make the bridge refuse to start (`{"ready":false,"error":"Determinism
audit failed in strict mode: ..."}`, exit code 1); `AgentPlayHarness.start()` also returns an error
when `audit_strict` is true and warnings exist. Run your checks with strict mode enabled in CI to
keep new traps out.

## Replay stability check

`verify-replay` resets the harness and replays the same saved replay `N` times, comparing every
observation byte-for-byte and reporting the first divergence/mismatch. It works with the default
no-addon runtime (`--project` + `--adapter res://...`), the addon runtime (`--runtime`) and
`--bridge-scene`, using the same server options (`--godot`, `--replays-dir`, `--godot-arg`,
`--strict-audit`, `--verbose`):

```powershell
# Replay by name from <project>/.agent-play/replays (or --replays-dir), fast mode, 10 repeats
node mcp-server/bin/godot-agent-play.js verify-replay first-kill --project C:\path\to\game --adapter res://AgentPlay/GameAdapter.gd --repeat 10

# Replay by path with real-time 60 Hz physics pacing
node mcp-server/bin/godot-agent-play.js verify-replay C:\path\to\game\.agent-play\replays\first-kill.json --project C:\path\to\game --adapter res://AgentPlay/GameAdapter.gd --realtime

# Addon runtime with strict determinism audit
node mcp-server/bin/godot-agent-play.js verify-replay first-kill --project C:\path\to\game --adapter res://AgentPlay/GameAdapter.gd --runtime res://addons/agent_play/agent_play_bridge_main.gd --repeat 10 --strict-audit
```

- `<name|path>`: a replay name (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, resolved to
  `<replays-dir>/<name>.json`) or a file path (contains a path separator, ends with `.json` or
  exists relative to the current directory).
- `--repeat N`: replays `N` times (default `1`, maximum `1000`); each attempt resets the harness and
  runs `replay_verify` against the saved trace, so any run-dependent divergence is caught.
- Both `schemaVersion` 1 and 2 replays are accepted; `schemaVersion` 2 metadata is checked against
  the active adapter before replaying (see [Manifest](#manifest) and
  [protocol.md](protocol.md#replay-format)).
- Default fast mode adds `--fixed-fps 60` to the Godot arguments unless you already passed
  `--fixed-fps` via `--godot-arg`; `--realtime` leaves Godot in real-time 60 Hz physics pacing.
  Both modes must produce the same bytes as the saved replay; `--realtime` is slower but exercises
  wall-clock-paced frames.
- `--strict-audit` fails (exit code 1) when startup or runtime audit warnings are present.
- Exit codes: `0` = all repeats match, `1` = usage, file, bridge or strict-audit error, `2` = replay
  mismatch/divergence. On success it prints a stable `PASS verify-replay ...` line; on mismatch it
  prints `FAIL verify-replay ... repeat=<i>/<N> mode=<fast|realtime> mismatch at tick <t>` followed
  by `expected:` and `actual:` observation JSON lines. These exit codes and lines are the CI hooks
  (for example run `verify-replay --repeat 10` and `--realtime` as a pipeline step).

## Performance and benchmarking

The runtime is optimised for long headless runs and repeated replay verification while keeping
deterministic output byte-identical:

- **Policies should not parse observation JSON every tick.** Read `numbers` and `texts` for metrics
  and the optional `view` payload for adapter-defined data that is not a declared metric. The
  reference fixture exposes rounded positions in `view` and `ChaseAttackPolicy` uses it with a JSON
  fallback when `view` is absent. Conditions use `numbers` and `texts` directly.
- **Large traces stay bounded by the protocol limits.** `step` accepts up to 1200 actions per call;
  `replay`/`replay_verify` cap at 36000 ticks. Pass `trace: true` only when the per-tick observations
  are needed in the response: the trace grows with ticks and adds JSON payload to every response.
- **Cached and canonical helpers are shared.** The bridge serializes `manifest`/`scenarios` once at
  startup, reuses the request parser, caches the last normalized action (common for hold actions and
  policies) and builds/parses replay entries with the canonical JSON helpers. Adapters get the same
  canonical format through `agent_play_json.gd` without duplicating serializers.

### Tick pacing and fast deterministic runs

By default the harness drives fixed physics ticks at the project rate (60 Hz) in real time: `step`
batches and `run_until` wait for wall-clock physics frames, matching `run_until`'s real-time
`timeoutMs` semantics. For long scenarios that must be reproducible regardless of machine load, use
`run_until`'s `maxTicks` budget (or a scenario's `maxTicks`) instead of—or alongside—`timeoutMs`:
the run stops with `outcome: "maxTicks"` after exactly that many simulation ticks while still
reporting `ticksRun` and `elapsedMs`. `maxTicks` accepts 1–36000 ticks (10 simulated minutes at
60 Hz) and replays hold up to 36000 ticks, so long timeline beats such as a 5:00 beat (18000 ticks)
fit in a scenario and verify byte-for-byte. For long runs, combine `maxTicks` with `--fixed-fps 60`
(or the runner's `--fixed-fps` / `verify-replay` fast mode) so CI does not wait in real time; the
tick budget alone still bounds the run deterministically. Passing `--fixed-fps 60` before the
launcher or scene decouples frames from the wall clock so simulation runs as fast as the CPU allows
while keeping the same fixed delta and observation/action/replay bytes:

```powershell
# Fast-forward through MCP with the bundled runtime
node mcp-server/bin/godot-agent-play.js --project . --adapter res://Fixture/FixtureAdapter.gd --godot-arg=--fixed-fps --godot-arg=60

# Fast-forward through the headless runner
godot --headless --fixed-fps 60 --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=first-kill
```

`verify-replay` adds `--fixed-fps 60` automatically in its default fast mode (`--realtime` keeps
wall-clock pacing). Trade-offs:

- Use `--fixed-fps 60` only for adapters whose gameplay is deterministic fixed-tick code with no
  `_process`/wall-clock rules (the determinism audit flags `process_gameplay`, `time_scale` and
  pause-state mutation). It is an opt-in speed path; the default remains real-time 60 Hz.
- Wall-clock `run_until` timeouts still apply in fast mode when `timeoutMs` is given, and the tick
  cap (`ceil(timeoutMs / 1000 * physicsTicksPerSecond) + 2`) bounds steps so a stalled run cannot
  loop forever. Use `maxTicks` for tick-based budgets that do not depend on wall clock; when both
  are given the first limit reached wins. Fast mode does not change `run_until`/`replay` result
  fields or replay bytes; keep scenario and replay checks on real-time pacing when they are meant
  to exercise wall-clock limits.
- Fast mode is intended for CPU-bound `step` batches, policy sweeps and replay verification; it does
  not bypass the fixed physics tick contract.

### Benchmark command

Run the repeatable benchmark against the fixture (it uses fast mode by default and reports bridge
latency, `step` batch throughput, `run_until` policy throughput, `replay`/`replay_verify` at 7200
ticks, Node memory/GC pressure and CPU):

```powershell
# Full benchmark with generous smoke thresholds (used in CI Build & Test)
node mcp-server/scripts/benchmark.mjs --smoke

# Machine-readable JSON report
node mcp-server/scripts/benchmark.mjs --json

# Real-time pacing with smaller workloads for wall-clock latency checks
node mcp-server/scripts/benchmark.mjs --realtime --step-batches 1 --step-ticks 120 --run-until-ticks 120 --replay-ticks 120
```

The benchmark starts one bridge (`--project`, `--adapter`, `--godot`, `--godot-arg` options match
the server), measures cached `manifest` and `observe` request round-trips, step batches (array and
repeated action), `run_until` with `chase_attack` over 1800 ticks, replay save and `replay_verify`
over 7200 ticks, and checks replay parity. `--smoke` enforces generous lower bounds on ticks/second
and an upper bound on observe latency so CI catches catastrophic regressions without wall-clock
flakiness; tune workload sizes with `--step-ticks`, `--step-batches`, `--run-until-ticks`,
`--replay-ticks`, `--observe-iterations` and `--manifest-iterations`. Use `--realtime` to measure
60 Hz wall-clock pacing (use small tick counts there).

Reference numbers from issue #15 on Windows (Node.js 24, Godot 4.8.0 .NET console executable) show
the intended scale; treat them as indicative, not a performance gate (shared-machine runs vary, and
paired before/after runs on the same load show the same direction):

| Benchmark phase (`--smoke` defaults) | Before | After |
| --- | --- | --- |
| Cached `manifest` request mean | 0.57–0.83 ms | 0.15–0.25 ms |
| `step` array batch (2400 ticks) | ~10.5k–18.2k ticks/s | ~16.8k–21.9k ticks/s |
| `step` repeated action (2400 ticks) | ~27k–47.7k ticks/s | ~41k–61.2k ticks/s |
| `run_until` `chase_attack` (1800 ticks) | ~7.7k–13.4k ticks/s | ~10.4k–19.8k ticks/s |
| `replay` build/save (7200 ticks) | ~8.4k–12.3k ticks/s (586–861 ms) | ~37.8k–49.7k ticks/s (134–190 ms) |
| `replay_verify` (7200 ticks) | ~3.7k–6.6k ticks/s (1093–1966 ms) | ~9.5k–14.5k ticks/s (504–761 ms) |

## Manifest

`get_manifest()` returns a protocol-shaped dictionary (camelCase keys). The bridge validates it
before readiness and the MCP server validates it again before building tools:

- `name`, `description`, `protocolVersion` (`1`), `observationSchemaVersion` (positive integer,
  owned by your adapter), `actionSchema` and `observationSchema` (JSON schema objects),
  `defaultPolicy` (string or `null`, must exist in `policies`).
- `metrics`: array of `{"name", "kind", "description"}` entries. Names are unique identifiers
  (letters, digits, underscore; `and`/`or` reserved), kind is `"number"` or `"text"`, and every
  metric must be emitted by `observe`.
- `policies`: array of `{"name", "description", "optionsSchema"?}` entries with unique names.
- `scenarios`: array of
  `{"id", "description", "seed", "policy", "condition", "timeoutMs"?, "maxTicks"?, "options"?}`
  entries with unique ids. Declare `timeoutMs` (100–60000), `maxTicks` (1–36000), or both; a tick
  budget is the wall-clock-independent option for long scenarios. `options` is a JSON object.
  Conditions are parsed and validated at bridge startup.

`agent_play_manifest.gd` performs the validation; `agent_play_json.gd` provides the canonical JSON
encoder shared by the bridge and fixture.

Replays saved with `schemaVersion` 2 record the manifest `name`, `protocolVersion`,
`observationSchemaVersion` and the SHA-256 of the canonical `to_json()` manifest as `manifestHash`.
Any manifest change (schemas, metrics, policies, scenarios, descriptions) changes the hash;
`replay_verify` then rejects older replays with an actionable error before replaying, so re-record
replays after changing the manifest. `schemaVersion` 1 replays have no metadata and remain readable.

### Reference manifest

`Fixture/FixtureAdapter.gd` declares:

| Metric | Kind | Meaning |
| --- | --- | --- |
| `state` | text | `Running`, `Paused` or `Draft` |
| `tick` | number | Harness tick of the observation |
| `time` | number | Simulated seconds elapsed while running |
| `kills` | number | Enemies defeated |
| `enemyHealth` | number | Current enemy health |
| `distance` | number | Player-to-enemy distance |

Policies are `chase_attack` (options `stopDistance`, default `0.5`, and `draftChoice`, default
index `0`) and `idle`; scenarios are `idle-2s`, `first-kill` and `first-draft` (a `maxTicks: 600`
scenario that picks the `rapid` draft option and continues to `kills >= 2`). The fixture's
observation schema version is `2` (it adds `Draft` and optional `choices`).

## Conditions

Conditions are boolean expressions over manifest metrics:

- Number metrics support `==`, `!=`, `<`, `<=`, `>`, `>=` with invariant-culture numbers.
- Text metrics support `==` and `!=` with a bare or quoted value (case-insensitive).
- `and` binds tighter than `or`; parentheses group; keywords and metric names are
  case-insensitive; nesting depth is limited to 32.
- Invalid conditions return a parse error with a position; an unknown metric/operator or a missing
  metric in an observation is an error, not a silent false.

Examples: `"time >= 2 or state != \"Running\""`, `"kills >= 3 and enemyHealth <= 0"`.

## Installing and updating

The default no-addon runtime always uses the same repository revision as the MCP server, so there is
no version skew to manage. If you choose addon mode, pick one distribution method so the addon
version stays pinned:

- **Godot Asset Store:** install *Agent Play: Test your game!* from the editor's **Asset Store** tab
  (search for "Agent Play"), or download `godot-agent-play-vX.Y.Z-asset-store.zip` from the
  [GitHub Release](https://github.com/sighmonk/godot-agent-play/releases) and import it. The store
  copies the runtime into `res://addons/agent_play/`; there is no `plugin.cfg` and nothing appears in
  **Project Settings → Plugins**. The addon archive does not include the Node MCP server or CLI:
  download those from the same release and launch the runtime with
  `--runtime res://addons/agent_play/agent_play_bridge_main.gd` (or author a bridge scene). Update
  the addon through the store and keep the MCP server version and protocol matched. Listing fields,
  archive layout and update steps are in [asset-store.md](asset-store.md).
- **Installer copy:** copy the addon from the npm package
  (`npx -y godot-agent-play@X.Y.Z install-addon <project>`; after
  `npm install -g godot-agent-play@X.Y.Z` the shorter `godot-agent-play install-addon <project>`
  works too), a pinned release artifact or a checked-out release of this repository
  (`node mcp-server/bin/godot-agent-play.js install-addon <project>`). Pin `X.Y.Z` to the release
  version you use for the MCP server; running both from the same version keeps them on one
  package. Use `--force` to replace an existing copy. `install-addon` writes
  `addons/agent_play/agent_play_install.json` with the package version, `protocolVersion` and
  SHA-256 checksums/sizes for every installed file; commit that manifest with the addon folder.
  Update the pin with `update-addon <project>`, which validates the manifest and atomically
  replaces `addons/agent_play/` with the bundled copy while preserving unrelated folders under
  `addons/`. Install and pinned update commands for npm and tagged releases are in
  [development.md](development.md#releases-and-versioning).
- **Submodule/subtree:** add this repository as a git submodule or vendor copy at a pinned
  tag/commit and expose `addons/agent_play` in your project; update the pin deliberately and re-run
  the bridge checks.

`update-addon` works offline against the CLI package you run it from: the target version is that
package's version (`SERVER_VERSION` / `package.json`), so `--version <x.y.z>` is accepted only when
it matches the bundled version. To move to a newer release, run the new version's `update-addon` —
for example `npx -y godot-agent-play@X.Y.Z update-addon <project>`, or unpack the new release
artifact and run its `update-addon` (or `install-addon --force`).
Use `--check` for a read-only validation report or `--dry-run` to see the planned replacement
without writing `addons/agent_play/`:

```powershell
npx -y godot-agent-play@X.Y.Z update-addon C:\path\to\your\game --check
npx -y godot-agent-play@X.Y.Z update-addon C:\path\to\your\game
npx -y godot-agent-play@X.Y.Z update-addon C:\path\to\your\game --json
```

Human output shows the installed pin and validity (version, checksum/layout issues and file count),
the target version, the action (`up-to-date`, `update-available`, `repair-needed`, `would-update`,
`would-repair` or `updated`), preserved unrelated addon folders and next verification steps. With
`--json` the result has `ok`, `command` (`"update-addon"`), `updated`, `action`,
`installedVersion`, `targetVersion`, `before`, `after`, `preservedAddons` and `nextSteps`; failures
print `{ "ok": false, "command": "update-addon", "error": "..." }` and exit 1. `--check` exits 1 when
the installed copy is missing a manifest, corrupt, or not at the target version; `--dry-run` exits 0
after validating the bundled source.

Do not mix an addon version with an incompatible MCP server protocol version: update both from the
same repository revision and confirm the bridge handshake reports the expected `protocolVersion`
(currently `1`). After updating, run your sandbox/runner checks and `list_scenarios` + one replay
save/load through the MCP server. `schemaVersion` 2 replays record the adapter manifest hash;
`schemaVersion` 1 replays remain readable but carry no metadata to check against the adapter.

## Scaffolding an adapter

Generate a standalone GDScript adapter skeleton and setup checklist (no addon install required):

```powershell
node mcp-server/bin/godot-agent-play.js init-adapter C:\path\to\your\game --name MyGameAdapter
```

Use `godot-agent-play ...` instead of `node mcp-server/bin/godot-agent-play.js` when the CLI is on
`PATH`. `--name` sets the script file and adapter name (default `GameAdapter`; it must be a valid
GDScript identifier) and `--force` overwrites files generated by an earlier run; without `--force`
the command refuses to overwrite existing files.

`init-adapter` writes into the project:

| File | Contents |
| --- | --- |
| `AgentPlay/<Name>.gd` | Self-contained `Node` adapter: manifest, seeded lifecycle, action normalization, observation JSON and metrics, policy factory and fixed-tick gameplay hooks, each with TODOs |
| `AgentPlay/README.md` | Setup checklist for both launch paths, optional editor scene steps, runner and replay verification commands, and export exclusions |

The command never creates or edits `*.tscn`, `project.godot`, `.godot/` or any other editor-owned
file. The generated adapter parses and answers the bridge handshake with the placeholder manifest
(`my_game`, `idle` policy, `idle-2s` scenario); replace the TODOs with game rules, keep the manifest
and observation metrics in sync, then verify scenarios and replays.

### One-command setup with `init`

`init` wraps the same scaffold and writes the starter files an adopter needs in one step:

```powershell
node mcp-server/bin/godot-agent-play.js init --project C:\path\to\your\game --client copilot
```

| Path | Contents |
| --- | --- |
| `AgentPlay/<Name>.gd` | Adapter template from the scaffold (default `GameAdapter`; use `--name <Name>` to change it) |
| `AgentPlay/README.md` | Setup checklist, including the exact Godot editor steps for the optional bridge scene |
| `AgentPlay/mcp-client-config.json` | MCP client snippet for `--client` (default `generic`; `.toml` for `codex`); merge or copy it using [clients.md](clients.md) |
| `.gitignore` | Adds `.agent-play/` when it is not already ignored |

Without `--force`, `init` refuses to overwrite existing generated files; the `.gitignore` entry is
only appended when missing and never rewrites other lines. It never creates `*.tscn`,
`project.godot` or other editor-owned files: the bridge-scene steps are documentation for the Godot
editor, not generated scenes. Add `--json` for a machine-readable result with `ok`, `command`
(`"init"`), `adapterPath`, `client`, `files` (each with `path`, `kind` and `action`), `gitIgnore`,
`clientConfig` (`path`, `format`, `hint`, `text`) and `nextSteps`; failures with `--json` print
`{ "ok": false, "command": "init", "error": "..." }` and exit 1. Run the CLI with
`npx -y godot-agent-play@X.Y.Z`, from a global npm install, from a pinned release archive or from
this checkout (see [development.md](development.md#releases-and-versioning)); copy-paste configs and
client-specific locations are in [clients.md](clients.md).

## Doctor diagnostics

Run `doctor` before wiring an MCP client or after changing the adapter, bridge scene, addon copy or
Godot installation:

```powershell
node mcp-server/bin/godot-agent-play.js doctor --project C:\path\to\your\game --adapter res://AgentPlay/GameAdapter.gd
node mcp-server/bin/godot-agent-play.js doctor --project C:\path\to\your\game --bridge-scene res://AgentPlay/Bridge.tscn --godot C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe --json
```

Options mirror the server (`--project`, `--adapter`, `--runtime`, `--bridge-scene`, `--godot`,
`--replays-dir`, `--godot-arg`, and the `AGENT_PLAY_*` / `GODOT_*` environment defaults) plus
`--json`. Checks run in order:

- `node`: Node.js major version 22 or newer.
- `godot`: runs `<godot> --version` and requires Godot 4.3+ (standard or .NET).
- `project`: `project.godot` exists in the project directory.
- `adapter` or `bridge-scene`: the adapter script exists, or the bridge scene exists and references
  `agent_play_bridge.gd`. Missing files report the exact editor or `init` step that fixes them.
- `runtime` (when `--runtime` is used): the launcher script exists.
- `addon`: not installed is optional in the default no-addon mode and required with `--runtime`.
  When present, validates `agent_play_install.json`, layout/checksums and compares the installed
  version with the bundled `SERVER_VERSION`. The package's own source checkout is accepted without
  an install manifest.
- `bridge`: starts the real bridge handshake, validates the manifest with the MCP server
  (`protocolVersion` 1, schemas, metrics, policies, scenarios) and lists tools, policies and
  scenarios. If a prerequisite check failed, the handshake is reported as a skipped failure.
- `replays`: the replay directory exists and is writable, or its nearest existing parent is writable
  so `save_replay` can create it. The check does not leave files behind.
- `git-ignore`: warns when the replay directory is inside the project but not ignored by `.gitignore`
  or `.git/info/exclude`.
- `export`: warns when `export_presets.cfg` is missing or a preset does not exclude `AgentPlay/*`,
  `addons/agent_play/*` (when the addon is present) and a bridge scene outside `AgentPlay/`.

Human output prints `[ok]`, `[warn]` or `[fail]` per check, a `Fix:` line for failures and actionable
warnings, a `Capabilities` block (package version, protocol, replay schema, runtime kind and
supported feature identifiers), bridge details (`Runtime`, `Features`, `Tools`, `Policies`,
`Scenarios`) and a summary. Exit code is 0 when no check fails and 1 otherwise; warnings alone exit
0.

With `--json` the command prints only JSON to stdout:

```json
{
  "ok": true,
  "command": "doctor",
  "version": "0.1.1",
  "capabilities": {
    "name": "godot-agent-play",
    "version": "0.1.1",
    "protocolVersion": 1,
    "replaySchemaVersion": 2,
    "oldestReplaySchemaVersion": 1,
    "runtime": "gdscript",
    "features": ["choices", "maxTicks", "policyOptions", "bundledRuntime"]
  },
  "projectDir": "C:\\path\\to\\your\\game",
  "mode": "adapter",
  "checks": [
    { "id": "node", "status": "ok", "message": "Node.js v24.22.3 meets the >= 22 requirement." },
    { "id": "export", "status": "warn", "message": "No export_presets.cfg found; ...", "fix": "..." }
  ],
  "summary": { "ok": 8, "warn": 1, "fail": 0 },
  "addon": {
    "present": false,
    "installedVersion": null,
    "targetVersion": "0.1.1",
    "valid": false,
    "upToDate": false,
    "optional": true
  },
  "bridge": {
    "ready": true,
    "protocolVersion": 1,
    "runtime": "gdscript",
    "features": ["choices", "maxTicks", "policyOptions", "bundledRuntime"],
    "manifest": { "name": "fixture", "protocolVersion": 1, "observationSchemaVersion": 2 },
    "tools": ["reset", "observe", "step", "run_until", "list_scenarios", "save_replay", "load_replay"],
    "policies": ["chase_attack", "idle"],
    "scenarios": ["idle-2s", "first-kill", "first-draft"]
  }
}
```

Each check has `id`, `status` (`ok`, `warn` or `fail`), `message` and an optional `fix`; `summary`
counts statuses. On failure `ok` is false, `bridge.ready` is false when the handshake ran and failed,
and `bridge` is `null` when the handshake was skipped because an earlier check failed. Argument
errors with `--json` print `{ "ok": false, "command": "doctor", "error": "..." }` and exit 1.
Client setup after `doctor` passes is covered in [clients.md](clients.md); install and update
commands for the npm package and release archives are in
[development.md](development.md#releases-and-versioning).

## Authoring the bridge scene (optional addon mode)

Do not create or edit `.tscn` files by hand; Godot owns scenes. Only needed if you prefer an
editor-authored scene over `--adapter`; the default runtime needs no scene. In the Godot editor:

1. Copy the addon into your project (run `npx -y godot-agent-play@X.Y.Z install-addon <project>`,
   `godot-agent-play install-addon <project>` after a global npm install, or
   `node mcp-server/bin/godot-agent-play.js install-addon <project>` from this repository; use
   `--force` to replace an existing copy).
2. Create a new scene whose root is a `Node` and attach
   `res://addons/agent_play/agent_play_bridge.gd` (the exported `adapter_path` can point to the
   adapter, or the bridge finds a direct child implementing the adapter methods).
3. Add a child `Node` and attach your adapter script (for example
   `res://AgentPlay/MyGameAdapter.gd` from `init-adapter`). The bridge finds the first direct child
   with the adapter methods, reparents it under the harness and validates its manifest in `_ready`.
4. Save the scene (for example `res://AgentPlay/Bridge.tscn`) and pass
   `--bridge-scene res://AgentPlay/Bridge.tscn` (or `AGENT_PLAY_BRIDGE_SCENE`) to the MCP server
   instead of `--adapter`.

The bridge reads JSON commands from stdin, writes `@agent-play <json>` lines to stdout and ignores
other stdout lines as game logs. The first line is the readiness handshake. See
[protocol.md](protocol.md) for shapes, launch commands and errors.

## Real-game adaptation notes

The reference fixture is the smallest complete adapter. A real game follows the same shape:

1. **Write the manifest first.** Declare the action schema, observation schema, condition metrics,
   policies with option schemas and deterministic scenarios with stable seeds. The bridge validates
   the manifest and every scenario condition at startup.
2. **Make reset hooks deterministic.** `start_run(seed)` seeds all gameplay RNGs, spawners and
   session clocks and resets entities, score and timers; `stop_run()` frees generated nodes and
   clears managers so nothing leaks into the next run.
3. **Map inputs without advancing state.** `apply_action` writes normalized inputs into a player
   input object or queue; gameplay advances only in fixed physics ticks. Pause toggles are rising
   edge triggered and cleared by `release_inputs()`.
4. **Keep simulation fixed.** Move gameplay timing into `_physics_process` with fixed values, avoid
   wall-clock time and frame `delta` for rules, and use stable ordering for contacts and target
   selection. If `_process` still drives gameplay, pass `--godot-arg=--fixed-fps --godot-arg=60`
   (or `--fixed-fps 60` for the runner).
5. **Keep JSON canonical.** Emit fixed key order and rounded numbers (see `agent_play_json.gd` and
   `FixtureAdapter.gd`); replay verification compares observation strings byte-for-byte.
6. **Verify end to end.** Run the sandbox/runner, then `list_scenarios`, `run_until` for each
   scenario, `save_replay` + `load_replay` (`matches: true`, `firstDifference: null`) and repeated
   runs with identical traces; `godot-agent-play test` covers all manifest scenarios and golden
   replays in one command.

## C#/.NET games

The runtime and adapter contract are GDScript, but a Godot 4 .NET project can keep its game rules
in C# behind a small GDScript adapter that delegates to a C# host node. The bridge, harness,
conditions, policies and replay format stay unchanged; the adapter is the same eleven-method
facade, with a GDScript shim forwarding to C#.

- **GDScript adapter -> C# host facade.** `GameAdapter.gd` is the adapter passed to `--adapter` (or
  attached to a bridge scene). In `_ready()` it instantiates `GameHost.cs` with
  `load("res://AgentPlay/GameHost.cs").new()` and adds it as a child; every adapter method calls the
  C# method by its PascalCase name (`_host.GetManifest()`, `_host.Observe(tick)`, ...). The C# class
  name must match its file name and derive from `Node` (or another `GodotObject`).
- **Interop signatures.** Only Variant-compatible values cross the boundary:
  `Godot.Collections.Dictionary`, `Godot.Collections.Array`, `string`, `bool`, `int`/`long`,
  `float`/`double` and `GodotObject` subclasses. Do not use `System.Collections.Generic.Dictionary`
  or custom C# classes in methods called from GDScript; return `Godot.Collections.Dictionary` for
  result dictionaries and strings for JSON. `options_json` arrives as a JSON string or `null`, so
  coalesce it to a string (`""` when empty) before passing it to C#.
- **Policies need a GDScript `decide`.** The harness checks `policy.has_method("decide")` and calls
  `policy.decide(observation)`. A C# `Decide(...)` method is exposed under its C# name, not as
  GDScript `decide`, so keep a small GDScript `HostPolicy extends RefCounted` wrapper (below) that
  calls `_host.Decide(policy, observation)`; validate policy names and options in C# `CreatePolicy`.
- **Pause and choice stepping.** The adapter and host must be `PROCESS_MODE_PAUSABLE` so the harness
  can freeze the tree between steps. `IsRunRunning()` is the pause gate: return `false` when the run
  is over and `run_until` stops with `outcome: "halted"`. For modal choices, put a top-level
  `choices` array in the observation JSON while a choice is pending and return `false` from
  `IsRunRunning()`: `run_until` keeps stepping while `choices` is present, `ApplyAction` consumes
  the selected `choice`, and `ReleaseInputs()` must not clear the pending choice because it is game
  state, not an input. Edge-triggered inputs such as pause use a previous-action flag cleared by
  `ReleaseInputs()`.
- **Canonical JSON and replay re-encoding.** `Observe` returns the exact observation string in
  `"json"`. `replay_verify` parses each stored observation and re-encodes it with
  `agent_play_json.gd` before comparing bytes, so the C# string must already match that canonical
  form: fixed key order, whole numbers without `.0` (`1`, not `1.0`), `-0` as `0`, half-to-even
  rounding to six decimals with trailing fractional zeros stripped, and only standard JSON escapes.
  In `System.Text.Json`, set `Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping` (from
  `System.Text.Encodings.Web`) on your `JsonSerializerOptions` for string fields: the default
  encoder writes `+`, `<`, `>`, `&` and non-ASCII characters as `\uXXXX`, which Godot's canonical
  encoder does not, so a run that repeats identically fails `replay_verify` with a
  `firstDifference` at the first such observation. The example builds observation strings
  directly; use the `Number` helper below for every non-integer number, keep observation numbers
  below `1e9` (or integer) and avoid non-printable characters in strings, where
  `agent_play_json.gd` and `System.Text.Json` can still differ.
- **Fixed ticks and ramps.** Put gameplay rules in `_PhysicsProcess` at the fixed 60 Hz tick, as in
  the example. A time-based ramp or interpolation in `_Process` uses wall-clock frame delta and is
  not deterministic unless the process step is fixed: the determinism audit flags a C# host that
  overrides `_Process` with `process_gameplay` when no fixed step is configured. Launch with
  `--godot-arg=--fixed-fps --godot-arg=60` on the MCP server, `test` or `verify-replay` (which also
  sets `AGENT_PLAY_FIXED_FPS`, satisfying the audit), or use `--fixed-fps=60` for direct runner
  invocations (the `=` form is visible to the audit), matching `Engine.physics_ticks_per_second`.
  Build the .NET assembly first (`dotnet build`, or open the project in the Godot editor once):
  headless runs load the compiled assembly, and an unbuilt `GameHost.cs` cannot be instantiated.
  The audit walks the adapter subtree (including the C# host) for process modes and `_process`,
  but it cannot read C# source: keep seed/RNG and wall-clock rules deterministic in C# yourself.

`AgentPlay/GameHost.cs` — the C# host node with a minimal ramp, manifest, observation,
normalization, action application and policy:

```csharp
using System;
using System.Globalization;
using System.Text.Json;
using Godot;

public partial class GameHost : Node
{
    private bool _active;
    private long _seed;
    private int _simTicks;
    private double _direction;
    private double _position;

    public override void _Ready() => ProcessMode = ProcessModeEnum.Pausable;

    public override void _PhysicsProcess(double delta)
    {
        if (!_active)
        {
            return;
        }
        _simTicks++;
        _position += _direction * 0.1;
    }

    public Godot.Collections.Dictionary GetManifest() => new()
    {
        ["protocolVersion"] = 1,
        ["name"] = "csharp-ramp",
        ["description"] = "Minimal C# host behind a GDScript adapter.",
        ["observationSchemaVersion"] = 1,
        ["defaultPolicy"] = "drift",
        ["actionSchema"] = new Godot.Collections.Dictionary
        {
            ["type"] = "object",
            ["additionalProperties"] = false,
            ["properties"] = new Godot.Collections.Dictionary
            {
                ["dir"] = new Godot.Collections.Dictionary
                {
                    ["type"] = "number",
                    ["minimum"] = -1,
                    ["maximum"] = 1,
                },
            },
        },
        ["observationSchema"] = new Godot.Collections.Dictionary
        {
            ["type"] = "object",
            ["required"] = new Godot.Collections.Array
            {
                "schemaVersion", "tick", "seed", "time", "position",
            },
        },
        ["metrics"] = new Godot.Collections.Array
        {
            Metric("time", "Simulated seconds elapsed."),
            Metric("position", "Position along the ramp."),
        },
        ["policies"] = new Godot.Collections.Array
        {
            new Godot.Collections.Dictionary { ["name"] = "drift", ["description"] = "Hold dir=1." },
        },
        ["scenarios"] = new Godot.Collections.Array
        {
            new Godot.Collections.Dictionary
            {
                ["id"] = "ramp-5s",
                ["description"] = "Drift for five simulated seconds.",
                ["seed"] = 7,
                ["policy"] = "drift",
                ["condition"] = "time >= 5",
                ["maxTicks"] = 300,
            },
        },
    };

    public bool IsRunActive() => _active;

    public bool IsRunRunning() => _active;

    public void StartRun(long seed)
    {
        _seed = seed;
        _simTicks = 0;
        _direction = 0.0;
        _position = 0.0;
        _active = true;
    }

    public void StopRun()
    {
        _active = false;
        ReleaseInputs();
    }

    public void ReleaseInputs() => _direction = 0.0;

    public Godot.Collections.Dictionary NormalizeAction(string actionJson)
    {
        try
        {
            using var document = JsonDocument.Parse(actionJson);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return Fail("Action must be a JSON object.");
            }
            double direction = 0.0;
            foreach (var property in root.EnumerateObject())
            {
                if (property.Name != "dir")
                {
                    return Fail($"Unknown action field '{property.Name}'.");
                }
                if (
                    property.Value.ValueKind != JsonValueKind.Number
                    || !property.Value.TryGetDouble(out direction)
                    || direction < -1.0
                    || direction > 1.0
                )
                {
                    return Fail("Action field 'dir' must be a number between -1 and 1.");
                }
            }
            return new Godot.Collections.Dictionary
            {
                ["ok"] = true,
                ["value"] = "{\"dir\":" + Number(direction) + "}",
            };
        }
        catch (JsonException)
        {
            return Fail("Action is not valid JSON.");
        }
    }

    public void ApplyAction(string normalizedActionJson)
    {
        if (!_active)
        {
            return;
        }
        using var document = JsonDocument.Parse(normalizedActionJson);
        _direction = document.RootElement.GetProperty("dir").GetDouble();
    }

    public Godot.Collections.Dictionary Observe(int tick)
    {
        double time = _simTicks / 60.0;
        string json =
            "{\"schemaVersion\":1"
            + ",\"tick\":" + tick.ToString(CultureInfo.InvariantCulture)
            + ",\"seed\":" + _seed.ToString(CultureInfo.InvariantCulture)
            + ",\"time\":" + Number(time)
            + ",\"position\":" + Number(_position)
            + "}";
        return new Godot.Collections.Dictionary
        {
            ["json"] = json,
            ["numbers"] = new Godot.Collections.Dictionary { ["time"] = time, ["position"] = _position },
            ["texts"] = new Godot.Collections.Dictionary(),
        };
    }

    public Godot.Collections.Dictionary CreatePolicy(string name, string optionsJson)
    {
        if (name != "drift")
        {
            return Fail($"Unknown policy '{name}'.");
        }
        return new Godot.Collections.Dictionary { ["ok"] = true, ["value"] = name };
    }

    public string Decide(string policy, Godot.Collections.Dictionary observation) => "{\"dir\":1}";

    private static Godot.Collections.Dictionary Metric(string name, string description) => new()
    {
        ["name"] = name,
        ["kind"] = "number",
        ["description"] = description,
    };

    private static Godot.Collections.Dictionary Fail(string message) => new()
    {
        ["ok"] = false,
        ["error"] = message,
    };

    private static string Number(double value)
    {
        if (double.IsNaN(value) || double.IsInfinity(value))
        {
            throw new ArgumentOutOfRangeException(nameof(value), "Observation numbers must be finite.");
        }
        if (value == 0.0)
        {
            return "0";
        }
        if (Math.Floor(value) == value && Math.Abs(value) <= 9007199254740992.0)
        {
            return ((long)value).ToString(CultureInfo.InvariantCulture);
        }
        if (Math.Abs(value) < 1_000_000_000.0)
        {
            long scaled = (long)Math.Round(value * 1_000_000.0, MidpointRounding.ToEven);
            if (scaled == 0)
            {
                return "0";
            }
            string sign = scaled < 0 ? "-" : "";
            long magnitude = Math.Abs(scaled);
            long whole = magnitude / 1_000_000;
            long fraction = magnitude % 1_000_000;
            if (fraction == 0)
            {
                return sign + whole.ToString(CultureInfo.InvariantCulture);
            }
            string fractionText = fraction.ToString("D6", CultureInfo.InvariantCulture).TrimEnd('0');
            return sign + whole.ToString(CultureInfo.InvariantCulture) + "." + fractionText;
        }
        return value.ToString("G14", CultureInfo.InvariantCulture);
    }
}
```

`AgentPlay/GameAdapter.gd` — the GDScript adapter the runtime talks to:

```gdscript
extends Node

const HOST_SCRIPT := "res://AgentPlay/GameHost.cs"

var _host: Node

func _ready() -> void:
    process_mode = Node.PROCESS_MODE_PAUSABLE
    _host = load(HOST_SCRIPT).new()
    _host.name = "Host"
    add_child(_host)

func get_manifest() -> Dictionary:
    return _host.GetManifest()

func is_run_active() -> bool:
    return _host.IsRunActive()

func is_run_running() -> bool:
    return _host.IsRunRunning()

func start_run(seed: int) -> void:
    _host.StartRun(seed)

func stop_run() -> void:
    _host.StopRun()

func release_inputs() -> void:
    _host.ReleaseInputs()

func normalize_action(action_json: String) -> Dictionary:
    return _host.NormalizeAction(action_json)

func apply_action(normalized_action_json: String) -> void:
    _host.ApplyAction(normalized_action_json)

func observe(tick: int) -> Dictionary:
    return _host.Observe(tick)

func create_policy(policy_name: String, options_json) -> Dictionary:
    var options_text: String = "" if options_json == null else str(options_json)
    var result: Dictionary = _host.CreatePolicy(policy_name, options_text)
    if not bool(result.get("ok", false)):
        return result
    return {"ok": true, "value": HostPolicy.new(_host, str(result.get("value", "")))}

class HostPolicy extends RefCounted:
    var _host: Node
    var _policy: String

    func _init(host: Node, policy: String) -> void:
        _host = host
        _policy = policy

    func decide(observation: Dictionary) -> String:
        return _host.Decide(_policy, observation)
```

Build the assembly and run the scenario through the bridge and replay verification (drop
`--update-golden` on later runs to confirm the checked-in golden still matches byte-for-byte):

```powershell
dotnet build
node mcp-server/bin/godot-agent-play.js test --project C:\path\to\your\game --adapter res://AgentPlay/GameAdapter.gd --golden C:\path\to\your\game\tests\golden --godot-arg=--fixed-fps --godot-arg=60 --update-golden
```

## Checklist for a new adapter

- [ ] `start_run(seed)` resets every piece of gameplay state deterministically and `stop_run()`
      frees run nodes and inputs; two runs of the same scenario produce identical observations.
- [ ] The adapter node and gameplay nodes are `PROCESS_MODE_PAUSABLE`; `is_run_running()` is false
      when the run is over (for example `Dead`/`TimeUp`) and true while gameplay ticks should
      advance.
- [ ] `normalize_action` accepts only manifest action fields, rejects unknown or invalid values
      with `{"ok": false, "error": ...}`, fills defaults, emits fixed key order with rounded
      numbers, and is idempotent.
- [ ] `apply_action` maps normalized actions to inputs without advancing state; `release_inputs`
      clears pressed inputs and edge triggers and is idempotent.
- [ ] `observe(tick)` is a pure read, writes canonical fixed-key JSON, includes every manifest
      metric in `numbers`/`texts` with matching names and kinds, and never mutates state.
- [ ] Modal choices (if any) expose a deterministic observation `choices` array while pending, the
      action schema accepts `choice` by index or id, `normalize_action` canonicalizes it
      idempotently, `apply_action` resolves it, and policies answer pending choices so `run_until`
      continues past drafts; replays with choices verify byte-for-byte.
- [ ] Long scenarios set `maxTicks` (or callers pass `maxTicks`) rather than relying only on
      wall-clock timeouts; scenario conditions are reachable within the tick budget.
- [ ] `create_policy` rejects unknown policies and invalid options; the manifest `defaultPolicy`
      exists; each policy implements `decide(observation) -> String`.
- [ ] Manifest action/observation schemas, metrics, policies and scenarios match the adapter;
      scenario conditions parse and are reachable within `timeoutMs` or the `maxTicks` budget.
- [ ] Gameplay rules use no wall-clock time, unseeded randomness or frame `delta`; gameplay driven
      from `_process` runs with `--fixed-fps` or moves to fixed physics ticks.
- [ ] The determinism audit reports no warnings (`adapter_not_pausable`, `always_process_mode`,
      `process_gameplay`, `time_scale`, `physics_ticks_override`, `fixed_fps_mismatch`,
      `observe_not_pure`, `state_changed_while_paused`, ...); `--strict-audit` passes.
- [ ] The deterministic ordering checklist above is satisfied: competing hits resolve at
      `SceneTree.PhysicsFrame`, candidates sort by stable keys, RNG is seeded, and `observe` is pure.
- [ ] The adapter answers `{"ready":true,"protocolVersion":1}` through the chosen launch mode
      (no-addon `--adapter` or addon `--runtime`/`--bridge-scene`).
- [ ] `AgentPlay/*`, `addons/agent_play/*` and bridge scenes are excluded from export presets;
      `.agent-play/` is in `.gitignore`.
- [ ] `list_scenarios`, `run_until` for each scenario, `save_replay` + `load_replay` (`matches:
      true`, `firstDifference: null`) and `verify-replay --repeat 10` (fast and `--realtime`) pass.
- [ ] `godot-agent-play test --project <game> --adapter res://... --golden <golden-dir>` passes
      against committed goldens, and `--update-golden` refreshes them only for reached scenarios.

## Headless runner

`agent_play_runner.gd` with `agent_play_runner_main.gd` is a headless runner for CI and local
checks. It takes `--adapter=res://...` or uses a direct child adapter node and runs with either the
bundled package launcher or the addon launcher:

```powershell
# bundled runtime (no addon installed)
godot --headless --path . --script <godot-agent-play>/addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=first-kill

# addon runtime
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=first-kill

# explicit args (handy for ad-hoc checks)
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --seed=7 --policy=chase_attack --options={"stopDistance":0.5} --until="kills >= 1" --ticks=600
```

Arguments are `--adapter=<res://script>`, `--seed=<uint64>`, `--scenario=<id>`, `--policy=<name>`,
`--options=<json>`, `--until=<condition>` and `--ticks=<n>`; explicit arguments override scenario
values. A scenario's `maxTicks` supplies the default tick budget (`timeoutMs` is converted to a tick
budget only when `maxTicks` is absent), and `--ticks` overrides both. The runner prints
`OBS <observation json>` per captured observation, then a line starting with `DONE` (seed, ticks,
policy, reach status) and exits 0, or prints `FAIL <message>` and exits 1 (including when a
condition is not reached within the tick budget). It also prints determinism audit warnings as
`AUDIT <code>: <message>` lines; with `AGENT_PLAY_STRICT_AUDIT=1` it fails when any warning is
present.

## Scenario regression in CI

`godot-agent-play test` runs every (or selected) manifest scenario over one headless bridge process
and checks the resulting replays against checked-in golden replays. It needs only Node.js 22+ and a
Godot 4.3+ executable; it uses the default no-addon runtime (`--adapter`) or the same addon options
as the MCP server (`--runtime` with `--adapter`, or `--bridge-scene`).

```powershell
# verify the checked-in fixture goldens
node mcp-server/bin/godot-agent-play.js test --project . --adapter res://Fixture/FixtureAdapter.gd --golden Fixture/golden

# JSON report and JUnit XML for CI
node mcp-server/bin/godot-agent-play.js test --project . --adapter res://Fixture/FixtureAdapter.gd --golden Fixture/golden --json --junit test-results/agent-play.xml

# select scenarios and check repeatability (ids from the manifest scenarios array, comma-separated for several)
node mcp-server/bin/godot-agent-play.js test --project C:\path\to\your\game --adapter res://AgentPlay/GameAdapter.gd --scenarios idle-2s --golden C:\path\to\your\game\tests\golden --repeat 2

# write or update goldens after an intended gameplay change
node mcp-server/bin/godot-agent-play.js test --project C:\path\to\your\game --adapter res://AgentPlay/GameAdapter.gd --golden C:\path\to\your\game\tests\golden --update-golden
```

| Option | Description |
| --- | --- |
| `--project <dir>` | Godot project directory (default: current directory). |
| `--adapter <res://...>` | Adapter script; default no-addon runtime (`AGENT_PLAY_ADAPTER`). |
| `--runtime <res://...>` | Optional project addon launcher with `--adapter` (`AGENT_PLAY_RUNTIME`). |
| `--bridge-scene <res://...>` | Editor-authored bridge scene; mutually exclusive with `--adapter` (`AGENT_PLAY_BRIDGE_SCENE`). |
| `--scenarios <list>` | `all` (default, manifest order) or comma-separated scenario ids run in the order given. |
| `--golden <dir>` | Directory with `<scenario-id>.json` golden replays (default `<project>/.agent-play/golden`). |
| `--update-golden` | Write/update a golden for every selected scenario that reaches its condition. |
| `--replays-dir <dir>` | Directory for current run replays (`AGENT_PLAY_REPLAYS_DIR`; default `<project>/.agent-play/replays`). |
| `--repeat <n>` | Run each scenario `n` times (1..100, default 1) and require byte-identical replays. |
| `--json` | Print the result report as JSON to stdout instead of human-readable lines. |
| `--junit <file>` | Write a JUnit XML report to `<file>` (parent directories are created). |
| `--godot <path>`, `--godot-arg <arg>` | Same Godot discovery and extra engine arguments as the MCP server. |

How it runs:

- It starts one bridge process, requests `manifest`, selects scenarios (ids must match
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` so they can be replay file names) and, for each scenario,
  runs `reset` with the scenario seed followed by `run_until` with the scenario policy, options,
  condition and `timeoutMs` and/or `maxTicks`. Scenarios bounded only by `maxTicks` are
  wall-clock-independent; the runner scales its bridge request timeout from the tick budget.
- Each run's replay is saved to `<replays-dir>/<scenario-id>.json` as a `schemaVersion` 2 replay
  (the first run when `--repeat` is used).
- Without `--update-golden`, it reads `<golden>/<scenario-id>.json`, sends it to `replay_verify` to
  confirm the golden metadata and observations still match the current adapter and build, and
  requires the current replay to match the golden content byte-for-byte after ignoring the
  informational `metadata.godotVersion` (engine builds may differ) and an optional trailing newline
  on the golden file. Mismatches report the first differing tick in `firstDifference`; input-only
  drift reports the differing action JSON at that tick.
- With `--update-golden`, a golden is written only when the scenario reaches its condition and all
  repeat runs are identical. The file is the exact replay JSON emitted by the bridge (no trailing
  newline), matching `save_replay` output byte-for-byte. Unreached or unstable runs leave existing
  goldens untouched and still fail.
- Exit code is 0 only when every selected scenario reaches its condition, repeats identically and
  matches its golden replay (or its golden was updated). Argument errors, missing or invalid
  goldens, unreached conditions, non-deterministic runs and bridge failures exit 1.
- Scenarios run sequentially over the single bridge process; there is no parallel mode so adapter
  state stays deterministic.

`--json` prints this report (`results` trimmed to one entry here):

```json
{
  "command": "test",
  "ok": true,
  "total": 2,
  "passed": 2,
  "failed": 0,
  "elapsedMs": 2345,
  "goldenDir": "/abs/path/Fixture/golden",
  "replaysDir": "/abs/path/.agent-play/replays",
  "updateGolden": false,
  "repeat": 1,
  "results": [
    {
      "id": "idle-2s",
      "description": "Stand still for two simulated seconds.",
      "policy": "idle",
      "seed": 24301,
      "status": "passed",
      "reached": true,
      "outcome": "condition",
      "ticks": 120,
      "runs": 1,
      "stable": true,
      "replayPath": "/abs/path/.agent-play/replays/idle-2s.json",
      "goldenPath": "/abs/path/Fixture/golden/idle-2s.json",
      "golden": "match",
      "matches": true,
      "updated": false,
      "firstDifference": null,
      "elapsedMs": 850,
      "error": null
    }
  ]
}
```

- Top-level fields: `command` (`"test"`), `ok`, `total`, `passed`, `failed`, `elapsedMs` (reporting
  only), `goldenDir`, `replaysDir`, `updateGolden`, `repeat` and `results`.
- Result fields: `id`, `description`, `policy`, `seed`, `status` (`passed` or `failed`), `reached`,
  `outcome` (`condition`, `halted`, `maxTicks` or `timeout`), `ticks`, `runs`, `stable`, `replayPath`,
  `goldenPath`, `golden` (`match`, `mismatch`, `missing`, `invalid` when the golden is malformed or
  its metadata is incompatible with the adapter, `updated` or `skipped`), `matches` (`true`, `false`
  or `null` when not compared), `updated`, `firstDifference` (`null` or `{tick, expected, actual}`),
  `elapsedMs` (reporting only) and `error`.
- Fatal errors (bridge start, manifest, scenario selection) exit 1, print the error to stderr and,
  with `--json`, emit a report with `ok: false`, empty `results` and an `error` string.
- `--junit` writes `<testsuite name="godot-agent-play" tests=... failures=...>` with one
  `<testcase>` per selected scenario; failures include a `<failure message="...">` with
  reached/outcome/ticks, paths and the first difference.

Consumer GitHub Actions recipe (adjust `--adapter` and `--golden`; on Windows runners pass
`--godot <console.exe>` or set `GODOT_BIN`):

```yaml
name: Agent play scenarios

on:
  push:
  pull_request:

jobs:
  agent-play:
    runs-on: ubuntu-latest
    steps:
      - name: Check out game
        uses: actions/checkout@v7

      - name: Set up Godot
        uses: chickensoft-games/setup-godot@v2.5.0
        with:
          version: "4.8.0"
          use-dotnet: false
          include-templates: false

      - name: Set up Node.js
        uses: actions/setup-node@v7
        with:
          node-version: "22"

      - name: Import Godot project
        run: godot --headless --path . --import

      - name: Check out godot-agent-play
        uses: actions/checkout@v7
        with:
          repository: sighmonk/godot-agent-play
          path: .agent-play-tool

      - name: Run scenarios against golden replays
        run: node .agent-play-tool/mcp-server/bin/godot-agent-play.js test --project . --adapter res://AgentPlay/GameAdapter.gd --golden tests/golden --junit test-results/agent-play.xml
```

Generate and commit the golden files locally with `--update-golden` before enabling the check; the
command runs one bridge process sequentially, so it is safe to run next to other CI jobs. The
godot-agent-play repository's own `Build & Test` and `Compatibility` jobs run
`node mcp-server/bin/godot-agent-play.js test --project . --adapter res://Fixture/FixtureAdapter.gd --golden Fixture/golden`.

## Fixture sandbox

`Fixture/FixtureSandbox.gd` checks the core rules and reference adapter without the MCP server:
seeded determinism, action normalization, pause/resume, batch vs single stepping parity, 10 repeated
runs with identical canonical traces, scenario execution, condition evaluation, manifest
validation, canonical JSON formatting, replay build/parse/verify including `schemaVersion` 2
metadata and `schemaVersion` 1 compatibility, and the determinism audit. The fixture includes two
deliberate trap adapters for the audit tests: `Fixture/AuditTrapAdapter.gd` (`PROCESS_MODE_ALWAYS`
gameplay plus a `_process` mutator) and `Fixture/AuditImpureAdapter.gd` (state-mutating `observe`),
next to the clean `Fixture/FixtureAdapter.gd` fix:

```powershell
godot --headless --path . --script res://Fixture/FixtureSandbox.gd
```

It prints `[FixtureSandbox] PASS ...` and exits 0, or `[FixtureSandbox] FAIL ...` and exits 1.

## Keeping tooling out of exports

The runtime, bridge scenes, adapter scripts and replay files are development-only:

1. In the Godot editor export preset, exclude `addons/agent_play/*` (addon mode), `AgentPlay/*` and
   any bridge/runner scenes.
2. Ensure the exported main scene, autoloads and shipped resources never load the bridge, runner or
   adapter scripts.
3. Keep `.agent-play/` (or your `--replays-dir`) in `.gitignore` as local state.
4. With the default no-addon runtime nothing was added to the project except your adapter; exclude
   `AgentPlay/` and you are done.

## Limitations and tips

- **Engine floor:** the runtime and bridge require Godot 4.3 or newer; older engines are rejected
  at startup with a clear `ready:false` error (Godot 4.2 cannot read piped stdin on Windows).
- **Duplicate action fields:** Godot's JSON parser collapses duplicate object keys, so adapters
  cannot detect duplicate fields the way a streaming JSON parser can. Keep action schemas strict
  and document field uniqueness.
- **UTF-8 chunk splits on 4.3:** Godot 4.3 reads stdin in small chunks (4.4+ accepts a larger read
  size); a multi-byte character split across a read boundary can be corrupted. Keep actions and
  commands ASCII JSON where possible (the fixture and generated adapters do).
- Conditions are statically checked against the manifest at startup and on each `run_until`; keep
  metric names stable when scenarios reference them.
- `run_until` with `timeoutMs` bounds wall-clock time and also caps ticks using the project's fixed
  physics rate, so a slow machine cannot run unbounded ticks; `maxTicks` (1–36000) bounds only
  simulation ticks and is the reproducible choice for long runs. Pending observation `choices` are
  validated by the harness and listed in `observation["choices"]` for policies; answer them with
  an action `choice` (index or id) or the draft stays pending.
- Save replays after reset (or verify they include the reset's actions); the replay stores the
  actions applied since the last reset.
- The observation `tick` is the harness tick; if a pause action consumes a tick without a simulation
  step, `time` may stay unchanged while `tick` advances.
- Keep canonical JSON formatting stable (fixed key order, rounded numbers) so replay comparisons
  stay byte-identical across platforms. `agent_play_json.gd` is the reference encoder; Godot 4.3's
  built-in `JSON.stringify` prints whole floats as `1` while 4.8 prints `1.0`, so use the provided
  helpers instead.
