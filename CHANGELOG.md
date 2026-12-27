# Changelog

All notable changes to `godot-agent-play` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and package releases use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Package versions are independent from
`protocolVersion`, replay `schemaVersion` and the adapter-owned `observationSchemaVersion`; see the
[versioning policy](docs/protocol.md#versioning) and the
[release process](docs/development.md#releases-and-versioning).

## [Unreleased]

### Added

- `godot-agent-play test` scenario batch runner and golden replay regression check over one bridge
  with `--scenarios`, `--golden`, `--update-golden`, `--repeat`, JSON and JUnit reports, checked-in
  fixture goldens and a consumer CI recipe.

## [0.1.0] - 2026-12-27

### Added

- Deterministic headless agent play harness and stdio bridge for Godot 4.3+ games (standard and
  .NET builds; Godot 4.8 primary): fixed physics-tick stepping, seeded runs and canonical JSON
  observations.
- Self-describing replay `schemaVersion: 2` with adapter, protocol, observation-schema and
  manifest-hash metadata, deterministic replay save/verify and read compatibility for
  `schemaVersion: 1` replays.
- GDScript adapter contract with scripted policies, condition expressions, scenario manifests and
  adapter scaffold generation (`init-adapter`).
- Dependency-free Node 22+ MCP stdio server exposing `reset`, `observe`, `step`, `run_until`,
  `list_scenarios`, `save_replay` and `load_replay` with tool schemas generated from the adapter
  manifest, plus ready-to-paste client configs (`config`).
- `replay-diff` CLI command comparing two replays and reporting metadata, seed, input and
  JSON-pointer field differences, optionally annotated with the adapter's observation schema.
- Optional `addons/agent_play/` addon installation (`install-addon`) alongside the default no-addon
  `--script` runtime.
- Headless fixture runner, reference adapter/sandbox and MCP demo flow.
- Release workflow, source zip and npm tarball release artifacts, version checks and artifact smoke
  test.
