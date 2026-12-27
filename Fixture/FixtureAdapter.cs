using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.Json;
using AgentPlay.Core;
using Godot;

namespace Fixture;

/// <summary>
/// Deterministic reference adapter for godot-agent-play: a tiny arena exercise where the agent
/// moves a player, attacks a stationary enemy and can pause/resume. It owns all game rules and is
/// used by the fixture sandbox and the MCP integration tests.
/// </summary>
public partial class FixtureAdapter : Node, IAgentPlayAdapter
{
    public const double PlayerSpeedPerTick = 0.08;
    public const double ArenaHalfExtent = 4.0;
    public const double EnemyZ = 3.0;
    public const int EnemyMaxHealth = 30;
    public const int AttackDamage = 10;
    public const int AttackCooldownTicks = 10;
    public const double AttackRange = 1.2;
    public const double DefaultStopDistance = 0.5;
    public const double MaxStopDistance = 10.0;

    public const string StateRunning = "Running";
    public const string StatePaused = "Paused";

    private static readonly double[] EnemyOffsets = { -0.75, 0.75, -0.5, 0.5, -0.25, 0.25, 0.0 };

    private const string ActionSchema = """
        {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "moveX": { "type": "number", "minimum": -1, "maximum": 1, "description": "Horizontal movement input; combined with moveZ the length is at most 1." },
            "moveZ": { "type": "number", "minimum": -1, "maximum": 1, "description": "Depth movement input; combined with moveX the length is at most 1." },
            "attack": { "type": "boolean", "description": "Hold to attack when an enemy is in range." },
            "pause": { "type": "boolean", "description": "Toggle pause on the rising edge." }
          }
        }
        """;

    private const string ObservationSchema = """
        {
          "type": "object",
          "required": ["schemaVersion", "tick", "seed", "state", "timeSeconds", "player", "enemy", "kills"],
          "properties": {
            "schemaVersion": { "type": "integer", "const": 1 },
            "tick": { "type": "integer" },
            "seed": { "type": "integer" },
            "state": { "type": "string", "enum": ["Running", "Paused"] },
            "timeSeconds": { "type": "number" },
            "player": {
              "type": "object",
              "required": ["x", "z"],
              "properties": { "x": { "type": "number" }, "z": { "type": "number" } }
            },
            "enemy": {
              "type": "object",
              "required": ["x", "z", "health"],
              "properties": {
                "x": { "type": "number" },
                "z": { "type": "number" },
                "health": { "type": "integer" }
              }
            },
            "kills": { "type": "integer" }
          }
        }
        """;

    private const string ChaseOptionsSchema = """
        {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "stopDistance": { "type": "number", "minimum": 0, "maximum": 10, "description": "Distance from the enemy at which movement stops (default 0.5)." }
          }
        }
        """;

    private const string DefaultActionJson =
        "{\"moveX\":0,\"moveZ\":0,\"attack\":false,\"pause\":false}";

    private AgentPlayManifest? _manifest;
    private ulong _seed;
    private bool _runActive;
    private bool _runRunning;
    private long _simulationTicks;
    private double _playerX;
    private double _playerZ;
    private double _enemyX;
    private int _enemyHealth;
    private int _kills;
    private int _attackCooldown;
    private double _moveX;
    private double _moveZ;
    private bool _attackRequested;
    private bool _previousPause;

    public AgentPlayManifest Manifest => _manifest ??= BuildManifest();

    public bool IsRunActive => _runActive;

    public bool IsRunRunning => _runActive && _runRunning;

    public override void _Ready()
    {
        ProcessMode = ProcessModeEnum.Pausable;
    }

    public void StartRun(ulong seed)
    {
        _seed = seed;
        _runActive = true;
        _runRunning = true;
        _simulationTicks = 0;
        _playerX = 0;
        _playerZ = 0;
        _enemyX = EnemyOffset(seed, 0);
        _enemyHealth = EnemyMaxHealth;
        _kills = 0;
        _attackCooldown = 0;
        ReleaseInputs();
    }

    public void StopRun()
    {
        _runActive = false;
        _runRunning = false;
        ReleaseInputs();
    }

    public void ReleaseInputs()
    {
        _moveX = 0;
        _moveZ = 0;
        _attackRequested = false;
        _previousPause = false;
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
            bool pause = false;
            bool sawMoveX = false;
            bool sawMoveZ = false;
            bool sawAttack = false;
            bool sawPause = false;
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
                    case "pause":
                        if (sawPause)
                        {
                            throw new FormatException("Duplicate action field 'pause'.");
                        }

                        sawPause = true;
                        pause = ReadBoolean(property.Value, "pause");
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

            return FormatAction(NormalizeNumber(moveX), NormalizeNumber(moveZ), attack, pause);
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
        _attackRequested = root.GetProperty("attack").GetBoolean();
        bool pause = root.GetProperty("pause").GetBoolean();
        if (pause && !_previousPause)
        {
            _runRunning = !_runRunning;
        }

        _previousPause = pause;
    }

    public AgentPlayObservation Observe(long tick)
    {
        double timeSeconds = NormalizeNumber(_simulationTicks / (double)Engine.PhysicsTicksPerSecond);
        double playerX = NormalizeNumber(_playerX);
        double playerZ = NormalizeNumber(_playerZ);
        double enemyX = NormalizeNumber(_enemyX);
        double distance = NormalizeNumber(Math.Sqrt(
            ((_enemyX - _playerX) * (_enemyX - _playerX)) + ((EnemyZ - _playerZ) * (EnemyZ - _playerZ))));
        string state = _runRunning ? StateRunning : StatePaused;

        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("schemaVersion", 1);
            writer.WriteNumber("tick", tick);
            writer.WriteNumber("seed", _seed);
            writer.WriteString("state", state);
            writer.WriteNumber("timeSeconds", timeSeconds);
            writer.WriteStartObject("player");
            writer.WriteNumber("x", playerX);
            writer.WriteNumber("z", playerZ);
            writer.WriteEndObject();
            writer.WriteStartObject("enemy");
            writer.WriteNumber("x", enemyX);
            writer.WriteNumber("z", NormalizeNumber(EnemyZ));
            writer.WriteNumber("health", _enemyHealth);
            writer.WriteEndObject();
            writer.WriteNumber("kills", _kills);
            writer.WriteEndObject();
        }

        string json = Encoding.UTF8.GetString(buffer.WrittenSpan);
        var numbers = new Dictionary<string, double>(StringComparer.Ordinal)
        {
            ["tick"] = tick,
            ["time"] = timeSeconds,
            ["kills"] = _kills,
            ["enemyHealth"] = _enemyHealth,
            ["distance"] = distance,
        };
        var texts = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["state"] = state,
        };
        return new AgentPlayObservation(json, numbers, texts);
    }

    public IAgentPlayPolicy CreatePolicy(string name, string? optionsJson)
    {
        if (string.Equals(name, "chase_attack", StringComparison.OrdinalIgnoreCase))
        {
            return new ChaseAttackPolicy(ParseChaseOptions(optionsJson));
        }

        if (string.Equals(name, "idle", StringComparison.OrdinalIgnoreCase))
        {
            ValidateIdleOptions(optionsJson);
            return new IdlePolicy();
        }

        throw new ArgumentException($"Unknown policy '{name}'. Available policies: chase_attack, idle.");
    }

    public override void _PhysicsProcess(double delta)
    {
        if (!_runActive || !_runRunning)
        {
            return;
        }

        _simulationTicks++;
        if (_attackCooldown > 0)
        {
            _attackCooldown--;
        }

        double lengthSquared = (_moveX * _moveX) + (_moveZ * _moveZ);
        if (lengthSquared > 0.0)
        {
            _playerX = Math.Clamp(_playerX + (_moveX * PlayerSpeedPerTick), -ArenaHalfExtent, ArenaHalfExtent);
            _playerZ = Math.Clamp(_playerZ + (_moveZ * PlayerSpeedPerTick), -ArenaHalfExtent, ArenaHalfExtent);
        }

        if (_attackRequested && _attackCooldown == 0)
        {
            double dx = _enemyX - _playerX;
            double dz = EnemyZ - _playerZ;
            double distance = Math.Sqrt((dx * dx) + (dz * dz));
            if (distance <= AttackRange)
            {
                _enemyHealth -= AttackDamage;
                _attackCooldown = AttackCooldownTicks;
                if (_enemyHealth <= 0)
                {
                    _kills++;
                    _enemyHealth = EnemyMaxHealth;
                    _enemyX = EnemyOffset(_seed, _kills);
                }
            }
        }
    }

    public static string FormatAction(double moveX, double moveZ, bool attack, bool pause)
    {
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("moveX", NormalizeNumber(moveX));
            writer.WriteNumber("moveZ", NormalizeNumber(moveZ));
            writer.WriteBoolean("attack", attack);
            writer.WriteBoolean("pause", pause);
            writer.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static AgentPlayManifest BuildManifest()
    {
        return new AgentPlayManifest(
            "fixture",
            "Deterministic reference arena: move a player, attack a stationary enemy and toggle pause.",
            ActionSchema,
            new List<AgentPlayMetricDescriptor>
            {
                new("state", AgentPlayMetricKind.Text, "Run state: Running or Paused."),
                new("tick", AgentPlayMetricKind.Number, "Harness tick of the observation."),
                new("time", AgentPlayMetricKind.Number, "Simulated seconds elapsed while running."),
                new("kills", AgentPlayMetricKind.Number, "Enemies defeated this run."),
                new("enemyHealth", AgentPlayMetricKind.Number, "Health of the current enemy."),
                new("distance", AgentPlayMetricKind.Number, "Distance from the player to the enemy."),
            },
            new List<AgentPlayPolicyDescriptor>
            {
                new(
                    "chase_attack",
                    "Move toward the enemy until stopDistance and hold attack.",
                    ChaseOptionsSchema),
                new("idle", "Stand still and never attack."),
            },
            new List<AgentPlayScenario>
            {
                new(
                    "idle-2s",
                    "Stand still for two simulated seconds.",
                    24301,
                    "idle",
                    "time >= 2 or state != \"Running\"",
                    5000),
                new(
                    "first-kill",
                    "Chase and defeat the first enemy with the default policy.",
                    24301,
                    "chase_attack",
                    "kills >= 1 or state != \"Running\"",
                    5000,
                    "{\"stopDistance\":0.5}"),
            },
            defaultPolicy: "chase_attack",
            observationSchemaJson: ObservationSchema);
    }

    private static double EnemyOffset(ulong seed, int index)
    {
        int slot = (int)((seed + (ulong)index) % (ulong)EnemyOffsets.Length);
        return EnemyOffsets[slot];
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

    private static double NormalizeNumber(double value)
    {
        double rounded = Math.Round(value, 6);
        return rounded == 0.0 ? 0.0 : rounded;
    }

    private static double ParseChaseOptions(string? optionsJson)
    {
        double stopDistance = DefaultStopDistance;
        if (string.IsNullOrWhiteSpace(optionsJson))
        {
            return stopDistance;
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

            bool sawStopDistance = false;
            foreach (JsonProperty property in root.EnumerateObject())
            {
                if (property.Name != "stopDistance")
                {
                    throw new FormatException($"Unknown chase_attack option '{property.Name}'.");
                }

                if (sawStopDistance)
                {
                    throw new FormatException("Duplicate chase_attack option 'stopDistance'.");
                }

                sawStopDistance = true;
                if (property.Value.ValueKind != JsonValueKind.Number
                    || !property.Value.TryGetDouble(out stopDistance)
                    || !double.IsFinite(stopDistance)
                    || stopDistance < 0.0
                    || stopDistance > MaxStopDistance)
                {
                    throw new FormatException(
                        $"'stopDistance' must be a number between 0 and "
                        + $"{MaxStopDistance.ToString(CultureInfo.InvariantCulture)}.");
                }
            }
        }

        return stopDistance;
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
            return DefaultActionJson;
        }
    }

    private sealed class ChaseAttackPolicy : IAgentPlayPolicy
    {
        private readonly double _stopDistance;

        public ChaseAttackPolicy(double stopDistance)
        {
            _stopDistance = stopDistance;
        }

        public string Decide(AgentPlayObservation observation)
        {
            using JsonDocument document = JsonDocument.Parse(observation.Json);
            JsonElement root = document.RootElement;
            JsonElement player = root.GetProperty("player");
            JsonElement enemy = root.GetProperty("enemy");
            double playerX = player.GetProperty("x").GetDouble();
            double playerZ = player.GetProperty("z").GetDouble();
            double enemyX = enemy.GetProperty("x").GetDouble();
            double enemyZ = enemy.GetProperty("z").GetDouble();
            double dx = enemyX - playerX;
            double dz = enemyZ - playerZ;
            double distance = Math.Sqrt((dx * dx) + (dz * dz));
            double moveX = 0;
            double moveZ = 0;
            if (distance > _stopDistance && distance > 0.000001)
            {
                moveX = dx / distance;
                moveZ = dz / distance;
            }

            return FormatAction(moveX, moveZ, true, false);
        }
    }
}
