# Protocol

This document covers the bridge stdio line protocol, the condition language, the replay format,
limits and versioning. The MCP server wraps the bridge commands in the seven MCP tools described in
the README.

## Compatibility

The line protocol, condition language and replay format are independent of the Godot runtime
version as long as the bridge implements this contract. The runtime is GDScript and requires Godot
4.3 or newer with standard and .NET builds; see [README.md](../README.md#compatibility) for the full
matrix. The bridge checks the engine version at startup and rejects Godot 4.2 and older with
`{"ready":false,"error":"..."}` and exit code 1 (Godot 4.2 cannot read piped stdin on Windows).
Godot 3.x is not supported.

## Bridge line protocol

The MCP server spawns one of these commands, depending on the launch mode:

```text
# no-addon runtime (default): bundled launcher outside the project
<godot> --headless --path <project-dir> [extra Godot args] --script <package>/addons/agent_play/agent_play_bridge_main.gd -- --adapter=<res://script>

# addon runtime pinned with --runtime
<godot> --headless --path <project-dir> [extra Godot args] --script <project-dir>/addons/agent_play/agent_play_bridge_main.gd -- --adapter=<res://script>

# editor-authored bridge scene
<godot> --headless --path <project-dir> [extra Godot args] <bridge-scene>
```

Extra Godot arguments come from repeatable `--godot-arg <arg>` server options and are inserted
verbatim before the launcher or scene. `--adapter` and `--bridge-scene` are mutually exclusive;
`--runtime` requires `--adapter`.

The bridge reads one JSON command per stdin line and writes one response per stdout line prefixed
with `@agent-play ` (a single space after the prefix). Other stdout lines are Godot/game logs and
are ignored for framing (the client keeps recent lines for error context). Stderr is captured the
same way.

Startup output:

```json
{"ready":true,"protocolVersion":1}
{"ready":true,"protocolVersion":1,"warnings":[{"code":"adapter_not_pausable","message":"..."}]}
```

The optional `warnings` array is present when the startup determinism audit finds issues (see
[Determinism audit and verify-replay](#determinism-audit-and-verify-replay)). On startup failure
(missing adapter, invalid adapter script, invalid manifest, unsupported engine older than 4.3, or
strict-audit warnings) the bridge writes `{"ready":false,"error":"..."}` and exits with code 1.
Requests are processed one at a time; a request sent while another is running remains queued. On
stdin EOF the bridge stops the active run and exits 0.

Request shape:

```json
{"id":1,"cmd":"reset","seed":24301}
```

Response shape:

```json
{"id":1,"ok":true,"seed":24301,"tick":0,"observation":{...}}
```

Errors keep the same envelope with `"ok":false` and `"error":"user-facing message"`. Invalid JSON,
commands, arguments and adapter validation errors are returned as user-facing errors. Invalid JSON
or a non-object payload is rejected with `id: null`; a JSON object missing a valid `cmd` echoes its
`id`.

### Commands

| Command | Request fields | Success payload | Notes |
| --- | --- | --- | --- |
| `manifest` | none | `manifest` object | Emitted once per `tools/list`; validated by both sides |
| `scenarios` | none | `scenarios` array | `[{id,description,seed,policy,condition,timeoutMs,options?}]` |
| `reset` | `seed` non-negative integer | `seed`, `tick` (0), `observation` | Stops any active run first and clears applied inputs |
| `observe` | none | `seed`, `tick`, `observation` | Requires an active run |
| `step` | `actions` object or array, optional `ticks` 1..1200, optional `trace` bool | `seed`, `tick`, `ticks`, `observation`, optional `observations` | Array of length >1 requires `ticks` omitted or equal to length; one action repeated `ticks` times; requires an active run |
| `run_until` | `condition`, optional `policy`, optional `options` object, optional `timeoutMs` 100..60000 (default 10000), optional `trace` bool | `reached`, `outcome` (`condition`, `halted`, `timeout`), `condition`, `policy`, `ticksRun`, `tick`, `elapsedMs`, `observation`, optional `observations` | Requires an active run; missing policy falls back to the manifest `defaultPolicy` |
| `replay` | none | `seed`, `ticks`, `replay` string | Requires an active run; `replay` is the JSON replay file text |
| `replay_verify` | `replay` string | `matches`, `seed`, `ticks`, `observations`, `firstDifference` (`null` or `{tick,expected,actual}`), `observation` | Validates and re-normalizes all inputs before stopping any active run; leaves the run at the replayed state |
| `audit` | none | `strict` boolean, `warnings` array | Returns the harness determinism audit warnings accumulated so far (`[{code,message}]`, stable order) |

Notes:

- `observations` in `step`/`run_until` results with `trace: true` contains the observations
  captured during that call (one per completed tick, excluding the tick 0 observation already
  returned by `reset`).
- `firstDifference.expected` and `actual` are observation JSON strings; `expected` is empty when the
  saved trace ended early and `actual` is empty when it is shorter than the replayed trace.
- `firstDifference.tick` is the zero-based observation index (tick 0 is the initial observation).
- `run_until` stops at the first condition match before stepping, then on a non-running adapter,
  then on timeout; the condition is re-evaluated after every step.
- `replay_verify` normalizes each saved input through the adapter before stopping the current run so
  invalid replay actions do not destroy the active run's state.
- `audit` warnings use the same `{code,message}` entries as the ready handshake and include startup
  checks plus runtime heuristics collected so far; codes and fixes are listed in
  [docs/adapting.md](adapting.md#determinism-audit).

## Determinism audit and verify-replay

The harness audits the adapter subtree at startup and samples runtime heuristics; the bridge runs
the audit before readiness. Audit warnings are advisory by default, deterministic and sorted
(siblings traversed by node name, paths relative to the adapter, deduplicated first-seen order).
Warning codes: `adapter_not_pausable`, `always_process_mode`, `process_gameplay`, `time_scale`,
`physics_ticks_override`, `fixed_fps_mismatch`, `fixed_fps_invalid`, `fixed_fps_ignored`,
`observe_not_pure` and `state_changed_while_paused`. See
[docs/adapting.md](adapting.md#determinism-audit) for triggers and fixes.

- **Strict mode:** `AGENT_PLAY_STRICT_AUDIT=1` (or the server/CLI `--strict-audit` flag, which sets
  that environment variable for the bridge) makes the bridge refuse to start with
  `{"ready":false,"error":"Determinism audit failed in strict mode: ..."}` and exit code 1 when
  startup warnings exist; `verify-replay --strict-audit` also fails (exit 1) on runtime warnings.
- **MCP server:** startup audit warnings from the ready handshake are printed to stderr as
  `[godot-agent-play] audit warning [code]: message`; clean adapters keep stderr empty.
- **CLI `verify-replay <name|path> --repeat N [--realtime]`:** resets and replays a saved replay `N`
  times through `replay_verify` (default 1, max 1000), reports the first divergence/mismatch, and
  then reads the `audit` command warnings. The default fast mode adds `--fixed-fps 60` to the Godot
  arguments unless a fixed FPS was already passed via `--godot-arg`; `--realtime` leaves Godot in
  real-time 60 Hz physics pacing. Both modes must produce the same replay bytes. Exit codes are
  deterministic for CI: `0` pass, `1` usage/file/bridge/strict-audit error, `2` mismatch/divergence.
  Output lines are `PASS verify-replay <file> seed=<seed> ticks=<ticks> repeats=<N> mode=<fast|realtime>`
  and, on mismatch, `FAIL verify-replay <file> repeat=<i>/<N> mode=<mode> mismatch at tick <t>`
  followed by `expected:`/`actual:` JSON. Run both modes in CI (for example `--repeat 10` fast and
  `--repeat 1 --realtime` on a short replay) to catch run-dependent divergence.

The ordering contract behind these checks (resolve competing hits at `SceneTree.PhysicsFrame`, sort
candidates by stable keys, seeded RNG only, no `_process`/delta gameplay, fixed tick, canonical JSON
from a pure `observe`) is listed in the deterministic ordering checklist in
[docs/adapting.md](adapting.md#deterministic-ordering-checklist).

## MCP tools

The MCP server (newline-delimited JSON-RPC over stdio, protocol `2025-06-18` or the client's
requested version) maps tools directly to commands:

| MCP tool | Bridge command | Arguments |
| --- | --- | --- |
| `reset` | `reset` | `seed` |
| `observe` | `observe` | none |
| `step` | `step` | `actions`, optional `ticks`, optional `trace` |
| `run_until` | `run_until` | `condition`, optional `policy`, optional `options`, optional `timeoutMs`, optional `trace` |
| `list_scenarios` | `scenarios` | none |
| `save_replay` | `replay` | `name` (writes `<replays-dir>/<name>.json`) |
| `load_replay` | `replay_verify` | `name` (reads `<replays-dir>/<name>.json`) |

Replay names must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; resolved paths must stay inside the
replays directory. `replays-dir` defaults to `<project>/.agent-play/replays` or `--replays-dir` /
`AGENT_PLAY_REPLAYS_DIR`.

`tools/list` loads the manifest from the bridge and builds descriptions and schemas from it: the
`step` action schema is the manifest `actionSchema`, `run_until` lists manifest metrics, policy names
and policy option schemas, and `observe` reports the observation schema version. The server rejects
unknown tool arguments and invalid argument types before sending a bridge command; adapter-specific
action/option validation happens in the adapter and comes back as a tool error.

## Condition language

Used by `run_until`, scenario validation and `agent_play_condition.gd`.

```text
expression  := term ("or" term)*
term        := factor ("and" factor)*
factor      := "(" expression ")" | comparison
comparison  := metric operator value
```

- Number metrics: `==`, `!=`, `<`, `<=`, `>`, `>=` with a number parsed with invariant culture.
- Text metrics: `==`, `!=` with a bare identifier or single/double-quoted string; comparison is
  case-insensitive.
- Metric names and keywords are case-insensitive; metric names must be identifiers from the
  manifest (`and` and `or` are reserved).
- `and` binds tighter than `or`; nesting is limited to 32 levels.
- Parsing errors return a message with a 1-based position (`Invalid condition: ...` in
  `run_until`). Evaluating a condition when the observation lacks a declared metric sets an error
  and `run_until` fails with `Condition evaluation failed: ...` instead of treating it as false.

## Replay format

```json
{
  "schemaVersion": 1,
  "seed": 24301,
  "ticks": 2,
  "inputs": [
    {"moveX":0,"moveZ":1,"attack":true,"pause":false},
    {"moveX":0,"moveZ":1,"attack":true,"pause":false}
  ],
  "observations": [
    {"schemaVersion":1,"tick":0,...},
    {"schemaVersion":1,"tick":1,...},
    {"schemaVersion":1,"tick":2,...}
  ]
}
```

- `inputs` contains one normalized action JSON object per tick; `inputs.length` must equal `ticks`
  and be at most 7200 (the bridge `replay_verify` path uses the same limit).
- `observations` contains the canonical observation JSON objects for tick 0 and every completed
  tick, so `observations.length == inputs.length + 1`.
- `inputs` and `observations` entries are stored as raw JSON objects (not strings) in the file;
  they are re-encoded canonically with `agent_play_json.gd` when parsed, and verification compares
  observation JSON strings byte-for-byte after replaying the normalized inputs.
- `schemaVersion` must be `1`; missing `ticks` or a `ticks` value different from `inputs.length` is
  rejected.
- Replay input entries are normalized through the adapter before any active run is stopped, so an
  invalid replay leaves the current run intact.

## Limits

| Limit | Value |
| --- | --- |
| `protocolVersion` | `1` |
| Replay `schemaVersion` | `1` |
| Max step ticks per call | `1200` |
| `run_until` timeout | `100..60000` ms, default `10000` ms |
| Max replay ticks | `7200` |
| Bridge readiness timeout (MCP server) | `45000` ms |
| Condition nesting depth | `32` |

`run_until` also caps ticks at `ceil(timeoutMs / 1000 * physicsTicksPerSecond) + 2` so wall-clock
stalls cannot make a run unbounded.

## Versioning

- **`protocolVersion`** is shared by the bridge ready handshake, the manifest and the MCP server.
  The bridge and MCP server both reject a mismatch instead of guessing. Bump it for breaking
  changes to the line protocol, manifest fields, condition grammar or replay envelope semantics.
  Additive fields and commands (the optional ready `warnings` array and the `audit` command) stay
  compatible within version `1`.
- **`observationSchemaVersion`** belongs to the adapter: bump it whenever observation fields change
  and update scenario/condition expectations with it.
- **Replay `schemaVersion`** versions the replay envelope. `agent_play_replay_format.gd` rejects
  versions other than `1`.
- **MCP server version** is reported in `initialize.serverInfo.version` and printed by `--version`.
- Update `addons/agent_play` and the MCP server together; they are released from the same
  repository and tested against each other.
