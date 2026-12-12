# Providers

> Back to [README](../README.md)

A provider turns one request into one reply, and may report what it is doing on the way.

```
provider.name            'codex-app-server' | 'cli-oneshot' | 'http-chat' | 'acp'
provider.capabilities    { activity, textStream, sessions, cancel, shell, structuredOutput }
provider.run(request)    -> Promise<{ message, provenance, usage? }>
provider.cancel(key)     stop the run for that key
provider.reset(key)      forget what the provider remembers for that key
provider.close()
```

A request, common to all adapters:

| Field | Meaning |
| --- | --- |
| `key` | A host string naming the conversation. Providers with `sessions` keep memory under it. A new key is a fresh agent. |
| `input` | A string, or a list of strings sent as parts of one message. |
| `instructions` | Standing instructions (a system prompt). |
| `onEvent(event)` | Called with each activity event, where the provider has `activity`. |
| `onText(piece)` | Called with pieces of the reply as they arrive, where the provider has `textStream`. |
| `signal` | An `AbortSignal`. Aborting rejects with code `stopped`. |
| `timeout` | Milliseconds. |

Activity events are normalised, whatever the provider:

```
{ id, kind: 'reasoning' | 'activity', status: 'running' | 'done' | 'failed' | 'stopped',
  title?, text?, command?, paths? }
```

Two more fields carry streaming: `append` (text to add to this item, instead of replacing
it) and `output` (the tail of a finished command's output). Events with the same `id`
describe one item as it changes. `foldActivity(items, event)` keeps a list up to date
from them; that list is what `ActivityLog` renders.

Errors a provider raises on purpose are `ProviderError`s with a stable `code`
(`stopped`, `timeout`, `unavailable`, `auth`, `busy`, `config`, `failed`) and an HTTP
`status` a host may answer with. Read `capabilities` and hide what a provider cannot do.

### codex-app-server

A long-lived agent over the Codex app-server protocol: one child process, one thread per
key, activity streamed while it works.

```js
import { CodexAppServerProvider, foldActivity } from '@lyra-forge/leyline/server/providers';

const agent = new CodexAppServerProvider({
  command: ['/usr/local/bin/codex', 'app-server'],
  workDir: '/var/lib/myhost/agent-work',
  clientInfo: { name: 'myhost', title: 'My Host', version: '1.0.0' },
});
const activities = [];
const { message, provenance, usage } = await agent.run({
  key: 'page-42:main',
  instructions: 'You are working on one document with its owner.',
  input: ['<document>…</document>', 'Tighten the second paragraph.'],
  effort: 'low',
  sandbox: { mode: 'workspace-write', cwd: '/srv/site', writableRoots: ['/srv/site/work'], network: true },
  onEvent: event => foldActivity(activities, event),
  timeout: 900_000,
});
```

What it does for every host:

- The sandbox is read-only unless the host passes `sandbox.mode: 'workspace-write'` and
  names the writable folders.
- A request the agent makes of the client (an approval, a question) is declined unless
  the run passes `onAsk`; see [Asks](#asks-requests-that-wait-for-a-person). The sandbox
  is the boundary. Approvals are only asked for at all when a run sets `approvalPolicy`.
- Raw reasoning is never read or passed on, only the summaries the agent publishes.
- `disableUserExtensions` (on by default) switches off the MCP servers, plugins and apps
  in the user's own Codex configuration for these threads. Pass `false` to leave them on.
- `OPENAI_API_KEY` is removed from the child's environment by default (`dropEnv`), so the
  signed-in account is used.
- `threadConfig` passes any further Codex configuration, for example
  `{ 'features.multi_agent': false }`.
- `model` on a run names a model for that run instead of the provider's default (a
  profile uses this).
- `instructions`, `sandbox.mode` and `threadConfig` take effect when a key's thread
  starts. Later runs on the same key keep them.
- Every agent message but the last is reported as an "Agent note" activity. The last is
  the reply.
- A run past its `timeout` is interrupted and its thread dropped, so the next run on that
  key starts fresh. `idleTimeout` on a run does the same when the agent has said nothing
  about it for that long; the quiet period is not counted while the agent is waiting for
  an answer to an ask.
- A stop is bounded. If the agent has not confirmed an interrupt within `stopGrace`
  (10 seconds by default) the run ends as `stopped` anyway and its thread is forgotten,
  since nobody knows what state it is in.
- A key is taken from the moment `run()` is called: a second run on it is refused with
  `busy` even while the first is still starting its thread.
- What the child sends is treated as data. A line that is not a JSON object, a
  notification in an unexpected form, or a line over `maxLine` (64 MB) is skipped, never
  thrown. The child's stderr is always drained.
- `close()` sends SIGTERM, then SIGKILL after `killGrace` (2 seconds). With
  `processGroup: true` both go to the child's whole process group.

#### Streaming

The reply arrives as it is written, and so can a command's output:

```js
await agent.run({
  key: 'page-42:main', input: 'Summarise the draft.',
  onText: (piece, { segment }) => preview(piece, segment),   // segment changes when the agent begins another message
  streamOutput: true,                                         // a command's output as `append` events on its activity item
  onEvent: event => foldActivity(activities, event),
});
```

Deltas are gathered for 40 ms or 400 characters before they are passed on
(`streamBatch: { ms, chars }` on the provider; `ms: 0` passes each one straight through),
and always reach the host before any event that followed them. Messages the agent marks
as commentary arrive through `onEvent` as an "Agent note" that grows, not through
`onText`. Without `streamOutput` a command's activity item is what it was before: the
tail of the output when the command ends. `capabilities.textStream` is `true`.

#### Asks: requests that wait for a person

When a run sets an approval policy that asks, Codex sends requests to its client before
it acts. The run's `onAsk` receives each one in a shape that is the same for every
provider, and may take as long as a person does to answer:

```js
await agent.run({
  key: 'page-42:main', input: 'Publish the page.',
  approvalPolicy: 'on-request',                 // default 'never': nothing is asked, what the sandbox forbids fails
  sandbox: { mode: 'workspace-write', cwd: '/srv/site', writableRoots: ['/srv/site/work'] },
  onAsk: async (ask, { signal }) => {
    // ask: { id, kind: 'command', title: 'Run a command', detail: { command, cwd, reason },
    //        options: [{ id: 'accept' }, { id: 'acceptForSession' }, { id: 'decline' }, { id: 'cancel' }] }
    return await showToThePerson(ask, signal);  // 'accept', or { option: 'accept', answers }, …
  },
});
```

Kinds: `command` and `file-change` (approvals), `permissions` (more access for the turn
or the session), `input` (questions from the agent, with `questions`; answer with
`{ option: 'accept', answers: { questionId: text } }`) and `elicitation` (a question from
an MCP server; answer with `{ option: 'accept', content }`). The reply sent to Codex has
the shape its method expects; the table is exported as `CODEX_REQUESTS` and was checked
against the bindings `codex app-server generate-ts` writes for 0.171.0. A throw, no
answer, or an unknown option is a decline. Stopping the run answers what is still open
with `cancel`; a request Codex withdraws aborts `signal` and is not replied to. A method
this client does not know gets a JSON-RPC error instead of an approval-shaped reply.
With a conversation store, pass `onAsk: tools.ask` and the store does the waiting (see
[Conversations](#conversations)).

#### Steering

```js
const running = agent.run({ key: 'page-42:main', input: 'Work through the open comments.' });
await agent.steer('page-42:main', 'The owner just rewrote section 2: read it again before you go on.');
```

`steer` calls Codex's `turn/steer` with the id of the turn that is running
(`expectedTurnId`), so input that arrives as a turn ends is refused by the agent rather
than starting a turn nobody asked for. That refusal, and there being no run for the key,
rejects with a `ProviderError` whose `code` is `'ended'` (status 409): send the text as a
new request instead. A steer sent while the run is still starting waits for the turn.
`capabilities.steer` says whether an adapter can; only this one can.

#### Memory across a restart

Each result's `provenance.threadId` names the agent's thread. Hand it back after a
restart and the thread is taken up again with `thread/resume`:

```js
const next = await agent.run({ key: 'page-42:main', input: 'Carry on.', threadId: saved });
next.provenance.memory;   // 'kept' | 'resumed' | 'new' | 'lost'
```

`'kept'`: the provider already held the thread. `'resumed'`: taken up again from the id.
`'new'`: a first thread. `'lost'`: the id was given but Codex could not resume it, so a
new thread was started and the agent remembers nothing. A thread the provider was told
to forget (`reset(key)`, a run that timed out or would not stop) is never resumed. With
a conversation store, spread `tools.resume` into the run and the store keeps the id.

### cli-oneshot

One request, one process, one answer. Nothing is remembered between runs.

```js
import { CliOneshotProvider } from '@lyra-forge/leyline/server/providers';

const codex = new CliOneshotProvider({ preset: 'codex', bin: '/usr/local/bin/codex' });
const claude = new CliOneshotProvider({ preset: 'claude', model: 'claude-opus-5-5' });
const custom = new CliOneshotProvider({ preset: 'command', command: ['/usr/bin/my-agent', '--json'] });

const { message, data } = await claude.run({
  instructions: 'Return JSON only: {"summary": "…"}',
  input: JSON.stringify(context),
  cwd: '/srv/site',
  json: true,          // also parse the answer; fenced or wrapped JSON is accepted
  signal, timeout: 300_000,
});
```

- `codex` runs `codex exec` in an empty temporary folder with a read-only sandbox, no
  shell tool, no web search, no plugins, apps or hooks, and the user's config and rules
  ignored. It checks `codex login status` first. `bin` must be an absolute path.
  `outputSchema` is passed as `--output-schema`.
- `claude` runs `claude -p` in `cwd` with only the Read, Grep and Glob tools, no MCP
  servers, no user settings or hooks, and no saved session.
- `command` runs the host's own command with the prompt on stdin and reads the answer
  from stdout. No flags are added; what that command may do is the host's decision.
- The child sees a short allowlist of environment variables (`ENV_KEYS`), not the host's
  environment. Add names with `envKeys`.

- A run that is stopped, times out or floods its output has its process ended: SIGTERM,
  then SIGKILL after two seconds (`killGrace` on `runProcess`). `processGroup: true`
  signals the CLI's whole process group, so what it started stops with it; it is off by
  default because a child in its own group no longer receives a Ctrl-C typed at the
  host's terminal.
- `run({ json: true, validate })` hands the parsed answer to the host's own check before
  it is returned. Return `false` or a reason, or throw, to fail the run; return an object
  to use a repaired copy. `outputSchema` is enforced by Codex only, so this is where the
  other presets' answers are checked.

`runProcess` and `parseJsonAnswer` are exported for hosts that want them alone.

### http-chat

A model reached over HTTP. It needs no vendor program on the machine, so it is how a host
uses other models: a hosted API, a local server, or a proxy in front of several.

```js
import { HttpChatProvider } from '@lyra-forge/leyline/server/providers';

// OpenAI Chat Completions wire: POST {baseUrl}/chat/completions
const local = new HttpChatProvider({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.3' });

// Anthropic Messages wire: POST {baseUrl}/messages
const claude = new HttpChatProvider({
  wire: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',
  model: 'claude-opus-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY',
});

const { message, usage } = await claude.run({
  key: 'thread-7:main',                 // the provider keeps this exchange in memory
  instructions: 'You are a drafting partner.',
  input: 'Shorten the first post.',
  onText: piece => process.stdout.write(piece),
  signal,
});

// Or send the whole exchange yourself; nothing is remembered:
await local.run({ messages: [{ role: 'user', content: 'Hello' }] });
```

- `apiKeyEnv` is the **name** of an environment variable. The key is read at the moment
  of each request and is never stored on the provider, returned, or put in an error.
- `auth` says how the key is sent: `bearer` (default for the OpenAI wire) or `x-api-key`
  (default for the Anthropic wire).
- Replies stream by default (`stream: false` for a whole answer). `usage` is reported
  when the endpoint sends token counts.
- No sampling parameters are sent. `body` merges extra fields into the request if your
  endpoint needs them. On the Anthropic wire `max_tokens` defaults to 16000 and the
  `anthropic-version` header to `2026-10-21` (`anthropicVersion` changes it).
- A reply the model declines (`stop_reason: "refusal"`) is an error, not an empty answer.
- **Text only.** There is no tool loop: the model can read only what the host puts in the
  messages and cannot act. Giving it the host's command table as tools is not built.
- Memory under a `key` lives in the process and is lost on restart. `maxHistory` caps it
  (40 messages by default) and `maxKeys` caps how many keys are remembered (1,000; the
  one used longest ago is forgotten first).
- **Timeouts.** `timeout` on a run (5 minutes by default) covers everything, retries
  included. `idleTimeout` on the provider stops a request that has gone quiet: no byte
  for that long, before the first one or between chunks. It is off by default. Node's
  own `fetch` also gives up after 10 seconds connecting and after 5 minutes without
  response headers or without a chunk, whatever these are set to.
- **Retries** are off by default. With `retries: n` a request is sent again, up to `n`
  times, when the endpoint could not be reached or answered 408, 429 or 5xx, and only
  before any part of an answer has arrived. The wait doubles from `retryDelay` (500 ms)
  or follows `Retry-After`, up to 30 seconds, and a stop ends it. The request is a POST
  sent again whole: an endpoint that failed after doing the work may bill for it twice.
- **A stream that stops part-way is an error** (`unavailable`), not a short answer: a
  reply counts only once the endpoint has sent a finish reason or its end marker.
- An answer over `maxResponse` characters (16 million by default) is refused while it
  arrives, as is any single stream event that large.

This adapter is tested against a local HTTP server that imitates both wires. It has not
been run against a real provider.

### acp

Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview)
(ACP): Gemini CLI, OpenCode, Goose, and the others on the protocol's agents list. One child
process, one ACP session per key, text and activity streamed while it works. The package
plays the client, the part an editor plays.

Implemented against **ACP protocol version 1**, read on 2026-11-23 from the specification
(`https://agentclientprotocol.com/protocol/v1/` : overview, initialization, session-setup,
prompt-turn, tool-calls, file-system, terminals, authentication, error, transports) and
its JSON Schema, release `schema-v1.35.0`
(`https://github.com/agentclientprotocol/agent-client-protocol/blob/main/schema/v1/schema.json`).
Version 2 was a beta on that date and is not spoken; an agent that answers `initialize`
with any other version is refused with a `ProviderError` that names it.

```js
import { AcpProvider, foldActivity } from '@lyra-forge/leyline/server/providers';   // or .../server/providers/acp

const agent = new AcpProvider({
  command: ['/usr/local/bin/gemini', '--acp'],     // an absolute path, from the host's configuration. `opencode acp`, `goose acp`, …
  workDir: '/var/lib/myhost/agent-work',           // the child's folder, and the default session folder
  clientInfo: { name: 'myhost', title: 'My Host', version: '1.0.0' },
});
const activities = [];
const { message, provenance, usage } = await agent.run({
  key: 'page-42:main',
  instructions: 'You are working on one document with its owner.',
  input: ['<document>…</document>', 'Tighten the second paragraph.'],
  cwd: '/srv/site',                                // the session's folder; applies when the session starts
  sessionId: saved,                                // optional: an id kept from an earlier provenance.sessionId
  onEvent: event => foldActivity(activities, event),
  onText: (piece, { segment }) => preview(piece, segment),
  onDiff: diff => { /* { id, path, oldText, newText, status, … }: see below */ },
  timeout: 900_000, idleTimeout: 120_000,
});
// provenance: { provider: 'acp', agent, agentVersion, model, sessionId, session: 'new' | 'kept' | 'loaded' | 'resumed', protocolVersion: 1, stopReason }
```

How `session/update` becomes the events every provider gives:

| ACP | Here |
| --- | --- |
| `agent_message_chunk` (text) | `onText(piece, { segment })`. The last message of the turn is `message`; an earlier one (before a tool call, or under another `messageId`) becomes an activity titled "Agent note". `reply: 'all'` keeps every message, joined by blank lines. |
| `agent_thought_chunk` | `{ kind: 'reasoning', append, status: 'running' }`, then `status: 'done'` when the agent moves on. |
| `tool_call`, `tool_call_update` | `{ id: toolCallId, kind: 'activity', title, status, toolKind, command?, paths?, text? }`. `pending` and `in_progress` are `running`, `completed` is `done`, `failed` is `failed`. `toolKind` is ACP's kind (`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`); `command` is `rawInput.command` of an `execute` call; `paths` are its locations and diff paths; `text` is its text content. |
| tool call content of type `diff` | `onDiff({ id, toolCallId, index, path, oldText, newText, status, title, toolKind, key, sessionId })`, again whenever its text or status changes. |
| `plan` | One activity with id `plan`, titled "Plan", one line per entry (`[ ]`, `[~]`, `[x]`); `done` when every entry is. |
| `usage_update` | `usage.contextTokens`, `usage.contextSize`, `usage.cost`. |
| `session/prompt` result | `end_turn`, `max_tokens`, `max_turn_requests` resolve (`provenance.stopReason` says which); `cancelled` rejects with code `stopped`; `refusal` with `failed`. |
| everything else | Not mapped. `onUpdate(update)` receives every raw update of the turn. |

What the agent may ask of the client, each a hook with a safe default:

| Hook | Serves | Default |
| --- | --- | --- |
| `readFile(path, { key, sessionId, line, limit })` | `fs/read_text_file`. Return the text; return `undefined` to leave the path to the default reader; throw to refuse (the agent sees the message). | Reads only inside `roots` (checked as written and again after links are resolved). With no `roots` and no hook the capability is not advertised. |
| `writeFile(path, content, { key, sessionId })` | `fs/write_text_file`. Throw to refuse. | Refused: without the hook the capability is not advertised. |
| `onPermission(request, { signal })` | `session/request_permission`. May return a promise, so a person can be asked; the idle clock stops while it waits. Return an `optionId`, or a kind (`allow_once`, `allow_always`, `reject_once`, `reject_always`), or `'cancelled'`, or nothing to leave it to the policy. | The `permission` policy: `'deny'` (default) rejects; `'allow-read'` allows once a `read` or `search` call whose locations are all inside the session folder or `roots`. There is no allow-everything policy, and "once" is never widened to "always". |
| `terminal: { create, output, waitForExit, kill, release }` | The five `terminal/*` methods. | Not offered: the capability is advertised only with all five. |

Also:

- **Sessions.** A key keeps its ACP session. `provenance.sessionId` is the agent's id for
  it; pass it back as `sessionId` after a restart and the session is resumed
  (`session/resume`, no replay) or loaded (`session/load`; the replayed history is
  dropped, not taken for a reply) where the agent advertises either. If that fails, or the
  agent can do neither, a new session starts and `provenance.session` is `'new'`, so a
  host can tell memory was lost. After a crashed child the provider tries the same by itself.
- **Instructions** go in `systemPrompt` (mode `append`) when the agent advertises it, and
  otherwise at the head of the first prompt of a new session.
- **MCP servers.** `mcpServers` (on the provider or a run) is passed to `session/new` in
  ACP's shape. `http` and `sse` servers are refused with code `config` unless the agent
  advertises them. Default: none.
- **Authentication.** Nobody is signed in by this adapter. When the agent answers
  `auth_required`, the run rejects with code `auth` and a message naming the method ids
  the agent offered (also on `error.authMethods`). `authMethodId` sends one named
  `agent`-type method to `authenticate` after `initialize`, for a method that needs no
  person; a `terminal` method is never sent.
- **Stopping.** `cancel(key)` and an aborted `signal` send `session/cancel` and answer any
  open permission request `cancelled`; the run rejects with `stopped` and the session
  survives. An agent that does not confirm within `cancelGrace` (10 s) loses its session.
  A run past `timeout`, or silent for `idleTimeout`, is cancelled, rejects with `timeout`,
  and its session is dropped. A dead child rejects what is in flight with `unavailable`;
  the next run starts a new one. Lines on stdout that are not protocol messages are
  skipped and handed to `onNoise`.
- **It is not a sandbox.** An ACP agent runs its own tools in its own process, as the
  user who started it. The hooks decide what it gets *through the client*; its own
  permission mode and `onPermission` decide the rest. Many agents read and write files
  directly and never call `fs/*`. A host that needs a hard boundary runs the command
  inside one.

**Asks, memory, steering.** `onAsk` on a run receives a permission request in the same
shape the Codex adapter uses (kind `permission`, with the agent's own options), after
`onPermission` if that hook leaves it undecided: `'accept'` picks the first allow-once
option and is never widened to "always". `provenance.memory` says `'kept'`, `'resumed'`
(loaded or resumed from a saved id), `'new'` or `'lost'`, beside the older
`provenance.session`. There is no `steer()`: version 1 of the protocol gives a client
nothing to send into a running prompt turn except `session/cancel`, so
`capabilities.steer` is `false`.

#### The live draft, and a write that becomes a proposal

`fs/read_text_file` exists so an agent reads what is in the editor, not what is on disk,
and `fs/write_text_file` so the editor learns of a change. That is the same problem
`./server/commands` solves for an agent with a shell. With the two hooks and
`./server/proposals`, the agent reads the live draft and its write lands as an edit the
person can see and undo:

```js
import { AcpProvider, diffToEdit } from '@lyra-forge/leyline/server/providers/acp';
import { createProposals } from '@lyra-forge/leyline/server/proposals';

const proposals = createProposals();
let doc = { 'content.md': draftText };                    // the host's live draft
const turns = new Map();                                  // conversation key -> the turn in flight
const fileOf = name => name === '/srv/site/content.md' ? 'content.md' : null;

const agent = new AcpProvider({
  command, workDir,
  readFile: name => { const part = fileOf(name); return part ? doc[part] : undefined; },
  writeFile: (name, content, { key }) => {
    const part = fileOf(name);
    if (!part) throw new Error('Only the document can be written.');
    const change = diffToEdit({ path: name, oldText: doc[part], newText: content }, { file: part });
    if (!change.ok) throw new Error(change.problem);                  // the agent is told why
    const made = proposals.make(turns.get(key), { ...change.edit, reason: 'Written by the agent' }, doc);
    if (!made.ok) throw new Error(made.problem);
    doc = made.doc;                                                   // applied, and undoable: proposals.undo(turn, 'e0', doc)
  },
});
```

`proposals.offer` in place of `make` holds the edit for the person instead; the agent's
next read then still shows the old text, so say so in the instructions.

`diffToEdit(diff, { file, current })` turns an ACP diff (`path`, `oldText`, `newText`,
from `onDiff` or built from a write as above) into the text edit of `./server/proposals`:
the smallest run of whole lines that covers the change and occurs exactly once, so it
still applies while a person edits elsewhere. With `current` (the draft) "exactly once" is
judged against the draft. When there is no such edit it returns `{ ok: false, code,
problem }`: `new-file` (no old text), `empty-file`, `no-change`, `not-found` (the draft no
longer has that text), `ambiguous`, `too-large`, `invalid`.

A diff that arrives through `onDiff` reports what the agent is doing with *its own*
tools. With `status: 'pending'` it has usually not been written yet, and the permission
request that follows carries the same diff (`request.diffs`): a host can reject the
request and offer the diff as a proposal instead. With `status: 'completed'` the file on
disk has already changed.

#### Run against real agents

One small session each on 2026-11-24 (`node scripts/acp-real-agent.mjs gemini opencode goose`:
initialize, a new session in an empty temporary folder, the prompt "Reply with the single
word: ready", close), with no file or terminal capability offered:

| Agent | Command | What happened |
| --- | --- | --- |
| OpenCode 2.2.5 | `opencode acp` | Worked. Protocol version 1; one `agent_message_chunk`, reply `ready`; model and token usage reported; advertises `loadSession` and `sessionCapabilities.resume`, `close`. |
| Goose 1.33.1 | `goose acp` | Worked. Protocol version 1; one `agent_message_chunk`, reply `ready`; model and token usage reported; advertises `loadSession` and `sessionCapabilities.close`. |
| Gemini CLI 0.66.0 | `gemini --acp` | **Not signed in on the test machine**, so no model call was made. `initialize` succeeded (protocol version 1, `loadSession`); `session/new` answered `auth_required`, and the run rejected with code `auth` naming `oauth-personal, gemini-api-key, vertex-ai, gateway`. |

Those sessions had no thoughts, tool calls, plans, diffs, permission requests or `fs/*`
calls in them, and no session was loaded or resumed: with real agents those paths are
**untested**. They are covered by the unit tests, against a fake agent
(`test/fixtures/fake-acp-agent.mjs`) written from the specification.

Not implemented: `session/list`, `session/delete`, `session/set_mode`,
`session/set_config_option` (so no choosing a model or a mode: the agent's own default
applies), `logout`, terminal authentication, elicitation, `plan_update` and
`plan_removed`, notices, compaction updates, subagent sessions, `$/cancel_request`,
image, audio and resource prompt content (a prompt is text parts only), structured
output, and any transport but stdio.
