import type { FileEdits } from '../types'

export type FileChange = { path: string; added: number; removed: number }

export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }

// One Edit, MultiEdit or Write as the transcript records it: its counts, its time and its patch.
export type TranscriptEdit = FileChange & { at: string; hunks: Hunk[] }

export type TreeNode = {
  name: string
  path: string
  isDir: boolean
  edits: number
  added: number
  removed: number
  children: TreeNode[]
}

const MARK = '"structuredPatch"'

// Edit, MultiEdit and Write record their result with `filePath` and `structuredPatch` in the transcript.
// 'invalid' marks a complete line that is not JSON: the caller logs it.
export function changeFromLine(line: string): TranscriptEdit | 'invalid' | null {
  if (!line.includes(MARK)) {
    return null
  }
  let entry: { toolUseResult?: unknown; timestamp?: unknown }
  try {
    entry = JSON.parse(line)
  } catch {
    return 'invalid'
  }
  const result = entry.toolUseResult as
    | { filePath?: unknown; structuredPatch?: unknown; type?: unknown; content?: unknown }
    | undefined
  if (!result || typeof result.filePath !== 'string' || !Array.isArray(result.structuredPatch)) {
    return null
  }
  let hunks = result.structuredPatch as Hunk[]
  // A new file has no patch: all its lines are added.
  if (result.type === 'create' && typeof result.content === 'string') {
    const lines = result.content === '' ? [] : result.content.replace(/\n$/, '').split('\n')
    hunks = lines.length === 0 ? [] : [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map(l => `+${l}`) }]
  }
  let added = 0
  let removed = 0
  for (const hunk of hunks) {
    for (const row of hunk.lines ?? []) {
      if (row.startsWith('+')) added += 1
      else if (row.startsWith('-')) removed += 1
    }
  }
  const at = typeof entry.timestamp === 'string' ? entry.timestamp : ''
  return { path: result.filePath, added, removed, at, hunks }
}

export function addChange(files: Record<string, FileEdits>, change: FileChange): Record<string, FileEdits> {
  const before = files[change.path] ?? { edits: 0, added: 0, removed: 0 }
  return {
    ...files,
    [change.path]: {
      edits: before.edits + 1,
      added: before.added + change.added,
      removed: before.removed + change.removed,
    },
  }
}

export function mergeFiles(
  a: Record<string, FileEdits>,
  b: Record<string, FileEdits>,
): Record<string, FileEdits> {
  const out = { ...a }
  for (const [path, edits] of Object.entries(b)) {
    const was = out[path] ?? { edits: 0, added: 0, removed: 0 }
    out[path] = { edits: was.edits + edits.edits, added: was.added + edits.added, removed: was.removed + edits.removed }
  }
  return out
}

export const changed = (node: { added: number; removed: number }) => node.added + node.removed

function emptyDir(name: string, path: string): TreeNode {
  return { name, path, isDir: true, edits: 0, added: 0, removed: 0, children: [] }
}

function sortTree(node: TreeNode): void {
  node.children.sort((a, b) => changed(b) - changed(a) || b.edits - a.edits || a.name.localeCompare(b.name))
  node.children.forEach(sortTree)
}

function soleDir(node: TreeNode): TreeNode | undefined {
  const [only, ...rest] = node.children
  return only?.isDir && rest.length === 0 ? only : undefined
}

// A folder with one folder inside and no files joins it in one row: "Code/app/src".
function collapse(node: TreeNode): TreeNode {
  let joined = node
  for (let only = soleDir(joined); only; only = soleDir(joined)) {
    const name = joined.name === '' || joined.name.endsWith('/') ? joined.name + only.name : `${joined.name}/${only.name}`
    joined = { ...only, name }
  }
  return { ...joined, children: joined.children.map(collapse) }
}

export function buildTree(files: Record<string, FileEdits>, home: string): TreeNode {
  const root = emptyDir('/', '/')
  for (const [path, edits] of Object.entries(files)) {
    if (!path.startsWith('/')) {
      throw new Error(`edit-tree: path is not absolute: ${path}`)
    }
    const parts = path.split('/').filter(Boolean)
    let node = root
    const visit = (at: TreeNode) => {
      at.edits += edits.edits
      at.added += edits.added
      at.removed += edits.removed
    }
    visit(root)
    parts.forEach((part, i) => {
      const isFile = i === parts.length - 1
      const childPath = '/' + parts.slice(0, i + 1).join('/')
      let child = node.children.find(c => c.name === part && c.isDir === !isFile)
      if (!child) {
        child = isFile
          ? { name: part, path: childPath, isDir: false, edits: 0, added: 0, removed: 0, children: [] }
          : emptyDir(part, childPath)
        node.children.push(child)
      }
      visit(child)
      node = child
    })
  }
  sortTree(root)
  const top = collapse(root)
  return { ...top, name: shortHome(top.path, home) }
}

export function shortHome(path: string, home: string): string {
  if (home && (path === home || path.startsWith(home + '/'))) {
    return '~' + path.slice(home.length)
  }
  return path
}

// Sequential scale for a dark terminal: cool blue (little change) to red (most change).
const STOPS: readonly [string, ...string[]] = ['#4a6fa5', '#3fa7a0', '#9cc45a', '#f2c14e', '#f08a4b', '#e5484d']

export function heat(t: number): string {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1)
  const i = Math.min(STOPS.length - 2, Math.floor(x))
  const f = x - i
  const a = STOPS[i] ?? STOPS[0]
  const b = STOPS[i + 1] ?? a
  const channel = (k: number) => {
    const from = parseInt(a.slice(k, k + 2), 16)
    const to = parseInt(b.slice(k, k + 2), 16)
    return Math.round(from + (to - from) * f)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${channel(1)}${channel(3)}${channel(5)}`
}

// Log scale, so one huge file does not turn every other row blue.
export function share(value: number, max: number): number {
  return max <= 0 ? 0 : Math.log1p(value) / Math.log1p(max)
}

export function maxima(top: TreeNode): { dir: number; file: number } {
  let dir = 0
  let file = 0
  const walk = (node: TreeNode) => {
    if (node.isDir) {
      if (node !== top) dir = Math.max(dir, changed(node))
    } else {
      file = Math.max(file, changed(node))
    }
    node.children.forEach(walk)
  }
  walk(top)
  return { dir: dir || changed(top), file }
}
