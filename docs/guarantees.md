# Guarantees and Limits

> Back to [README](../README.md)

What the server modules promise, and what they do not. The tests named are in `test/`.

**Durability.**

- A file that is written whole (a conversation's snapshot, a history index, a threads
  file) goes to a temporary file and is renamed into place, so a reader, or a process
  that starts after a crash, sees the old file or the new one and never part of either.
- A conversation's log is appended to. A process that dies in the middle of an append
  leaves at worst one unfinished last line, which every reader leaves out and the next
  store to open the conversation cuts off; whole lines before it are kept. A snapshot is
  written before the log it replaces is started again, and a reader skips events the
  snapshot already holds, so a crash between the two loses nothing and repeats nothing.
  `npm run soak` kills a process that is using the store over and over, in appends and
  in compactions, leaves half-written lines on logs, and checks that every conversation
  reads back whole with everything the store had reported written.
- If the process dies, what is lost is what had not been written yet: activity from the
  last `saveDelay` (600 ms by default) and, for turns that were running or waiting, the
  work itself; those turns are marked failed on the next open. A turn's final status is
  written before `onCall` is called, and `send()` resolves only once the request is on disk.
- If the machine loses power, a file renamed a moment earlier can come back empty or
  old, and lines appended a moment earlier can be missing, because nothing is flushed by
  default. `fsync: true` (conversation store, history, threads) flushes a whole file
  before the rename and the folder after it, and a log after each append. It is slower,
  and off unless asked for. The work log and trail append one line per write and never flush.
- A file that will not parse is moved aside and reported, never overwritten or deleted
  (conversation snapshots and logs, history indexes, thread files). Routine and profile files that will not
  parse are left where they are and left out of the list.
- **An older version reading a newer folder** sees each conversation as of its last
  snapshot: 0.6.0 and earlier do not read the log. After a clean `close()` the snapshots
  hold everything, so going back a version then loses nothing; after a crash it would
  lose what is only in the logs.
- **One process per folder.** Nothing is locked. Two processes writing the same
  conversation folder interleave their logs and overwrite each other's snapshots. History is
  the exception only in that it notices what another process wrote.

**Ordering.**

- Requests to one conversation start in the order they were sent. With `maxLanes: 1`
  they also finish in that order; with more lanes they run side by side and finish when
  they finish.
- The main lane holds one turn at a time. A conversation is busy from the moment a
  request is accepted until its turn has its final status.
- A conversation's events are numbered from 1 with no gaps, in the order the changes
  were recorded, and a subscriber receives them in that order, each once. A position is
  good only within the epoch it came from (one loading of the conversation by one
  process): after a restart, or when the position is older than the store keeps, the
  subscriber is told there is a gap and takes a snapshot, never a silent hole. A copy
  made from a snapshot and the events after it equals the store's state at that
  position; `test/stream.test.mjs` checks this under random disconnects, slow readers
  and server restarts, and the soak checks it across resumed subscriptions.
- What subscribers are told can run ahead of the disk by up to `saveDelay` for activity
  and reply text. Status changes, asks, steers and results are written as they happen.
- Activity events are folded in the order the provider delivers them. An activity feed
  gives each reader events in the order they happened, each once, as long as the reader
  asks before `keep` newer ones have arrived.

**Memory.** Bounded by default: activities per turn (200) and their text (20,000
characters each), turns per conversation (200), events per document in an activity feed
(1,000), messages per thread (500), one line from an agent process (64 MB), a one-shot
agent's output (4 MB), a model's reply over HTTP (16 million characters), remembered
HTTP conversations (1,000 keys of 40 messages), a command request's body (2 MB), a work
log or trail (two files of 8 MB), the recent events a store keeps per conversation for
subscribers (2,000 events or 4 MB), what waits unsent for one stream client (1 MB, or
one snapshot if that is larger), a turn's `preview` (200,000 characters), one line sent
to the MCP server (8 MB). Not bounded unless the host does something: the
conversations a store has open (`unload`, `evictAfter`), the documents and readers an
activity feed knows (`drop`, `forget`), a turn's `message` and the host's own fields, the
`archive/` folders that resets and removed routines fill, and files moved aside as corrupt.

**Timeouts and stopping.**

| | Overall | Quiet period | Stop |
| --- | --- | --- | --- |
| codex-app-server | `timeout`, 15 minutes | `idleTimeout`, off; paused while an ask waits | interrupt, then `stopGrace` (10 s) and the run ends regardless; open asks are answered `cancel` |
| cli-oneshot | `timeout`, 5 minutes | none | SIGTERM, then SIGKILL after 2 s |
| http-chat | `timeout`, 5 minutes | `idleTimeout`, off | the request is aborted at once |
| acp | `timeout`, 15 minutes | `idleTimeout`, off; paused while a hook or an ask is answered | `session/cancel`, then `cancelGrace` (10 s) |
| conversation store | none of its own | none; an ask waits `askTimeout` (5 minutes), then is declined | the signal is aborted and open asks are cancelled; `stopGrace` (off) frees the lane if `run` never returns |

When the host process exits normally its agent children are sent SIGTERM. A host that is
itself killed runs no code: its children then see only their stdin close.

**Untrusted input.** Agent and model output is parsed as data and checked before use:
JSON-RPC lines, stream events, structured answers (`validate`), proposal edits. A text
edit's search takes time proportional to the document plus the text sought, whatever
either contains. Keys and names a host or a model supplies never become paths: they are
used as file names only when plainly safe, and hashed otherwise.

**Asks and steering.** An ask is answered exactly once: by the store's policy, by
`answer()`, by its time limit, or by the end of the turn, whichever comes first; later
answers are refused. The default policy declines. A steer is addressed to the turn that
was running when it was sent; one that arrives as the turn ends is refused by the agent
and reported as `ended`, and a steer is recorded on the turn only after the agent took
it. Neither is promised to survive a restart: a turn that was running is failed on the
next open and its open asks cancelled.

**Errors.** Each module raises its own error type with a stable `code` and a message fit
to show: `ProviderError`, `RpcError`, `ConversationError`, `ProposalError`,
`RoutineError`, `ThreadError`, `ProfileError`. Callbacks a host supplies (`onEvent`,
`onText`, `onAsk`, `onError`, `onCall`, `onApproval`, `onStderr`, subscribe listeners,
the stream client's `onChange` and the rest) may throw without breaking anything. No
module calls `process.exit`.

**Not promised.** That a turn interrupted by a restart continues: the agent's memory of
earlier turns can be resumed, the interrupted turn itself cannot. That the agent's own
record of a thread or session still exists when it is asked for (`provenance.memory`
then says `'lost'`). That a browser sees every intermediate state: bursts are gathered
into fewer events, and a client that lags or reconnects late gets a snapshot. Exactly-once delivery to an agent (a request interrupted by a crash is
marked failed and can be sent again; with a `requestId` it is not run twice by a retry of
the same send). That a child's own children are stopped, unless `processGroup` is set.
Protection from other programs run by the same user. Anything at all about two hosts
sharing one state folder.
