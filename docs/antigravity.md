# Google Antigravity CLI Backend

LearnHarness uses the official, unmodified **Google Antigravity CLI (`agy`)** as its sole model and agent backend. All interactive teaching, probing, practice, side-chat, background worker, knowledge-graph extraction, and plugin-agent turns run through `agy` using its public interfaces.

## Requirements

- **Official `agy` CLI version `>= 1.5.14`** (minimum version with ACP `session/resume`, custom agents, headless `--output-format stream-json`, and MCP support).
- **Single Google account** authenticated directly with `agy` (Google sign-in, Enterprise sign-in, or auth-code flow).
- No provider API keys, external search API keys, or speech/dictation keys are required or stored by LearnHarness.

## Installation and Discovery

LearnHarness checks for `agy` in the following order:

1. An explicit local binary override configured in **Settings → Antigravity** (or `LH_AGY_BIN`).
2. A LearnHarness-managed installation under `<data>/runtime/agy/` (installed or updated on demand from Settings → Antigravity using the official Antigravity installer).
3. An existing `agy` binary on the system `PATH`.

If no `agy` binary is found or the detected binary is older than `1.5.14`, LearnHarness prompts you to install or update it before starting a session.

## Architecture

### Interactive Sessions (`agy acp`)

Interactive conversations (Prober, Teacher, Practitioner, Side-chat, and Plugin Agents) run over **`agy acp`** (Agent Client Protocol v1 JSON-RPC over stdio):

- **Honest Client Identification**: LearnHarness always sends `clientInfo: { name: "learnharness", title: "LearnHarness", version }` during ACP `initialize`.
- **Isolated Custom-Agent Workspaces**: Each role runs in an isolated runtime workspace under `<data>/runtime/agy/workspaces/<role>/` containing `.agents/agents/<role>.md` with `tools: []` and `commandExecutionPolicy: off`, so `agy` never executes arbitrary shell commands or accesses workspace files outside LearnHarness's own read-only tools.
- **Token-Authenticated Loopback MCP Bridge**: LearnHarness exposes its domain tools (`probe`, `quiz`, `explain`, `plan_init`, `problem`, `conclude`, `research`, `demo`, `visual`, `pdf`, read-only file tools, and graph readers) over a per-process loopback HTTP MCP server (`127.0.0.1`) protected by a random per-session Bearer token.
- **Stateless Question & Problem Poses**: When the model invokes a question tool, the MCP bridge validates arguments and immediately returns a synthetic stop instruction; the learner's answer arrives as the next ACP `session/prompt` turn.
- **Prober → Teacher Handoff (`probe_done`)**: When the Prober completes assessment with `probe_done`, LearnHarness evicts the Prober ACP session from its pool and opens a fresh `learnharness-teacher` ACP session seeded with the topic, graph context, and assessment summary on the same `ChatRecord`.
- **Native Session Persistence & Read-Only Guard**: LearnHarness persists `acpSessionId` and `acpAgent` on each `ChatRecord` (and per `SideChatThread`) and resumes sessions via ACP `session/resume`. Legacy pre-Antigravity chats or chats whose `agy` session was evicted (`-32002`) are marked **read-only** — LearnHarness never replays saved transcripts into a new `agy` session.

### Background Workers & Knowledge Graph (`agy -p`)

Background workers (Researcher, Demo Builder, Visual Maker, PDF Reader), Knowledge Graph Extractor/Auditor, and Plugin Workers run over **`agy -p --agent <role> --output-format stream-json`** behind the process-global FIFO worker concurrency gate (`agent.workerRequestConcurrency`, default `8`):

- The **Researcher** uses `agy`'s built-in `search_web` and `read_url_content` tools directly (no external search API keys).
- The **Visual Maker** and **PDF Reader** use LearnHarness's loopback MCP tools (including image-returning tools for rendered SVG inspection and PDF page rendering).

## Google Antigravity Terms of Service (Section 6) Compliance

LearnHarness is designed to comply strictly with **Google Antigravity Additional Terms of Service Section 6**:

1. **Unmodified Official CLI Only**: LearnHarness invokes the official `agy` binary exclusively via its documented ACP (`agy acp`) and headless (`agy -p`) interfaces. It never patches, wraps, or reverse-engineers Antigravity internals or private APIs.
2. **No Client Spoofing**: ACP `initialize` honestly identifies LearnHarness (`name: "learnharness"`).
3. **No Credential Extraction, Storage, Proxying, or Rotation**: LearnHarness never reads, parses, stores, proxies, or rotates Antigravity OAuth tokens or credential files. Authentication is performed solely by `agy` itself for a single user account.
4. **No Generic LLM Proxy / Raw Inference Exposure**: LearnHarness does not expose an OpenAI-compatible proxy or raw `complete()`/`stream()` inference APIs. Plugins may inspect the model catalog (`ctx.inference.catalog()`) and run LearnHarness-scoped agents (`ctx.agents`) and workers (`ctx.workers`), never arbitrary raw completions.
5. **No Transcript Replay Workarounds**: Missing or legacy sessions are opened read-only rather than replaying historical transcripts to synthesize session state.
