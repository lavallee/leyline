# Conversations, Streaming, Commands & MCP

> Back to [README](../README.md)

## Conversations

The turn store that Copycat and Skein each wrote. Conversations are keyed by a host
string. The host supplies `run`; the store does the rest.

```js
import { createConversationStore } from '@lyra-forge/leyline/server/conversations';

const store = createConversationStore({
  dir: '/var/lib/myhost/chats',
  maxLanes: 4,
  async run(turn, lane, signal, tools) {
    // lane.id is `${key}:main` for the main lane, or `${key}:<8 characters>` for a side lane.
    const result = await agent.run({
      key: lane.id, input: tools.payload.prompt, signal,
      onEvent: tools.activity,                      // folded into turn.activities and saved
    });
    return { message: result.message, provenance: result.provenance, usage: result.usage };
  },
  onLaneClosed: lane => { if (!lane.main) agent.reset(lane.id); },
  describeFailure: error => error.code === 'timeout' ? 'It ran out of time.' : 'The agent could not finish.',
});

const turn = await store.send('page-42', { user: 'Tighten this', mode: 'fast', payload: { prompt } });
await store.stop('page-42', turn.id);
await store.reset('page-42');             // archives the old turns first
```

- A turn is `{ id, user, status, createdAt, startedAt, finishedAt, message, activities,
  lane, …your fields }`. Status goes `queued` → `running` → `succeeded`, `failed` or
  `stopped`.
- Whatever `run` returns is merged into the turn. `payload` is handed to `run` and never
  written to disk: put the prompt there, not on the turn.
- **Lanes.** The first request to start takes the main lane, whose id never changes, so
  an agent keyed by it keeps its memory. A request that starts while the main lane is
  busy gets a side lane with a fresh id: a fresh agent. `maxLanes` caps how many run at
  once per conversation; the rest wait in order. `maxLanes: 1` is a strict queue.
- **Storage.** Two files per conversation, mode 0600, in a 0700 folder: a snapshot,
  `<name>.json` (`{ key, turns, …, eventSeq }`), and an event log, `<name>.events.jsonl`
  (a header line, then one JSON line per event since the snapshot). An update appends
  lines to the log; it does not rewrite the conversation. Now and then (`compactEvery`
  events, 1,000 by default, or `compactBytes`), and on `close()`, the log is folded into
  a new snapshot, written to a temporary file and renamed into place. A reader takes the
  snapshot and replays the events numbered after it: `readConversation(dir, key)` does
  that for a tool that looks at the folder without a store. A `<name>.json` written by
  an earlier version is read as it is and gets a log when it next changes. A key that is
  not plainly safe as a file name is stored under a hash of it. Each conversation has
  its own write queue, and writes that pile up behind one in progress are merged into
  one. `fsync: true` flushes each write (see Guarantees and limits).
- **Changing a turn yourself.** The store finds out what changed by comparing each turn
  with what it last recorded, so a host may alter a turn directly. Inside a run, call
  `tools.save()` afterwards. Outside one, the supported way is
  `await store.update(key, turnId, turn => { turn.proposals[1].fate = 'undone'; })`,
  which compares that one turn and resolves when the change is on disk. `store.save(key)`
  still works for a host that changed turns in place: it compares every turn of the
  conversation, so it costs more (about 2 ms against 0.2 ms for 200 turns, in
  `bench/RESULTS.md`). A change nobody announced is not lost, but it is only recorded at
  the next compaction or `close()`.
- **Events.** Every change is an event with a sequence number: `turn.created`,
  `turn.status`, `turn.activity`, `turn.text`, `turn.ask`, `turn.steer`,
  `turn.proposals`, `turn.finished`, `turn.patch`, `conversation.patch`, `reset`. They
  all carry the same few fields (`set`, `unset`, `append`, `activities`) and one function,
  `applyEvent` from `./server/events`, applies any of them to a copy. Activity and reply
  text that arrive in a burst are gathered into one event every `coalesce` milliseconds
  (50 by default), sooner once `coalesceChars` (4,000) have arrived.
- **The reply as it arrives.** `tools.text(piece, { segment })` keeps `turn.preview` while
  the turn runs; it is removed when the turn finishes and `message` holds the reply. Pass
  it to a provider as `onText`.
- **A file that cannot be used is never written over.** One that does not parse, is not
  a conversation, or holds another key is renamed to `<name>.corrupt-<time>` (or
  `.foreign-<time>`) and reported through `onError` with `code: 'corrupt'` and the new
  path in `file`; the conversation then starts empty. One that cannot be read at all (a
  permission or I/O error) fails `open()` with `code: 'unreadable'`, changes nothing, and
  is tried again on the next call.
- **Recovery.** A turn left `running` or `queued` by a process that died is marked
  `failed` when the conversation is next opened, with a message asking the person to
  send it again; an ask it left waiting is marked `cancelled`. A last log line the dying
  process did not finish is left out and cut off. A log that is damaged in the middle, or
  belongs to another conversation or to a snapshot that is gone, is moved aside
  (`.corrupt-<time>`, `.foreign-<time>`) and reported; what could be replayed before the
  damage is kept.
- **Stop.** A waiting request is removed, including one still being written by `send`. A
  running one has its `signal` aborted and is recorded as `stopped` even if `run`
  ignores the signal; that record waits for `run` to return unless `stopGrace` is set,
  after which the lane is freed and whatever the run does later is dropped.
- **Sending twice.** `send(key, { requestId, … })` returns the turn an earlier send with
  the same `requestId` made, in this process or after a restart, so a browser's retry
  does not run a request a second time.
- `reset` copies the old turns to `archive/` and refuses while anything is running,
  waiting or on its way in. A send that arrives during a reset joins the new conversation.
- `close()` stops everything, writes it, folds each log into its snapshot (so the
  `.json` files alone hold everything while the host is down), and after that the store
  takes no more requests (`send` is refused with `code: 'closed'`) and writes nothing.
- **Memory.** A conversation stays in memory once opened. `unload(key)` drops an idle one
  and `evictAfter` does so by itself after a quiet period. Leave `evictAfter` unset if the
  host keeps conversation objects: after an eviction `open()` returns a new one.
- `store.running(laneId)` returns the turn at work in a lane. A host's command route
  uses it to find which turn an agent's command belongs to.
- All wording can be replaced through `messages`. `stopped`, `removed` and `interrupted`
  may each be a function of the turn, for a host with more than one kind of request.

### Subscribing

```js
const { cursor, conversation } = await store.snapshot('page-42');    // a copy, and the position it corresponds to
const stop = store.subscribe('page-42', { after: cursor }, (event, at) => {
  if (event.type === 'gap') return reload();     // the position is no longer held: take snapshot() again
  if (event.type === 'closed') return;           // the store closed, or dropped the conversation from memory
  applyEvent(conversation, event);               // at.cursor is the position after this event
});
await stop.ready;                                // everything after `cursor` has been delivered; live from here
stop();
```

A position is `"<epoch>:<seq>"`. The epoch names one loading of the conversation by one
process: sequence numbers handed out before a restart may never have reached the disk,
so a cursor from before one is answered with a `gap`, as is one older than the store
keeps in memory (`keepEvents`, 2,000 events, or `keepBytes`, 4 MB, per conversation).
Listeners are called synchronously, in order; one that throws is reported through
`onError` and the others still hear. `{ raw: true }` delivers each event as its JSON text.

### Asks

A provider's question for a person, held on the turn until someone answers it:

```js
const store = createConversationStore({
  dir, onAsk: (ask, turn) => ask.kind === 'command' && isHarmless(ask.detail.command) ? 'accept' : undefined,
  async run(turn, lane, signal, tools) {
    return agent.run({ key: lane.id, input: tools.payload.prompt, approvalPolicy: 'on-request', onAsk: tools.ask, onEvent: tools.activity, signal });
  },
});
// The browser sees turn.asks: [{ id, kind, title, detail, options, status: 'pending', askedAt }] and the person chooses:
await store.answer('page-42', turnId, askId, 'accept');
```

The store's `onAsk` is the policy: it may answer at once by returning an answer, or
return nothing to leave the ask `pending` for `store.answer()`. **Its default answers
`'decline'` at once**, so a host that does nothing about asks never has a turn waiting
on one. A pending ask that nobody answers within `askTimeout` (5 minutes; a provider
may give one ask less) is declined and marked `expired`; one still open when the turn
stops or ends is marked `cancelled`. `answer()` rejects with `code: 'answered'` (409)
for an ask that is no longer waiting. The option chosen is kept on the ask
(`ask.answer`); anything a person typed in reply is passed to the agent and never stored.

### Steering

```js
const store = createConversationStore({ dir, run, steer: (input, turn, lane) => agent.steer(lane.id, input) });
const { steered, reason } = await store.steer('page-42', turnId, 'Use the second draft instead.');
if (!steered && reason === 'ended') await store.send('page-42', { user: 'Use the second draft instead.', payload });
```

A steer the agent took is recorded on the turn (`turn.steers: [{ id, text, at }]`, a
`turn.steer` event). `reason` is `'ended'` when the turn has finished, even a moment ago
(the provider's own check makes that safe: see [Steering](#steering) under
codex-app-server); `'waiting'` when it has not started; `'unsupported'` when nothing
says how to steer the run. A run may say so itself with `tools.steering(fn)` instead of
the store's `steer` option.

### The agent's memory across a restart

Each successful turn on the main lane leaves the id of the agent's thread or session
with the conversation (`conversation.memory.main`, taken from `provenance`), and the
next run is handed it as `tools.resume`:

```js
async run(turn, lane, signal, tools) {
  const result = await agent.run({ key: lane.id, input: tools.payload.prompt, ...tools.resume, signal });
  return { message: result.message, provenance: result.provenance };   // provenance.memory: 'kept' | 'resumed' | 'new' | 'lost'
}
```

`tools.resume` is `{ threadId }` for a Codex thread, `{ sessionId }` for an ACP session,
and `{}` when there is none or the lane is a side lane. `reset()` forgets it, as does
`store.forget(key)`; the provider's own `reset(key)` is the host's to call. A turn that
was running when the process died is still marked failed: what survives is what the
agent remembers of the turns before it.

## Streaming a conversation to a browser

Instead of polling, a browser follows the conversation as Server-Sent Events and picks
it up again after a dropped connection or a reload. Server:

```js
import { streamConversation } from '@lyra-forge/leyline/server/stream';

http.createServer(async (req, res) => {
  if (req.method === 'GET' && url.pathname === '/chat/stream') {
    if (!mayRead(req)) return refuse(res);                     // who may read is the host's to decide, before this
    return void streamConversation(store, keyFor(req), req, res);
  }
});
```

Browser:

```js
import { followConversation } from '@lyra-forge/leyline/stream-client';

const feed = followConversation('/chat/stream?page=42', {
  onChange: (conversation, event) => render(conversation),     // the copy, after every change
  onGap: reason => {},                                         // the copy was replaced: 'gap', 'lag' or 'mismatch'
});
feed.state; feed.cursor; feed.close();
```

What goes over the wire: first a `snapshot` event with the whole conversation, then one
event per change, each with `id: <cursor>`. A client that reconnects sends the last id it
applied in `Last-Event-ID` and receives exactly the events after it; when that position
is no longer held it receives a fresh snapshot instead (`reason: 'gap'`). A comment line
is sent every `heartbeat` (15 seconds) of silence. A client that falls more than
`maxBuffered` bytes behind (1 MB) stops being queued for, and gets a snapshot when it
has caught up (`reason: 'lag'`): memory held for one client is bounded by that and by
the size of one snapshot. When the client goes away the subscription and the timer go
with it. `shape` trims what a snapshot shows a browser; events are sent as recorded, so
keep what a browser must not see off the turn (that is what `payload` is for).

The client is plain JavaScript on `fetch` with a readable body (every current browser,
and Node 22), with no dependency and no React. It applies events with the same reducer
the server uses, reconnects after `minDelay` (500 ms), doubling to `maxDelay` (15 s)
with some spread, and treats `silence` (45 s) without a byte as a dead connection. The
native `EventSource` works against the same endpoint too, since it sends
`Last-Event-ID` itself; it only lacks the backoff and the reducer.

## Commands

For an agent that has a shell: the host starts a loopback endpoint and leaves a private
session file; the agent runs the host's small CLI, which reads that file and calls back.

Host side:

```js
import { createCommandEndpoint, writeSession } from '@lyra-forge/leyline/server/commands';

const commands = createCommandEndpoint({
  port,                                           // the port your http server listens on
  operations: {
    show: async data => ({ files: await draftFor(data.page) }),
    edit: async data => ({ results: await applyEdits(data.page, data.edits) }),
  },
});
await writeSession({ app: 'myhost', name: `agent-${port}`, url: `http://127.0.0.1:${port}`, key: commands.key });

http.createServer(async (req, res) => {
  if (await commands.handle(req, res)) return;    // POST /agent/<operation>
  // … the rest of your server
});
```

Agent side, in the host's own CLI script:

```js
#!/usr/bin/env node
import { call, readStdin } from '@lyra-forge/leyline/server/commands';

const [port, operation] = process.argv.slice(2);
const data = operation === 'edit' ? JSON.parse(await readStdin()) : {};
try { console.log(JSON.stringify(await call({ app: 'myhost', name: `agent-${port}`, operation, data }), null, 2)); }
catch (error) { console.error(error.message); process.exit(1); }
```

A request is accepted only when all of these hold: it comes from a loopback address; its
`Host` header names this server on a loopback name; it carries no `Origin` header; and
its bearer key matches, compared in constant time. Anything else gets the same plain 404
as an unknown path. The session file is `<state dir>/<app>/<name>.json` (the state
directory is `$XDG_STATE_HOME` or `~/.local/state`), mode 0600, replaced by rename.
`call()` refuses to send the key anywhere but a loopback address.

A body over `maxBody` is answered with 413 (from its declared length when there is one,
before any of it is read) and one that stops arriving with 408 after `bodyTimeout`
(30 seconds); both close the connection. The checks run before the body is read, so only
a caller with the key can send one at all. `endpoint.rotate()` replaces the key without a
restart: the old one stops working at once, and the host writes the session file again.

What this protects against: web pages (which cannot avoid sending `Origin` on such a
request and cannot read the file) and other machines. It does not protect against other
programs run by the same user, which can read the session file just as the agent's
command does. `verifyRequest`, `issueKey` and `sameSecret` are exported for hosts that
keep their own route.

### As an MCP server

An agent that speaks the Model Context Protocol can be given the same operations as
tools, without the CLI. MCP servers on stdio are child processes of the agent, so the
host ships a script of a few lines that the agent starts, and the script passes each
call on to the host over loopback with the session key, as the CLI does:

```js
#!/usr/bin/env node
import { serveMcpBridge } from '@lyra-forge/leyline/server/mcp';

const served = serveMcpBridge({
  app: 'myhost', name: `agent-${process.env.MYHOST_PORT}`,
  defaults: { page: process.env.MYHOST_PAGE },               // added to every call's data
  tools: [
    { name: 'show', description: 'The draft as it is now.', inputSchema: { type: 'object', properties: {} } },
    { name: 'edit', description: 'Replace text in the draft.', inputSchema: { type: 'object', required: ['edits'], properties: { edits: { type: 'array' } } } },
  ],
});
served.done.then(() => process.exit(0));
```

Name that script as an MCP server where the agent takes them: for Codex,
`threadConfig: { mcp_servers: { myhost: { command: process.execPath, args: [script], env: { MYHOST_PORT, MYHOST_PAGE } } } }`;
for an ACP agent, `mcpServers` on the provider or the run. A process that holds the
operations itself uses `serveMcp({ tools, call })` instead of the bridge.

What a tool returns is the result (text as it is, anything else as JSON, an object also
as `structuredContent`); what it throws, or what the host refuses, comes back as a
failed call with the message as its text (`isError`), which the agent can read. The
server speaks the handshake of MCP 2025-11-25 and earlier (`initialize`, `ping`,
`tools/list`, `tools/call`) and the 2026-07-28 revision (`server/discover`, the protocol
version named on each request). It was run under a real client once, the Codex CLI's
(`scripts/mcp-real-check.mjs`; that client speaks 2025-06-18); the 2026-07-28 shapes
follow the specification as read and are covered by this package's tests only. There
are no resources, prompts, sampling or HTTP transport, and the checks on the loopback
endpoint are unchanged: the bridge is one more program holding the same key.
