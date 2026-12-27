# Security Policy

`godot-agent-play` is local development tooling: a Godot addon plus a stdio MCP server. It opens no
network ports and stores no credentials, but the MCP server spawns your Godot project with your user
permissions and can write replay files inside the project. The threat model and hardening notes are
in [docs/security.md](docs/security.md).

## Supported versions

| Version | Supported |
| --- | --- |
| `main` (development) | Yes |
| `0.1.x` (current pre-1.0 line) | Yes |
| Older releases | No |

Protocol compatibility is tracked separately: `protocolVersion` is `1`, the replay `schemaVersion` is
`2` (`1` is still accepted), and the observation schema version is owned by each adapter (see
[docs/protocol.md](docs/protocol.md#versioning)). Security fixes are made on `main` and backported
only when a release line exists.

## Reporting a vulnerability

Do not open a public issue, pull request or discussion for a security problem.

Report it privately through GitHub's private vulnerability reporting:

<https://github.com/sighmonk/godot-agent-play/security/advisories/new>

Please include:

- affected component (`addons/agent_play/Core`, `addons/agent_play/Godot`, `Fixture`, `mcp-server`
  or docs) and the commit or version;
- a minimal reproduction: commands, manifest/adapter code, replay file or MCP request that triggers
  the issue;
- the impact and any preconditions (for example a malicious replay file, an untrusted project, or a
  client that exposes the stdio server to a network);
- a suggested fix if you have one.

Do not include real secrets, tokens or personal data in the report; redact them.

## What to expect

- We aim to acknowledge reports within 7 days and share an initial assessment after triage.
- We will keep you updated while a fix is developed and coordinate disclosure timing with you.
- Once a fix is released we credit reporters in the advisory unless you prefer to stay anonymous.
- This is a volunteer-run project, so these timelines are best effort.

## Scope

In scope:

- the addon (`addons/agent_play/`), fixture (`Fixture/`) and MCP server (`mcp-server/`);
- path handling for replay names and the replays directory;
- protocol parsing, request validation and argument validation in the bridge and MCP server;
- dependency vulnerabilities reported by Dependabot or GitHub security advisories.

Out of scope:

- **Godot itself** — report engine vulnerabilities to the Godot project.
- **Untrusted projects** — running this tool against a project you do not trust is equivalent to
  running that project; a malicious adapter or scene can execute arbitrary code by design.
- **Network exposure** — the stdio server is not meant to be exposed through a network bridge; doing
  so is a misconfiguration, not a vulnerability.
- **Exported games** — the addon, bridge scenes and MCP server are development-only; shipping them
  in a game build is outside the supported setup (see
  [docs/adapting.md](docs/adapting.md#keeping-tooling-out-of-exports)).

## Repository safeguards

- `main` is protected by a ruleset: pull requests and a green `Build & Test` check are required,
  force pushes and deletions are blocked, and only squash merges are allowed.
- Secret scanning with push protection, Dependabot alerts and Dependabot security updates are
  enabled, and `.github/dependabot.yml` keeps npm, NuGet and GitHub Actions dependencies updated.
- CodeQL code scanning runs for JavaScript/TypeScript on pull requests and `main`.
- `.gitignore` excludes `.env`, local agent/MCP state, replays and build output; never commit
  secrets, tokens or local machine paths.
- This is a public repository with no credentials or remote endpoints in the addon or MCP server.
