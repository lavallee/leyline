import { useCallback, useEffect, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react'
import { ExternalLinkIcon, LoaderCircleIcon, RefreshCwIcon, SendIcon, XIcon } from 'lucide-react'
import { Button } from './ui/button'
import { Textarea } from './ui/textarea'
import { PanelError, SidePanel } from './side-panel'
import { cn } from 'cn'

// The work a document sent elsewhere (docs/dispatch.md), the same panel in every host: what
// was sent, to where, and what the runner last said, with Send for an item waiting on the
// owner and Cancel for one under way. Opened with a passage (`compose`), it starts with the
// form for sending one. The host supplies the calls; this never fetches a URL itself.

export type WorkItem = {
	id: string
	destination: string
	title: string
	brief: string
	from?: { document?: string; file?: string; quote?: string; evidence?: WorkEvidence }
	by: 'person' | 'agent'
	status: 'held' | 'sending' | 'filed' | 'queued' | 'running' | 'needs-review' | 'done' | 'failed' | 'cancelled'
	receipt?: { at: string; by: string }
	verified?: { ok: boolean; at: string; note?: string }
	link?: string
	summary?: string
	result?: { message?: string; links?: { label: string; url: string }[]; files?: { path: string; change: string }[] }
	error?: string
	createdAt: string
	updatedAt: string
}
export type WorkDestination = { name: string; label: string; approval: 'owner' | 'none'; inbox?: boolean }
export type WorkAttachment = { name?: string; data?: string; file?: string }
/** What a host captured with an item (docs/dispatch.md, "Evidence"): where, what, how it looked. */
export type WorkEvidence = {
	route?: string
	viewport?: { width: number; height: number; ratio?: number }
	scroll?: { x: number; y: number }
	subject?: { selector?: string; role?: string; name?: string; text?: string; tag?: string }
	region?: { x: number; y: number; width: number; height: number }
	screenshot?: string
	attachments?: WorkAttachment[]
}
/** The form, opened about a passage or about something captured on the page. */
export type WorkCompose = { quote?: string; file?: string; hint?: string; evidence?: WorkEvidence; label?: string }

/** One line saying what was captured, for the form and the list. */
export const evidenceLine = (e?: WorkEvidence) => {
	if (!e) return ''
	const what = e.subject ? `${e.subject.role || e.subject.tag || 'element'}${e.subject.name ? ` “${e.subject.name.slice(0, 60)}”` : ''}` : e.region ? `a region ${Math.round(e.region.width)}×${Math.round(e.region.height)}` : e.attachments?.length && !e.screenshot ? '' : 'the viewport'
	const attached = e.attachments?.length ? (e.attachments.length === 1 ? '1 attached image' : `${e.attachments.length} attached images`) : ''
	return [what, e.route, e.viewport && `${e.viewport.width}×${e.viewport.height}`, e.screenshot && 'with a screenshot', attached].filter(Boolean).join(' · ')
}

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/
const MAX_IMAGE = 8_000_000
const MAX_ATTACHMENTS = 4
const readDataUrl = (file: File) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader()
		reader.onerror = () => reject(new Error('That image could not be read.'))
		reader.onload = () => resolve(String(reader.result || ''))
		reader.readAsDataURL(file)
	})

const LABELS: Record<WorkItem['status'], string> = { held: 'Waiting for you', sending: 'Sending', filed: 'Filed', queued: 'Queued', running: 'Running', 'needs-review': 'Needs review', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }
const TONE: Record<WorkItem['status'], string> = {
	held: 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100',
	sending: 'bg-muted text-muted-foreground',
	filed: 'bg-violet-100 text-violet-950 dark:bg-violet-950 dark:text-violet-100',
	queued: 'bg-muted text-muted-foreground',
	running: 'bg-sky-100 text-sky-950 dark:bg-sky-950 dark:text-sky-100',
	'needs-review': 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100',
	done: 'bg-emerald-100 text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100',
	failed: 'bg-destructive/10 text-destructive',
	cancelled: 'bg-muted text-muted-foreground',
}
const OPEN = ['filed', 'queued', 'running', 'needs-review']
const when = (t: string) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** How many items want the owner: waiting to be sent, or needing review. For the strip's count. */
export const workWaiting = (items: WorkItem[]) => items.filter((i) => i.status === 'held' || i.status === 'needs-review').length

export function WorkPanel({ loadWork, createWork, sendWork, cancelWork, refreshWork, verifyWork, onCheck, destinations, compose, onComposed, onClose, pollMs = 8000, placement = 'stage' }: {
	loadWork: () => Promise<{ items: WorkItem[] }>
	createWork: (parts: { destination: string; brief: string; quote?: string; file?: string; evidence?: WorkEvidence }) => Promise<unknown>
	/** The owner's check of a finished item: it looks right, or not yet and what is still wrong. Leave out to hide. */
	verifyWork?: (id: string, ok: boolean, note?: string) => Promise<unknown>
	/** Puts the page back where the item was captured, to compare (the host's Check). Leave out to hide. */
	onCheck?: (item: WorkItem) => void
	sendWork: (id: string) => Promise<unknown>
	cancelWork: (id: string) => Promise<unknown>
	/** Asks the runners for news of open items. */
	refreshWork: () => Promise<unknown>
	destinations: WorkDestination[]
	/** Open with the form, about this passage. */
	compose?: WorkCompose | null
	/** The form was sent or put away. */
	onComposed?: () => void
	onClose: () => void
	pollMs?: number
	placement?: 'stage' | 'page'
}) {
	const [items, setItems] = useState<WorkItem[] | null>(null)
	const [error, setError] = useState('')
	const [busy, setBusy] = useState('')
	const [brief, setBrief] = useState('')
	const [destination, setDestination] = useState(destinations[0]?.name ?? '')
	const [attachments, setAttachments] = useState<WorkAttachment[]>([])
	const [adHoc, setAdHoc] = useState(false)
	const [dragging, setDragging] = useState(false)
	const fail = (e: any) => setError(String(e?.message ?? e))
	const activeCompose = compose ?? (adHoc ? {} : null)

	const load = useCallback(() => loadWork().then((r) => setItems(r.items), fail), [loadWork])
	const refresh = useCallback(() => refreshWork().then(load, fail), [refreshWork, load])
	// While anything is under way the runners are asked for news; otherwise the list is read again.
	const anyOpen = !!items?.some((i) => OPEN.includes(i.status))
	useEffect(() => {
		refresh()
	}, [refresh])
	useEffect(() => {
		if (!pollMs) return
		const t = setInterval(() => (anyOpen ? refresh() : load()), pollMs)
		return () => clearInterval(t)
	}, [anyOpen, refresh, load, pollMs])
	useEffect(() => {
		if (compose) {
			setBrief(compose.hint ?? '')
			setAttachments(compose.evidence?.attachments ? [...compose.evidence.attachments] : [])
			setAdHoc(false)
		} else {
			setAttachments([])
		}
	}, [compose])

	const addFiles = async (list: FileList | File[]) => {
		const files = [...list]
		const images = files.filter((f) => IMAGE_TYPE.test(f.type))
		if (!images.length) {
			if (files.length) setError('Only PNG, JPEG, GIF and WebP images can be attached.')
			return
		}
		setError('')
		const next: WorkAttachment[] = []
		for (const file of images) {
			if (attachments.length + next.length >= MAX_ATTACHMENTS) {
				setError(`At most ${MAX_ATTACHMENTS} images can be attached to one request.`)
				break
			}
			if (file.size > MAX_IMAGE) {
				setError('Each image must be 8 MB or smaller.')
				continue
			}
			try {
				next.push({ name: file.name || 'image', data: await readDataUrl(file) })
			} catch (e) {
				fail(e)
			}
		}
		if (next.length) {
			if (!compose) setAdHoc(true)
			setAttachments((prev) => [...prev, ...next].slice(0, MAX_ATTACHMENTS))
		}
	}
	const onDragOver = (e: DragEvent) => {
		if ([...(e.dataTransfer?.types || [])].includes('Files')) {
			e.preventDefault()
			e.stopPropagation()
			setDragging(true)
		}
	}
	const onDragLeave = (e: DragEvent) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false)
	}
	const onDrop = (e: DragEvent) => {
		setDragging(false)
		if (!e.dataTransfer?.files?.length) return
		e.preventDefault()
		e.stopPropagation()
		addFiles(e.dataTransfer.files)
	}
	const onPaste = (e: ClipboardEvent) => {
		const files = [...(e.clipboardData?.files || [])].filter((f) => IMAGE_TYPE.test(f.type))
		if (!files.length) return
		e.preventDefault()
		e.stopPropagation()
		addFiles(files)
	}

	const act = async (label: string, fn: () => Promise<unknown>) => {
		setBusy(label)
		setError('')
		try {
			await fn()
		} catch (e) {
			fail(e)
		}
		setBusy('')
		load()
	}
	async function submit(e: FormEvent) {
		e.preventDefault()
		if (!brief.trim() || !destination) return
		const evidence = activeCompose?.evidence || attachments.length
			? { ...(activeCompose?.evidence || {}), ...(attachments.length ? { attachments } : { attachments: undefined }) }
			: undefined
		await act('create', () => createWork({ destination, brief: brief.trim(), quote: activeCompose?.quote, file: activeCompose?.file, evidence }))
		setBrief('')
		setAttachments([])
		setAdHoc(false)
		onComposed?.()
	}
	const chosen = destinations.find((d) => d.name === destination)

	return (
		<SidePanel
			icon={SendIcon}
			title="Work"
			label="Work sent from this document"
			closeLabel="Close work"
			onClose={onClose}
			placement={placement}
			controls={
				<Button variant="ghost" size="icon-sm" aria-label="Ask for news" title="Ask the runners for news" disabled={!!busy} onClick={() => act('refresh', refreshWork)}>
					<RefreshCwIcon className={cn(busy === 'refresh' && 'animate-spin')} />
				</Button>
			}
		>
			<div className={cn('flex min-h-0 flex-1 flex-col', dragging && 'ring-2 ring-inset ring-primary/60 bg-primary/5')} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} data-work-drop={dragging ? 'over' : undefined}>
			{activeCompose && (
				<form onSubmit={submit} onPaste={onPaste} className="space-y-2 border-b p-3" aria-label="Send as work">
					{(activeCompose.evidence || attachments.length > 0) && (
						<p className="text-xs text-muted-foreground" data-evidence>
							Captured: {activeCompose.label || evidenceLine({ ...(activeCompose.evidence || {}), ...(attachments.length ? { attachments } : {}) })}
						</p>
					)}
					{activeCompose.quote && <blockquote className="max-h-24 overflow-auto border-l-2 pl-2 text-xs whitespace-pre-wrap text-muted-foreground">{activeCompose.quote}</blockquote>}
					{attachments.length > 0 && (
						<div className="flex flex-wrap gap-1.5" data-work-attachments>
							{attachments.map((att, i) => (
								<div key={i} className="relative h-14 w-14 overflow-hidden rounded border bg-muted">
									{att.data && <img src={att.data} alt={att.name || 'Attached image'} className="h-full w-full object-cover" />}
									<button type="button" aria-label={`Remove ${att.name || 'image'}`} onClick={() => setAttachments((prev) => prev.filter((_, idx) => idx !== i))} className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-background/90 text-foreground shadow">
										<XIcon className="h-3 w-3" />
									</button>
								</div>
							))}
						</div>
					)}
					<Textarea value={brief} onChange={(e) => setBrief(e.target.value)} onKeyDown={(e) => e.stopPropagation()} placeholder="What should happen, and where (drop or paste images to attach)" aria-label="What should happen" className="min-h-20 text-sm" autoFocus />
					{destinations.length > 1 && (
						<select value={destination} onChange={(e) => setDestination(e.target.value)} aria-label="Send to" className="h-8 w-full rounded-md border bg-background px-2 text-sm">
							{destinations.map((d) => (
								<option key={d.name} value={d.name}>
									{d.label}
								</option>
							))}
						</select>
					)}
					<div className="flex items-center gap-2">
						<p className="flex-1 text-xs text-muted-foreground">{chosen ? (chosen.inbox ? (chosen.approval === 'none' ? `Filed in ${chosen.label} for whoever picks it up.` : `Waits here until you file it in ${chosen.label}.`) : chosen.approval === 'none' ? `Goes to ${chosen.label} at once.` : `Waits here until you send it to ${chosen.label}.`) : 'No destination is set up.'}</p>
						<Button type="button" variant="ghost" size="sm" onClick={() => { setAttachments([]); setAdHoc(false); onComposed?.() }}>
							Cancel
						</Button>
						<Button type="submit" size="sm" disabled={!brief.trim() || !chosen || !!busy}>
							{busy === 'create' ? <LoaderCircleIcon className="animate-spin" /> : null} Add
						</Button>
					</div>
				</form>
			)}
			<PanelError onDismiss={() => setError('')}>{error}</PanelError>
			<ol className="min-h-0 flex-1 divide-y overflow-y-auto">
				{items === null && <li className="px-3 py-2 text-xs text-muted-foreground">Loading…</li>}
				{items?.length === 0 && !activeCompose && <li className="px-3 py-2 text-xs text-muted-foreground">Nothing sent from here yet. Select a passage, use a comment, Capture something on the page, or drop an image here to send it as work.</li>}
				{items?.map((item) => (
					<li key={item.id} className="space-y-1.5 px-3 py-2.5" data-work={item.status}>
						<div className="flex items-start gap-2">
							<span className="min-w-0 flex-1 font-medium break-words">{item.title}</span>
							<span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium', TONE[item.status])}>{LABELS[item.status]}</span>
						</div>
						<p className="text-xs text-muted-foreground">
							{destinations.find((d) => d.name === item.destination)?.label ?? item.destination} · {item.by === 'agent' ? 'from the agent' : 'from you'} · {when(item.createdAt)}
						</p>
						{item.from?.evidence && <p className="text-xs text-muted-foreground">Captured: {evidenceLine(item.from.evidence)}</p>}
						{item.from?.quote && <blockquote className="line-clamp-2 border-l-2 pl-2 text-xs text-muted-foreground">{item.from.quote}</blockquote>}
						{item.receipt && <p className="text-xs text-muted-foreground">Picked up by {item.receipt.by} · {when(item.receipt.at)}</p>}
						{item.verified && <p className={cn('text-xs', item.verified.ok ? 'text-emerald-800 dark:text-emerald-300' : 'text-amber-900 dark:text-amber-200')}>{item.verified.ok ? 'You checked it: looks right.' : `You checked it: not yet${item.verified.note ? ` · ${item.verified.note}` : ''}`}</p>}
						{item.summary && <p className="text-xs whitespace-pre-wrap">{item.summary}</p>}
						{item.error && <p className="text-xs text-destructive">{item.error}</p>}
						{item.result?.message && item.result.message !== item.summary && (
							<details className="text-xs">
								<summary className="cursor-pointer text-muted-foreground select-none">What came back</summary>
								<p className="mt-1 whitespace-pre-wrap">{item.result.message}</p>
								{!!item.result.files?.length && (
									<ul className="mt-1 list-inside list-disc text-muted-foreground">
										{item.result.files.map((f) => (
											<li key={f.path}>
												<code>{f.path}</code> {f.change}
											</li>
										))}
									</ul>
								)}
							</details>
						)}
						<div className="flex flex-wrap items-center gap-1.5">
							{item.status === 'held' && (
								<Button size="xs" disabled={!!busy} onClick={() => act(item.id, () => sendWork(item.id))}>
									{busy === item.id ? <LoaderCircleIcon className="animate-spin" /> : <SendIcon />} {destinations.find((d) => d.name === item.destination)?.inbox ? 'File' : 'Send'}
								</Button>
							)}
							{onCheck && (item.status === 'done' || item.status === 'needs-review') && item.from?.evidence && (
								<Button size="xs" variant="outline" onClick={() => onCheck(item)}>
									Check
								</Button>
							)}
							{verifyWork && (item.status === 'done' || item.status === 'needs-review') && !item.verified?.ok && (
								<>
									<Button size="xs" variant="ghost" disabled={!!busy} onClick={() => act(item.id, () => verifyWork(item.id, true))}>
										Looks right
									</Button>
									<Button size="xs" variant="ghost" disabled={!!busy} onClick={() => { const note = prompt('What is still not right?'); if (note !== null) act(item.id, () => verifyWork(item.id, false, note)) }}>
										Not yet
									</Button>
								</>
							)}
							{(item.status === 'held' || OPEN.includes(item.status)) && (
								<Button size="xs" variant="ghost" disabled={!!busy} onClick={() => act(item.id, () => cancelWork(item.id))}>
									{item.status === 'held' ? 'Discard' : 'Cancel'}
								</Button>
							)}
							{[...(item.link ? [{ label: 'Open', url: item.link }] : []), ...(item.result?.links ?? [])].map((l) => (
								<a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs underline-offset-2 hover:underline">
									<ExternalLinkIcon className="size-3" /> {l.label}
								</a>
							))}
						</div>
					</li>
				))}
			</ol>
			</div>
		</SidePanel>
	)
}
