# Godot Asset Store listing

`godot-agent-play` is published as an addon on the [Godot Asset Store](https://store.godotengine.org/),
the beta successor of the Asset Library used by Godot 4.8. The store distributes an addon-only
archive; the Node 22+ MCP server and CLI are distributed separately through npm and the GitHub
Releases.

- Listing URL (after approval): <https://store.godotengine.org/asset/sighmonk/agent-play/>
- Publisher: `sighmonk` — <https://store.godotengine.org/publisher/sighmonk/>
- Addon archive: `godot-agent-play-vX.Y.Z-asset-store.zip`, built by the [Release workflow](../.github/workflows/release.yml)
  and attached to the GitHub Release.
- Uploads are manual: the store API is read-only for assets and there is no upload CLI yet
  ([Asset Store CLI tracker](https://github.com/godotengine/godot-asset-store-tracker/issues/15)).
  Every new version, media change and settings edit is applied by hand on the store management page.
- No `EditorPlugin`: the runtime is launched by the MCP server, the headless runner or an
  editor-authored bridge scene. There is no `plugin.cfg` and nothing appears in
  **Project Settings → Plugins**. The editor dock was evaluated and deferred in
  [#4](https://github.com/sighmonk/godot-agent-play/issues/4).

## Store fields

### Publisher and asset

| Store field | Value |
| --- | --- |
| Publisher name | `sighmonk` |
| Publisher URL slug | `sighmonk` |
| Asset name | `Agent Play: Test your game!` |
| Asset URL slug | `agent-play` |

Create the publisher and asset on <https://store.godotengine.org/> with **Upload Asset**, accept the
terms of service and continue to the management page.

### Settings

| Store field | Value |
| --- | --- |
| Asset summary | `Drive your Godot 4 game headlessly with AI agents, scripted policies and deterministic replay verification.` |
| Asset type | `Addon` |
| License | `MIT` |
| Source code link | `https://github.com/sighmonk/godot-agent-play` |
| Tags | `AI`, `AI Agent`, `Testing`, `Automation`, `GDScript`, `Tool` |
| AI usage disclosure | `Yes — code and documentation were developed with the help of an AI coding assistant (GitHub Copilot).` |

When picking tags in the store, prefer existing store tags and do not add the opposite
singular/plural form of a tag that already exists (the store guidelines ask for one form only).
Do not use the asset name itself as a tag.

### Detailed description

Plain text for the store description field:

```text
Agent Play lets an AI agent or a test harness drive your Godot 4 game without a window: start a seeded run, step fixed physics ticks with explicit actions, drive scripted policies until a condition holds, capture canonical observations and verify deterministic replays byte-for-byte.

This addon is the GDScript runtime (Godot 4.3+, standard and .NET builds): the headless harness, stdin/stdout bridge, condition parser, manifest validator, replay format and headless runner. Game rules stay in a small game-owned GDScript adapter; the harness, bridge and replay format stay generic.

What you get:
- Deterministic seeded runs on fixed physics ticks, with the scene tree frozen between calls.
- Scripted policies and condition-driven run_until with timeouts or deterministic `maxTicks` budgets, modal `choices`/`choice` draft picks and per-tick traces.
- Self-describing replays (schemaVersion 2, with adapter, protocol, observation-schema and manifest-hash metadata) and byte-for-byte replay verification; schemaVersion 1 replays remain readable.
- Determinism audit warnings at startup for process modes, time scale, fixed FPS and gameplay in _process.
- Optional editor-authored bridge scene and a headless runner.

Using it:
1. Install the addon; the files land in res://addons/agent_play/.
2. Write (or generate with the companion CLI) a GDScript adapter that declares your manifest, actions, observations, metrics and policies.
3. Run the headless runner with `godot --headless --path <project> --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=idle-2s`, or connect the companion Node 22+ MCP stdio server (reset, observe, step, run_until, list_scenarios, save_replay, load_replay, plus the test, replay-diff, verify-replay and doctor CLI tools) from npm (npx -y godot-agent-play@X.Y.Z) or https://github.com/sighmonk/godot-agent-play/releases with --runtime res://addons/agent_play/agent_play_bridge_main.gd.

Good to know:
- There is no EditorPlugin or plugin.cfg; the runtime is headless tooling, not an editor dock.
- The Node MCP server and CLI are not part of this addon archive; run them from npm (npx -y godot-agent-play@X.Y.Z) or download them from the GitHub Releases page.
- Keep addons/agent_play/, AgentPlay/* and .agent-play/ out of exported games.
- protocolVersion is 1; Godot 4.8 is the primary tested version and 4.2 or older is rejected at startup.
- Full documentation: https://github.com/sighmonk/godot-agent-play#documentation

Credits: Godot Engine logo © 2017 Andrea Calabró, licensed under CC BY 4.0 (recolored for the thumbnail); icons from Lucide (ISC); Noto Sans typeface (SIL OFL 1.1). This community addon is not affiliated with or endorsed by the Godot Engine project.
```

### Media

| Store slot | File | Notes |
| --- | --- | --- |
| Thumbnail (required, 16:9) | [`docs/media/asset-store-thumbnail.png`](media/asset-store-thumbnail.png) | 1280×720 PNG; recolored Godot logo and large `Agent Play` title set in Noto Sans, four Lucide icon badges (`bot`, `sparkles`, `gamepad-2`, `monitor-play`), small sighmonk mark top-right and `v0.1.0` ribbon bottom-right on the dark green raster-striped field |
| Screenshot 1 | [`docs/media/mcp-tools.png`](media/mcp-tools.png) | 1280×966 PNG; the seven MCP tools and manifest-generated descriptions from a live `tools/list` response, framed on the brand backdrop |
| Screenshot 2 | [`docs/media/agent-play-fixture-flow.png`](media/agent-play-fixture-flow.png) | 1280×720 PNG; headless MCP demo: list scenarios, `run_until first-kill`, save and verify the replay byte-for-byte, framed on the brand backdrop |
| Screenshot 3 | [`docs/media/ai-director-demo-chase-after.png`](media/ai-director-demo-chase-after.png) | 1280×720 PNG; gameplay frame from the [`ai-director-demo`](https://github.com/sighmonk/ai-director-demo) consumer, scaled and framed on the brand backdrop |
| Video | — | Optional YouTube link; not required |

The store requires screenshots of at least 1280×720 pixels. The three store screenshots place the
real capture on the dark green brand field as a rounded card with a hairline border;
`mcp-tools.png` is 1280×966 so its dense terminal text stays at native size.

### Version

| Store field | Value |
| --- | --- |
| Version name | `0.1.0` (match `package.json` and the GitHub tag without the `v`) |
| Minimum Godot version | `4.3` |
| Maximum Godot version | leave empty (tested through 4.8; the bridge rejects engines older than 4.3) |
| Asset file | `godot-agent-play-v0.1.0-asset-store.zip` from the [GitHub Release](https://github.com/sighmonk/godot-agent-play/releases/tag/v0.1.0) |
| Additional information | `Addon-only GDScript runtime (addons/agent_play). The companion Node 22+ MCP server and CLI are in the GitHub Release. protocolVersion 1, replay schemaVersion 2. No EditorPlugin/plugin.cfg.` |

Changelog for the version field: paste the matching `## [X.Y.Z]` section from
[`CHANGELOG.md`](../CHANGELOG.md) (the same text the GitHub Release notes use). Keep the store version
equal to the release tag and the package version.

Pricing is **Free**; donations and reviews are optional.

## Submission checklist

1. Log in at <https://store.godotengine.org/> and choose **Upload Asset**.
2. Fill in the publisher and asset fields above and accept the terms of service; continue to the
   management page.
3. **Settings:** paste the summary, detailed description and AI usage disclosure; pick `Addon`,
   `MIT`, the source link and the tags.
4. **Media:** upload `docs/media/asset-store-thumbnail.png` as the thumbnail and the screenshots
   listed above (featured image optional).
5. **Versions:** add version `0.1.0`, paste the changelog, set minimum Godot `4.3`, leave maximum
   empty, upload `godot-agent-play-v0.1.0-asset-store.zip` and fill in the additional information.
6. **Pricing:** keep the asset free (optionally add a donation link and keep reviews enabled).
7. **Overview:** press **Submit** and wait for review (manual, may take a few days). If it is
   rejected, address the reason and resubmit.
8. After approval, open <https://store.godotengine.org/asset/sighmonk/agent-play/> and confirm the
   archive downloads, the thumbnail is the 16:9 image and the screenshots are in place.
9. Update the Asset Store link in [README.md](../README.md) and [adapting.md](adapting.md) if the
   final URL or wording changed.

## Updating the listing for a new release

1. Bump `package.json`, `mcp-server/src/protocol.js`, `CHANGELOG.md` and the docs as described in
   [development.md](development.md#releases-and-versioning).
2. Run or let CI run `node mcp-server/scripts/release.mjs asset-store-smoke --tag vX.Y.Z`, then
   publish the GitHub Release; the workflow builds and attaches the new
   `godot-agent-play-vX.Y.Z-asset-store.zip` and smoke-tests it with Godot.
3. In the store management page open **Versions**, add version `X.Y.Z`, paste the new changelog,
   update minimum/maximum Godot versions if needed and upload the new archive. Check the media and
   description for stale details (for example a changed Godot minimum or feature list).
4. Update the table in this file and the links in README/docs when versions or fields change.

## Building and validating the archive

```powershell
# Build dist/godot-agent-play-v0.1.0-asset-store.zip (reproducible, Node only)
node mcp-server/scripts/release.mjs asset-store --tag v0.1.0 --out dist

# Validate an existing archive layout and LICENSE against the repository
node mcp-server/scripts/release.mjs asset-store --tag v0.1.0 --artifact dist/godot-agent-play-v0.1.0-asset-store.zip

# Extract into a clean temporary Godot project and run the fixture first-kill scenario (needs Godot 4.3+)
node mcp-server/scripts/release.mjs asset-store-smoke --tag v0.1.0
```

`asset-store-smoke` accepts `--godot <path>` (otherwise `GODOT_BIN`, `GODOT_PATH`, `GODOT`, the
common Windows console path and `godot` are tried) and `--artifact <zip>` to smoke-test an already
downloaded release asset.

The archive contains **only** `addons/agent_play/`:

- the runtime `*.gd` modules and their `*.gd.uid` sidecars (Godot 4.3 ignores the sidecars, Godot
  4.4+ keeps the stable UIDs);
- `README.md` (addon-local install/usage notes), `LICENSE` (byte-identical copy of the repository
  `LICENSE`) and `icon.svg`.

It deliberately excludes `*.import` metadata, `.gitignore`/`.gitattributes`, `.github/`, `Fixture/`,
`mcp-server/`, `docs/`, `project.godot`, `agent_play_install.json` and any test or local files. The
ZIP is reproducible: entries are sorted and timestamps are fixed, so rebuilding it gives the same
SHA-256.

## Installing from the Asset Store

The store copies the files from `addons/agent_play/` into the project. The addon has no
`EditorPlugin`; choose one of the two runtime paths from [adapting.md](adapting.md):

- pass `--runtime res://addons/agent_play/agent_play_bridge_main.gd` to the Node MCP server together
  with your adapter (`--adapter res://AgentPlay/MyGameAdapter.gd`), or
- author a bridge scene in the Godot editor (root `Node` with
  `res://addons/agent_play/agent_play_bridge.gd` and a child adapter node) and use `--bridge-scene`,
  or
- run the headless runner directly with
  `godot --headless --path <project> --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/MyGameAdapter.gd --scenario=idle-2s`.

The Node MCP server and CLI are not in the addon archive. Run the CLI from npm with
`npx -y godot-agent-play@X.Y.Z` (or download the source release from
[GitHub Releases](https://github.com/sighmonk/godot-agent-play/releases)), and keep the addon
version and MCP server version/protocol matched. You can also use the default no-addon runtime,
which does not need the addon at all.

## Credits and licenses

- **Godot Engine logo** — `docs/media/godot-logo.svg`, Copyright © 2017 Andrea Calabró, licensed
  under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); see
  `docs/media/godot-logo.LICENSE.txt`. The thumbnail recolors the logo to the sighmonk brand palette.
  Godot is a trademark of the Godot Engine contributors; this community addon is not affiliated with
  or endorsed by the Godot Engine project.
- **Lucide icons** — `bot`, `sparkles`, `gamepad-2` and `monitor-play` in the store thumbnail, from
  [lucide.dev](https://lucide.dev), ISC License, Copyright (c) 2026 Lucide Icons and Contributors:

  ```text
  ISC License

  Copyright (c) 2026 Lucide Icons and Contributors

  Permission to use, copy, modify, and/or distribute this software for any
  purpose with or without fee is hereby granted, provided that the above
  copyright notice and this permission notice appear in all copies.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
  WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
  MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
  ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
  WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
  ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
  OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
  ```

- **Noto Sans** — `Agent Play` title and `v0.1.0` ribbon in the store thumbnail, Copyright 2022
  The Noto Project Authors (<https://github.com/notofonts/latin-greek-cyrillic>), licensed under
  the [SIL Open Font License 1.1](https://openfontlicense.org).
- **sighmonk brand mark and palette** — used in the store thumbnail and addon icon.
- **Addon icon** — `addons/agent_play/icon.svg` and `docs/media/agent-play-icon.png` are original
  artwork contributed under the repository MIT license.
