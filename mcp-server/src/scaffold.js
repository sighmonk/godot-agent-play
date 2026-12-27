import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_ADAPTER_NAME = "GameAdapter";
export const DEFAULT_ADAPTER_DIR = "AgentPlay";
export const ADAPTER_NAMESPACE = "AgentPlayAdapter";

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CSHARP_KEYWORDS = new Set([
  "abstract",
  "as",
  "base",
  "bool",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "checked",
  "class",
  "const",
  "continue",
  "decimal",
  "default",
  "delegate",
  "do",
  "double",
  "else",
  "enum",
  "event",
  "explicit",
  "extern",
  "false",
  "finally",
  "fixed",
  "float",
  "for",
  "foreach",
  "goto",
  "if",
  "implicit",
  "in",
  "int",
  "interface",
  "internal",
  "is",
  "lock",
  "long",
  "namespace",
  "new",
  "null",
  "object",
  "operator",
  "out",
  "override",
  "params",
  "private",
  "protected",
  "public",
  "readonly",
  "ref",
  "return",
  "sbyte",
  "sealed",
  "short",
  "sizeof",
  "stackalloc",
  "static",
  "string",
  "struct",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "uint",
  "ulong",
  "unchecked",
  "unsafe",
  "ushort",
  "using",
  "virtual",
  "void",
  "volatile",
  "while",
]);

export class ScaffoldError extends Error {}

export function validateAdapterName(name) {
  if (typeof name !== "string" || !IDENTIFIER_PATTERN.test(name)) {
    throw new ScaffoldError(
      `Invalid adapter class name '${name}'. Use a C# identifier such as GameAdapter.`,
    );
  }
  if (CSHARP_KEYWORDS.has(name)) {
    throw new ScaffoldError(`Invalid adapter class name '${name}': it is a C# keyword.`);
  }
  return name;
}

function renderAdapterSource(className) {
  return String.raw`#nullable enable

using System;
using System.Buffers;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using AgentPlay.Core;
using Godot;

namespace ${ADAPTER_NAMESPACE};

/// <summary>
/// Game-owned adapter for godot-agent-play. It owns every game rule: starting and stopping a seeded
/// run, normalizing actions, applying one action per fixed physics tick, capturing canonical
/// observations with manifest metrics, and resolving policies. The harness, bridge and MCP server
/// stay generic.
/// </summary>
public partial class ${className} : Node, IAgentPlayAdapter
{
    private AgentPlayManifest? _manifest;
    private ulong _seed;
    private bool _runActive;
    private bool _runRunning;
    private long _simulationTicks;
    private double _moveX;
    private double _moveZ;
    private bool _attack;

    public AgentPlayManifest Manifest => _manifest ??= ${className}Manifest.Build();

    public bool IsRunActive => _runActive;

    public bool IsRunRunning => _runActive && _runRunning;

    public override void _Ready()
    {
        // Pausable keeps the simulation frozen while the harness waits between calls.
        ProcessMode = ProcessModeEnum.Pausable;
    }

    public void StartRun(ulong seed)
    {
        _seed = seed;
        _runActive = true;
        _runRunning = true;
        _simulationTicks = 0;
        ReleaseInputs();
        // TODO: reset all gameplay state deterministically for seed (entities, RNG, timers, score).
    }

    public void StopRun()
    {
        _runActive = false;
        _runRunning = false;
        ReleaseInputs();
        // TODO: free or reset any nodes created by StartRun.
    }

    public void ReleaseInputs()
    {
        _moveX = 0;
        _moveZ = 0;
        _attack = false;
        // TODO: clear edge-triggered inputs; this method must be idempotent.
    }

    public string NormalizeAction(string actionJson)
    {
        if (string.IsNullOrWhiteSpace(actionJson))
        {
            throw new FormatException("Action must be a JSON object.");
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(actionJson);
        }
        catch (JsonException exception)
        {
            throw new FormatException("Action is not valid JSON: " + exception.Message, exception);
        }

        using (document)
        {
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw new FormatException("Action must be a JSON object.");
            }

            double moveX = 0;
            double moveZ = 0;
            bool attack = false;
            bool sawMoveX = false;
            bool sawMoveZ = false;
            bool sawAttack = false;
            foreach (JsonProperty property in root.EnumerateObject())
            {
                switch (property.Name)
                {
                    case "moveX":
                        if (sawMoveX)
                        {
                            throw new FormatException("Duplicate action field 'moveX'.");
                        }

                        sawMoveX = true;
                        moveX = ReadBoundedNumber(property.Value, "moveX");
                        break;
                    case "moveZ":
                        if (sawMoveZ)
                        {
                            throw new FormatException("Duplicate action field 'moveZ'.");
                        }

                        sawMoveZ = true;
                        moveZ = ReadBoundedNumber(property.Value, "moveZ");
                        break;
                    case "attack":
                        if (sawAttack)
                        {
                            throw new FormatException("Duplicate action field 'attack'.");
                        }

                        sawAttack = true;
                        attack = ReadBoolean(property.Value, "attack");
                        break;
                    default:
                        throw new FormatException($"Unknown action field '{property.Name}'.");
                }
            }

            double lengthSquared = (moveX * moveX) + (moveZ * moveZ);
            if (lengthSquared > 1.0)
            {
                double scale = 1.0 / Math.Sqrt(lengthSquared);
                moveX *= scale;
                moveZ *= scale;
            }

            return ${className}ActionJson.Format(moveX, moveZ, attack);
        }
    }

    public void ApplyAction(string normalizedActionJson)
    {
        if (!_runActive || string.IsNullOrWhiteSpace(normalizedActionJson))
        {
            return;
        }

        using JsonDocument document = JsonDocument.Parse(normalizedActionJson);
        JsonElement root = document.RootElement;
        _moveX = root.GetProperty("moveX").GetDouble();
        _moveZ = root.GetProperty("moveZ").GetDouble();
        _attack = root.GetProperty("attack").GetBoolean();
        // TODO: map the normalized action to your game input. Do not advance gameplay state here;
        // the fixed physics tick applies it.
    }

    public AgentPlayObservation Observe(long tick)
    {
        int physicsTicksPerSecond = Math.Max(1, Engine.PhysicsTicksPerSecond);
        double timeSeconds = ${className}ActionJson.NormalizeNumber(
            _simulationTicks / (double)physicsTicksPerSecond);
        string state = _runRunning ? ${className}Manifest.StateRunning : ${className}Manifest.StatePaused;

        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("schemaVersion", ${className}Manifest.ObservationSchemaVersion);
            writer.WriteNumber("tick", tick);
            writer.WriteNumber("seed", _seed);
            writer.WriteString("state", state);
            writer.WriteNumber("timeSeconds", timeSeconds);
            // TODO: write game-specific observation fields in a fixed key order.
            writer.WriteEndObject();
        }

        string json = Encoding.UTF8.GetString(buffer.WrittenSpan);
        var numbers = new Dictionary<string, double>(StringComparer.Ordinal)
        {
            ["tick"] = tick,
            ["time"] = timeSeconds,
            // TODO: add every numeric metric declared in ${className}Manifest.
        };
        var texts = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["state"] = state,
            // TODO: add every text metric declared in ${className}Manifest.
        };
        return new AgentPlayObservation(json, numbers, texts);
    }

    public IAgentPlayPolicy CreatePolicy(string name, string? optionsJson)
    {
        if (string.Equals(name, "idle", StringComparison.OrdinalIgnoreCase))
        {
            ValidateIdleOptions(optionsJson);
            return new IdlePolicy();
        }

        // TODO: add policies declared in ${className}Manifest and validate their options JSON.
        throw new ArgumentException($"Unknown policy '{name}'. Available policies: idle.");
    }

    public override void _PhysicsProcess(double delta)
    {
        if (!_runActive || !_runRunning)
        {
            return;
        }

        _simulationTicks++;
        ApplyGameplayStep();
    }

    private void ApplyGameplayStep()
    {
        // TODO: advance gameplay deterministically from _moveX, _moveZ and _attack.
        // Do not use wall-clock time, unseeded randomness or frame delta for gameplay rules.
        _ = _moveX + _moveZ;
        if (_attack)
        {
            // TODO: resolve attack input for this fixed tick.
        }
    }

    private static double ReadBoundedNumber(JsonElement value, string name)
    {
        if (value.ValueKind != JsonValueKind.Number
            || !value.TryGetDouble(out double number)
            || !double.IsFinite(number))
        {
            throw new FormatException($"Action field '{name}' must be a finite number.");
        }

        if (number < -1.0 || number > 1.0)
        {
            throw new FormatException($"Action field '{name}' must be between -1 and 1.");
        }

        return number;
    }

    private static bool ReadBoolean(JsonElement value, string name)
    {
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw new FormatException($"Action field '{name}' must be a boolean.");
        }

        return value.GetBoolean();
    }

    private static void ValidateIdleOptions(string? optionsJson)
    {
        if (string.IsNullOrWhiteSpace(optionsJson))
        {
            return;
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(optionsJson);
        }
        catch (JsonException exception)
        {
            throw new FormatException("Policy options are not valid JSON: " + exception.Message, exception);
        }

        using (document)
        {
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw new FormatException("Policy options must be a JSON object.");
            }

            foreach (JsonProperty property in root.EnumerateObject())
            {
                throw new FormatException($"Unknown idle option '{property.Name}'.");
            }
        }
    }

    private sealed class IdlePolicy : IAgentPlayPolicy
    {
        public string Decide(AgentPlayObservation observation)
        {
            return ${className}ActionJson.DefaultActionJson;
        }
    }
}
`;
}

function renderManifestSource(className) {
  return String.raw`#nullable enable

using System.Collections.Generic;
using AgentPlay.Core;

namespace ${ADAPTER_NAMESPACE};

/// <summary>
/// Capability description for ${className}. Keep metrics, policies and scenarios in sync with
/// ${className}.Observe and ${className}.CreatePolicy; the bridge and condition parser validate it at startup.
/// </summary>
internal static class ${className}Manifest
{
    public const int ObservationSchemaVersion = 1;
    public const string StateRunning = "Running";
    public const string StatePaused = "Paused";

    private const string ActionSchema = """
        {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "moveX": { "type": "number", "minimum": -1, "maximum": 1, "description": "Horizontal movement input; combined with moveZ the length is at most 1." },
            "moveZ": { "type": "number", "minimum": -1, "maximum": 1, "description": "Depth movement input; combined with moveX the length is at most 1." },
            "attack": { "type": "boolean", "description": "Hold to attack." }
          }
        }
        """;

    private const string ObservationSchema = """
        {
          "type": "object",
          "required": ["schemaVersion", "tick", "seed", "state", "timeSeconds"],
          "properties": {
            "schemaVersion": { "type": "integer", "const": 1 },
            "tick": { "type": "integer" },
            "seed": { "type": "integer" },
            "state": { "type": "string", "enum": ["Running", "Paused"] },
            "timeSeconds": { "type": "number" }
          }
        }
        """;

    public static AgentPlayManifest Build()
    {
        return new AgentPlayManifest(
            "game",
            "TODO: describe your game and what the agent can do.",
            ActionSchema,
            new List<AgentPlayMetricDescriptor>
            {
                new("state", AgentPlayMetricKind.Text, "Run state: Running or Paused."),
                new("tick", AgentPlayMetricKind.Number, "Harness tick of the observation."),
                new("time", AgentPlayMetricKind.Number, "Simulated seconds elapsed while running."),
                // TODO: add game-specific metrics and emit them from ${className}.Observe.
            },
            new List<AgentPlayPolicyDescriptor>
            {
                new("idle", "Stand still and never attack."),
                // TODO: add policies and optional JSON options schemas.
            },
            new List<AgentPlayScenario>
            {
                new(
                    "idle-2s",
                    "Stand still for two simulated seconds.",
                    1,
                    "idle",
                    "time >= 2 or state != \"Running\"",
                    5000),
                // TODO: add deterministic scenarios with stable seeds and conditions over your metrics.
            },
            defaultPolicy: "idle",
            observationSchemaJson: ObservationSchema,
            observationSchemaVersion: ObservationSchemaVersion);
    }
}
`;
}

function renderActionJsonSource(className) {
  return String.raw`#nullable enable

using System;
using System.Buffers;
using System.Text;
using System.Text.Json;

namespace ${ADAPTER_NAMESPACE};

/// <summary>
/// Canonical action JSON helpers for ${className}. Fixed key order and rounded numbers keep replays
/// byte-identical across platforms.
/// </summary>
internal static class ${className}ActionJson
{
    public const string DefaultActionJson = "{\"moveX\":0,\"moveZ\":0,\"attack\":false}";

    public static string Format(double moveX, double moveZ, bool attack)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("moveX", NormalizeNumber(moveX));
            writer.WriteNumber("moveZ", NormalizeNumber(moveZ));
            writer.WriteBoolean("attack", attack);
            writer.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    public static double NormalizeNumber(double value)
    {
        double rounded = Math.Round(value, 6);
        return rounded == 0.0 ? 0.0 : rounded;
    }
}
`;
}

function renderReadme(className) {
  const fence = "```";
  return `# ${className} scaffold

Generated by \`godot-agent-play init-adapter\`. The generated adapter implements
\`IAgentPlayAdapter\` and owns all game rules; the harness, bridge, condition parser and MCP server
stay generic.

| File | Purpose |
| --- | --- |
| \`${className}.cs\` | \`Node\` adapter: lifecycle, action normalization, observation builder, policy factory and TODO gameplay hooks |
| \`${className}Manifest.cs\` | Manifest: action/observation schemas, condition metrics, policies and deterministic scenarios |
| \`${className}ActionJson.cs\` | Canonical action JSON formatter (fixed key order, rounded numbers) |
| \`README.md\` | This setup checklist |

## 1. Build

${fence}powershell
dotnet build
${fence}

Requires Godot 4.8 .NET or 4.7 .NET and the matching .NET SDK (see the repository compatibility
table); GDScript-only projects are not supported yet
([#27](https://github.com/sighmonk/godot-agent-play/issues/27)). Make sure the addon is installed
at \`res://addons/agent_play/\`; if not, run \`godot-agent-play install-addon <project>\` from a
\`godot-agent-play\` checkout.

## 2. Author the bridge scene in the Godot editor

The bridge scene is editor-owned; do not create or edit \`.tscn\` files by hand. Use these exact
steps in the Godot editor:

1. Open the project in Godot 4.8 .NET (or 4.7 .NET).
2. Create a new scene (**Scene -> New Scene**), choose **Other Node -> Node** as the root and rename
   it \`Bridge\`.
3. With \`Bridge\` selected, click **Attach Script** (the paperclip icon), choose **Load**, and
   select \`res://addons/agent_play/Godot/AgentPlayBridge.cs\`.
4. Add a child node (**Add Child Node -> Node**), rename it \`Adapter\`.
5. With \`Adapter\` selected, click **Attach Script**, choose **Load**, and select
   \`res://AgentPlay/${className}.cs\`.
6. Save the scene as \`res://AgentPlay/Bridge.tscn\` (**Ctrl+S** / **Cmd+S**).
7. Optional headless runner: create another scene with a \`Node\` root named \`Runner\`, attach
   \`res://addons/agent_play/Godot/AgentPlayRunner.cs\`, add a child \`Node\` named \`Adapter\` with
   \`res://AgentPlay/${className}.cs\` attached, and save it as \`res://AgentPlay/Runner.tscn\`.

The reference layout in the \`godot-agent-play\` repository is \`Fixture/FixtureBridge.tscn\`.

## 3. Verify the handshake and a replay

Start the MCP server from a \`godot-agent-play\` checkout (Node 22+):

${fence}powershell
node <path-to-godot-agent-play>/mcp-server/bin/godot-agent-play.js \`
  --project <project-dir> \`
  --bridge-scene res://AgentPlay/Bridge.tscn
${fence}

The bridge must print \`@agent-play {"ready":true,"protocolVersion":1}\` when the server starts.
Generate a client config with \`godot-agent-play config --client <name> ...\` (see
\`docs/clients.md\` in the repository), then call \`list_scenarios\`, \`reset\` (seed \`1\`),
\`run_until\` with the \`idle-2s\` scenario, \`save_replay\` and \`load_replay\`. Require \`matches: true\`
and \`firstDifference: null\`.

If you created the optional runner scene, you can also run the scenario without an MCP client:

${fence}powershell
godot --headless --path . --fixed-fps 60 res://AgentPlay/Runner.tscn -- --scenario=idle-2s
${fence}

It must print \`DONE ... reached=true\` and exit 0.

## 4. Replace the TODOs

- \`${className}.cs\`: reset gameplay state in \`StartRun\`, map inputs in \`ApplyAction\`, advance
  deterministic gameplay in \`_PhysicsProcess\`/\`ApplyGameplayStep\`, write observation fields and
  metric dictionaries in \`Observe\`, and add policies in \`CreatePolicy\`.
- \`${className}Manifest.cs\`: update the manifest name/description, action schema, observation
  schema, metrics, policies and scenarios to match the adapter. Every metric declared here must be
  emitted from \`Observe\`, and every scenario condition is validated at bridge startup.
- Keep JSON canonical (fixed key order, invariant culture, rounded numbers) and never use wall-clock
  time, unseeded randomness or frame delta for gameplay rules.
- Do not advance simulation state in \`ApplyAction\`; gameplay advances during the fixed physics tick
  after the harness applies the action.

## 5. Keep the tooling out of exports

- Exclude \`addons/agent_play/*\`, \`AgentPlay/*\` and the bridge/runner scenes in the Godot export
  preset.
- Add an export-only compile exclusion to your \`.csproj\`:

  ${fence}xml
  <ItemGroup>
    <Compile Remove="addons/agent_play/**/*.cs;AgentPlay/**/*.cs"
             Condition="'$(Configuration)' == 'ExportDebug' or '$(Configuration)' == 'ExportRelease'" />
  </ItemGroup>
  ${fence}

- Keep \`.agent-play/\` in \`.gitignore\` and never load the bridge or adapter in shipped scenes.
`;
}

export function initAdapter(options) {
  const projectDir = resolve(options.projectDir);
  const projectFile = resolve(projectDir, "project.godot");
  if (!existsSync(projectFile) || !statSync(projectFile).isFile()) {
    throw new ScaffoldError(`Not a Godot project (project.godot not found): ${projectDir}`);
  }
  const className = validateAdapterName(options.name ?? DEFAULT_ADAPTER_NAME);
  const targetDir = resolve(projectDir, DEFAULT_ADAPTER_DIR);
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    throw new ScaffoldError(`Cannot create adapter directory; a file exists at ${targetDir}`);
  }

  const files = [
    { name: `${className}.cs`, content: renderAdapterSource(className) },
    { name: `${className}Manifest.cs`, content: renderManifestSource(className) },
    { name: `${className}ActionJson.cs`, content: renderActionJsonSource(className) },
    { name: "README.md", content: renderReadme(className) },
  ];
  const conflicts = files
    .filter((file) => existsSync(join(targetDir, file.name)))
    .map((file) => join(targetDir, file.name));
  if (conflicts.length > 0 && !options.force) {
    throw new ScaffoldError(
      `Refusing to overwrite existing files: ${conflicts.join(", ")}. ` +
        "Rerun with --force to replace them.",
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const written = [];
  for (const file of files) {
    const path = join(targetDir, file.name);
    writeFileSync(path, file.content, "utf8");
    written.push(path);
  }

  return {
    projectDir,
    targetDir,
    className,
    namespace: ADAPTER_NAMESPACE,
    bridgeScene: `res://${DEFAULT_ADAPTER_DIR}/Bridge.tscn`,
    adapterScriptPath: `res://${DEFAULT_ADAPTER_DIR}/${className}.cs`,
    readmePath: join(targetDir, "README.md"),
    files: written,
  };
}

export function formatScaffoldInstructions(result) {
  return [
    `Created ${result.className} adapter scaffold in ${result.targetDir}`,
    "",
    "Files:",
    ...result.files.map((file) => `  - ${file}`),
    "",
    "Next steps:",
    "1. Build the project: dotnet build",
    "2. Author the bridge scene in the Godot editor (do not edit .tscn by hand):",
    "   - New Scene -> root Node named Bridge -> attach res://addons/agent_play/Godot/AgentPlayBridge.cs",
    `   - Add child Node named Adapter -> attach ${result.adapterScriptPath}`,
    `   - Save as ${result.bridgeScene}`,
    `   See ${result.readmePath} for the exact steps and the optional runner scene.`,
    "3. Verify the handshake and run the idle-2s scenario:",
    `   godot-agent-play --project "${result.projectDir}" --bridge-scene ${result.bridgeScene}`,
    "   (or node <godot-agent-play>/mcp-server/bin/godot-agent-play.js with the same arguments)",
    "4. Replace the TODO markers, then save and verify a replay (load_replay must report matches=true).",
    "5. Keep addons/agent_play/*, AgentPlay/* and bridge/runner scenes out of export presets and",
    "   export builds.",
    "",
  ].join("\n");
}
