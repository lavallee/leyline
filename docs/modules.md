# Document Collaboration Modules

> Back to [README](../README.md)

## Routines

Chores written once and run again. `./server/routines` is the storage (unchanged);
`./server/routine-set` is what the hosts built around it.

```js
import { createRoutineSet, headerFormat } from '@lyra-forge/leyline/server/routine-set';

const routines = createRoutineSet({
  shipped: [{ name: 'proofread', title: 'Proofread', description: 'Spelling and grammar.', code: 'Proofread the whole page…' }],
  bankedDir: '/var/lib/myhost/routines',
  engines: ['page'],
});

routines.list({ engine: 'page' });            // banked over shipped of the same name, sorted by title
routines.resolve('/proofread');               // the routine; null for ordinary text; throws for an unknown /name
const request = routines.turnFor(message, { engine: 'page' });
//   '/proofread' -> { user: 'Proofread', prompt: 'Proofread the whole page…', routine: 'proofread' }
//   'make it shorter' -> { user: 'make it shorter', prompt: 'make it shorter' }
await store.send(key, { user: request.user, routine: request.routine, payload: { prompt: request.prompt } });

routines.save('figures', { title: 'Check the figures', prompt: 'Compare every number with the data.' });
routines.remove('figures');                   // moved to archive/, not deleted; a shipped routine it replaced comes back
```

- A routine's `code` is whatever the host runs: a prompt for an agent, or a program. This
  module never runs it.
- `kinds` groups routines for a menu (`byKind()`); `when` and `args` are notes that tell
  an agent when to reach for a routine and what it takes.
- Two file formats: `jsonFormat` (the default) and `headerFormat()`, for routines that are
  code with a comment header (`// routine:`, `// description:`, `// engines:`, `// kind:`,
  `// when:`, `// args:`). Pass `shippedDir` to ship routines as files.

## History

The states a document has been in, one whole snapshot at a time.

```js
import { createHistory } from '@lyra-forge/leyline/server/history';

const history = createHistory({ dir: '/var/lib/myhost/history' });

history.save('page-42', { data: text, label: 'Sent to client', named: true });
history.save('canvas-7', { data: scene, parts: { box1: '…', box2: '…' }, source: 'agent' });   // null when nothing changed
history.list('page-42');                                  // newest first: n, t, source, label, added/updated/removed, keys
const { data } = history.restore('page-42', 3, { current: { data: textNow } });   // put `data` back yourself

history.checkpoint('page-42', turn.id, { data: textNow });               // as a request begins
history.undoRequest('page-42', turn.id, { current: { data: textNow } }); // everything since, undone
```

- `data` is opaque: text or any JSON value. `parts`, when the host can give it, is a map
  of part name to comparable text. It is used to skip no-op saves and to say what each
  version changed.
- Restoring never loses anything: the current state is saved first, and the restore is a
  new version.
- Automatic versions thin as they age (all for a day, hourly for a week, then daily) and
  the oldest go first over `maxBytes`. Named versions, restores, recent request
  checkpoints and the newest version are kept.
- `history.undoRequest` puts the whole document back as it was when the request began,
  **including undoing what people did meanwhile**. To take back only the agent's own
  edits, use `proposals.undoRequest` below.
- The library stores and returns data. Applying a restored state to the document is the
  host's.

## Proposals

A change an agent offers, or makes, to a document people are also editing.

```js
import { createProposals } from '@lyra-forge/leyline/server/proposals';

const proposals = createProposals();          // one built-in kind: find-and-replace on named text files
let doc = { 'content.md': text };             // the host owns the document

// Made at once, for the person to review and undo (the agent's `edit` command):
const made = proposals.make(turn, { file: 'content.md', find: 'in March', replace: 'in April', reason: 'New date' }, doc);
if (made.ok) doc = made.doc; else reply(`not made: ${made.problem}`);

// Or held, for the person to apply:
proposals.offer(turn, edit, { doc });
({ doc } = proposals.apply(turn, 'e0', doc));

({ doc } = proposals.undo(turn, 'e0', doc));              // one edit
({ doc } = proposals.undoRequest(turn, doc));             // a whole request, newest edit first
proposals.report(turns, { [`${turn.id}:e1`]: 'stale' });  // what a browser says became of each edit
proposals.feedback(turn);                                 // lines to tell the agent, each told once
```

- Proposals are recorded on the turn (`turn.proposals`), so the conversation store saves
  them and the panel shows them.
- A proposal's `fate` (`applied`, `stale`, `undone`, `dismissed`) is kept apart from what
  the agent believes. `feedback()` tells the agent once about an edit that did not stay,
  so it neither repeats it nor builds on text that is not there.
- `undoRequest` reverses each edit on its own, so what other people changed stays. An
  edit whose text has since been changed is left in place and returned in `refused`.
- `replay(turns, doc)` gives an agent the reader's copy plus its own edits that no reader
  has reported on yet.
- The text kind refuses an edit unless the text to replace occurs exactly once, so an
  edit cannot land in the wrong place.
- Other kinds: pass `kinds: { text: textEdit, shape: { validate, check, apply, invert, label } }`.
  The document is opaque to everything except the kind.
- Nothing here stores or saves the document, or shows a change to a person.

## Activity

What people did while an agent worked, so it can be told. (The `./activity` entry point,
without `server/`, is the UI's activity transcript: a different thing with an older name.)

```js
import { createActivityFeed, describeEvents, formatActivity } from '@lyra-forge/leyline/server/activity';

const feed = createActivityFeed({
  snapshot: doc => currentParts(doc),                     // the host's: the document now, as comparable data
  diff: (before, after) => changesBetween(before, after), // the host's: [{ id, change: 'added'|'updated'|'removed', before, after }]
});

feed.open('page-42');
feed.touched('page-42');                                  // whenever the document changes
feed.claim('page-42', { kind: 'agent', name: 'Scout' }, ['p3']);   // an agent says what it touched
feed.selected('page-42', tabId, 'Ada', ['p2']);
feed.note('page-42', { actor: { kind: 'person', name: 'Ada' }, text: 'commented on p2' });

const { events, upto } = feed.pending('page-42:main', 'page-42', { mine: actor => actor?.name === 'Scout' });
const block = formatActivity(describeEvents(events, { change: (c, who) => `${who} changed ${c.id}` }));
if (block) { tellTheAgent(block); feed.ack('page-42:main', upto, events); }
```

- A change no agent claimed is a person's. A claim is used once and expires.
- Each reader keeps its own place. A new reader starts at the present.
- Changes by `{ kind: 'system' }` (the host tending the document) are never told.
- What a part is, how two states differ and how a change reads are the host's.
- Nothing is kept on disk.
- This package's Codex adapter cannot add to a running turn, so tell the agent with its
  next command's answer or at the start of its next turn.

## Threads

Comment threads attached to part of a document.

```js
import { createThreadStore } from '@lyra-forge/leyline/server/threads';

const threads = createThreadStore({ dir: '/var/lib/myhost/threads', cleanAnchor: checkMyAnchor });

const thread = threads.create('page-42', { anchor: { file: 'content.md', start: 120, end: 141 }, author: { kind: 'person', name: 'Ada' }, text: 'Is 40 right?' });
threads.reply('page-42', thread.id, { author: { kind: 'person', name: 'Ben' }, text: 'It was 45 last week.' });

await threads.handOff('page-42', thread.id, async ({ prompt }) => {
  const result = await agent.run({ key: `page-42#${thread.id}`, input: prompt });
  return { message: result.message };                     // posted as the agent's reply
}, { where: t => `on “${quoteAt(t.anchor)}”`, agent: 'Scout' });

threads.close('page-42', thread.id, { by: { kind: 'person', name: 'Ada' } });
```

- Anchors are opaque. The host checks them, finds them again when the document changes
  (`reanchor`) and says where one sits (`where`).
- `handOff` gives the agent only what it has not been told, and marks that seen. If the
  run fails, the mark is put back.
- An agent's reply does not reopen a thread a person closed. A person's reply does.
- Storage is one private JSON file per document, or the host's own (`storage`).

## Profiles

Named agents a document can be bound to.

```js
import { createProfiles, createBindings, requestFor, providerFor, conversationKey } from '@lyra-forge/leyline/server/profiles';

const profiles = createProfiles({ dir: '/var/lib/myhost/profiles' });
const bindings = createBindings({ file: '/var/lib/myhost/bindings.json' });

profiles.add({ id: 'editor', workdir: '/home/me/agents/editor' });   // starts from the folder's AGENTS.md or README.md
bindings.bind('page-42', 'local/editor');

const profile = bindings.bound(doc) ? await profiles.get(bindings.bound(doc)) : null;
const provider = providerFor(profile, { codex, http }, codex);
await provider.run(requestFor(profile, { key: conversationKey(lane.id, profile), instructions: hostRules, input, sandbox }));
```

- A profile has a folder of its own (`workdir`), instructions, starting context read
  within a character budget, skills, and optionally a `model` and a `provider` name.
- Context and references must be inside the folder and not hidden. A folder that is a
  home directory or a disk root is refused.
- **A profile grants no writing.** `requestFor` adds instructions and a model and never
  touches the sandbox. Where an agent may write stays the host's decision.
- Problems (a missing file, a path outside the folder) are listed in `profile.problems`,
  not skipped silently.
- Sources: local JSON files, any object with `list()` and `get(id)`, or a program
  (`commandSource`) that answers `list` and `get ID` with JSON.

## Work log and trail

```js
import { createWorkLog, routineStats, suggestRoutines, createTrail } from '@lyra-forge/leyline/server/worklog';

const log = createWorkLog({ file: '/var/lib/myhost/work/log.jsonl' });
log.record({ doc: 'canvas-7', agent: 'Scout', label: 'colour blocked boxes', code, changes: { updated: ids } });
log.record({ doc: 'page-42', agent: 'person', routine: 'proofread' });

routineStats(log.read('30d'), routines.list());      // runs, by people or agents, failures, last used
suggestRoutines(log.read('30d'), { routines: routines.list() });   // hand-written work that repeats

const trail = createTrail({ dir: '/var/lib/myhost/trail' });
trail.record('canvas-7', { source: 'Scout', what: 'tidied arrows', changes: { updated: ['a1', 'a2'] } });
trail.read('canvas-7', lastSeen);                    // "while you were away"
```

- A run is kept when it changed something, failed, or was a routine. Prompts and replies
  are never recorded.
- `suggestRoutines` groups runs by the shape of their code (names, strings and numbers
  aside). It is for hosts whose agents write code; for prompt-driven hosts only the
  statistics and the trail apply.

## Telemetry (optional)

Nothing is sent anywhere unless the host configures it.

`onCall(record)` is a hook the conversation store calls once per finished turn:

```
{ key, lane, turnId, status, startedAt, finishedAt, durationMs,
  provenance?: { provider, model, … }, usage?: { inputTokens, outputTokens, … }, error? }
```

`createOtlpReporter` returns such a hook. It posts one span per turn, as OTLP/HTTP JSON,
to the URL you give it. With no URL it returns a function that does nothing.

```js
import { createOtlpReporter } from '@lyra-forge/leyline/server/telemetry';

const store = createConversationStore({
  dir, run,
  onCall: createOtlpReporter({
    url: process.env.MYHOST_OTLP_TRACES_URL,      // unset: no telemetry
    tokenEnv: 'MYHOST_OTLP_TOKEN',                // the NAME of a variable holding a bearer token
    serviceName: 'myhost',
  }),
});
```

Spans use the OpenTelemetry GenAI attribute names (`gen_ai.operation.name`,
`gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, …). An
`http-chat` turn is a `chat` span; an agent program is an `invoke_agent` span. No
request, reply or activity text is sent: only names, times, token counts and status. A
failing endpoint never fails a turn.

## Somm (optional)

[Somm](https://github.com/lavallee/somm) is a Python tool for LLM telemetry and routing.
This package does not import it, depend on it or need it. There are two ways to connect
the two, both configuration only.

**1. Route `http-chat` through a Somm proxy.** `somm serve` exposes
provider-compatible routes. Point the adapter's base URL at it:

```js
const routed = new HttpChatProvider({
  wire: 'anthropic',                        // POST /v1/messages; or 'openai' for /v1/chat/completions
  baseUrl: 'http://127.0.0.1:7878/v1',
  model: 'somm/auto',                       // or 'provider/model', or a bare model name
  apiKeyEnv: 'SOMM_SERVICE_TOKEN',
  auth: 'bearer',                           // Somm wants Authorization: Bearer on both wires
  headers: { 'X-Somm-Workload': 'myhost-chat' },
});
```

**2. Report seat-based agents to Somm.** A proxy cannot see a turn that ran inside the
Codex app-server or a CLI. Send those as spans:

```js
onCall: createOtlpReporter({
  url: 'http://127.0.0.1:7878/api/otlp/v1/traces',
  tokenEnv: 'SOMM_SERVICE_TOKEN',
  filter: record => record.provenance?.provider !== 'http-chat',   // the proxy already recorded those
})
```

Where these details come from, and what is not confirmed:

- The routes `POST /v1/messages`, `POST /v1/chat/completions`, `POST /v1/responses` and
  `/api/otlp/v1/traces`, the port 7878, the model string `somm/auto`, the headers
  `X-Somm-Workload` and `X-Somm-Project`, and the token variable `SOMM_SERVICE_TOKEN`
  are quoted from Somm's README (version 0.29.0).
- That the proxy routes take a bearer token, not `x-api-key`, comes from reading Somm's
  service source, not its README.
- **None of this has been run against a live `somm serve`.** In particular it is not
  confirmed that Somm accepts the spans this package produces, or how it records an
  `invoke_agent` span that carries no cost. `/v1/responses` is not supported by the
  adapter.
