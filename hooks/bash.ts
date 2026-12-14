import type { FileChange } from './tree'

// A Bash command leaves no patch in the transcript, so the hook reads each file the command names
// before and after it runs. A file written by a script that the command does not name is not seen.

const MAX_PATHS = 64
// Exact counting compares every pair of changed lines; past this many pairs it counts by multiset.
const MAX_PAIRS = 25_000_000
// Task output files of backgrounded commands grow while any command runs.
const IGNORED = /^\/tmp\/claude-[^/]+\/.*\/tasks\//

const QUOTED = /"([^"\n]{1,400})"|'([^'\n]{1,400})'/g
const CD = /(?:^|[\s;&|(])cd\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|)]+)/g
const WORD_SPLIT = /[\s;&|()<>=,]+/
const PATHLIKE = /^[\w.~\/+@%:-]+$/
const EXTENSION = /\.[A-Za-z0-9_]{1,10}$/

function unquote(word: string): string {
  return word.replace(/^["']|["']$/g, '')
}

export function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

// `isQuoted`: text in quotes may hold spaces ("My Notes/a.md").
function expand(word: string, home: string, isQuoted = false): string | null {
  const path = word.replace(/^\$\{?HOME\}?(?=\/|$)/, home).replace(/^~(?=\/|$)/, home)
  if (path.includes('$') || path.includes('*') || path.includes('://') || path.startsWith('-')) return null
  if (!PATHLIKE.test(isQuoted ? path.replaceAll(' ', '_') : path)) return null
  if (!path.includes('/') && !EXTENSION.test(path)) return null
  if (path.startsWith('~')) return null
  return path
}

// The folders a relative path may be relative to: the session folder, then each `cd` in order.
function bases(command: string, cwd: string, home: string): string[] {
  const found = [cwd]
  let at = cwd
  for (const match of command.matchAll(CD)) {
    const target = expand(unquote(match[1] ?? ''), home)
    if (!target) continue
    at = target.startsWith('/') ? normalize(target) : normalize(`${at}/${target}`)
    found.push(at)
  }
  return [...new Set(found)]
}

// Absolute paths the command may write: every word or quoted text that looks like a path,
// against every folder it may be relative to. Most are only read; the caller keeps the changed ones.
export function candidatePaths(command: string, cwd: string, home: string): string[] {
  const quoted = new Set<string>()
  for (const match of command.matchAll(QUOTED)) quoted.add(match[1] ?? match[2] ?? '')
  const words = new Set([...quoted, ...command.split(WORD_SPLIT).map(unquote)])
  const roots = bases(command, cwd, home)
  const paths = new Set<string>()
  for (const word of words) {
    const path = expand(word, home, quoted.has(word))
    if (!path) continue
    if (path.startsWith('/')) paths.add(normalize(path))
    else roots.forEach(root => paths.add(normalize(`${root}/${path}`)))
  }
  return [...paths].filter(path => !IGNORED.test(path) && path !== '/').slice(0, MAX_PATHS)
}

// `cp a.txt dest/` names a folder: the file it writes is dest/a.txt.
export function withFolderTargets(paths: string[], dirs: Set<string>): string[] {
  const out = new Set(paths)
  const names = paths.map(path => path.slice(path.lastIndexOf('/') + 1)).filter(name => EXTENSION.test(name))
  for (const dir of dirs) names.forEach(name => out.add(`${dir}/${name}`))
  return [...out].filter(path => !dirs.has(path)).slice(0, MAX_PATHS * 2)
}

export function splitLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\n$/, '').split('\n')
}

// Added and removed lines between two versions, as a unified diff counts them.
// `isExact` is false where the changed block was too large to compare line by line.
export function lineDiff(before: string[], after: string[]): { added: number; removed: number; isExact: boolean } {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let endA = before.length
  let endB = after.length
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA--
    endB--
  }
  const a = before.slice(start, endA)
  const b = after.slice(start, endB)
  if (a.length === 0 || b.length === 0) return { added: b.length, removed: a.length, isExact: true }
  if (a.length * b.length > MAX_PAIRS) {
    const counts = new Map<string, number>()
    a.forEach(line => counts.set(line, (counts.get(line) ?? 0) + 1))
    let added = 0
    for (const line of b) {
      const left = counts.get(line) ?? 0
      if (left > 0) counts.set(line, left - 1)
      else added++
    }
    const removed = [...counts.values()].reduce((sum, n) => sum + n, 0)
    return { added, removed, isExact: false }
  }
  // Longest common subsequence length, one row at a time.
  let row = new Array<number>(b.length + 1).fill(0)
  for (const lineA of a) {
    const next = new Array<number>(b.length + 1).fill(0)
    for (let j = 0; j < b.length; j++) {
      next[j + 1] = lineA === b[j] ? (row[j] ?? 0) + 1 : Math.max(row[j + 1] ?? 0, next[j] ?? 0)
    }
    row = next
  }
  const common = row[b.length] ?? 0
  return { added: b.length - common, removed: a.length - common, isExact: true }
}

// What a path held before or after the command: its lines, or only its size and time when not text.
export type Snapshot =
  | { kind: 'absent' }
  | { kind: 'text'; lines: string[]; text: string }
  | { kind: 'opaque'; size: number; mtimeMs: number }

// Null when the command left the path as it was. A change that cannot be counted in lines
// (a binary, a large or a secret file) shows as one edit with +0 -0.
export function compare(path: string, before: Snapshot, after: Snapshot): FileChange | null {
  if (before.kind === 'absent' && after.kind === 'absent') return null
  if (before.kind === 'text' && after.kind === 'text') {
    if (before.text === after.text) return null
    const { added, removed } = lineDiff(before.lines, after.lines)
    return { path, added, removed }
  }
  if (before.kind === 'opaque' && after.kind === 'opaque') {
    return before.size === after.size && before.mtimeMs === after.mtimeMs ? null : { path, added: 0, removed: 0 }
  }
  if (before.kind === 'absent' && after.kind === 'text') return { path, added: after.lines.length, removed: 0 }
  if (before.kind === 'text' && after.kind === 'absent') return { path, added: 0, removed: before.lines.length }
  return { path, added: 0, removed: 0 }
}

// Secrets are compared by size and time only: the mod never reads their text.
export const SECRET = /(^|\/)\.env(\.|$)|\.(pem|key|p12)$|(^|\/)id_[a-z0-9]+$|credential|secret|token/i
