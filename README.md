# Leyline

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

**Zero-dependency Node.js server primitives and React 19 UI components for tools where people and coding agents share a document.**

Leyline gives your document editor a durable conversation store, pluggable coding-agent providers (Codex, ACP, CLI, HTTP), resumable SSE streaming, loopback command/MCP bridges, routines, version history, edit proposals, activity feeds, comment threads, agent profiles, and a matching React shell — without imposing a document format.

- **ESM only, Node 22+.**
- **Zero-dependency server modules:** plain `.mjs` files that run directly in Node with no build step.
- **React 19 UI source:** shipped as `.tsx` components (`react`/`react-dom` are optional peers for server-only consumers).
- **Overview & live SSE simulator:** see [`docs/index.html`](docs/index.html) ([GitHub Pages](https://lavallee.github.io/leyline/)).
- **Agent-ready:** see [`llms.txt`](./llms.txt) for a concise one-page API brief.

---

## 3-Minute Quickstart

Run the zero-API-key examples directly from a checkout (requires Node 22+, no `npm install` needed for server modules):

```sh
git clone https://github.com/lavallee/leyline && cd leyline
node examples/conversation-sse.mjs
node examples/mcp-server.mjs
node examples/mcp-tool-approval.mjs
node examples/provider-swap-eval.mjs
```

Expected output from `examples/conversation-sse.mjs`:

```text
Conversation "doc-1" completed turn <uuid>
Events observed: turn.status, turn.finished
Reply: Done: Tighten the opening paragraph -> 2 concise edits applied.
```

Expected output from `examples/mcp-server.mjs`:

```text
MCP tools exposed: read_doc, append_note
Document after tool call: {"title":"Architecture Notes","notes":["Initial draft","Verified via MCP"]}
```

Or run the full test and example verification suite:

```sh
npm run check && npm test && npm run test:examples
```

---

## What Stays in the Host (Non-Goals)

Leyline does not know what your document is. These intentionally stay in each host application:

- **Document model & validation:** schema, CRDT/draft state, and checking an agent's proposed edits against it.
- **Permissions & sandbox policy:** which folders an agent may write, network access, approvals, and external MCP/plugin isolation.
- **Prompts & instructions:** system prompts, document context briefs, and domain-specific phrasing.
- **Persistence & auth:** saving/publishing your document and deciding who may open a page or stream.
- **Host operations:** `./server/commands` and `./server/mcp` transport operations (`show`, `edit`, etc.) — the host defines what they do.
- **Anchors & diffs:** where a comment attaches, how two document revisions differ, and how edits render in the UI.
- **Routine execution & presence:** running host routines, live cursors, and reflexes ([`docs/patterns.md`](docs/patterns.md) explains why).

Sharing a transport does not share document access or execution authority.

---

## What Is in It

| Entry point | What it does | Reference |
| --- | --- | --- |
| `./server/providers`, `./server/providers/{codex-app-server,cli-oneshot,http-chat,acp}` | Unified agent contract + Codex app-server, ACP, CLI one-shot, and HTTP chat adapters | [Providers](docs/providers.md) |
| `./server/conversations`, `./server/events` | Durable turn store (queue, lanes, append-only event log, crash recovery, asks, steering) + shared reducer | [Conversations](docs/conversations.md#conversations) |
| `./server/stream`, `./stream-client` | Resumable Server-Sent Events (`Last-Event-ID`) + dependency-free browser/Node client | [Wire Protocol](docs/wire-protocol.md) |
| `./server/commands`, `./server/mcp` | Loopback bearer-key command endpoint + stdio MCP server/bridge for host operations | [Commands & MCP](docs/conversations.md#commands) |
| `./server/routine-set`, `./server/routines`, `./routines` | Shipped + banked routines, slash matching, routine storage | [Modules](docs/modules.md#routines) |
| `./server/history` | Document version snapshots, checkpoints, restore, pruning | [Modules](docs/modules.md#history) |
| `./server/proposals` | Agent edit ledger: fates, feedback, undo single edit or whole turn | [Modules](docs/modules.md#proposals) |
| `./server/activity` | Human-activity feed with per-reader cursors | [Modules](docs/modules.md#activity) |
| `./server/threads` | Comment threads and handing a thread to an agent | [Modules](docs/modules.md#threads) |
| `./server/profiles` | Named agent profiles a document can bind to | [Modules](docs/modules.md#profiles) |
| `./server/worklog`, `./server/telemetry` | Routine stats, suggestions, per-document trail, optional OTLP telemetry | [Modules](docs/modules.md#work-log-and-trail) |
| `./server/dispatch`, `leyline-runner-command` | Async job dispatch contract + reference CLI runner (`--help`, `--version`, `doctor`) | [Dispatch](docs/dispatch.md) |
| `.`, `./dock`, `./activity`, `./app-bar`, `./side-panel`, `./history-panel`, `./routine-menu`, `./work-panel`, `./event-stream-inspector`, `./shell`, `./ui/*`, `./theme.css` | React 19 chat panel, dock, app bar, panels, toggleable SSE `EventStreamInspector`, and non-React `mountShell` | [Shell & UI](docs/shell.md) |

---

## Minimal Server Example

```js
import { createConversationStore } from '@lyra-forge/leyline/server/conversations';
import { streamConversation } from '@lyra-forge/leyline/server/stream';

const store = createConversationStore({
  dir: '/var/lib/myhost/chats',
  maxLanes: 4,
  async run(turn, lane, signal, tools) {
    const result = await agent.run({
      key: lane.id,
      input: tools.payload.prompt,
      signal,
      onEvent: tools.activity,
      onText: tools.text,
    });
    return { message: result.message, provenance: result.provenance, usage: result.usage };
  },
});

const turn = await store.send('page-42', {
  user: 'Tighten the opening',
  payload: { prompt: 'Rewrite the first paragraph concisely.' },
});
```

---

## MCP Setup (Exposing Host Operations)

Expose your host's document operations to any MCP-compatible agent using `./server/mcp` (`serveMcp` in-process or `serveMcpBridge` over loopback):

```json
{
  "mcpServers": {
    "my-doc-host": {
      "command": "node",
      "args": ["examples/mcp-server.mjs", "--stdio"]
    }
  }
}
```

See [`examples/mcp-server.mjs`](examples/mcp-server.mjs) and [`docs/conversations.md#as-an-mcp-server`](docs/conversations.md#as-an-mcp-server) for full details.

---

## The UI & Shell

```tsx
import { ChatHeader, ChatComposer, Conversation } from '@lyra-forge/leyline';
import { AppBar, AppBarButton } from '@lyra-forge/leyline/app-bar';
import { HistoryPanel } from '@lyra-forge/leyline/history-panel';
import { RoutineMenu } from '@lyra-forge/leyline/routine-menu';
```

Components accept host data and callbacks as props and never fetch URLs themselves. Non-React hosts can use `mountShell(node, props)` from `@lyra-forge/leyline/shell`. See [`docs/shell.md`](docs/shell.md) for styling tokens (`src/theme.css`) and integration levels.

---

## Documentation Map

- **[Providers (`docs/providers.md`)](docs/providers.md)** — `codex-app-server`, `cli-oneshot`, `http-chat`, `acp`, asks, steering, and real-agent checks.
- **[Conversations, Streaming & MCP (`docs/conversations.md`)](docs/conversations.md)** — turn store, lanes, SSE streaming, `stream-client`, loopback commands, and MCP bridge.
- **[SSE Wire Protocol (`docs/wire-protocol.md`)](docs/wire-protocol.md)** — SSE event envelope, frame types, `Last-Event-ID` cursor contract, backpressure, and `EventStreamInspector`.
- **[Collaboration Modules (`docs/modules.md`)](docs/modules.md)** — routines, history, proposals, activity, threads, profiles, worklog, telemetry, and Somm integration.
- **[Dispatch & Runner (`docs/dispatch.md`)](docs/dispatch.md)** — async dispatch contract and `leyline-runner-command` CLI.
- **[UI Shell (`docs/shell.md`)](docs/shell.md)** — shared app bar, panels, and `mountShell`.
- **[Guarantees & Limits (`docs/guarantees.md`)](docs/guarantees.md)** — durability, ordering, memory bounds, timeouts, and typed errors.
- **[Patterns (`docs/patterns.md`)](docs/patterns.md)** — pattern inventory and host/library boundaries.
- **[Adopting (`docs/adopting.md`)](docs/adopting.md)** — module-by-module adoption guide.
- **[Landscape (`docs/landscape.md`)](docs/landscape.md)** — comparison with adjacent agent & UI frameworks.

---

## Installing & Pinning

`@lyra-forge/leyline` is distributed from GitHub (`https://github.com/lavallee/leyline`) and is not yet published to the public npm registry.

Install a pinned tarball from a clean checkout (or a GitHub Release):

```sh
git clone https://github.com/lavallee/leyline && cd leyline
npm run check && npm test && npm run test:examples
npm pack --pack-destination /path/to/consumer/vendor
```

Then in your host repository:

```sh
npm install ./vendor/lyra-forge-leyline-0.10.0.tgz
```

---

## Development

```sh
npm run check          # node --check over every .mjs file
npm test               # node --test (zero network, zero model calls, zero install)
npm run test:examples  # smoke-test runnable examples/
npm run bench          # latency and peak memory benchmarks (see bench/RESULTS.md)
npm run soak           # crash/recovery soak test on the conversation store
```

Optional real-agent verification scripts (require local signed-in CLIs):

```sh
node scripts/codex-real-check.mjs
node scripts/mcp-real-check.mjs
node scripts/acp-real-agent.mjs
```

---

## License

MIT. See [`LICENSE`](LICENSE). Changes are tracked in [`CHANGELOG.md`](CHANGELOG.md).
