using System.Collections.Generic;
using System.Text.Json;
using AgentPlay.Core;

namespace AgentPlay.Tests;

public sealed class ManifestTests
{
    [Fact]
    public void Validate_AcceptsACompleteManifest()
    {
        AgentPlayManifest manifest = Manifest();

        AgentPlayManifestValidator.Validate(manifest);
    }

    [Fact]
    public void Validate_RejectsProtocolAndSchemaVersions()
    {
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(protocolVersion: 2)));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(observationSchemaVersion: 0)));
    }

    [Fact]
    public void Validate_RejectsMissingIdentityAndInvalidSchemas()
    {
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(name: " ")));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(description: "")));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(actionSchema: "not json")));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(actionSchema: "[]")));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(observationSchema: "null")));
    }

    [Fact]
    public void Validate_RejectsInvalidMetrics()
    {
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(metrics:
                [new("", AgentPlayMetricKind.Number, "d")])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(metrics:
                [new("time", AgentPlayMetricKind.Number, "d"), new("time", AgentPlayMetricKind.Text, "d")])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(metrics:
                [new("and", AgentPlayMetricKind.Number, "d")])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(metrics:
                [new("status-code", AgentPlayMetricKind.Text, "d")])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios:
                [Scenario() with { Condition = "kills >= 1" }])));
    }

    [Fact]
    public void Validate_RejectsInvalidPoliciesAndDefault()
    {
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(policies: [])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(policies:
                [new("chase", "d"), new("chase", "other")])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(defaultPolicy: "missing")));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(policies:
                [new("chase", "d", "[]")], defaultPolicy: "chase")));
    }

    [Fact]
    public void Validate_RejectsInvalidScenarios()
    {
        AgentPlayScenario valid = Scenario();

        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios: [valid, valid])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios:
                [valid with { Policy = "missing" }])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios:
                [valid with { TimeoutMs = 50 }])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios:
                [valid with { Condition = "missing > 1" }])));
        Assert.Throws<FormatException>(
            () => AgentPlayManifestValidator.Validate(Manifest(scenarios:
                [valid with { OptionsJson = "[]" }])));
    }

    [Fact]
    public void Serialize_ProducesManifestAndScenarioArrays()
    {
        AgentPlayManifest manifest = Manifest();

        using JsonDocument document = JsonDocument.Parse(AgentPlayManifestJson.Serialize(manifest));
        JsonElement root = document.RootElement;
        Assert.Equal(1, root.GetProperty("protocolVersion").GetInt32());
        Assert.Equal(1, root.GetProperty("observationSchemaVersion").GetInt32());
        Assert.Equal("fixture", root.GetProperty("name").GetString());
        Assert.Equal("chase", root.GetProperty("defaultPolicy").GetString());
        Assert.Equal(JsonValueKind.Object, root.GetProperty("actionSchema").ValueKind);
        Assert.Equal(JsonValueKind.Object, root.GetProperty("observationSchema").ValueKind);
        Assert.Equal("time", root.GetProperty("metrics")[0].GetProperty("name").GetString());
        Assert.Equal("number", root.GetProperty("metrics")[0].GetProperty("kind").GetString());
        Assert.Equal("chase", root.GetProperty("policies")[0].GetProperty("name").GetString());
        Assert.Equal("scenario-1", root.GetProperty("scenarios")[0].GetProperty("id").GetString());

        using JsonDocument scenarios = JsonDocument.Parse(
            AgentPlayManifestJson.SerializeScenarios(manifest.Scenarios));
        Assert.Equal(JsonValueKind.Array, scenarios.RootElement.ValueKind);
        Assert.Equal("scenario-1", scenarios.RootElement[0].GetProperty("id").GetString());
    }

    [Fact]
    public void Serialize_OmitsNullDefaultPolicyAndScenarioOptions()
    {
        AgentPlayManifest manifest = Manifest(
            defaultPolicy: null,
            scenarios: [Scenario() with { OptionsJson = null }]);

        using JsonDocument document = JsonDocument.Parse(AgentPlayManifestJson.Serialize(manifest));

        JsonElement root = document.RootElement;
        Assert.Equal(JsonValueKind.Null, root.GetProperty("defaultPolicy").ValueKind);
        Assert.False(root.GetProperty("scenarios")[0].TryGetProperty("options", out _));
    }

    private static AgentPlayManifest Manifest(
        string name = "fixture",
        string description = "Fixture adapter.",
        string actionSchema = "{\"type\":\"object\"}",
        string observationSchema = "{\"type\":\"object\"}",
        IReadOnlyList<AgentPlayMetricDescriptor>? metrics = null,
        IReadOnlyList<AgentPlayPolicyDescriptor>? policies = null,
        IReadOnlyList<AgentPlayScenario>? scenarios = null,
        string? defaultPolicy = "chase",
        int protocolVersion = 1,
        int observationSchemaVersion = 1)
    {
        return new AgentPlayManifest(
            name,
            description,
            actionSchema,
            metrics ?? [new("time", AgentPlayMetricKind.Number, "Seconds.")],
            policies ?? [new("chase", "Chase.")],
            scenarios ?? [Scenario()],
            defaultPolicy,
            observationSchema,
            protocolVersion,
            observationSchemaVersion);
    }

    private static AgentPlayScenario Scenario()
    {
        return new AgentPlayScenario(
            "scenario-1",
            "Test scenario.",
            7,
            "chase",
            "time >= 1",
            5000,
            "{\"speed\":1}");
    }
}
