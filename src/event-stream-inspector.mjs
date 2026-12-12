// Zero-dependency state store and wire-frame helpers for the Event Stream Inspector.
// Plain JavaScript with no Node built-ins or external imports so it runs identically
// in browsers and Node 22 tests.

const DEFAULT_MAX_FRAMES = 200;
const DEFAULT_PREVIEW_CHARS = 140;

function parseSeqFromCursor(id) {
  if (typeof id !== 'string') return null;
  const match = /^(?:[A-Za-z0-9]{1,32}:)?(\d{1,15})$/.exec(id);
  return match ? Number(match[1]) : null;
}

function safeJson(value, space = 0) {
  try {
    const out = JSON.stringify(value, null, space);
    return out === undefined ? 'undefined' : out;
  } catch {
    return String(value);
  }
}

/**
 * Formats a wire frame's payload as pretty-printed JSON for the expanded drawer view.
 */
export function formatFramePayload(payload, maxChars = 16000) {
  const text = typeof payload === 'string' ? payload : safeJson(payload, 2);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more chars)`;
}

/**
 * Formats a compact single-line JSON preview for a frame row.
 */
export function formatFramePreview(payload, maxChars = DEFAULT_PREVIEW_CHARS) {
  const compact = typeof payload === 'string' ? payload : safeJson(payload, 0);
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Formats an ISO timestamp as HH:MM:SS.mmm (UTC) for compact display.
 */
export function formatFrameTime(iso) {
  if (typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

/**
 * Normalizes a raw SSE frame (from `followConversation({ onFrame })`, an EventSource listener,
 * or a plain conversation event) into a uniform WireFrame record.
 */
export function normalizeWireFrame(input, uid) {
  const now = new Date().toISOString();
  if (!input || typeof input !== 'object') {
    const preview = formatFramePreview(input);
    return {
      uid: String(uid),
      event: 'message',
      type: 'unknown',
      id: null,
      seq: null,
      at: now,
      receivedAt: now,
      payload: input,
      preview,
      bytes: preview.length,
    };
  }

  // Already normalized?
  if (typeof input.uid === 'string' && typeof input.preview === 'string' && 'payload' in input) {
    return input;
  }

  const hasWireEnvelope = 'data' in input && ('event' in input || 'id' in input || 'raw' in input);
  const payload = hasWireEnvelope ? input.data : input;
  const event = typeof input.event === 'string' && input.event ? input.event : (payload?.conversation && Array.isArray(payload.conversation.turns) ? 'snapshot' : 'message');
  const id = typeof input.id === 'string' ? input.id : (typeof payload?.cursor === 'string' ? payload.cursor : null);
  const type = event === 'snapshot'
    ? (payload?.reason ? `snapshot:${payload.reason}` : 'snapshot')
    : (typeof payload?.type === 'string' && payload.type ? payload.type : event);
  const seq = Number.isInteger(payload?.seq) ? payload.seq : parseSeqFromCursor(id);
  const receivedAt = typeof input.receivedAt === 'string' ? input.receivedAt : now;
  const at = typeof payload?.at === 'string' ? payload.at : receivedAt;
  const raw = typeof input.raw === 'string' ? input.raw : safeJson(payload, 0);

  return {
    uid: String(uid),
    event,
    type,
    id,
    seq,
    at,
    receivedAt,
    payload,
    preview: formatFramePreview(raw),
    bytes: raw.length,
  };
}

/**
 * Filters captured frames by event type and case-insensitive substring query.
 */
export function filterWireFrames(frames, { query = '', type = 'all' } = {}) {
  const list = Array.isArray(frames) ? frames : [];
  const wantedType = typeof type === 'string' && type && type !== 'all' ? type : null;
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!wantedType && !needle) return list;

  return list.filter(frame => {
    if (wantedType) {
      const matchesExact = frame.type === wantedType || frame.event === wantedType;
      const matchesPrefix = wantedType === 'snapshot' && (frame.event === 'snapshot' || frame.type.startsWith('snapshot'));
      if (!matchesExact && !matchesPrefix) return false;
    }
    if (!needle) return true;
    return (
      frame.type.toLowerCase().includes(needle) ||
      frame.event.toLowerCase().includes(needle) ||
      (frame.id ? frame.id.toLowerCase().includes(needle) : false) ||
      (frame.seq !== null && String(frame.seq).includes(needle)) ||
      frame.preview.toLowerCase().includes(needle)
    );
  });
}

/**
 * Creates a framework-agnostic reactive state container for the Event Stream Inspector.
 * Compatible with React 19 `useSyncExternalStore(store.subscribe, store.getSnapshot)`.
 *
 * @param {object} [options]
 * @param {boolean} [options.defaultOpen=false]
 * @param {number} [options.maxFrames=200]
 * @param {Array<object>} [options.initialFrames]
 */
export function createInspectorState({ defaultOpen = false, maxFrames = DEFAULT_MAX_FRAMES, initialFrames = [] } = {}) {
  const limit = Number.isInteger(maxFrames) && maxFrames > 0 ? maxFrames : DEFAULT_MAX_FRAMES;
  const listeners = new Set();
  let counter = 0;
  let open = Boolean(defaultOpen);
  let filter = '';
  let typeFilter = 'all';
  let paused = false;
  let selectedId = null;
  let totalCaptured = 0;
  let frames = [];

  for (const frame of initialFrames) {
    frames.push(normalizeWireFrame(frame, `f-${++counter}`));
    totalCaptured++;
  }
  if (frames.length > limit) frames = frames.slice(frames.length - limit);

  let snapshot = buildSnapshot();

  function buildSnapshot() {
    const typeSet = new Set();
    for (const f of frames) typeSet.add(f.type);
    const filteredFrames = filterWireFrames(frames, { query: filter, type: typeFilter });
    return Object.freeze({
      open,
      filter,
      typeFilter,
      paused,
      selectedId,
      frames,
      filteredFrames,
      types: [...typeSet].sort(),
      totalCaptured,
    });
  }

  function emit() {
    snapshot = buildSnapshot();
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* a listener must not break capture */ }
    }
  }

  return {
    capture(rawFrame) {
      if (paused) return null;
      const frame = normalizeWireFrame(rawFrame, `f-${++counter}`);
      totalCaptured++;
      frames = frames.length >= limit ? [...frames.slice(frames.length - limit + 1), frame] : [...frames, frame];
      emit();
      return frame;
    },
    toggle(next) {
      const target = typeof next === 'boolean' ? next : !open;
      if (target === open) return open;
      open = target;
      emit();
      return open;
    },
    setOpen(next) {
      return this.toggle(Boolean(next));
    },
    setFilter(next) {
      const value = typeof next === 'string' ? next : '';
      if (value === filter) return;
      filter = value;
      emit();
    },
    setTypeFilter(next) {
      const value = typeof next === 'string' && next ? next : 'all';
      if (value === typeFilter) return;
      typeFilter = value;
      emit();
    },
    setPaused(next) {
      const value = Boolean(next);
      if (value === paused) return;
      paused = value;
      emit();
    },
    select(uid) {
      const next = uid === null || uid === undefined ? null : String(uid);
      if (next === selectedId) return;
      selectedId = next;
      emit();
    },
    clear() {
      if (frames.length === 0 && selectedId === null) return;
      frames = [];
      selectedId = null;
      emit();
    },
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('subscribe() expects a function.');
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
