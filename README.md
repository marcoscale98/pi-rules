# pi-rules

**One collection. The right Rules, every time.**

Write your Rules once. Pi Rules automatically selects only the ones that apply to the current computer, operating system, and model—nothing more, nothing less.

Pi Rules is a [Pi](https://github.com/badlogic/pi-mono) extension compatible with existing Claude Code Rules collections.

## See it in action

### Transparent loading at startup

Pi Rules shows matching Rules as pending before they enter the session. No guessing which instructions will be committed for the next model call.

![Pi startup screen showing the Pi Rules discovery summary and loaded Rule paths](resources/images/load-rules.png)

### Context that survives the session

Committed Rules are saved as `system-reminder` messages, so they stay in scope through resumes, forks, and compactions—and remain visible in Pi's session tree. Rules shown as pending in the TUI are not part of the session or provider context until the next call.

![Pi session tree showing persisted pi-rules system-reminder messages](resources/images/pi-message-history.png)

## Get started

### Install

**Requirements:** Pi < 2.0.0, Node.js 22.19 or newer, Git, and npm.

```sh
pi install https://github.com/marcoscale98/pi-rules
```

SSH alternative: `pi install git:git@github.com:marcoscale98/pi-rules`

To update:

```sh
pi update --extensions
```

Then run `/reload` in Pi or restart it.

To try it without installing:

```sh
pi -e https://github.com/marcoscale98/pi-rules
```

### Write your first Rule

Drop a Markdown file in `~/.pi/agent/rules/` (or reuse your existing `~/.claude/rules/` collection):

```md
---
os: macos
---

Use Homebrew for package management.
```

That's it. On macOS it becomes pending and is committed before the next provider call. Everywhere else it doesn't match.

## Where Rules live

Pi Rules searches both Pi-native and Claude-compatible directories, so a single collection works across tools:

| Scope | Pi-native | Claude-compatible |
| --- | --- | --- |
| User | `~/.pi/agent/rules/` | `~/.claude/rules/` |
| Project | `.pi/rules/` and its ancestors | `.claude/rules/` and its ancestors |

At the same scope, Pi-native Rules win over Claude-compatible ones with identical paths. Nearer projects override ancestors, and project Rules override user Rules. Project Rules are only loaded when Pi trusts the project.

## Conditional Rules

Frontmatter is optional—skip it and a Rule always loads. Add it to narrow when it applies:

```md
---
paths:
  - src/{*.ts,*.tsx}
os: [macos, linux]
models: openai/gpt-5*
---

Use the project's TypeScript conventions when changing these files.
```

Three conditions, three different jobs:

| Condition | What it's for | When it activates |
| --- | --- | --- |
| `paths` | File-specific instructions (Claude Code compatible) | Becomes pending after Pi reads a matching file with its built-in `read` tool |
| `os` | Computer environment context | Becomes pending on a matching OS (`macos`, `windows`, `linux`; `darwin`/`win32` are aliases; WSL counts as Linux) |
| `models` | Model-specific guidance | Becomes pending when the active model matches a `provider/id` glob |

Each condition accepts a string or a list. Within a condition: OR. Across conditions: AND. Rules without `paths` are re-evaluated at startup, on resume, on model switch, on reload, and after compaction. Matching Rules remain provisional while the model is idle; the pending `Loaded <path>` widget updates as conditions change and clears when Rules are committed before a provider call.

### `os` — tell the agent about its environment

Different computers need different instructions. Use `os` to isolate them so a macOS-only Rule never leaks into a Linux session:

```md
---
os: macos
---

Use Homebrew for package management and zsh for shell commands.
```

Keep a matching Rule for each platform you use—`os: windows`, `os: linux`—with the right tooling for each.

### `models` — fill in what smaller models don't know

Larger models tend to handle conventions and tooling on their own. Smaller or less capable ones sometimes need a hand. Use `models` to target that extra guidance without burdening every session with it:

```md
---
models:
  - anthropic/claude-haiku*
  - openai/gpt-5.6-luna*
---

Always implement features using Test-Driven Development: write a failing test first, then write the minimum code to make it pass, then refactor.
Run the tests after each step and do not move on until they are green.
Never write implementation code without a corresponding test driving it.
```

A model like `openai/gpt-5.6-sol` that doesn't need this guidance simply won't match—and won't see it. Replace the example identifiers with the actual case-sensitive `provider/id` values from your Pi setup.

## What's under the hood

- Compatible with Claude Code Rules out of the box.
- Recursive discovery with deterministic precedence and collision handling.
- Path matching with `.gitignore` semantics, case-insensitive, with bounded brace expansion.
- OS support: macOS, Windows, Linux, Android, BSD variants, AIX, SunOS.
- Provisional activation until the next provider call, with committed Rules deduplicated across branches and compactions—no external database needed.
- Fails closed: a malformed Rule warns instead of becoming unconditional.

Rules committed together during an agent run are delivered as one ordered batch, so they reach the same provider call even with Pi's default one-at-a-time message queue. Each Rule still has its own `Loaded <path>` line and is deduplicated independently. Existing saved sessions remain compatible.

Rules are advisory. They become model context, not security enforcement.

## Optional: Rule policies for workflow agents

`pi-rules` works on its own. If you use [Pi-extensible-workflows](https://github.com/vekexasia/pi-extensible-workflows) (piewf) and want different agents to see different Rules, for example a researcher that gets environment guidance but not commit instructions, add the separate [`pi-rules-piewf`](https://github.com/marcoscale98/pi-rules-piewf) package after installing this one:

```sh
pi install https://github.com/marcoscale98/pi-rules
# Optional, with a compatible piewf installation:
pi install https://github.com/marcoscale98/pi-rules-piewf
```

Nothing changes for ordinary Pi sessions or for your own session when you do. `pi-rules` itself knows nothing about piewf or roles. It only offers a small, versioned **session filter contract** that an integration can use to narrow the discovered catalog for one session. Setup, configuration, role examples and troubleshooting live in the `pi-rules-piewf` README.

### Session filter contract v1

Integrators (not end users) register one filter per session over Pi's extension event bus (`pi.events`). `pi-rules` listens from the moment it loads, so the integration may register before or after `pi-rules` starts, as long as it does so before the agent runs.

- Channel `pi-rules:session-filter`. The request carries `contract` (a number), `owner` (a label for messages), `filter(identities)` and `reply(result)`.
- `filter` receives the normalized relative identities (directories and `.md` included) of the **winning** Rules, after trust checks and collision resolution, and returns the identities to keep. An empty array means no Rules. A filter can never add Rules, change their content or bypass conditions, and `pi-rules` keeps its own order.
- `pi-rules` calls `reply` synchronously with `{ status: "accepted", contract }` or `{ status: "rejected", reason, supported, message }`. No reply means no compatible `pi-rules` is listening.
- A second registration is rejected (`duplicate`) and the first stays intact. Filters never chain and the last one never wins.
- A request for an unsupported contract is rejected (`unsupported-contract`) and, because `pi-rules` cannot honour a policy it does not understand, it **disables Rules for that session** and reports an error. A filter that throws or returns something other than an array of strings does the same. An active integration never leaves you with an unrestricted catalog.
- The registration lives and dies with the session: a teardown drops it and a reload starts clean. The filter is reapplied whenever the catalog is rebuilt.

The contract version is independent of the package version. `package.json` declares the versions this release implements in `piRules.sessionFilterContracts`, which lets an integration check capabilities without comparing version numbers. The full behaviour is in the [specification](specs/pi-rules.md).

## Tested versions

| Release | Pi | Contract |
| --- | --- | --- |
| `pi-rules` 1.0.0 | 1.9.0 (peer range unchanged: `<2.0.0`) | session filter v1 |

"Tested" means the automated checks ran against exactly that version. It is not a minimum and not a claim for the rest of the series. You can pin a Git tag or commit, for example `pi install git:github.com/marcoscale98/pi-rules@<tag-or-commit>`; `pi update` never moves a pinned ref, so change it by installing the new ref. No release tag exists yet; tags will be created when a release is published.

## More information

- [Full specification](specs/pi-rules.md)
- [GitHub issue](https://github.com/marcoscale98/pi-rules/issues/1)

## Development

To run from a local checkout:

```sh
npm install
pi --no-extensions --approve -e "$(pwd)/extensions/pi-rules/index.ts"
```

`--no-extensions` disables auto-discovered extensions; `--approve` trusts project-local Rules for that run.

Run the test suite (includes offline Pi SDK checks using its faux provider; no remote model calls):

```sh
npm install
npm test
```

Run the TypeScript check against the Pi API installed by `npm install` (the dev dependency):

```sh
typecheck_config=$(mktemp)
trap 'rm -f "$typecheck_config"' EXIT
repo_root=$(pwd)
pi_root="$repo_root/node_modules"
cat >"$typecheck_config" <<EOF
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "skipLibCheck": true,
    "paths": {
      "@earendil-works/pi-coding-agent": ["$pi_root/@earendil-works/pi-coding-agent"]
    }
  },
  "files": [
    "$repo_root/extensions/pi-rules/index.ts"
  ],
  "include": [
    "$repo_root/extensions/pi-rules/*.ts"
  ]
}
EOF
tsc --noEmit --project "$typecheck_config"
```
