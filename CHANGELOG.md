# Changelog

All notable changes to `godot-agent-play` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and package releases use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Package versions are independent from
`protocolVersion`, replay `schemaVersion` and the adapter-owned `observationSchemaVersion`; see the
[versioning policy](docs/protocol.md#versioning) and the
[release process](docs/development.md#releases-and-versioning).

## [Unreleased]

### Added

- Runtime capability manifest: `godot-agent-play capabilities [--json]` and the exported
  `getCapabilities()` helper in `mcp-server/src/capabilities.js` report the package version, protocol
  version, replay schema versions, runtime kind (`gdscript`) and supported feature identifiers
  (`choices`, `maxTicks`, `policyOptions`, `bundledRuntime`). The same capabilities are in the MCP
  `initialize` response (`capabilities.experimental["godot-agent-play"]`), `doctor` (`capabilities`
  plus `bridge.runtime`/`bridge.features`), the bridge ready handshake (`runtime`, `features`) and
  `agent_play_install.json`. New additive runtime features are registered in `RUNTIME_FEATURES`
  (`mcp-server/src/protocol.js`) and `FEATURE_IDS` (`addons/agent_play/agent_play_protocol.gd`);
  docs updated in `README.md`, `docs/protocol.md`, `docs/adapting.md`, `docs/development.md` and the
  addon README.

## [0.1.1] - 2026-12-30

### Added

- Draft/choice protocol support: observations may expose pending options as a top-level `choices`
  array and actions select one by zero-based index or id with a top-level `choice` field; the
  harness validates choices, exposes them to policies, keeps `run_until` stepping past pending
  choices and replays them byte-for-byte (additive within `protocolVersion` 1 and replay
  `schemaVersion` 2). The fixture gains a one-time level-up draft, a `draftChoice` policy option and
  the `first-draft` scenario with a checked-in golden replay.
- Tick-based run limits: `run_until` accepts an optional `maxTicks` budget (1..36000) alongside or
  instead of `timeoutMs`, stops with `outcome: "maxTicks"` while reporting `ticksRun` and
  `elapsedMs`, and manifest scenarios accept `maxTicks` with or without `timeoutMs`. MCP tool
  schemas, the adapter guide and the protocol docs describe both features.
- Longer deterministic scenarios: `run_until`/scenario `maxTicks` and replays now support up to
  36000 ticks (10 simulated minutes at 60 Hz) instead of 7200, so long timeline scenarios run and
  verify byte-for-byte with fixed ticks; combine long runs with `--fixed-fps 60` fast mode.
- npm publishing: publish metadata (`keywords`, public `publishConfig`, docs-only package files) and
  a provenance-enabled `publish-npm` release job, with npm trusted-publishing and `NPM_TOKEN`
  setup documented.
- npm install and update docs: `npx -y godot-agent-play@X.Y.Z`, `npm install -g` and
  `update-addon` from the pinned npm version, alongside the release archive flow.
- C#/.NET integration guide: `docs/adapting.md` documents the GDScript-adapter/C#-host facade
  pattern with a minimal `GameHost.cs`/`GameAdapter.gd` example and the interop, canonical JSON and
  fixed-tick pitfalls.

## [0.1.0] - 2026-12-28

### Added

- Deterministic headless agent play harness and stdio bridge for Godot 4.3+ games (standard and
  .NET builds; Godot 4.8 primary): fixed physics-tick stepping, seeded runs and canonical JSON
  observations.
- Self-describing replay `schemaVersion: 2` with adapter, protocol, observation-schema and
  manifest-hash metadata, deterministic replay save/verify and read compatibility for
  `schemaVersion: 1` replays.
- GDScript adapter contract with scripted policies, condition expressions, scenario manifests and
  adapter scaffold generation (`init-adapter`, `init`).
- Dependency-free Node 22+ MCP stdio server exposing `reset`, `observe`, `step`, `run_until`,
  `list_scenarios`, `save_replay` and `load_replay` with tool schemas generated from the adapter
  manifest, plus ready-to-paste client configs (`config`).
- `godot-agent-play test` scenario batch runner and golden replay regression check over one bridge
  with `--scenarios`, `--golden`, `--update-golden`, `--repeat`, JSON and JUnit reports, checked-in
  fixture goldens and a consumer CI recipe.
- `replay-diff` CLI command comparing two replays and reporting metadata, seed, input and
  JSON-pointer field differences, optionally annotated with the adapter's observation schema.
- `doctor`, `init` and `update-addon` CLI commands: self-service diagnostics with actionable fixes,
  starter project files, deterministic install manifests and atomic addon updates.
- Determinism guardrails: startup audit of the adapter subtree (process modes, time scale, fixed
  FPS, `_process` gameplay, impure `observe` and paused-state mutation heuristics), strict mode and
  the `verify-replay --repeat N [--realtime]` stability command.
- Performance benchmark (`npm run bench`, `bench:smoke`) and hot-path optimizations for step
  batches, policy loops and 7200-tick replay save/verify with byte-identical replay output.
- Optional `addons/agent_play/` addon installation (`install-addon`) alongside the default no-addon
  `--script` runtime, with a dedicated addon icon and addon-local README/LICENSE.
- Godot Asset Store packaging: addon-only `godot-agent-play-vX.Y.Z-asset-store.zip`, listing copy,
  16:9 store thumbnail and release workflow smoke tests.
- Headless fixture runner, reference adapter/sandbox and MCP demo flow.
- Release workflow, source zip, npm tarball, Asset Store addon zip, version checks and artifact
  smoke tests.
- Deterministic fuzz/property and protocol boundary tests with parser and validation hardening.
