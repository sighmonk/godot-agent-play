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
```

On startup failure (missing adapter, invalid adapter script, invalid manifest, unsupported engine
older than 4.3) the bridge writes `{"ready":false,"error":"..."}` and exits with code 1. Requests are
processed one at a time; a request sent while another is running remains queued. On stdin EOF the
bridge stops the active run and exits 0.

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
- Non-finite numbers in the envelope or its entries (for example an overflowing `1e999` exponent)
  and non-object inputs/observations are rejected rather than canonicalized.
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
- **`observationSchemaVersion`** belongs to the adapter: bump it whenever observation fields change
  and update scenario/condition expectations with it.
- **Replay `schemaVersion`** versions the replay envelope. `agent_play_replay_format.gd` rejects
  versions other than `1`.
- **MCP server version** is reported in `initialize.serverInfo.version` and printed by `--version`.
- Update `addons/agent_play` and the MCP server together; they are released from the same
  repository and tested against each other.
