## Summary

<!-- What changed, in one or two sentences. -->

## Why

<!-- The problem this solves and the issue it closes. -->

Closes #

## Changes

<!-- Bullet list of the key changes. -->

## Verification

<!-- Commands actually run and their results. State anything not run and why. -->

```text
paste real command output here
```

## Checklist

- [ ] This PR closes a linked issue (`Closes #<number>`) and is scoped to that issue.
- [ ] `dotnet build`, `dotnet format --verify-no-changes`, `dotnet test` and the Node tests pass, or
      unrun checks are explained above.
- [ ] If local Git-ignored `addons/godot_mcp/` exists, `dotnet format` was run with
      `--exclude addons/godot_mcp` and CI covers the repository code.
- [ ] Godot checks (`FixtureSandbox`, fixture scenarios `idle-2s` and `first-kill`) pass, or the
      reason they could not run is stated above.
- [ ] Docs updated (`README.md`, matching `docs/` file) when protocol, behaviour, commands or layout
      changed.
- [ ] No local MCP/agent artifacts, secrets or agent attribution in this PR or its commits.
- [ ] The required `Build & Test` check is green; this PR will be squash merged and its branch
      deleted.
