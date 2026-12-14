import type { Commit, FileEdits, Prompt, Since, TimedChange } from '../types'
import { addChange, mergeFiles } from './tree'

// The prompts and commits of the session, and where the summed changes start among them.

const HUMAN = '"human"'
const MAX_TEXT = 200
const FIELD = '\u001f'

export const ALL: Since = { kind: 'all' }
// git log's format for parseLog: full hash, short hash, commit time in seconds, subject.
export const LOG_FORMAT = '%H%x1f%h%x1f%ct%x1f%s'

export type Mark =
  | { kind: 'prompt'; at: string; count: number; prompt: Prompt }
  | { kind: 'commit'; at: string; commit: Commit }

const isHuman = (origin: unknown) =>
  typeof origin === 'object' && origin !== null && (origin as { kind?: unknown }).kind === 'human'

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: { type?: unknown; text?: unknown }) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: { text: string }) => block.text)
    .join(' ')
}

// Tags such as <pasted_content> go; their text stays.
export function promptLabel(text: string): string {
  const flat = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  return flat === '' ? '(no text)' : flat.slice(0, MAX_TEXT)
}

// A prompt line, or a message sent while Claude worked (a queued_command attachment).
// 'invalid' marks a complete line that is not JSON, or a prompt without a time: the caller logs it.
export function promptFromLine(line: string): Prompt | 'invalid' | null {
  if (!line.includes(HUMAN)) return null
  let entry: { type?: unknown; timestamp?: unknown; origin?: unknown; isMeta?: unknown; isSidechain?: unknown }
  let body: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return 'invalid'
  }
  if (entry.type === 'user' && isHuman(entry.origin) && entry.isMeta !== true && entry.isSidechain !== true) {
    body = (entry as { message?: { content?: unknown } }).message?.content
  } else {
    const attachment = (entry as { attachment?: { type?: unknown; origin?: unknown; prompt?: unknown } }).attachment
    if (entry.type !== 'attachment' || attachment?.type !== 'queued_command' || !isHuman(attachment.origin)) {
      return null
    }
    body = attachment.prompt
  }
  if (typeof entry.timestamp !== 'string' || entry.timestamp === '') return 'invalid'
  return { at: entry.timestamp, text: promptLabel(textOf(body)) }
}

export function parseLog(stdout: string): Commit[] {
  return stdout
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [sha, short, seconds, ...subject] = line.split(FIELD)
      const time = Number(seconds)
      if (!sha || !short || !Number.isInteger(time)) throw new Error(`edit-tree: git log line not understood: ${line}`)
      return { sha, short, at: new Date(time * 1000).toISOString(), subject: subject.join(FIELD) }
    })
}

// Prompts and commits in time order. A prompt's count is how many prompts a window that starts there holds.
export function marks(prompts: readonly Prompt[], commits: readonly Commit[]): Mark[] {
  const sorted = [...prompts].sort((a, b) => a.at.localeCompare(b.at))
  const all: Mark[] = [
    ...sorted.map((prompt, i) => ({ kind: 'prompt' as const, at: prompt.at, count: sorted.length - i, prompt })),
    ...commits.map(commit => ({ kind: 'commit' as const, at: commit.at, commit })),
  ]
  // A commit at the same time as a prompt comes after it.
  return all.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === b.kind ? 0 : a.kind === 'prompt' ? -1 : 1))
}

// The index of the mark the window starts at; -1 is the start of the session, also for a commit not found.
export function startIndex(since: Since, list: readonly Mark[]): number {
  if (since.kind === 'all') return -1
  if (since.kind === 'commit') return list.findIndex(m => m.kind === 'commit' && m.commit.sha === since.sha)
  const most = list.reduce((max, m) => (m.kind === 'prompt' ? Math.max(max, m.count) : max), 0)
  const count = Math.min(since.count, most)
  return list.findIndex(m => m.kind === 'prompt' && m.count === count)
}

export function sinceOf(mark: Mark | undefined): Since {
  if (!mark) return ALL
  return mark.kind === 'prompt' ? { kind: 'prompts', count: mark.count } : { kind: 'commit', sha: mark.commit.sha }
}

// One mark older (by -1) or newer (by +1); older than the first mark is the whole session.
export function step(since: Since, list: readonly Mark[], by: -1 | 1): Since {
  if (list.length === 0) return ALL
  const at = Math.min(list.length - 1, Math.max(-1, startIndex(since, list) + by))
  return sinceOf(list[at])
}

// Changes at or after `start` ('' takes all), summed per file. Untimed changes count only for the whole session.
export function windowFiles(
  changes: readonly TimedChange[],
  untimed: Record<string, FileEdits>,
  start: string,
): Record<string, FileEdits> {
  const summed = changes.filter(c => c.at >= start).reduce(addChange, {} as Record<string, FileEdits>)
  return start === '' ? mergeFiles(summed, untimed) : summed
}

// The marks that fit in `width` cells: the newest, or from the start mark when it is older than those.
export function visibleRange(total: number, width: number, start: number): { from: number; to: number } {
  const span = Math.max(1, width)
  let from = Math.max(0, total - span)
  if (start >= 0 && start < from) from = start
  return { from, to: Math.min(total, from + span) }
}

export function ago(at: string, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(at)) / 60_000)
  if (!Number.isFinite(minutes)) return 'at an unknown time'
  if (minutes < 1) return 'under 1 min ago'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ${minutes % 60} min ago`
  return `${Math.floor(hours / 24)} d ago`
}

// Where a mark sits against the window's start: before it, at it, or inside the window.
export type Place = 'before' | 'start' | 'inside'

export const placeOf = (index: number, start: number): Place =>
  start < 0 || index > start ? 'inside' : index === start ? 'start' : 'before'

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The line above the timeline. `isMissing`: the chosen commit is gone, so the whole session shows.
export function caption(since: Since, list: readonly Mark[], start: number, nowMs: number) {
  const prompts = list.filter(m => m.kind === 'prompt').length
  const mark = list[start]
  if (since.kind === 'commit' && !mark) {
    return { text: `Commit ${since.sha.slice(0, 8)} is not on the branch now: showing the whole session`, isMissing: true }
  }
  if (!mark) {
    return { text: `Whole session: ${plural(prompts, 'prompt')}, ${plural(list.length - prompts, 'commit')}`, isMissing: false }
  }
  if (mark.kind === 'commit') {
    return { text: `Since commit ${mark.commit.short}, ${ago(mark.at, nowMs)}: ${mark.commit.subject}`, isMissing: false }
  }
  const last = mark.count === 1 ? 'Last prompt' : `Last ${mark.count} of ${prompts} prompts`
  return { text: `${last}, from ${ago(mark.at, nowMs)}: ${mark.prompt.text}`, isMissing: false }
}
