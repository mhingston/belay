# Belay

Belay is a deterministic coding-agent harness in TypeScript with both a CLI and an SDK. It is built for people who want agent runs to be easy to inspect, easy to resume, and easy to trust: config resolution is explicit, tool execution is serialized, permissions are visible, and traces and session snapshots are persisted locally.

## Start here

Belay is easiest to understand if you separate two use cases:

1. **Working on Belay itself**
2. **Using Belay in your own workspace**

If you are developing Belay in this repository:

```bash
bun install
bun run build
node dist/cli.js --help
```

If you are adopting Belay in a workspace, the shortest path to a real run is:

1. Install Belay and an AI provider package such as `@ai-sdk/openai`
2. Add a model entry to `belay.config.json`
3. Create `agents/coding.md`
4. Start an interactive session with `belay chat coding --cwd ./workspace`

### Minimal workspace quickstart

```bash
npm install belay @ai-sdk/openai
```

```json
{
  "models": {
    "openai:gpt-4o-mini": {
      "provider": "openai",
      "package": "@ai-sdk/openai",
      "export": "openai",
      "modelId": "gpt-4o-mini",
      "maxInputTokens": 128000
    }
  }
}
```

```markdown
---
model: openai:gpt-4o-mini
tools:
  - fs.read
skills: []
---

You are a careful coding agent. Inspect the workspace before changing files.
```

```bash
belay chat coding --cwd ./workspace
```

The detailed model setup is documented later in **Workspace-local AI provider configuration**.

## Mental model

Belay is easier to understand if you think in terms of five pieces:

| Concept | What it is | Where it lives |
|---|---|---|
| **Agent** | A markdown prompt with frontmatter describing model, tools, skills, and permissions | `agents/*.md` |
| **Run** | One invocation of the gateway runtime | `runAgent(...)`, `belay run`, `belay chat`, `belay listen` |
| **Session** | A resumable conversation state with history and cached session approvals | `.runs/*/session.json` |
| **Trace** | An event log describing what happened during a run | `.runs/*/run.jsonl` |
| **Workflow** | A deterministic sequence of agent steps | `workflows/*.json` |

In practice:

- Use **`belay run`** for one-shot tasks
- Use **`belay chat`** for interactive, resumable sessions
- Use **`belay listen`** when another process is feeding Belay trigger lines
- Use **`belay workflow`** when you want a fixed multi-step flow

## Design goals

- **Bun-first**: `packageManager` is `bun@1.3.4`, the main dev command is `bun --watch`, and the package scripts can be run via Bun or npm.
- **Vercel AI SDK aligned**: Belay targets the `ai` SDK contracts and adapts both the built-in scripted model and external models through the same request/response shape.
- **Deterministic core behavior**: explicit config precedence, explicit permission outcomes, serial tool execution, hierarchical `AGENTS.md` resolution, and opt-in persistence via saved session snapshots.

## Feature snapshot

### Core runtime

- Gateway run loop with `RunHandle` event streaming and terminal `RunResult`
- Markdown agent loading
- Built-in filesystem tools: `fs.read`, `fs.write`
- Explicit permission request/decision flow with rules, timeouts, and denials
- Allowed-root filesystem boundary enforcement
- JSONL run traces in `.runs/`
- Prompt assembly with optional hierarchical `AGENTS.md` instructions
- Explicit run limits, cancellation, context budget checks, and runtime error taxonomy
- Shared CLI + SDK execution semantics

### Extended runtime features

- Markdown skill loading from `skills/<name>/SKILL.md`
- Deterministic config loading and precedence via `belay.config.json`
- Workflow loading/execution from `workflows/*.json`
- Slash commands: `/help`, `/agent`, `/workflow`, `/session`, `/fork`, `/compact`, `/plugin`, `/skill`, `/model`
- Retry/backoff for recoverable LLM/tool failures with progress events
- Git tools: `git.status`, `git.diff`, `git.branch`, `git.commit`
- Subagent delegation with `call_agent`
- Optional local HTTP trigger ingress for `belay chat`, serialized alongside the prompt loop while running each trigger in its own session
- **Session-scoped permission approval caching** for approvals returned as `{ kind: "approved", scope: "session" }` within a single in-memory run session
- Persisted agent-session snapshots with `loadPersistedSession(...)` and `resumeSession(...)`
- Hierarchical `AGENTS.md` loading with deterministic root-to-leaf merge diagnostics
- Opt-in plugin host with deterministic discovery, core-version compatibility checks, plugin tool registration, event subscribers, and runtime hooks (`onSessionStart`, `onUserPromptSubmitted`, `onPreToolUse`, `onPostToolUse`, `onErrorOccurred`, `onSessionEnd`)
- Git worktree helpers available through the exported `createGitWorktreePlugin()` plugin factory
- Real Deno sandbox execution for supported built-in filesystem tools and built-in git tools (the latter when Deno `run` permission is enabled), with explicit failures for unsupported tools

### Advanced capabilities: security, sessions, MCP, and coordination

#### Secret redaction

Tool output is scrubbed before it enters session history or is forwarded to the model.  Configure patterns in `belay.config.json` under `secretPatterns`, or pass `secretPatterns` directly in `RunOptions`.

```json
{
  "secretPatterns": [
    { "kind": "literal", "value": "MY_SECRET_TOKEN" },
    { "kind": "regex", "pattern": "Bearer \\S+", "flags": "g", "replacement": "Bearer [REDACTED]" }
  ]
}
```

`applyRedaction(value, patterns)` and `createRedactor(patterns)` are exported for standalone use.

#### Session branching and compaction

Two new pure functions let you manipulate persisted sessions without touching the run loop:

- **`branchSession(session, afterHistoryIndex)`** — forks a session retaining only history entries `[0..afterHistoryIndex]`.  Returns a new session with a fresh ID suitable for independent persistence.  Pass `-1` for an empty fork.
- **`compactSession(session, summaryText)`** — replaces the entire history with a single assistant-turn summary.  Useful when a long session approaches the context budget and you want to seed the next resume with a human-readable recap rather than raw tool traces.

Both functions are non-destructive: they return new `PersistedSession` objects and never mutate the input.

#### MCP external tool integration (stdio)

`loadMcpTools(config: McpServerConfig)` connects to an external MCP server via stdio, performs the JSON-RPC 2.0 handshake, and wraps every tool the server advertises as a Belay `Tool`.  The ergonomic `createMcpPlugin(config)` variant wraps the result in a ready-to-use `Plugin` directly.

Configure servers in `belay.config.json` under `mcpServers` (for documentation purposes) or load them imperatively:

```ts
import { loadMcpTools, createMcpPlugin } from "belay"

// Option A – loadMcpTools, build the Plugin object yourself:
const { tools, dispose } = await loadMcpTools({
  name: "my-server",
  transport: "stdio",
  command: "npx",
  args: ["-y", "my-mcp-server"],
  allowedTools: ["tool_a", "tool_b"],  // optional allow-list (server-side names)
})
const handle = runAgent(invocation, {
  plugins: [{ name: "mcp.my-server", tools }],
})
await handle.result
dispose()

// Option B – createMcpPlugin, the one-step shorthand:
const { plugin, dispose: disposePlugin } = await createMcpPlugin({
  name: "my-server",
  transport: "stdio",
  command: "npx",
  args: ["-y", "my-mcp-server"],
})
// plugin.name === "mcp.my-server"
const handle2 = runAgent(invocation, { plugins: [plugin] })
await handle2.result
disposePlugin()
```

**Tool namespacing.**  By default every tool is registered under a namespaced name — `{serverName}.{toolName}` (e.g. `my-server.list_files`) — so server-provided names never silently collide with built-in or plugin-defined tools.  Reference this name in an agent's `tools` list.  The `namespace` option in `McpServerConfig` lets you override or disable the prefix:

```ts
// Disable namespacing (raw server-side names):
await loadMcpTools({ ..., namespace: false })

// Custom prefix string:
await loadMcpTools({ ..., namespace: "ext_" })
```

`allowedTools` filtering always uses the original server-side names, regardless of the `namespace` setting.

`belay.config.json` schema recognises `mcpServers` (including the `namespace` and `requestTimeoutMs` fields) for documentation and validation, but does **not** auto-start servers — that remains explicit in your code to preserve determinism.

#### Multi-agent coordination layer

`runCoordinator(plan, input, baseOptions, invocationBase)` orchestrates a linear sequence of agent runs.  Each step receives a `CoordinatorContext` with the prior steps' outputs and can derive its own input prompt via `mapInput`:

```ts
import { runCoordinator } from "belay"

const result = await runCoordinator(
  {
    steps: [
      {
        id: "analyze",
        agent: "coding",
        mapInput: (ctx) => `Analyze: ${ctx.initialInput}`,
        options: { agentsDir: "./agents" },
      },
      {
        id: "summarize",
        agent: "coding",
        mapInput: (ctx) => `Summarize:\n${ctx.stepOutputs.analyze}`,
        options: { agentsDir: "./agents" },
      },
    ],
  },
  "investigate the codebase",
  {},
  { workingDirectory: "./workspace" },
)

console.log(result.context.stepOutputs.summarize)
```

- Steps run **serially** (deterministic ordering, no implicit parallelism).
- `continueOnError: true` on a step allows the pipeline to continue past failures.
- The coordinator is entirely separate from the core gateway loop — it calls `runAgent` from the outside and imposes no hidden state.

#### Workspace-local AI provider configuration

Belay can load AI models declared in `belay.config.json` without any programmatic `RunOptions.models` setup. This is the recommended approach for normal usage.

**Step 1 — install the provider package locally:**

```bash
npm install @ai-sdk/openai
# or
bun add @ai-sdk/openai
```

**Step 2 — declare models in `belay.config.json`:**

```json
{
  "models": {
    "openai:gpt-4o": {
      "provider": "openai",
      "package": "@ai-sdk/openai",
      "export": "openai",
      "modelId": "gpt-4o",
      "maxInputTokens": 128000
    },
    "openai:gpt-4o-mini": {
      "provider": "openai",
      "package": "@ai-sdk/openai",
      "export": "openai",
      "modelId": "gpt-4o-mini",
      "maxInputTokens": 128000
    },
    "anthropic:claude-3-5-haiku": {
      "provider": "anthropic",
      "package": "@ai-sdk/anthropic",
      "export": "anthropic",
      "modelId": "claude-3-5-haiku-latest",
      "maxInputTokens": 200000
    }
  }
}
```

**Step 3 — reference the model in your agent's frontmatter:**

```markdown
---
model: openai:gpt-4o
tools:
  - fs.read
skills: []
---

Your agent prompt here.
```

**Config fields for each model entry:**

| Field | Required | Description |
|---|---|---|
| `provider` | ✓ | Friendly label used in telemetry (e.g. `"openai"`) |
| `package` | ✓ | npm package to dynamically import (e.g. `"@ai-sdk/openai"`) |
| `export` | | Named export from the package (defaults to `"default"`) |
| `modelId` | ✓ | Model ID passed to the provider function (e.g. `"gpt-4o"`) |
| `maxInputTokens` | ✓ | Context budget for prompt assembly |
| `charsPerToken` | | Characters per token for estimation (default: `4`) |
| `toolCalls` | | Whether the model supports tool calls (default: `true`) |

Unknown or misconfigured providers fail immediately with a clear `config.invalid` error that includes the install command. Models declared in `belay.config.json` are loaded at workspace priority — below `RunOptions.models` (programmatic) but above nothing. The built-in `scripted.local` model is always available.

#### `/model` — inspect or switch the active model in chat

Inside `belay chat`, use `/model` to inspect or change the model for the current session:

```
belay> /model
Active model: openai:gpt-4o
Available: openai:gpt-4o, openai:gpt-4o-mini, scripted.local

belay> /model openai:gpt-4o-mini
Model: openai:gpt-4o → openai:gpt-4o-mini
Session: run_abc123

belay> /model unknown-model
[command] /model failed: Unknown model "unknown-model". Available: openai:gpt-4o, openai:gpt-4o-mini, scripted.local
```

- `/model` (no args) — shows the active model and lists all configured models.
- `/model <id>` — switches the session to use `<id>` for all subsequent turns.  The override is persisted in the session snapshot so it survives `belay chat --resume`.
- Requires an active session (after at least one agent turn); returns a `command.failed` error otherwise.
- The switch is validated immediately against the known model registry — unknown model IDs fail before any LLM call is made.
- The `modelOverride` field is preserved in `PersistedSession` so forked sessions inherit the override.

## Install and use

Belay now exposes a single canonical CLI entrypoint: `belay`.

### Local development in this repository

Use this flow when you are working on Belay itself:

```bash
bun install
bun run build
node dist/cli.js --help
```

To use the canonical CLI name from your shell, link or install the package and then run:

```bash
belay --help
```

For a long-running chat session during local development:

```bash
bun run dev chat
```

## Commands

### Choosing the right command

| Command | Best for | What to expect |
|---|---|---|
| `belay run` | One prompt, one result | A single run with streamed events and a terminal result |
| `belay chat` | Interactive sessions | A resumable loop with slash commands and optional background HTTP triggers |
| `belay listen` | Automation and piping | Long-running stdin listener with newline-delimited JSON output |
| `belay workflow` | Fixed multi-step processes | Sequential workflow execution across one or more agents |
| `belay logs` | Inspection and debugging | Lists persisted trace files for prior runs |

Belay uses one binary, `belay`, but keeps these commands separate because they represent different execution models rather than minor flag variations:

| Command | Lifecycle | Input contract | Output contract | Session model |
|---|---|---|---|---|
| `belay run` | One-shot invocation | Agent + prompt on the CLI | Final result to stdout, errors to stderr | Stateless unless you explicitly resume a persisted session in code |
| `belay chat` | Interactive loop | Prompt/response turns plus slash commands | Live terminal markers plus final turn output | One resumable interactive session |
| `belay listen` | Long-lived trigger processor | One stdin line per trigger, as plain text or JSON | Newline-delimited JSON records per trigger | Process-local sessions keyed by agent + `sessionId` |
| `belay workflow` | One-shot orchestrator | Workflow name plus optional initial prompt | Final workflow output plus workflow trace events | Serial step pipeline, not an interactive chat session |

If you want one non-interactive agent call, use `belay run`. If you want a declared multi-step pipeline, use `belay workflow` instead of trying to pack orchestration into a single prompt.

```bash
belay run <agent> <prompt> [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]
belay chat [agent] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents] [--trigger-port <port>] [--trigger-host <host>] [--resume <runId>]
belay listen [agent] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]
belay workflow <name> [prompt] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]
belay logs [dir]
```

If a workflow prompt begins with `-`, insert `--` before the prompt so CLI option parsing stays unambiguous:

```bash
belay workflow triage -- --help
```

Use `belay --help` or `belay help` to print the built-in command summary and option descriptions.

Common examples:

```bash
belay run coding "read note.txt" --cwd ./workspace --allow-read
belay chat --cwd ./workspace
belay chat coding --cwd ./workspace
belay chat coding --cwd ./workspace --trigger-port 0
belay chat --cwd ./workspace --resume run_abc123
printf '%s\n' 'investigate the repo' | belay listen --cwd ./workspace
printf '%s\n' 'investigate the repo' '{"input":"review follow-up","sessionId":"issue-17"}' | belay listen coding --cwd ./workspace
belay run coding "inspect the current git diff" --cwd ./workspace --allow-read
belay run coding "create branch fix-tests and commit staged changes" --cwd ./workspace --allow-write
belay workflow triage "investigate recent failures" --cwd ./workspace
belay logs ./workspace
```

### Long-running chat mode

Think of `belay chat` as the main interactive shell for Belay.

- `belay chat [agent]` keeps a resumable agent session alive across prompts.
- If `agent` is omitted, Belay defaults to `coding`.
- Slash commands such as `/help`, `/agent`, `/workflow`, `/session`, `/fork`, `/compact`, `/plugin`, `/skill`, and `/model` become useful because you can issue them inside the chat loop instead of smuggling them through one-shot CLI arguments.
- `/session` prints the active chat-session metadata, `/fork [historyIndex]` branches the current persisted session and switches chat to that branch, and `/compact <summary>` replaces the current session history with an explicit human summary without inventing one for you.
- `/model` inspects the currently active model and `/model <id>` switches the session to use a different configured model for all subsequent turns.
- `/plugin [name]` and `/skill [name]` provide read-only discovery for configured extensions and prompts.
- Chat mode prints concise live runtime markers for command, tool, retry, permission, and run lifecycle events while preserving the final result output.
- Chat mode adds an interactive permission prompt for tool requests:
  - `yes` approves once
  - `always` approves for the current session
  - `no` denies the request
- `--trigger-port <port>` starts a local HTTP trigger endpoint on `POST /trigger` while chat is running. Use `0` to request an ephemeral port, and optionally override the bind host with `--trigger-host <host>`.
- Chat trigger payloads may be:
  - plain text, treated as the agent input
  - a JSON string
  - a JSON object with `{ "input": "...", "metadata": { ... } }`
- Background triggers are serialized with manual prompts, but each trigger runs in its own independent session instead of reusing the active interactive chat session.
- Background triggers never open an interactive permission prompt while you are chatting. They can use matching allow rules, but they do not inherit the active chat session's history or session-scoped approvals; otherwise the trigger turn fails and Belay reports the failure without taking over the prompt loop.
- Background trigger output is surfaced as `[background trigger] ...` messages between prompts so the interactive chat remains usable.
- Exit chat mode with `/exit`, `/quit`, or EOF.

#### Slash commands in chat

`belay chat` supports slash commands for discovery and session management:

| Command | What it does | Notes |
|---|---|---|
| `/help [command]` | Lists slash commands or shows help for one command | Read-only |
| `/agent [name]` | Lists agents or inspects one agent's frontmatter | Read-only |
| `/workflow [name]` | Lists workflows or inspects one workflow's steps | Read-only; it does **not** execute the workflow |
| `/plugin [name]` | Lists configured plugins or inspects one plugin | Read-only |
| `/skill [name]` | Lists skills or shows one skill prompt | Read-only |
| `/session` | Prints the active chat-session metadata | Useful when resuming or forking |
| `/fork [historyIndex]` | Forks the current persisted session and switches chat to the fork | Requires an active session; pass `-1` for an empty-history fork |
| `/compact <summary>` | Replaces the current session history with a single summary turn | Requires an active session; useful before resuming a long thread |
| `/model [id]` | Shows the active model or switches the current session to another configured model | Requires an active session for switching |

The session-aware commands become useful after the first successful agent turn has created or resumed a session. Discovery commands such as `/agent` and `/workflow` are available immediately.

Example:

```bash
belay chat coding --cwd ./workspace --trigger-port 0
# Belay prints: Background trigger endpoint: http://127.0.0.1:40231/trigger

curl -X POST http://127.0.0.1:40231/trigger \
  -H 'content-type: application/json' \
  -d '{"input":"check heartbeat.md for regressions","metadata":{"source":"heartbeat"}}'
```

### Trigger listener mode

Think of `belay listen` as the automation-friendly sibling of `belay chat`.

- `belay listen [agent]` keeps the process running and reads triggers from stdin.
- If `agent` is omitted, Belay defaults to `coding`.
- Each input line may be:
  - plain text, treated as the agent input
  - a JSON string
  - a JSON object with `{ "input": "...", "sessionId": "...", "agent": "...", "metadata": { ... } }`
- When `sessionId` is omitted, Belay resumes the default listener session for subsequent lines.
- When the same `sessionId` is sent again for the same agent, Belay resumes that listener session inside the current process.
- Output is emitted as newline-delimited JSON records so other processes can pipe into Belay and consume results deterministically.

In practice, `belay listen` is best when another tool is feeding Belay events or jobs over stdin. The listener keeps a process-local session map keyed by `agent + sessionId`, so repeated triggers can build on prior state without requiring an interactive shell.

Multiple Belay processes can run at the same time, but they do not coordinate in-memory listener sessions with one another. For example, running `belay chat` and `belay listen` side by side is fine, but two separate `belay listen` processes will each maintain their own `sessionId` map.

Belay also does not provide cross-process locking for the same persisted session snapshot. In practice, avoid having multiple processes resume and mutate the exact same session at once.

### Workflow mode

Think of `belay workflow` as a deterministic serial pipeline built from ordinary agents.

- `belay workflow <name> [prompt]` loads `workflows/<name>.json` and runs its steps in order.
- Each step must declare an `id` and an `agent`, and may optionally provide a fixed `input` and `metadata`.
- If a step omits `input`, Belay uses the previous step's output as the next step's input.
- The final stdout output is the final step's output.
- `/workflow` inside chat is discovery-only; it lists or inspects workflows but does not execute them.

Minimal example:

```json
{
  "name": "triage",
  "description": "Analyze a task and then summarize it",
  "steps": [
    {
      "id": "analyze",
      "agent": "coding"
    },
    {
      "id": "summarize",
      "agent": "coding",
      "input": "Summarize the previous step for a human reader."
    }
  ]
}
```

In that example, the `analyze` step receives the CLI prompt, and the `summarize` step uses its own fixed `input`. If the second step omitted `input`, it would instead receive the first step's output automatically.

### Runtime events and traces

Every Belay run emits runtime events and writes a JSONL trace to `.runs/*/run.jsonl`.

- `belay chat` renders the most useful events as concise terminal markers such as `[tool]`, `[permission]`, `[retry]`, and `[run]`.
- `belay listen` emits machine-friendly newline-delimited JSON records for each trigger result.
- `belay workflow` forwards child run events into workflow-scoped events such as `workflow.started`, `workflow.step.started`, `workflow.step.completed`, and `workflow.finished`.
- Persisted agent sessions live alongside traces in `.runs/*/session.json` when session persistence is enabled.

These traces are the main debugging surface when you need to inspect what happened, replay a session, or understand why a workflow or trigger failed.

## SDK entrypoint

If you prefer embedding Belay programmatically, the package also exposes the core SDK surface from the root entrypoint, including:

- `runAgent`
- `runAgentTurn`
- `runChatSession`
- `parseChatTriggerEnvelope`
- `createHttpChatTriggerServer`
- `runTriggerListener`
- `runWorkflow`
- `createScriptedModel`
- `createVercelModelAdapter`
- `loadWorkspaceModels`
- `createInteractivePermissionHandler`
- `parseTriggerEnvelope`
- `loadProjectConfig`
- `loadPlugins`
- `isCoreVersionCompatible`
- `loadPersistedSession`
- `persistSessionSnapshot`
- `resumeSession`
- `branchSession`
- `compactSession`
- `createToolSandbox`
- `applyRedaction`
- `createRedactor`
- `createGitWorktreePlugin`
- `loadMcpTools`
- `createMcpPlugin`
- `runCoordinator`
- exported runtime and config types via the root entrypoint

## Architecture diagram

The runtime is organized around a thin CLI layer, a shared gateway run loop, and deterministic local persistence for traces and resumable sessions.

```mermaid
flowchart TB
    user["User / SDK caller"]

    subgraph cli["CLI layer"]
        cliEntry["src/cli.ts<br/>CLI entrypoint"]
        cliApp["src/cli-app.ts<br/>command parsing + dispatch"]
    end

    subgraph workflow["Workflow orchestration"]
        workflowRunner["src/workflows/run.ts<br/>runWorkflow(...)"]
        workflowLoader["src/workflows/load.ts<br/>workflow JSON loader"]
    end

    subgraph gateway["Gateway runtime"]
        gatewayRun["src/gateway/run.ts<br/>runAgent(...) main loop"]
        config["src/config/load.ts<br/>config resolution"]
        agents["src/agents/load.ts<br/>agent markdown loader"]
        skills["src/skills/load.ts<br/>skill loader"]
        commands["src/commands/slash.ts<br/>slash commands"]
        plugins["src/plugins/load.ts<br/>plugin host + hooks"]
    end

    subgraph models["Model adapters"]
        vercel["src/models/vercel.ts<br/>Vercel AI SDK adapter"]
        scripted["src/models/scripted.ts<br/>scripted test model"]
    end

    subgraph tools["Tool execution path"]
        registry["built-in + plugin tools"]
        perms["src/permissions/*<br/>rule evaluation + session cache"]
        sandbox["src/sandbox/*<br/>host or Deno sandbox"]
        gitTools["src/tools/git.ts<br/>git CLI tools"]
        fsTools["src/tools/fs.ts<br/>filesystem tools"]
    end

    subgraph state["Events and persistence"]
        bus["src/events/bus.ts<br/>event stream"]
        traces["src/events/trace.ts<br/>.runs/*/run.jsonl"]
        sessions["src/session/store.ts<br/>session snapshots"]
    end

    external["External systems:<br/>Vercel AI SDK, GitHub provider, Deno, git"]

    user --> cliEntry
    user --> gatewayRun
    user --> workflowRunner

    cliEntry --> cliApp
    cliApp --> gatewayRun
    cliApp --> workflowRunner

    workflowRunner --> workflowLoader
    workflowRunner --> gatewayRun

    gatewayRun --> config
    gatewayRun --> agents
    gatewayRun --> skills
    gatewayRun --> commands
    gatewayRun --> plugins
    gatewayRun --> vercel
    gatewayRun --> scripted
    gatewayRun --> registry
    gatewayRun --> bus
    gatewayRun --> sessions

    registry --> perms
    registry --> sandbox
    registry --> gitTools
    registry --> fsTools
    sessions --> perms

    bus --> traces

    vercel --> external
    scripted --> external
    sandbox --> external
    gitTools --> external
```

Key flow:

1. `belay` CLI commands parse input and dispatch to `runAgent(...)` or `runWorkflow(...)`.
2. The gateway resolves config, loads agent/skill/plugin instructions, invokes a model adapter, and executes tool calls serially through permission checks and the selected sandbox.
3. Events stream through the runtime bus into JSONL traces, while optional session snapshots preserve resumable history and session-scoped permission approvals.

## Configuration files and project layout

Belay resolves these paths from the workspace `cwd` by default unless `belay.config.json` or `RunOptions` overrides them:

- `agents/*.md` — agent definitions with frontmatter (`model`, `tools`, `skills`, optional `permission`; agent-level permission rules are applied after global rules)
- `skills/<name>/SKILL.md` — optional markdown skills
- `workflows/*.json` — optional deterministic sequential workflows
- `plugins/*.{js,mjs,cjs,ts}` — optional plugin modules when plugin hosting is enabled
- `belay.config.json` — optional project config for dirs, permission rules, limits, workspace instruction loading, input budget, and sandbox selection
- `AGENTS.md` — optional workspace instruction files, merged from root to leaf when enabled
- `.runs/<timestamp-run>/run.jsonl` — persisted event traces
- `.runs/<timestamp-run>/session.json` — optional persisted agent session snapshot for resume flows

Config precedence is deterministic, but field-specific:

1. runtime defaults
2. `belay.config.json`
3. `RunOptions`
4. invocation overrides only for invocation-scoped fields (`runLimits`, `loadWorkspaceInstructions`, `maxInputTokens`)

For most directory, sandbox, persistence, and plugin settings, `RunOptions` override `belay.config.json`, which overrides runtime defaults. Permission rules are merged in that same order, and because rule evaluation is last-match-wins, later sources win when patterns overlap. After that merge, any matching agent-level `permission` rules from the selected agent are appended and therefore take highest precedence over global rules.

Sandbox defaults are also explicit and deterministic:

- default sandbox: `{ "kind": "host" }`
- project and `RunOptions` may select `{ "kind": "deno" }`
- default Deno permissions: `{ "read": true, "write": true, "net": false, "env": false, "run": false }`
- the current Deno sandbox spawns a subprocess for supported built-in tools:
  - always supported: `fs.read`, `fs.write`
  - supported when Deno `run` permission is enabled: `git.status`, `git.diff`, `git.branch`, `git.commit`
  - unsupported tools (including plugin-defined tools) fail explicitly

Example project config:

```json
{
  "sandbox": {
    "kind": "deno",
    "deno": {
      "cwd": "./sandbox",
      "permissions": {
        "read": true,
        "write": true,
        "net": false,
        "env": false,
        "run": false
      }
    }
  },
  "persistSession": true,
  "pluginsEnabled": true
}
```

Set `persistSession: true` in `belay.config.json` or pass `persistSession: true` in `RunOptions` to write `.runs/<timestamp-run>/session.json` snapshots for later agent resume flows. Workflow runs still write JSONL traces, but they do not currently emit resumable session snapshots.

If you are debugging confusing runtime behavior, these are the first places to check:

1. `belay.config.json` for directory, sandbox, and persistence settings
2. `agents/*.md` for model/tool/skill declarations
3. `.runs/*/run.jsonl` for event traces
4. `.runs/*/session.json` for resumable chat state

## Permission model

- Rules are evaluated with last-match-wins precedence across matching patterns.
- Rule actions are explicit: `allow`, `ask`, and `deny`.
- If no rule matches, Belay behaves as `ask` and calls the configured permission handler.
- Rule-based `allow` resolves immediately as an approval with `scope: "once"` for that tool request.
- Handler timeouts fail explicitly.
- Only approvals marked with `scope: "session"` are cached, and resumed sessions restore that cache from persisted session snapshots. Rule-based `allow` decisions are not cached across later tool requests unless a handler explicitly returns `scope: "session"`.

## Validation

Common repository scripts:

```bash
bun run dev
bun run dev:node
bun run check
bun run test
bun run build

npm run check
npm test
npm run build
```

Run the current validation set with:

```bash
bun run check
bun run test
bun run build

# or
npm run check
npm test
npm run build
```

The repository currently includes:

- `tests/core-runtime.test.ts`
- `tests/runtime-features.test.ts`
- `tests/cli-run.e2e.test.ts`
- `tests/new-features.test.ts`
- `tests/mcp-adapter.test.ts`
- `tests/github-provider.e2e.test.ts` (live/integration, skipped unless configured)

## Not in scope yet

Belay still intentionally excludes full sandbox coverage for every tool/plugin, plugin-defined tool execution inside the Deno sandbox, and broader container-style isolation beyond the current Deno subprocess path. The current Deno sandbox covers the built-in filesystem tools plus the built-in git tools when `run` permission is enabled.
