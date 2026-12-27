using System.Collections.Generic;
using AgentPlay.Core;

namespace AgentPlay.Tests;

public sealed class ConditionTests
{
    private static readonly IReadOnlyList<AgentPlayMetricDescriptor> Metrics =
        new List<AgentPlayMetricDescriptor>
        {
            new("time", AgentPlayMetricKind.Number, "Seconds."),
            new("kills", AgentPlayMetricKind.Number, "Kill count."),
            new("health", AgentPlayMetricKind.Number, "Health."),
            new("state", AgentPlayMetricKind.Text, "Run state."),
        };

    [Fact]
    public void Parse_NumericComparisonsWork()
    {
        var observation = Observation(numbers: new Dictionary<string, double>
        {
            ["time"] = 2.5,
            ["kills"] = 3,
            ["health"] = 100,
        });

        Assert.True(AgentPlayCondition.Parse("time >= 2.5", Metrics).Evaluate(observation));
        Assert.False(AgentPlayCondition.Parse("time > 2.5", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("kills == 3", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("kills != 4", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("health < 101", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("health <= 100", Metrics).Evaluate(observation));
        Assert.False(AgentPlayCondition.Parse("health < 100", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("kills > 2.5", Metrics).Evaluate(observation));
    }

    [Fact]
    public void Parse_TextComparisonsAreCaseInsensitiveAndSupportQuotes()
    {
        var observation = Observation(texts: new Dictionary<string, string> { ["state"] = "Running" });

        Assert.True(AgentPlayCondition.Parse("state == running", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("STATE == \"Running\"", Metrics).Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("state != 'Paused'", Metrics).Evaluate(observation));
        Assert.False(AgentPlayCondition.Parse("state == Paused", Metrics).Evaluate(observation));
    }

    [Fact]
    public void Parse_AndBindsTighterThanOrAndParenthesesOverride()
    {
        var observation = Observation(
            numbers: new Dictionary<string, double> { ["kills"] = 1, ["time"] = 0 },
            texts: new Dictionary<string, string> { ["state"] = "Paused" });

        Assert.True(AgentPlayCondition.Parse("kills >= 1 or state == Running and time > 5", Metrics)
            .Evaluate(observation));
        Assert.False(AgentPlayCondition.Parse("(kills >= 1 or state == Running) and time > 5", Metrics)
            .Evaluate(observation));
        Assert.True(AgentPlayCondition.Parse("state == Paused and (time < 1 or kills > 0)", Metrics)
            .Evaluate(observation));
    }

    [Fact]
    public void Parse_EmptyOrInvalidTextIsRejected()
    {
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse(" ", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time >", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time > abc", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time > 1 and", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("(time > 1", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time > 1)", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time = 1", Metrics));
    }

    [Fact]
    public void Parse_UnknownMetricAndWrongOperatorsAreRejected()
    {
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("missing > 1", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("state > 1", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("state == 1", Metrics));
        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse("time == true", Metrics));
    }

    [Fact]
    public void Evaluate_MissingObservationMetricThrows()
    {
        var observation = Observation(numbers: new Dictionary<string, double> { ["time"] = 1 });

        Assert.Throws<InvalidOperationException>(
            () => AgentPlayCondition.Parse("kills >= 1", Metrics).Evaluate(observation));
        Assert.Throws<InvalidOperationException>(
            () => AgentPlayCondition.Parse("state == Running", Metrics).Evaluate(observation));
    }

    [Fact]
    public void Parse_DeeplyNestedConditionIsRejected()
    {
        string nested = new string('(', 40) + "time > 0" + new string(')', 40);

        Assert.Throws<FormatException>(() => AgentPlayCondition.Parse(nested, Metrics));
    }

    [Fact]
    public void Parse_ExposesTrimmedSource()
    {
        AgentPlayCondition condition = AgentPlayCondition.Parse("  kills >= 1  ", Metrics);

        Assert.Equal("kills >= 1", condition.Source);
    }

    private static AgentPlayObservation Observation(
        IReadOnlyDictionary<string, double>? numbers = null,
        IReadOnlyDictionary<string, string>? texts = null)
    {
        return new AgentPlayObservation("{}", numbers, texts);
    }
}
