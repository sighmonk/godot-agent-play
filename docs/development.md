# Development

Detailed reference for AI coding agents and contributors working on `godot-agent-play` itself. For
the adapter contract see [adapting.md](adapting.md), for the bridge protocol see
[protocol.md](protocol.md) and for the contributor workflow see [CONTRIBUTING.md](../CONTRIBUTING.md).

## What this repository is

`godot-agent-play` provides deterministic headless agent play, scripted policies and replay
verification for Godot 4 games (standard or .NET builds), exposed over MCP. It is not a game: it is
a GDScript runtime (`addons/agent_play/`), an optional addon copy of the same files, and a
dependency-free Node.js MCP stdio server (`mcp-server/`). `Fixture/` is a small reference adapter
and sandbox that exercises the full contract.

The runtime has two launch paths from one GDScript source:

- **Default no-addon runtime.** The server launches the package copy of
  `addons/agent_play/agent_play_bridge_main.gd` with
  `godot --headless --path <project> --script <launcher> -- --adapter=<res://script>`. Nothing needs
  to be copied into the game project.
- **Optional addon mode.** `install-addon` copies `addons/agent_play/` into the project and the
  server pins it with `--runtime res://addons/agent_play/agent_play_bridge_main.gd` (or uses an
  editor-authored bridge scene via `--bridge-scene`).

| Path | Contents |
| --- | --- |
| `addons/agent_play/` | GDScript runtime: protocol/JSON/condition/manifest/replay helpers, `agent_play_harness.gd`, `agent_play_bridge.gd`, `agent_play_runner.gd` and the `*_main.gd` launchers |
| `Fixture/` | Reference adapter (`FixtureAdapter.gd`), checked-in golden replays (`Fixture/golden/`) and headless self-check (`FixtureSandbox.gd`) |
| `mcp-server/` | Node 22+ ESM MCP stdio server, CLI, release helper and tests. Uses only Node built-ins. |
| `docs/` | [Adapting your game](adapting.md), [MCP clients](clients.md), [protocol](protocol.md), [security](security.md), [demo media](media/README.md). Keep them in sync with behaviour and limits. |
| Contributor docs | [CONTRIBUTING.md](../CONTRIBUTING.md), [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md), [SECURITY.md](../SECURITY.md). |

## Requirements

| Component | Version |
| --- | --- |
| Godot | 4.3 minimum; 4.8 primary. Standard or .NET build (on Windows use the console executable) |
| Node.js | 22 or newer (22 and 24 are tested) |

No .NET SDK is required. Godot is not always on `PATH`. The MCP server resolves it from `GODOT_BIN`,
`GODOT_PATH`, `GODOT`, then `C:\Godot\4.8.0mono\Godot_v4.8-stable_mono_win64_console.exe` on
Windows, then `godot`. Set `GODOT_BIN` to the console executable when running Godot checks on
Windows.

Supported engines are Godot 4.3 or newer with standard and .NET builds; CI's `Build & Test` job
runs Godot 4.8.0 standard with Node 22, and the `Compatibility` matrix runs Godot 4.8.0 standard
with Node 24, Godot 4.8.0 .NET with Node 22, and Godot 4.3.0 standard with Node 22 and 24. Godot
4.2 and older 4.x (including Godot 4.2, which cannot read piped stdin on Windows) and Godot 3.x are
unsupported; the bridge rejects engines older than 4.3 with a clear `ready:false` error.

## Verify changes

Run the narrowest command covering the change, then widen as needed. Report real commands and their
results; never claim a check passed without its output.

```powershell
godot --headless --path . --import
godot --headless --path . --script res://Fixture/FixtureSandbox.gd
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=idle-2s
godot --headless --path . --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://Fixture/FixtureAdapter.gd --scenario=first-kill
node mcp-server/bin/godot-agent-play.js test --project . --adapter res://Fixture/FixtureAdapter.gd --golden Fixture/golden
node mcp-server/scripts/benchmark.mjs --smoke

node --test mcp-server/test/unit.test.mjs
node --test mcp-server/test/integration.test.mjs
```

`mcp-server/test/integration.test.mjs` spawns Godot against the fixture adapter, so it needs a
working Godot 4.3+ executable.

- `FixtureSandbox` must print `[FixtureSandbox] PASS` and exit 0.
- The runner must print a line starting with `DONE` and exit 0 for each scenario.
- The golden scenario check must exit 0 against the checked-in `Fixture/golden/` replays.
- The benchmark smoke check prints throughput, latency, replay bytes and memory numbers and must
  pass its generous CI thresholds (see
  [Performance and benchmarking](adapting.md#performance-and-benchmarking)).
- If Godot is unavailable, state which checks you could not run and why instead of substituting them.
- CI (`.github/workflows/ci.yml`) runs all of the above in the `Build & Test` job, which is required
  to merge; do not rename that job.
- Release metadata and packaging are checked by
  `node mcp-server/scripts/release.mjs check --tag vX.Y.Z` and
  `node mcp-server/scripts/release.mjs smoke --tag vX.Y.Z`; `smoke` also runs inside the Node unit
  tests and in `Build & Test`.

## Invariants and constraints

- **Determinism.** Simulation and observation code must not use wall-clock time, unseeded randomness
  or frame delta for gameplay rules. Keep JSON canonical (fixed key order, rounded numbers, invariant
  formatting) so replay comparisons stay byte-identical across platforms. Use `agent_play_json.gd`
  instead of `JSON.stringify`: Godot 4.3 prints whole floats as `1` while 4.8 prints `1.0`.
- **Runtime loading.** GDScript runtime modules must not `preload("res://addons/...")`; load
  sibling modules from `get_script().resource_path.get_base_dir()` so the same files run from the
  package path (no-addon runtime) and from `res://addons/agent_play/` (addon mode).
- **Versioning.** Package releases follow SemVer (`package.json` and `SERVER_VERSION` in
  `mcp-server/src/protocol.js` stay in sync); `protocolVersion` is `1`, replay `schemaVersion` is `2`
  (`schemaVersion: 1` replays remain readable) and the observation schema version is owned by the
  adapter. Bump compatibility versions only for breaking changes and update the addon/runtime, MCP
  server, tests and [protocol.md](protocol.md) together; see [Versioning](protocol.md#versioning)
  and [Releases and versioning](#releases-and-versioning). Additive optional fields (such as the
  choice protocol's observation `choices`/action `choice` and `run_until` `maxTicks`) stay within
  `protocolVersion: 1` and replay `schemaVersion: 2`. Register each new additive runtime feature in
  `RUNTIME_FEATURES` (`mcp-server/src/protocol.js`, with its first package version) and
  `FEATURE_IDS` (`addons/agent_play/agent_play_protocol.gd`) so `capabilities`, MCP `initialize`,
  `doctor` and the bridge ready handshake advertise it.
- **Godot-owned files.** Never edit `*.tscn`, `*.tres`, `project.godot`, `*.import`, `*.cfg` or
  `.godot/` by hand, by patch or by script. Scene and resource changes belong in the Godot editor
  (use an editor MCP tool when one is connected); otherwise stop and give exact editor steps.
- **Local tooling and secrets.** Never commit `.env`, `.agent-play/`, `.godot/`, `.mcp/`, `.mcp.json`,
  `.vscode/`, `.ai-game-dev/`, `addons/godot_mcp/`, `Directory.Build.props` or build output
  (`bin/`, `obj/`). Some of these are ignored only in a local `.git/info/exclude`, so check
  `git status` before staging and stage explicit paths instead of `git add -A`.
- **Dependencies.** `mcp-server` stays dependency-free (Node built-ins and `node:test` only). Do not
  add npm or NuGet dependencies without asking.
- **Toolchain pins.** Keep Godot 4.8.0 as the primary CI version, Godot 4.3.0 as the minimum
  compatibility floor and Node 22+; do not upgrade them unasked. The in-engine runtime stays
  GDScript: do not introduce C# or GDExtension/Rust unless profiling shows a real bottleneck and an
  issue asks for it.
- **GDScript style.** Follow `.editorconfig`: tabs for indentation, `snake_case` functions and
  variables, `_camelCase` private fields, explicit types where inference would produce `Variant`
  (the repository's Godot settings treat inferred-from-Variant warnings as errors in some versions),
  and no `Node`-specific code in the pure helper modules (`agent_play_json.gd`,
  `agent_play_condition.gd`, `agent_play_manifest.gd`, `agent_play_replay_format.gd`).
- **Scope.** Make the smallest change that solves the issue. Do not reformat, rename or fix
  unrelated code in the same PR.

## Tests

- `Fixture/FixtureSandbox.gd` covers the core rules (canonical JSON, manifest validation, condition
  parsing/evaluation, replay v2 metadata build/parse and v1 compatibility) and the reference
  adapter/harness (seeding, normalization, pause/resume, batch parity, choice/draft extraction,
  validation and replay, `maxTicks` scenario manifests, repeated determinism, scenarios, replay
  verification).
- `mcp-server/test/unit.test.mjs` covers CLI parsing, launch-mode validation, the addon installer,
  GDScript adapter scaffold generation, client config generation, tool schema generation (including
  `maxTicks` and choice documentation), replay envelope parsing, `replay-diff` output, scenario
  selection (including tick-budget scenarios) and golden replay formatting, strict argument
  validation, benchmark CLI/threshold formatting, release version checks, zip packaging, the release
  artifact smoke test and the Godot Asset Store addon archive layout.
- `mcp-server/test/integration.test.mjs` covers the full MCP server <-> Godot bridge flow using the
  fixture adapter in the default no-addon mode (including draft choices, tick-budget runs and
  byte-exact replays that include choices), replay metadata compatibility (v1 and v2), `replay-diff`,
  the golden scenario test command (match, mismatch, missing, unreached, update and repeat), an
  installed addon runtime, the Asset Store addon archive smoke test in a clean Godot project,
  generated client configs and the generated GDScript adapter scaffold with the bundled runtime.
- Add focused tests for behaviour the change introduces or fixes (including edge cases) in the
  existing test files (`Fixture/FixtureSandbox.gd`, `mcp-server/test/*.test.mjs`). Do not delete,
  skip or loosen a failing test to get green.

## Releases and versioning

Package releases follow SemVer and are published as GitHub Releases with pinned source archives.
Package versions are independent from `protocolVersion` (`1`), replay `schemaVersion` (currently `2`,
accepting `1`) and the adapter-owned `observationSchemaVersion`; the full policy (including pre-1.0
rules) is in [protocol.md](protocol.md#versioning).

### Version bump checklist

Bump these files together before tagging a release. The runtime is GDScript: there is no C# project
to bump, and C# files must not be added or edited for a release.

- [ ] `package.json` — `version` is the source of truth for the release (`X.Y.Z`); keep the npm
      publish metadata (`publishConfig`, `keywords`, `files`, `repository`, `engines`) intact.
- [ ] `mcp-server/src/protocol.js` — keep `SERVER_VERSION` equal to `package.json` `version`.
- [ ] `CHANGELOG.md` — move the `Unreleased` entries under `## [X.Y.Z] - YYYY-MM-DD`; the GitHub
      Release notes are generated from that section.
- [ ] `docs/protocol.md` — update the versioning policy, limits table and protocol details (including
      replay metadata and `replay-diff` output when the replay schema changes) when a compatibility
      version or the contract changes.
- [ ] If the change is breaking or changes the replay envelope: bump `PROTOCOL_VERSION` in
      `mcp-server/src/protocol.js` and `CURRENT_VERSION` in
      `addons/agent_play/agent_play_protocol.gd` for protocol changes; bump
      `REPLAY_SCHEMA_VERSION`/`OLDEST_REPLAY_SCHEMA_VERSION` in `mcp-server/src/protocol.js` and
      `CURRENT_SCHEMA_VERSION`/`OLDEST_SCHEMA_VERSION` in
      `addons/agent_play/agent_play_replay_format.gd` with the matching parser in
      `mcp-server/src/replay.js` for replay schema changes. Update `replay-diff`, the runtime, MCP
      server, tests and docs together. `observationSchemaVersion` stays adapter-owned.
- [ ] `README.md`, `docs/clients.md` and this file — only when commands, install paths or supported
      versions change.
- [ ] `docs/asset-store.md` — keep the listing fields, version and changelog notes in sync when a
      release is published to the Godot Asset Store.
- [ ] Run the verification commands and the release checks:

```powershell
node mcp-server/scripts/release.mjs check --tag v0.1.1
node mcp-server/scripts/release.mjs smoke --tag v0.1.1
node mcp-server/scripts/release.mjs asset-store-smoke --tag v0.1.1
```

### Release artifacts

`node mcp-server/scripts/release.mjs package --tag vX.Y.Z --out dist` builds
`dist/godot-agent-play-vX.Y.Z.zip` with one root folder `godot-agent-play-vX.Y.Z/` containing
`addons/agent_play/`, `mcp-server/`, `Fixture/`, `docs/` (Markdown only), `package.json`, `README.md`,
`CHANGELOG.md` and `LICENSE`. The release workflow also builds the npm tarball
`godot-agent-play-X.Y.Z.tgz` (with `npm pack`), publishes it to the npm registry as
`godot-agent-play@X.Y.Z` with provenance and attaches it to the release together with the
addon-only `godot-agent-play-vX.Y.Z-asset-store.zip` for the Godot Asset Store and
`SHA256SUMS.txt`.

The npm tarball contains only `addons/agent_play/`, `mcp-server/bin/`, `mcp-server/src/`,
`docs/*.md`, `README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`; tests, `Fixture/`,
`docs/media/`, build output and local files are excluded. `release.mjs check` also validates the
publish metadata (`repository`, `bugs`, `homepage`, `keywords`, `engines.node >= 22`,
`publishConfig.access: public` and the required `files` entries).

The smoke check extracts the zip into a temporary directory, validates the archive layout and
required files, runs the extracted CLI with `--version`, then runs `install-addon` against a temporary
Godot project (including overwrite refusal and `--force` reinstall) and validates the installed
`agent_play_install.json` manifest against the release version. It needs Node.js only, not Godot. The
same check runs inside the Node unit tests and in the `Build & Test` CI job.

`node mcp-server/scripts/release.mjs asset-store --tag vX.Y.Z --out dist` builds
`dist/godot-agent-play-vX.Y.Z-asset-store.zip`, the addon-only archive for the Godot Asset Store.
Its entries are only `addons/agent_play/` (runtime scripts and `.uid` sidecars, `README.md`,
`LICENSE` and `icon.svg`), laid out as the store requires; `.import` metadata, tests, `Fixture/`,
`mcp-server/`, docs and install manifests are excluded. `asset-store-smoke` extracts it into a
temporary Godot project with the fixture adapter and runs the `first-kill` scenario (requires Godot
4.3+; pass `--godot <path>` or set `GODOT_BIN`). The Release workflow builds and smoke-tests the
archive and attaches it to the release; the same smoke runs in the Node integration tests. Listing
copy, submission steps and credits are in [asset-store.md](asset-store.md).

### Cutting a release

Releases are cut by the maintainer from `main` once `Build & Test` is green and the version bump and
changelog entries above are merged. The [Release workflow](../.github/workflows/release.yml) makes the
first release a one-action step:

1. Open the repository's **Actions** tab, select **Release**, choose **Run workflow** on `main`, and
   leave `tag` empty to use `v<package.json version>` (or enter an explicit `vX.Y.Z`). Set
   `dry_run` to build and smoke-test the artifacts without creating a tag or release. Set
   `skip_release` to verify, package and run `publish-npm` without creating the tag or GitHub
   Release — use it to recover when the release already exists (for example after a failed
   `publish-npm`).
2. The workflow validates the tag against `package.json`, `SERVER_VERSION` and `CHANGELOG.md`, runs
   the Godot and Node checks from CI, builds and smoke-tests the artifacts (including the Asset Store
   addon archive), creates the tag at `main` HEAD, publishes the GitHub Release with the changelog
   section as notes and the artifacts attached, then publishes the npm tarball to the npm registry.
3. Alternatively, push a `vX.Y.Z` tag on the release commit; the same workflow runs for `v*.*.*` tag
   pushes and publishes the release for that tag.

The workflow uses `GITHUB_TOKEN` (`contents: read` for verification and packaging, `contents: write`
only in the `publish` job) and, in the `publish-npm` job, npm trusted publishing or the `NPM_TOKEN`
secret; `publish-npm` is the only job with `id-token: write`. A manual dispatch for an existing tag
fails instead of overwriting a published release (use `skip_release` to run `publish-npm` for that
existing release), and npm rejects republishing an existing version.

### npm publishing setup

The `publish-npm` job publishes the tarball built by the `package` job to
`https://registry.npmjs.org` after the GitHub Release is created. It runs on Node 24 (npm 11.5.1 or
newer) with `id-token: write` and `npm publish --access public --provenance`, so configure one of:

- **Trusted publishing (preferred, no secret):** on npmjs.com open the `godot-agent-play` package
  settings → **Trusted publishing** → GitHub Actions and add user `sighmonk`, repository
  `godot-agent-play`, workflow filename `release.yml`, allowing direct `npm publish` (new
  configurations otherwise allow only `npm stage publish`). npm issues short-lived OIDC credentials
  to that exact workflow and generates the provenance attestation automatically; `NPM_TOKEN` can
  stay unset. Trusted publishing can only be configured once the package exists on npm, so the
  first version needs [First publish of a new package](#first-publish-of-a-new-package); the
  trusted publisher must complete a first successful publish within two days of being created.
- **Token fallback:** create an npm granular access token with read/write access to
  `godot-agent-play` and save it as the repository secret `NPM_TOKEN`
  (`gh secret set NPM_TOKEN --repo sighmonk/godot-agent-play`). The workflow passes it to the publish
  step as `NODE_AUTH_TOKEN`; `--provenance` still works because the job grants `id-token: write`.
  npm may stage publishes made with bypass-2FA tokens instead of publishing directly; see the next
  section.

Prerelease versions (`vX.Y.Z-rc.N`) are published under the `next` dist-tag; stable versions go to
`latest`. Without either credential `publish-npm` fails after the GitHub Release is created;
`dry_run` skips both `publish` and `publish-npm`. If that happens, configure the credential and
dispatch the Release workflow on `main` with the same `tag` and `skip_release` enabled: it
re-verifies, rebuilds and smoke-tests the artifacts and runs `publish-npm` without recreating the
tag or release. Verify a publish with
`npx -y godot-agent-play@X.Y.Z --version` and `npm view godot-agent-play@X.Y.Z version`; the
provenance attestation is shown on the npm package page and can be checked with
`npm audit signatures` in a directory that installed the package.

### First publish of a new package

Trusted publishing can only be configured after the package exists on the npm registry, so the
first publish needs an interactive 2FA approval:

- **Staged publish (Release workflow):** save a bypass-2FA granular access token as `NPM_TOKEN`
  and run the Release workflow (with `skip_release` when the GitHub Release already exists). For a
  new package npm may stage the publish instead of making it live directly: it creates a public
  `0.0.0-stage` placeholder while the real version awaits review. Approve
  `godot-agent-play@<version>` with 2FA on npmjs.com in the **Staged Packages** tab, or with
  `npm stage list` and `npm stage approve <stage-id>`; the approved version is published with the
  `latest` dist-tag (the `0.0.0-stage` placeholder stays in the version list) and keeps its
  provenance attestation.
- **Interactive fallback:** run
  `npm publish ./godot-agent-play-<version>.tgz --access public` from the downloaded release
  tarball and enter the 2FA code. This publish has no provenance attestation.

After the first version is live, configure trusted publishing for `release.yml`, remove the
temporary granular token on npmjs.com under **Access Tokens** and delete the `NPM_TOKEN` secret
(`gh secret delete NPM_TOKEN --repo sighmonk/godot-agent-play`). A newly created trusted publisher
expires if its first publish does not succeed within two days.

### Pinned install and update

Pin one release version (`X.Y.Z`, for example `0.1.1`) in every command and client config. With
npm, run the package without a global install:

```powershell
npx -y godot-agent-play@X.Y.Z --version
npx -y godot-agent-play@X.Y.Z install-addon C:\path\to\your\game
```

`npm install -g godot-agent-play@X.Y.Z` installs the `godot-agent-play` command globally instead. To
update, use the new `X.Y.Z` in `npx` (or reinstall globally), point the MCP client at the new
version (see [clients.md](clients.md)) and, if you installed the addon, run
`npx -y godot-agent-play@X.Y.Z update-addon <project>` (or `install-addon <project> --force`);
projects using the default no-addon runtime need only the version change.

Without npm, or for an offline toolchain, download `godot-agent-play-vX.Y.Z.zip` from the
[Releases page](https://github.com/sighmonk/godot-agent-play/releases) and unzip it to a stable
folder. Replace `X.Y.Z` with the release version.

Windows (PowerShell):

```powershell
gh release download vX.Y.Z --repo sighmonk/godot-agent-play --pattern "godot-agent-play-vX.Y.Z.zip"
Expand-Archive -Path "godot-agent-play-vX.Y.Z.zip" -DestinationPath "$env:USERPROFILE\tools"
node "$env:USERPROFILE\tools\godot-agent-play-vX.Y.Z\mcp-server\bin\godot-agent-play.js" --version
node "$env:USERPROFILE\tools\godot-agent-play-vX.Y.Z\mcp-server\bin\godot-agent-play.js" install-addon C:\path\to\your\game
```

macOS/Linux:

```bash
curl -fsSLO "https://github.com/sighmonk/godot-agent-play/releases/download/vX.Y.Z/godot-agent-play-vX.Y.Z.zip"
unzip -q "godot-agent-play-vX.Y.Z.zip" -d "$HOME/tools"
node "$HOME/tools/godot-agent-play-vX.Y.Z/mcp-server/bin/godot-agent-play.js" --version
node "$HOME/tools/godot-agent-play-vX.Y.Z/mcp-server/bin/godot-agent-play.js" install-addon /path/to/your/game
```

Point the MCP client config at the extracted `mcp-server/bin/godot-agent-play.js` (see
[clients.md](clients.md)). To update, download the new tag into a new folder, point the client at the
new path and run `update-addon <project>` from that new release (or `install-addon <project> --force`)
if you installed the addon; projects using the default no-addon runtime need only the client path
update. Each release also attaches the addon-only `godot-agent-play-vX.Y.Z-asset-store.zip` for the
Godot Asset Store, the npm tarball and `SHA256SUMS.txt` for checksum pinning.

## Git workflow and GitHub rules

Follow the issue -> branch -> PR -> squash merge flow in
[CONTRIBUTING.md](../CONTRIBUTING.md#workflow-issue---branch---pr---merge-to-main). GitHub-specific
rules:

- Every GitHub action is performed as the repository owner's own account. Run
  `gh api user --jq .login` before the first write; if the active account is not the owner, stop and
  ask for authentication.
- Never use `@copilot`, never request or accept a Copilot review and never assign Copilot or another
  agent to an issue, PR or review.
- No agent attribution: no `Co-authored-by` agent trailer, no "generated with" notes and no mention
  of AI in issues, PRs, commits, titles or branch names.
- Issue and PR text is English, like the rest of the repository.
- Tags and releases only when explicitly requested.

## Definition of done

- The requested behaviour is implemented and covered by focused tests (or the change is
  documentation-only).
- The Godot sandbox, both fixture runner scenarios and the Node unit and integration tests pass, or
  the reason a check could not run is stated in the PR.
- Docs are updated when behaviour, commands, layout, protocol or limits change: `README.md` and the
  matching file in `docs/`.
- The PR links its issue and lists the commands actually run with their results.
