# SSE Wire Protocol

Leyline streams live conversation updates over standard [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) (SSE) via `./server/stream` (`streamConversation`) and consumes them in browsers or Node 22 via `./stream-client` (`followConversation`). Both sides share the exact same event reducer (`applyEvent` in `./server/events`).

---

## HTTP Handshake & Headers

### Request

```http
GET /stream/page-42 HTTP/1.1
Accept: text/event-stream
Last-Event-ID: 8f3a1c2d:42
```

- `Last-Event-ID` is optional. When omitted, the server starts with a full `snapshot` (`reason: "start"`). When present (or overridden by `options.after` on `streamConversation`), the server resumes from that cursor.
- Auth and access control stay in the host: validate the request before calling `streamConversation(store, key, req, res)`.

### Response

Before sending SSE headers, `streamConversation` opens the conversation (`store.open(key)`). If the conversation cannot be opened, the server responds with a standard JSON HTTP error (`Content-Type: application/json`, `Cache-Control: no-store`, status `error.status` or `500`) instead of a broken stream.

On success:

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-store
X-Accel-Buffering: no
Connection: keep-alive
```

---

## Wire Frame Types

Every frame is delimited by a blank line (`\n\n`). Four frame kinds travel over the wire:

### 1. Retry Directive (sent once on connect)

```text
retry: 1000

```

Suggests the client's base reconnection delay in milliseconds (`options.retry`, default `1000`).

### 2. Snapshot Frame (`event: snapshot`)

Replaces the client's entire local copy of the conversation:

```text
event: snapshot
id: 8f3a1c2d:42
data: {"cursor":"8f3a1c2d:42","reason":"start","conversation":{"key":"page-42","turns":[...]}}

```

| Field | Type | Meaning |
| --- | --- | --- |
| `cursor` | `string` | Stream position corresponding to this snapshot (`<epoch>:<seq>`). Matches SSE `id`. |
| `reason` | `'start' \| 'gap' \| 'lag'` | Why the snapshot was sent: initial connect (`start`), requested cursor no longer held (`gap`), or slow client dropped and caught back up (`lag`). |
| `conversation` | `object` | Full `{ key, turns, ... }` state (optionally shaped by `options.shape`). |

### 3. Event Frame (default `message` event)

Applies one incremental mutation to the client's conversation via `applyEvent(conversation, event)`:

```text
id: 8f3a1c2d:43
data: {"seq":43,"at":"2026-12-01T10:15:02.104Z","type":"turn.text","turnId":"t-9","append":{"preview":"Two edits applied."}}

```

Every event JSON object has the envelope:

```json
{
  "seq": 43,
  "at": "2026-12-01T10:15:02.104Z",
  "type": "<event-type>",
  "...": "type-specific fields"
}
```

### 4. Heartbeat Comment

```text
: ping

```

Sent after `options.heartbeat` milliseconds of silence (default `15000`; `0` disables) so proxies and clients know the connection is still alive.

---

## Event Types & Shared Patch Body

`server/events.mjs` defines all 12 event types (`EVENT_TYPES`):

| `type` | Payload fields | Effect in `applyEvent` |
| --- | --- | --- |
| `turn.created` | `{ turn }` | Appends `turn` to `conversation.turns`. |
| `turn.removed` | `{ turnId }` | Removes the turn matching `turnId`. |
| `turn.status` | `{ turnId, set }` | Updates `status`, `startedAt`, `lane` (e.g. `queued` → `running`). |
| `turn.activity` | `{ turnId, activities }` | Upserts or appends deltas to `turn.activities`. |
| `turn.text` | `{ turnId, append \| set }` | Appends to or replaces `turn.preview` while streaming. |
| `turn.ask` | `{ turnId, set }` | Updates `turn.asks` when a question is asked, answered, or expired. |
| `turn.steer` | `{ turnId, set }` | Updates `turn.steers` when steering input is injected into a running turn. |
| `turn.proposals` | `{ turnId, set }` | Records a proposal or updates a proposal's fate (`turn.proposals`). |
| `turn.finished` | `{ turnId, set, unset? }` | Marks `status` (`succeeded` \| `failed` \| `stopped`), sets final `message`, unsets `preview`. |
| `turn.patch` | `{ turnId, set?, unset?, append?, activities? }` | Generic host mutation on a turn. |
| `conversation.patch` | `{ set?, unset? }` | Mutates top-level conversation fields (never `turns` or `key`). |
| `reset` | `{}` | Empties `conversation.turns`. |

Every `turn.*` event (except `turn.created` and `turn.removed`) uses the same patch rule:

- `set`: `{ [field]: value }` — assigns fields on the target (`id`, `__proto__`, `constructor`, `prototype` are blocked).
- `unset`: `[field]` — deletes fields from the target.
- `append`: `{ [field]: text }` — concatenates strings onto existing string fields.
- `activities`: `[{ id, fields?, text?, append? }]` — upserts each activity item by `id`, replacing non-text fields (`fields`), replacing `text` (`text`, or `null` to delete), or appending (`append`).

---

## Cursors, Reconnection & Backpressure

### Cursor Contract (`formatCursor` / `parseCursor`)

- Format: `"<epoch>:<seq>"` (for example, `"8f3a1c2d:42"`).
- `epoch` identifies one in-memory loading of the conversation by one server process.
- `seq` is a monotonically increasing non-negative integer within that epoch (`0` for an empty snapshot before any events).

### Gap Detection (`reason: "gap"`)

A reconnecting client sends `Last-Event-ID: <cursor>`. The server replays every event strictly after that cursor, **unless** any of the following hold — in which case it emits a fresh `event: snapshot` with `reason: "gap"` and resumes live streaming from the snapshot's cursor:

1. `epoch` differs from the store's current epoch (e.g. server restarted; unpersisted sequence numbers cannot be trusted).
2. `seq` is older than the in-memory ring buffer (`keepEvents`, default `2000`, or `keepBytes`, default `4 MB`).
3. `seq` is ahead of the store's current sequence number, or the cursor fails `parseCursor()`.

### Slow-Client Backpressure (`reason: "lag"`)

`streamConversation` never buffers unbounded memory for a stalled reader. When `res.writableLength` exceeds `maxBuffered` (default `1,000,000` bytes; snapshots never count against the limit), the server unsubscribes that client from the store. Once Node emits `'drain'`, the server sends a fresh `event: snapshot` with `reason: "lag"` and resumes live delivery.

### Client Recovery (`followConversation`)

- **Mismatch recovery:** If `applyEvent(state, event)` returns `false` (e.g. an event names an unknown `turnId`), `followConversation` clears its local cursor and state, fires `onGap('mismatch')`, and aborts the connection so the next attempt fetches a clean snapshot.
- **Silence watchdog:** If no bytes (including `: ping` heartbeats) arrive for `silence` ms (default `45000`, 3× default heartbeat), the client aborts and reconnects.
- **Backoff with jitter:** Reconnection waits `min(maxDelay, minDelay * 2^failures) * (0.5 + rand/2)` (defaults: `minDelay = 500ms`, `maxDelay = 15000ms`), resetting `failures = 0` as soon as a connection delivers any byte.

---

## Live Wire Inspection (`EventStreamInspector`)

Pass `onFrame` to `followConversation` to feed live wire frames into the zero-external-dependency toggleable `EventStreamInspector` drawer (`@lyra-forge/leyline/event-stream-inspector` or re-exported from `@lyra-forge/leyline/shell`):

```tsx
import { useEffect, useState } from 'react'
import { followConversation } from '@lyra-forge/leyline/stream-client'
import { EventStreamInspector, useEventStreamInspector } from '@lyra-forge/leyline/event-stream-inspector'

export function LiveStreamView({ streamUrl }: { streamUrl: string }) {
  const inspector = useEventStreamInspector({ maxFrames: 200 })
  const [status, setStatus] = useState<'connecting' | 'open' | 'waiting' | 'closed'>('connecting')
  const [cursor, setCursor] = useState<string | null>(null)

  useEffect(() => {
    const feed = followConversation(streamUrl, {
      onFrame: inspector.capture,
      onStatus: (next) => setStatus(next),
      onChange: () => setCursor(feed.cursor),
    })
    return () => feed.close()
  }, [streamUrl])

  return <EventStreamInspector store={inspector.store} status={status} cursor={cursor} />
}
```
