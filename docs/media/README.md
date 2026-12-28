# Demo media

Short visual examples of `godot-agent-play`. Everything here is generated from real runs; no UI or
gameplay is mocked. The fixture demo runs headless over stdio MCP, while the `ai-director-demo`
capture is rendered by Godot in Movie Maker mode from the same headless runner scene used by the
MCP bridge.

| Asset | What it shows |
| --- | --- |
| [`agent-play-fixture-flow.gif`](agent-play-fixture-flow.gif) | 1200x328 terminal flow of `node mcp-server/examples/demo-flow.mjs`: connect, `tools/list`, `list_scenarios`, `reset`, `observe`, `run_until first-kill`, `save_replay` and `load_replay` with `matches=true`. |
| [`agent-play-fixture-flow.png`](agent-play-fixture-flow.png) | 1280x720 Godot Asset Store still: the final GIF frame framed on the dark green brand backdrop. |
| [`mcp-tools.png`](mcp-tools.png) | 1280x966 Godot Asset Store screenshot: the seven MCP tools and their manifest-generated descriptions from a live `tools/list` response, framed on the brand backdrop. |
| [`ai-director-demo-chase.gif`](ai-director-demo-chase.gif) | 8-second gameplay clip from the `chase-15s` scenario in the open-source [`ai-director-demo`](https://github.com/sighmonk/ai-director-demo) consumer. |
| [`ai-director-demo-chase.mp4`](ai-director-demo-chase.mp4) | Full-quality 940x648, 60 fps version of the same clip. |
| [`ai-director-demo-chase-before.png`](ai-director-demo-chase-before.png) | 940x648 archived frame at 8.2 simulated seconds: 0 kills, 0 damage, full health. |
| [`ai-director-demo-chase-after.png`](ai-director-demo-chase-after.png) | 1280x720 Godot Asset Store frame of the archived capture at 15 simulated seconds: 4 kills, 20 damage, health 80%, director ratio `0.91 [FLOW]`; the 940x648 frame is scaled to 986x680 and framed on the brand backdrop. |
| [`godot-logo.svg`](godot-logo.svg) | Godot Engine logo used in the README header; license in [`godot-logo.LICENSE.txt`](godot-logo.LICENSE.txt) (CC BY 4.0). |
| [`agent-play-icon.png`](agent-play-icon.png) | 256x256 raster copy of the addon icon [`addons/agent_play/icon.svg`](../../addons/agent_play/icon.svg) (dark green field, lime play glyph, violet card and agent spark from the sighmonk brand palette). |
| [`asset-store-thumbnail.png`](asset-store-thumbnail.png) | 1280x720 (16:9) Godot Asset Store thumbnail: recolored Godot logo with the Agent Play title set in Noto Sans, four Lucide icon badges (`bot`, `sparkles`, `gamepad-2`, `monitor-play`), the small sighmonk mark top-right and a `v0.1.0` ribbon bottom-right. Credits and licenses are in [asset-store.md](../asset-store.md). |

`docs/media/.gdignore` keeps Godot from importing this folder in the repository project.

## Fixture MCP flow (headless)

The terminal GIF is a frame-by-frame render of the captured stdout from
[`mcp-server/examples/demo-flow.mjs`](../../mcp-server/examples/demo-flow.mjs), styled as a terminal
with Pillow. The command and output are deterministic; the terminal chrome and colors are
presentation only. The PNG is the final frame framed at 1280x720 on the brand backdrop for the
Godot Asset Store.

```powershell
godot --headless --path . --import
node mcp-server/examples/demo-flow.mjs
```

Pass `--godot <path>` to pick a specific Godot executable (otherwise the CLI resolves `GODOT_BIN`,
`GODOT_PATH`, `GODOT` or `godot`) and `--replays-dir <dir>` to write the replay outside the ignored
default `.agent-play/replays` directory. The last line of the run is
`PASS: replay verified byte-for-byte`; the script exits with code 0 only when `load_replay` reports
`matches=true` and `firstDifference=null`.

`mcp-tools.png` is rendered from the `tools/list` result of the same server and fixture adapter
(`reset`, `observe`, `step`, `run_until`, `list_scenarios`, `save_replay`, `load_replay`) and framed
at 1280x966 on the brand backdrop for the Asset Store. Run the demo command above and inspect
`tools/list` from any MCP client to see the same schemas.

## ai-director-demo gameplay (archived Movie Maker capture)

These clips predate the GDScript runtime port ([#27](https://github.com/sighmonk/godot-agent-play/issues/27))
and were captured with the former C# runner scene in
[`ai-director-demo`](https://github.com/sighmonk/ai-director-demo). They are kept as visual archive;
the capture commands below describe the historical revision, not the current GDScript runner.

The `chase-15s` scenario (seed `111111`, policy `chase_shoot`); the runner reported
`DONE seed=111111 ticks=901 policy=chase_shoot reached=true`, with 4 kills, 20 damage taken and
health 80 at the end.

```powershell
# from an ai-director-demo checkout
godot --path . --fixed-fps 60 --write-movie <temp>\ai-director-demo-chase.avi `
  res://Src/AgentPlay/AgentPlayRunner.tscn -- --scenario=chase-15s
```

`--fixed-fps 60` keeps simulation steps deterministic while Movie Maker writes frames at 60 fps
(the writer emits each game tick twice, so frames are deduplicated in pairs). The raw 1802-frame
movie is trimmed to frames 840-1800 (7-15 simulated seconds), cropped from 1152x648 to 940x648 to
remove the right-hand debug panel, and converted to MP4/GIF:

```powershell
ffmpeg -y -i ai-director-demo-chase.avi `
  -vf "select='not(mod(n,2))*between(n,840,1800)',setpts=N/(60*TB),crop=940:648:0:0" `
  -an -r 60 -c:v libx264 -pix_fmt yuv420p -crf 18 -preset fast dedup.mp4

ffmpeg -y -i dedup.mp4 -c:v libx264 -pix_fmt yuv420p -crf 25 -preset slow `
  -movflags +faststart ai-director-demo-chase.mp4

ffmpeg -y -i dedup.mp4 -vf "fps=10,scale=560:-2:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=48:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" `
  -loop 0 ai-director-demo-chase.gif

ffmpeg -y -i ai-director-demo-chase.avi -vf "select='eq(n,984)',crop=940:648:0:0" `
  -frames:v 1 -fps_mode passthrough ai-director-demo-chase-before.png
ffmpeg -y -i ai-director-demo-chase.avi -vf "select='eq(n,1798)',crop=940:648:0:0" `
  -frames:v 1 -fps_mode passthrough <temp>\ai-director-demo-chase-after-raw.png
```

The Asset Store `ai-director-demo-chase-after.png` is that 940x648 raw frame scaled to 986x680 and
framed at 1280x720 on the brand backdrop; the raw frame itself is not committed.

The GIF is 560x386, 10 fps, 8.0 s and 1.8 MB; the MP4 is 940x648, 60 fps, 8.0 s. The simulation
itself runs headless through the same runner scene and MCP bridge; Movie Maker is used only to
render frames for the clip.
