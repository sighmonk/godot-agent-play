# Protocol

This document covers the bridge stdio line protocol, the condition language, the replay format,
replay comparison, limits and versioning. The MCP server wraps the bridge commands in the seven MCP
tools described in the README.

## Compatibility

The line protocol, condition language and replay format are independent of the Godot runtime
version as long as the bridge implements this contract. The runtime is GDScript and requires Godot
4.3 or newer with standard and .NET builds; see
[adapting.md](adapting.md#supported-godot-versions) for the full matrix. The bridge checks the engine version at startup and rejects Godot 4.2 and older with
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
{"ready":true,"protocolVersion":1,"runtime":"gdscript","features":["choices","maxTicks","policyOptions","bundledRuntime"]}
{"ready":true,"protocolVersion":1,"runtime":"gdscript","features":["choices","maxTicks","policyOptions","bundledRuntime"],"warnings":[{"code":"adapter_not_pausable","message":"..."}]}
```

`runtime` identifies the runtime kind (`gdscript`) and `features` lists the additive runtime feature
identifiers supported by this checkout. The optional `warnings` array is present when the startup
determinism audit finds issues (see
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
| `scenarios` | none | `scenarios` array | `[{id,description,seed,policy,condition,timeoutMs?,maxTicks?,options?}]`; at least one of `timeoutMs`/`maxTicks` |
| `reset` | `seed` non-negative integer | `seed`, `tick` (0), `observation` | Stops any active run first and clears applied inputs |
| `observe` | none | `seed`, `tick`, `observation` | Requires an active run |
| `step` | `actions` object or array, optional `ticks` 1..1200, optional `trace` bool | `seed`, `tick`, `ticks`, `observation`, optional `observations` | Array of length >1 requires `ticks` omitted or equal to length; one action repeated `ticks` times; requires an active run |
| `run_until` | `condition`, optional `policy`, optional `options` object, optional `timeoutMs` 100..60000 (default 10000 when `maxTicks` is omitted), optional `maxTicks` 1..36000, optional `trace` bool | `reached`, `outcome` (`condition`, `halted`, `maxTicks`, `timeout`), `condition`, `policy`, `ticksRun`, `tick`, `elapsedMs`, `observation`, optional `observations` | Requires an active run; missing policy falls back to the manifest `defaultPolicy` |
| `replay` | none | `schemaVersion` (2), `seed`, `ticks`, `replay` string | Requires an active run; `replay` is the canonical `schemaVersion` 2 replay file text including `metadata` |
| `replay_verify` | `replay` string | `matches`, `schemaVersion`, `metadata` (object for v2, `null` for v1), `seed`, `ticks`, `observations`, `firstDifference` (`null` or `{tick,expected,actual}`), `observation` | Accepts `schemaVersion` 1 and 2; checks v2 metadata against the active adapter, validates and re-normalizes all inputs before stopping any active run; leaves the run at the replayed state |
| `audit` | none | `strict` boolean, `warnings` array | Returns the harness determinism audit warnings accumulated so far (`[{code,message}]`, stable order) |

Notes:

- `observations` in `step`/`run_until` results with `trace: true` contains the observations
  captured during that call (one per completed tick, excluding the tick 0 observation already
  returned by `reset`).
- `firstDifference.expected` and `actual` are observation JSON strings; `expected` is empty when the
  saved trace ended early and `actual` is empty when it is shorter than the replayed trace.
- `firstDifference.tick` is the zero-based observation index (tick 0 is the initial observation).
- `run_until` stops at the first condition match before stepping, then when the adapter is no
  longer active or has stopped running without a pending choice, then on the `maxTicks` budget, then
  on the wall-clock `timeoutMs` (or its derived tick cap); the condition is re-evaluated after every
  step. `ticksRun` counts simulation ticks stepped by this call, `elapsedMs` reports wall-clock time
  for diagnostics, and `outcome: "maxTicks"` means the tick budget was exhausted. When `maxTicks` is
  provided without `timeoutMs`, only the tick budget limits the run; when both are provided, the
  first limit reached stops the run (`maxTicks` wins ties).
- `run_until` keeps stepping when the observation has pending `choices` even if the adapter reports
  `is_run_running() == false` (for example a paused `Draft` state), so the policy can answer the
  choice. Each policy decision receives the observation with parsed `choices`; a policy that does
  not select an option leaves the choice pending (subject to `maxTicks`/`timeoutMs`).
- `replay_verify` normalizes each saved input through the adapter before stopping the current run so
  invalid replay actions do not destroy the active run's state.
- `replay_verify` validates the replay envelope before touching the active run. A `schemaVersion` 2
  metadata mismatch fails with `Incompatible replay: ...` (naming the field and both values);
  unknown or missing envelope/metadata fields fail with `Invalid replay: ...`. The active run is
  preserved on either error.
- `replay_verify` returns the replay's `schemaVersion` and `metadata` (`null` for `schemaVersion` 1)
  alongside the comparison result; `replay` returns `schemaVersion: 2`.
- `audit` warnings use the same `{code,message}` entries as the ready handshake and include startup
  checks plus runtime heuristics collected so far; codes and fixes are listed in
  [docs/adapting.md](adapting.md#determinism-audit).

### Performance notes

- One bridge process handles requests sequentially. `manifest` and `scenarios` are serialized once at
  startup and cached; the request parser and the last normalized action are reused (normalizing the
  same action across ticks is a cache hit).
- Prefer `step` batches (up to 1200 actions per call) over many single-tick requests, and request
  `trace: true` only when the per-tick observations are needed; the trace grows with tick count and
  adds a large response payload.
- `run_until` and `replay_verify` execute one fixed physics tick per step in real time by default.
  The opt-in fast path is Godot's `--fixed-fps 60` (passed with `--godot-arg` on the server/CLI or
  before `--script` on the runner): it keeps the same fixed delta, observation/action bytes and
  replay `schemaVersion: 2` envelope while decoupling frames from wall-clock waiting. `verify-replay`
  enables it in its default `fast` mode; `--realtime` keeps 60 Hz wall-clock pacing. Wall-clock
  `run_until` timeouts still apply in fast mode when `timeoutMs` is set; use `maxTicks` (alone or
  alongside a generous `timeoutMs`) for tick-deterministic long runs that must not depend on wall
  time. The default remains real-time so `run_until`/`replay` wall-clock semantics are unchanged
  unless opted in.
- `step` and `run_until` replay bytes are identical in fast and real-time modes; use fast mode for
  policy sweeps, long replays and benchmarks, and keep real-time checks when validating wall-clock
  behaviour. Adapters with `_process`/wall-clock gameplay must stay on real-time pacing (see the
  determinism audit and the performance guidance in
  [docs/adapting.md](adapting.md#performance-and-benchmarking)).
- Run `node mcp-server/scripts/benchmark.mjs --smoke` for a repeatable throughput, latency and
  memory check; `--json` emits the machine-readable report and `--realtime` measures wall-clock
  pacing.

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
  then reads the `audit` command warnings. Both `schemaVersion` 1 and 2 replays are accepted with
  the same validation and v2 metadata checks as `replay_verify`/`load_replay`; the CLI passes the
  replay text through to the bridge and only uses `ticks` from the header for the timeout. The
  default fast mode adds `--fixed-fps 60` to the Godot arguments unless a fixed FPS was already
  passed via `--godot-arg`; `--realtime` leaves Godot in real-time 60 Hz physics pacing. Both modes
  must reproduce the same replay bytes. Exit codes are deterministic for CI: `0` pass,
  `1` usage/file/bridge/strict-audit error, `2` mismatch/divergence. Output lines are
  `PASS verify-replay <file> seed=<seed> ticks=<ticks> repeats=<N> mode=<fast|realtime>` and, on
  mismatch, `FAIL verify-replay <file> repeat=<i>/<N> mode=<mode> mismatch at tick <t>` followed by
  `expected:`/`actual:` JSON. Run both modes in CI (for example `--repeat 10` fast and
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
| `run_until` | `run_until` | `condition`, optional `policy`, optional `options`, optional `timeoutMs`, optional `maxTicks`, optional `trace` |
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

## Error surfaces

Every boundary returns a structured response instead of throwing or closing the transport.

| Boundary | Failure | Response |
| --- | --- | --- |
| Bridge line protocol | Invalid JSON or non-object request | `{"id":null,"ok":false,"error":"..."}` |
| Bridge line protocol | Missing/invalid `cmd`, unknown command, invalid fields/types/ranges, invalid action or condition, invalid replay | `{"id":<request id>,"ok":false,"error":"<message>"}` |
| Bridge startup | Missing/invalid adapter, invalid manifest, unsupported engine (< 4.3) | `{"ready":false,"error":"<message>"}` and exit code `1` |
| MCP JSON-RPC | Malformed JSON line | Error `-32700` (`Parse error`) with `id: null` |
| MCP JSON-RPC | Non-object message, missing/non-string `method`, invalid request object | Error `-32600` (`Invalid Request`), echoing the request `id` when present and otherwise `null` |
| MCP JSON-RPC | Unknown method | Error `-32601` (`Method not found`) |
| MCP JSON-RPC | `tools/call` with missing/invalid `params` or `name` | Error `-32602` |
| MCP JSON-RPC | Internal failure outside a tool handler (for example `tools/list` when the bridge fails to start, crashes or returns an invalid manifest) | Error `-32603` |
| MCP tool call (`tools/call`) | Unknown tool, unknown/missing/mistyped arguments, invalid replay name/path, missing/invalid replay file, adapter validation error, bridge `ok:false`, bridge crash/timeout | JSON-RPC result with `isError: true` and one text content item; `structuredContent` is omitted |

Bridge validation failures leave the connection and any active run intact: invalid `step`,
`run_until`, `reset` or `replay_verify` requests do not advance or stop the current run (replay
inputs are normalized before a run is stopped). Malformed or non-object lines get a response and do
not end the process; blank lines are ignored. Non-protocol stdout lines from the game stay ignored
for framing. On stdin EOF the bridge stops the active run, finishes any in-flight command response
and exits with code `0`.

The MCP server serializes tool calls and bridge commands. If a bridge command times out, every
pending request is rejected and the bridge process is killed; a subsequent request starts a fresh
bridge. If the bridge process exits unexpectedly, pending requests reject with the exit code and
signal (plus the recent output tail), and the next request respawns it. Malformed `@agent-play ` lines
from the bridge or game are remembered for error context and never crash the server; a stale
process exit from before a restart cannot disturb the replacement process. A tool error is distinct
from an internal error: only failures that prevent a tool result from being formed (such as
`tools/list` failing to load the manifest) use JSON-RPC error objects.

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
- Parsing errors return a message with a position (`Invalid condition: ...` in `run_until`) and clear
  the parsed tree, so a condition that failed to parse always evaluates false. Evaluating a condition
  when the observation lacks a declared metric, or supplies a non-number/non-finite value for a
  numeric metric or a non-string value for a text metric, sets an error and `run_until` fails with
  `Condition evaluation failed: ...` instead of treating it as false.

## Choices and drafts

Modal choices such as level-up augment or item drafts use two additive, optional fields on top of
the adapter-owned action/observation JSON:

- **Observations expose pending options as a top-level `choices` array.** When no choice is pending,
  omit `choices` or return `[]`. Each entry is an object with a unique `id` (non-empty string, or
  non-negative integer) and optional string `label` and `description`; adapters may add their own
  fields (for example weights or rarities) as long as the observation JSON stays canonical. Example:

  ```json
  {
    "schemaVersion": 2,
    "tick": 43,
    "seed": 24301,
    "state": "Draft",
    "timeSeconds": 0.716667,
    "player": { "x": -0.212596, "z": 2.551158 },
    "enemy": { "x": 0.25, "z": 3, "health": 30 },
    "kills": 1,
    "choices": [
      { "id": "power", "label": "Power" },
      { "id": "rapid", "label": "Rapid" }
    ]
  }
  ```

  The harness validates `choices` (array of objects with unique ids and string `label`/`description`
  when present) and exposes the parsed list to policies as `observation["choices"]` next to `json`,
  `numbers`, `texts` and optional `view`. The observation JSON itself carries the choices, so they
  appear in `observe`/`step`/`run_until` results, in `trace: true` observations and in replay
  traces byte-for-byte. Adapters that add or change observation fields should bump their manifest
  `observationSchemaVersion` (the fixture does).

- **An action selects one by zero-based index or id with a top-level `choice` field.** The value is
  a non-negative integer index into the pending `choices` array or a non-empty string matching an
  option `id`. Adapters declare `choice` in their `actionSchema`, normalize it (canonicalizing an
  index to the option id and keeping the canonical form idempotent), and consume it in
  `apply_action`; the fixture validates and canonicalizes it. While an action carries a non-null
  `choice`, the harness validates it at apply time against the current pending choices: an unknown
  id, out-of-range index or a `choice` sent with no pending choice fails the step with a clear error
  and leaves the run at its current tick. An action without `choice` is passed to the adapter
  unchanged, so adapters can decide whether waiting is allowed; the fixture keeps the draft pending
  (simulation frozen) until an option is selected.

For `run_until`, a non-empty `choices` array marks the run as actionable even when
`is_run_running()` is false, so policies can answer the choice and continue past drafts. Provide
draft handling in the policy (for example the fixture's `draftChoice` option); an `idle` policy that
never selects leaves the draft pending until the run limit. Because choices live inside the
adapter-owned observation/action JSON, the replay envelope is unchanged: replays already store
normalized actions (including `choice`) and canonical observation JSON (including `choices`).

## Replay format

`schemaVersion` 2 is the current envelope; it adds a `metadata` object so replays are
self-describing:

```json
{
  "schemaVersion": 2,
  "metadata": {
    "adapter": "fixture",
    "protocolVersion": 1,
    "observationSchemaVersion": 2,
    "manifestHash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "godotVersion": "4.8.stable.official"
  },
  "seed": 24301,
  "ticks": 2,
  "inputs": [
    {"moveX":0,"moveZ":1,"attack":true,"pause":false},
    {"moveX":0,"moveZ":1,"attack":true,"pause":false}
  ],
  "observations": [
    {"schemaVersion":2,"tick":0,"seed":24301,"state":"Running","timeSeconds":0,"player":{"x":0,"z":0},"enemy":{"x":-0.25,"z":3,"health":30},"kills":0},
    {"schemaVersion":2,"tick":1,"seed":24301,"state":"Running","timeSeconds":0.016667,"player":{"x":0,"z":0.08},"enemy":{"x":-0.25,"z":3,"health":30},"kills":0},
    {"schemaVersion":2,"tick":2,"seed":24301,"state":"Running","timeSeconds":0.033333,"player":{"x":0,"z":0.16},"enemy":{"x":-0.25,"z":3,"health":30},"kills":0}
  ]
}
```

Envelope fields:

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | integer | `2` when saved by the bridge; `1` replays are still accepted by `replay_verify` and `replay-diff` |
| `metadata` | object | Required for `schemaVersion` 2; rejected for `schemaVersion` 1 |
| `seed` | non-negative integer | Run seed |
| `ticks` | integer | Must equal `inputs.length`; at most 36000 |
| `inputs` | array of objects | One normalized action JSON object per tick; may include a `choice` selecting a pending option |
| `observations` | array of objects | Canonical observation objects for tick 0 and every completed tick; `observations.length == inputs.length + 1`; may include pending `choices` |

`metadata` fields (`schemaVersion` 2):

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `adapter` | non-empty string | yes | Adapter manifest `name` (for example `fixture`) |
| `protocolVersion` | positive integer | yes | Bridge/manifest protocol version (`1`) |
| `observationSchemaVersion` | positive integer | yes | Adapter manifest `observationSchemaVersion` |
| `manifestHash` | non-empty string | yes | SHA-256 hex of the adapter's canonical manifest JSON (`AgentPlayManifest.to_json()`) |
| `godotVersion` | non-empty string | no | Engine version string (`Engine.get_version_info().string`); informational only |

Compatibility and validation rules:

- `replay_verify` (and MCP `load_replay`) accepts `schemaVersion` 1 and 2. `schemaVersion` 1 replays
  contain only `schemaVersion`, `seed`, `ticks`, `inputs` and `observations` and replay without
  metadata checks.
- For `schemaVersion` 2, `replay_verify` compares metadata with the active adapter before stopping
  an active run. A mismatch fails with `Incompatible replay: ...` naming the field and both values:
  - `adapter` must equal the adapter manifest `name`;
  - `protocolVersion` must equal the current protocol version;
  - `observationSchemaVersion` must equal the adapter manifest `observationSchemaVersion`;
  - `manifestHash` must equal the hash of the current canonical manifest. Any manifest change
    (action/observation schema, metrics, policies, scenarios, descriptions) changes the hash; the
    error explains that the adapter manifest changed and that the replay must be re-recorded or
    verified with the adapter version that saved it.
- `godotVersion` is recorded for diagnostics and may differ between the recording and verifying
  engine; it never causes a mismatch error. It is echoed in `replay_verify.metadata` when present.
- Unknown fields in the envelope or in `metadata`, a missing `metadata` object on `schemaVersion` 2,
  missing required `metadata` fields and `metadata` on a `schemaVersion` 1 replay are rejected with
  `Invalid replay: ...`. Metadata types are validated (`adapter`/`manifestHash` non-empty strings,
  `protocolVersion`/`observationSchemaVersion` positive integers, optional `godotVersion` non-empty
  string).
- `inputs` and `observations` entries are stored as raw JSON objects (not strings) in the file;
  they are re-encoded canonically with `agent_play_json.gd` when parsed, and verification compares
  observation JSON strings byte-for-byte after replaying the normalized inputs.
- Canonical key order is `schemaVersion`, `metadata`, `seed`, `ticks`, `inputs`, `observations`;
  metadata keys are emitted in the order `adapter`, `protocolVersion`, `observationSchemaVersion`,
  `manifestHash`, `godotVersion` (omitted when absent). Missing `ticks` or `ticks` differing from
  `inputs.length` is rejected.
- Non-finite numbers in the envelope or its entries (for example an overflowing `1e999` exponent)
  and non-object inputs/observations are rejected rather than canonicalized.
- Replay input entries are normalized through the adapter before any active run is stopped, so an
  invalid replay leaves the current run intact; metadata mismatches are also detected before the
  active run is touched.

### Migrating `schemaVersion` 1 replays

`schemaVersion` 1 files keep working with `load_replay`/`replay_verify` and `replay-diff`; nothing
needs to be rewritten up front. Because v1 carries no adapter metadata, verification cannot detect
an adapter or manifest change before replaying, and `load_replay` reports the first differing
observation instead. To migrate a replay, load it with the adapter that recorded it (`load_replay`
leaves the run at the replayed state) and save that run again with `save_replay`; the bridge always
writes `schemaVersion` 2 with current metadata.

## Comparing replays

`godot-agent-play replay-diff <a.json> <b.json>` compares two replay files without MCP or a running
game:

```powershell
node mcp-server/bin/godot-agent-play.js replay-diff a.json b.json
node mcp-server/bin/godot-agent-play.js replay-diff a.json b.json --schema observation-schema.json
node mcp-server/bin/godot-agent-play.js replay-diff a.json b.json --project . --adapter res://Fixture/FixtureAdapter.gd
```

- Both `schemaVersion` 1 and 2 replays are validated with the same rules as `replay_verify`.
- The output reports `schemaVersion` and `metadata` differences, the seed, tick counts, per-tick
  input differences and the first differing observation (by observation index; tick 0 is the initial
  observation). Changed keys are printed as RFC 6901 JSON pointer paths into the replay document
  (for example `/inputs/2/moveZ`, `/observations/3/player/x`, `/metadata/manifestHash`); markers are
  `~` for changed, `+` for present only in B and `-` for present only in A.
- Without a schema, fields are sorted alphabetically. Pass `--schema <path>` with either a JSON
  observation schema or an adapter manifest JSON (its `observationSchema` is used), or pass
  `--project <dir> --adapter <res://...>` (or `--bridge-scene`) to read the observation schema from
  the adapter manifest through the bridge. With a schema, changed fields follow schema property
  order and are annotated with the schema type and description (`required` is added for removed
  required fields); fields absent from the schema are marked `(not in observation schema)`.
- Detail is capped at 40 difference lines per section and 10 differing input ticks; omitted items
  are summarized as `... and N more ...`.
- Exit codes: `0` identical, `1` differences found, `2` invalid arguments, replay, schema or bridge
  error (message on stderr).

## Limits

| Limit | Value |
| --- | --- |
| `protocolVersion` | `1` |
| Replay `schemaVersion` | `2` (accepts `1`) |
| Max step ticks per call | `1200` |
| `run_until` timeout | `100..60000` ms, default `10000` ms when `maxTicks` is omitted |
| `run_until` maxTicks | `1..36000` |
| Max replay ticks | `36000` |
| Bridge readiness timeout (MCP server) | `45000` ms |
| Condition nesting depth | `32` |
| `replay-diff` detail lines per section | `40` (input ticks detailed: `10`) |
| `verify-replay --repeat` | `1..1000` (default `1`) | |

`run_until` with `timeoutMs` also caps ticks at
`ceil(timeoutMs / 1000 * physicsTicksPerSecond) + 2` so wall-clock stalls cannot make a run
unbounded. `maxTicks` is the deterministic alternative: it counts simulation ticks (`ticksRun`) and
is independent of wall-clock load; pass it instead of `timeoutMs` (or alongside it) to bound long
scenarios reproducibly. `maxTicks` and replays allow up to 36000 ticks (10 simulated minutes at
60 Hz), so long timelines run with fixed ticks; pair runs above a few thousand ticks with fast mode
(`--fixed-fps 60`) to avoid real-time waits. When `maxTicks` is used without `timeoutMs`, the MCP
server scales its bridge request timeout from the tick budget; scenarios can declare `maxTicks` in
place of `timeoutMs`.

## Versioning

Two independent version axes are in use:

- **Package version** (`MAJOR.MINOR.PATCH` in `package.json` and `SERVER_VERSION` in
  `mcp-server/src/protocol.js`, kept in sync) follows SemVer and identifies the release you pin from
  GitHub Releases. `godot-agent-play --version`, `godot-agent-play capabilities`, MCP
  `initialize.serverInfo.version` and MCP
  `initialize.capabilities.experimental["godot-agent-play"].version` report it without the tag's
  `v` prefix.
- **Runtime capabilities** are exposed without launching Godot by
  `godot-agent-play capabilities [--json]` and the exported `getCapabilities()` helper in
  `mcp-server/src/capabilities.js`, in the MCP `initialize` response under
  `capabilities.experimental["godot-agent-play"]`, in `doctor` (`capabilities` plus
  `bridge.runtime`/`bridge.features`), and in the bridge ready handshake (`runtime` and
  `features`). The manifest has `version`, `protocolVersion`, `replaySchemaVersion`,
  `oldestReplaySchemaVersion`, `runtime` and a stable `features` array of identifiers such as
  `choices`, `maxTicks`, `policyOptions` and `bundledRuntime`; consumers check the identifiers
  they rely on and fail fast when a checkout lacks one. New additive runtime features are
  registered once in `RUNTIME_FEATURES` (`mcp-server/src/protocol.js`) and `FEATURE_IDS`
  (`addons/agent_play/agent_play_protocol.gd`) and automatically flow to the CLI, MCP, doctor and
  bridge handshake.
- **Compatibility versions** are integers owned by the contract:
  - **`protocolVersion`** is shared by the bridge ready handshake, the manifest and the MCP server.
    The bridge and MCP server both reject a mismatch instead of guessing. Bump it for breaking
    changes to the line protocol, manifest fields, condition grammar or replay envelope semantics.
    It stays `1` for `schemaVersion` 2 replay envelopes: the metadata addition is additive and both
    the bridge and MCP server accept v1 and v2 replay files. Additive fields and commands (the
    optional ready `warnings` array, the `audit` command, the optional observation `choices` /
    action `choice` choice protocol and the optional `run_until` `maxTicks` tick budget) stay
    compatible within version `1`; adapters that do not use choices and callers that omit `maxTicks`
    behave exactly as before.
  - **`observationSchemaVersion`** belongs to the adapter: bump it whenever observation fields change
    and update scenario/condition expectations with it. `schemaVersion` 2 replays record it, so
    `replay_verify` rejects a replay recorded against a different observation schema before
    replaying.
  - **Replay `schemaVersion`** versions the replay envelope. The current version is `2`; the oldest
    readable version is `1`.
    - `schemaVersion` 1 files contain only `schemaVersion`, `seed`, `ticks`, `inputs` and
      `observations`. They remain readable by `replay_verify` and `replay-diff` and are not rewritten
      automatically; see [Migrating `schemaVersion` 1 replays](#migrating-schemaversion-1-replays).
    - `schemaVersion` 2 adds the required `metadata` object (`adapter`, `protocolVersion`,
      `observationSchemaVersion`, `manifestHash`) and the optional `godotVersion`. `manifestHash` is
      the SHA-256 of the canonical manifest JSON (`AgentPlayManifest.to_json()`), so a manifest
      change makes `replay_verify` reject older v2 replays with an actionable error instead of
      replaying them against a changed adapter.
    - Unknown or missing envelope fields, unknown or missing required metadata fields and `metadata`
      on a `schemaVersion` 1 replay are rejected. Because unknown fields are rejected, adding,
      renaming or removing envelope/metadata fields is a schema change: bump `schemaVersion`, keep
      `CURRENT_SCHEMA_VERSION`/`OLDEST_SCHEMA_VERSION` in `agent_play_replay_format.gd` and the
      matching parser in `mcp-server/src/replay.js` in sync, and update `replay-diff` and this
      document together.
    - `godotVersion` is informational only and never causes a compatibility error.

Preflight example from the npm package or a checkout:

```powershell
npx -y godot-agent-play@X.Y.Z capabilities --json
node -e "import('./mcp-server/src/capabilities.js').then(({ getCapabilities }) => { const c = getCapabilities(); if (!c.features.includes('choices')) process.exit(1); })"
```

Package SemVer policy:

| Change | Package bump |
| --- | --- |
| Breaking change to the public contract: CLI flags or commands, MCP tool names/schemas, bridge line protocol, adapter contract, replay envelope, or dropping a supported Godot/Node.js version | **MAJOR** (`X`, or `Y` while `0.y.z`) |
| Backwards-compatible feature: new optional manifest field, MCP tool, CLI option, policy/scenario feature, or a newly supported Godot/Node.js version | **MINOR** (`Y`, or `Z` while `0.y.z`) |
| Backwards-compatible bug fix, docs, packaging, performance or internal refactor | **PATCH** (`Z`) |

While the major version is `0` (`0.y.z`), the project follows SemVer's pre-1.0 convention: breaking
changes bump the minor version, while backwards-compatible features and fixes bump the patch version.
Pre-release tags use `-rc.N`, `-beta.N` and similar suffixes, for example `v0.2.0-rc.1`.

Package and compatibility versions move together only when a change actually breaks the
corresponding contract:

- A breaking protocol or replay-envelope change bumps the package major version (or minor while
  `0.y.z`) **and** the matching integer (`protocolVersion` and/or replay `schemaVersion`), and updates
  the runtime, MCP server, tests, `replay-diff` and this document in the same release.
- A backwards-compatible change bumps only the package minor/patch version; `protocolVersion` and
  replay `schemaVersion` stay unchanged.
- `observationSchemaVersion` is owned by each game's adapter and does not change with the package
  version unless that adapter's observations change.
- `protocolVersion`, replay `schemaVersion` and `observationSchemaVersion` are not package versions;
  do not derive one from the other. Release tags (`vX.Y.Z`) are checked against `package.json`,
  `SERVER_VERSION` and `CHANGELOG.md` with
  `node mcp-server/scripts/release.mjs check --tag vX.Y.Z`.

Update `addons/agent_play` and the MCP server together; they are released from the same repository and
tested against each other. The release checklist and steps for cutting a release are in
[development.md](development.md#releases-and-versioning).
