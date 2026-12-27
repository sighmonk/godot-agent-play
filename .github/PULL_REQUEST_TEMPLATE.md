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
- [ ] The Godot checks (`FixtureSandbox`, fixture scenarios `idle-2s` and `first-kill`) and the
      Node unit tests pass, or the reason they could not run is stated above.
- [ ] The MCP integration tests pass (`node --test mcp-server/test/integration.test.mjs`), or the
      reason they could not run is stated above (on Windows, Godot 4.2 cannot run the stdio bridge).
- [ ] Docs updated (`README.md`, matching `docs/` file) when protocol, behaviour, commands or layout
      changed.
- [ ] No local MCP/agent artifacts, secrets or agent attribution in this PR or its commits.
- [ ] The required `Build & Test` check is green; this PR will be squash merged and its branch
      deleted.
