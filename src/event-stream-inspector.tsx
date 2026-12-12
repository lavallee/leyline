import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
	createInspectorState,
	filterWireFrames,
	formatFramePayload,
	formatFrameTime,
	normalizeWireFrame,
} from './event-stream-inspector.mjs'

// Lightweight, zero-external-dependency toggleable Event Stream Inspector drawer.
// Displays live SSE wire frames (event type, sequence/cursor, timestamp, payload JSON preview)
// with filter, type-select, pause/resume, and clear controls so developers can inspect
// the exact wire protocol in real time.

export type WireFrame = {
	uid: string
	event: string
	type: string
	id: string | null
	seq: number | null
	at: string
	receivedAt: string
	payload: unknown
	preview: string
	bytes: number
}

export type InspectorSnapshot = {
	open: boolean
	filter: string
	typeFilter: string
	paused: boolean
	selectedId: string | null
	frames: WireFrame[]
	filteredFrames: WireFrame[]
	types: string[]
	totalCaptured: number
}

export type InspectorStore = ReturnType<typeof createInspectorState>

export type EventStreamInspectorProps = {
	/** Reactive store created by `createInspectorState()` or `useEventStreamInspector()`. */
	store?: InspectorStore
	/** Static or externally managed frames (used when `store` is omitted). */
	frames?: Array<WireFrame | Record<string, unknown>>
	/** Controlled open state. */
	open?: boolean
	/** Initial open state when uncontrolled. Default `false`. */
	defaultOpen?: boolean
	/** Called when the drawer opens or closes. */
	onOpenChange?: (open: boolean) => void
	/** Called when the user clicks Clear (when using `frames` prop without `store`). */
	onClear?: () => void
	/** Optional live connection status from `followConversation({ onStatus })`. */
	status?: 'connecting' | 'open' | 'waiting' | 'closed' | null
	/** Optional current SSE cursor (`Last-Event-ID`). */
	cursor?: string | null
	/** Drawer title. Default `'Event Stream'`. */
	title?: string
	/** Positioning mode matching SidePanel (`'stage'` absolute or `'page'` fixed). */
	placement?: 'stage' | 'page'
	/** Render the built-in toggle button when closed. Default `true`. */
	showToggle?: boolean
	className?: string
}

const STATUS_DOT: Record<string, string> = {
	open: 'bg-emerald-500',
	connecting: 'bg-amber-500',
	waiting: 'bg-amber-500',
	closed: 'bg-muted-foreground',
}

function joinClasses(...parts: Array<string | false | null | undefined>) {
	return parts.filter(Boolean).join(' ')
}

/**
 * React hook wrapping `createInspectorState` with `useSyncExternalStore`.
 * Pass `capture` directly to `followConversation(url, { onFrame: inspector.capture })`.
 */
export function useEventStreamInspector(options?: { defaultOpen?: boolean; maxFrames?: number }) {
	const storeRef = useRef<InspectorStore | null>(null)
	if (!storeRef.current) storeRef.current = createInspectorState(options)
	const store = storeRef.current
	const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot) as InspectorSnapshot
	return {
		store,
		state,
		capture: store.capture,
		toggle: store.toggle,
		setOpen: store.setOpen,
		setFilter: store.setFilter,
		setTypeFilter: store.setTypeFilter,
		setPaused: store.setPaused,
		select: store.select,
		clear: store.clear,
	}
}

export function EventStreamInspector({
	store,
	frames: externalFrames,
	open: controlledOpen,
	defaultOpen = false,
	onOpenChange,
	onClear,
	status = null,
	cursor = null,
	title = 'Event Stream',
	placement = 'page',
	showToggle = true,
	className,
}: EventStreamInspectorProps) {
	const fallbackStoreRef = useRef<InspectorStore | null>(null)
	if (!fallbackStoreRef.current) fallbackStoreRef.current = createInspectorState({ defaultOpen })
	const activeStore = store ?? fallbackStoreRef.current
	const storeState = useSyncExternalStore(
		activeStore.subscribe,
		activeStore.getSnapshot,
		activeStore.getSnapshot,
	) as InspectorSnapshot

	const [localFilter, setLocalFilter] = useState('')
	const [localType, setLocalType] = useState('all')
	const [localSelected, setLocalSelected] = useState<string | null>(null)

	const usingExternalFrames = !store && Array.isArray(externalFrames)
	const normalizedExternal = useMemo<WireFrame[]>(() => {
		if (!usingExternalFrames || !externalFrames) return []
		return externalFrames.map((item, i) => normalizeWireFrame(item, `ext-${i + 1}`) as WireFrame)
	}, [usingExternalFrames, externalFrames])

	const frames = usingExternalFrames ? normalizedExternal : storeState.frames
	const filter = usingExternalFrames ? localFilter : storeState.filter
	const typeFilter = usingExternalFrames ? localType : storeState.typeFilter
	const selectedId = usingExternalFrames ? localSelected : storeState.selectedId

	const filteredFrames = useMemo<WireFrame[]>(() => {
		if (!usingExternalFrames) return storeState.filteredFrames
		return filterWireFrames(frames, { query: filter, type: typeFilter }) as WireFrame[]
	}, [usingExternalFrames, storeState.filteredFrames, frames, filter, typeFilter])

	const types = useMemo<string[]>(() => {
		if (!usingExternalFrames) return storeState.types
		return [...new Set(frames.map((f) => f.type))].sort()
	}, [usingExternalFrames, storeState.types, frames])

	const isOpen = controlledOpen !== undefined ? controlledOpen : storeState.open
	const setOpen = (next: boolean) => {
		if (controlledOpen === undefined) activeStore.setOpen(next)
		onOpenChange?.(next)
	}

	const setFilter = (next: string) => {
		if (usingExternalFrames) setLocalFilter(next)
		else activeStore.setFilter(next)
	}
	const setTypeFilter = (next: string) => {
		if (usingExternalFrames) setLocalType(next)
		else activeStore.setTypeFilter(next)
	}
	const selectFrame = (uid: string | null) => {
		if (usingExternalFrames) setLocalSelected(uid)
		else activeStore.select(uid)
	}
	const handleClear = () => {
		if (usingExternalFrames) {
			setLocalSelected(null)
			onClear?.()
		} else {
			activeStore.clear()
			onClear?.()
		}
	}

	useEffect(() => {
		if (!isOpen) return
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault()
				setOpen(false)
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [isOpen])

	const dotClass = status ? STATUS_DOT[status] ?? 'bg-muted-foreground' : null

	if (!isOpen) {
		if (!showToggle) return null
		return (
			<button
				type="button"
				data-slot="event-stream-inspector-toggle"
				aria-expanded={false}
				aria-label={`Open ${title}`}
				onClick={() => setOpen(true)}
				className={joinClasses(
					'z-[460] inline-flex items-center gap-2 rounded-full border bg-background px-3 py-1.5 font-mono text-xs text-foreground shadow-md transition-colors hover:bg-muted',
					placement === 'stage' ? 'absolute right-2 bottom-2' : 'fixed right-3 bottom-3',
					className,
				)}
			>
				{dotClass && <span className={joinClasses('inline-block size-2 rounded-full', dotClass)} aria-hidden="true" />}
				<span>{title}</span>
				<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{frames.length}</span>
			</button>
		)
	}

	return (
		<aside
			data-slot="event-stream-inspector"
			aria-label={title}
			className={joinClasses(
				'z-[460] flex w-[26rem] max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-xl border bg-background text-xs text-foreground shadow-lg max-md:inset-x-2 max-md:top-auto max-md:h-[60%] max-md:w-auto',
				placement === 'stage' ? 'absolute inset-y-2 right-2' : 'fixed top-[3.25rem] right-2 bottom-2',
				className,
			)}
		>
			<header className="flex items-center gap-2 border-b px-3 py-2">
				{dotClass && <span className={joinClasses('inline-block size-2 shrink-0 rounded-full', dotClass)} title={status ?? undefined} />}
				<h2 className="min-w-0 truncate font-medium">{title}</h2>
				<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
					{filteredFrames.length}/{frames.length}
				</span>
				<span className="flex-1" />
				{!usingExternalFrames && (
					<button
						type="button"
						data-action="pause"
						aria-pressed={storeState.paused}
						onClick={() => activeStore.setPaused(!storeState.paused)}
						className="rounded border px-2 py-0.5 text-[11px] hover:bg-muted"
					>
						{storeState.paused ? 'Resume' : 'Pause'}
					</button>
				)}
				<button
					type="button"
					data-action="clear"
					onClick={handleClear}
					disabled={frames.length === 0}
					className="rounded border px-2 py-0.5 text-[11px] hover:bg-muted disabled:opacity-40"
				>
					Clear
				</button>
				<button
					type="button"
					data-action="close"
					aria-label={`Close ${title}`}
					title="Close (Esc)"
					onClick={() => setOpen(false)}
					className="rounded px-1.5 py-0.5 text-sm leading-none text-muted-foreground hover:bg-muted hover:text-foreground"
				>
					×
				</button>
			</header>

			{cursor && (
				<div className="flex items-center justify-between border-b bg-muted/40 px-3 py-1 font-mono text-[10px] text-muted-foreground">
					<span className="truncate">cursor: {cursor}</span>
					{status && <span>{status}</span>}
				</div>
			)}

			<div className="flex items-center gap-1.5 border-b px-2 py-1.5">
				<input
					type="search"
					value={filter}
					onChange={(e) => setFilter(e.target.value)}
					placeholder="Filter type, seq, or JSON…"
					aria-label="Filter frames"
					className="min-w-0 flex-1 rounded border bg-background px-2 py-1 font-mono text-[11px] outline-none focus:border-foreground/40"
				/>
				<select
					value={typeFilter}
					onChange={(e) => setTypeFilter(e.target.value)}
					aria-label="Filter by event type"
					className="max-w-[9rem] rounded border bg-background px-1.5 py-1 font-mono text-[11px] outline-none"
				>
					<option value="all">All types</option>
					{types.map((t) => (
						<option key={t} value={t}>
							{t}
						</option>
					))}
				</select>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto divide-y font-mono">
				{filteredFrames.length === 0 ? (
					<div className="p-4 text-center text-muted-foreground">
						{frames.length === 0 ? 'Waiting for SSE frames…' : 'No frames match the current filter.'}
					</div>
				) : (
					filteredFrames.map((frame) => {
						const expanded = selectedId === frame.uid
						return (
							<div key={frame.uid} data-frame-type={frame.type} className="px-2.5 py-1.5">
								<button
									type="button"
									aria-expanded={expanded}
									onClick={() => selectFrame(expanded ? null : frame.uid)}
									className="flex w-full items-baseline gap-2 text-left hover:opacity-80"
								>
									<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold">
										{frame.type}
									</span>
									<span className="shrink-0 text-[10px] text-muted-foreground">
										{frame.seq !== null ? `#${frame.seq}` : frame.id ?? '—'}
									</span>
									<span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
										{formatFrameTime(frame.at)}
									</span>
								</button>
								<div className="mt-1 truncate text-[11px] text-muted-foreground">{frame.preview}</div>
								{expanded && (
									<pre className="mt-1.5 max-h-60 overflow-auto rounded border bg-muted/40 p-2 text-[10px] leading-relaxed whitespace-pre-wrap break-all">
										{formatFramePayload(frame.payload)}
									</pre>
								)}
							</div>
						)
					})
				)}
			</div>
		</aside>
	)
}
