import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { Commit, FileEdits, Prompt, Since, TimedChange } from '../types'
import { candidatePaths, compare, SECRET, splitLines, withFolderTargets } from './bash'
import type { Snapshot } from './bash'
import { commitsTouching } from './commits'
import { beforePath, diffPath, editListing, sessionFolder } from './diff'
import { ago, ALL, caption, marks, placeOf, promptFromLine, sinceOf, startIndex, step, visibleRange, windowFiles } from './timeline'
import { buildTree, changed, changeFromLine, heat, maxima, share } from './tree'
import type { FileChange, TranscriptEdit, TreeNode } from './tree'

const PANE = 'edit-tree'
const TITLE = 'Edited files'
const CHUNK = 4 * 1024 * 1024
const NEWLINE = 10
const LEGEND_STEPS = 6
const COMMITS_LISTED = 3
const GIT = /\bgit\b/
const IN_RANGE = '#9cc45a'
const START = '#f2c14e'
const COMMIT = '#c678dd'

// Edit and Write changes from the transcripts. Rebuilt by the scan at each session start.
const changes = atom({ plugin: 'edit-tree', key: 'changes' } as const, [] as TimedChange[], { shape: 'changes-1' })
// Folders whose open state differs from the default (top folder open, the rest closed).
const toggled = atom({ plugin: 'edit-tree', key: 'toggled' } as const, [] as string[], { shape: 'toggled-1' })
const isOpen = atom({ plugin: 'edit-tree', key: 'isOpen' } as const, false)
const home = atom({ plugin: 'edit-tree', key: 'home' } as const, '')
// Changes made by Bash commands. The transcript does not hold them, so a reload cannot rebuild them: kept, never reset.
const bashChanges = atom({ plugin: 'edit-tree', key: 'bashChanges' } as const, [] as TimedChange[], {
  shape: 'bashChanges-1',
})
// Bash changes that version 0.2.0 kept without times. They count only when the whole session is shown.
const untimedBash = atom({ plugin: 'edit-tree', key: 'bashFiles' } as const, {} as Record<string, FileEdits>, {
  shape: 'bashFiles-1',
})
const prompts = atom({ plugin: 'edit-tree', key: 'prompts' } as const, [] as Prompt[], { shape: 'prompts-1' })
const commits = atom({ plugin: 'edit-tree', key: 'commits' } as const, [] as Commit[], { shape: 'commits-1' })
const since = atom({ plugin: 'edit-tree', key: 'since' } as const, ALL, { shape: 'since-1' })

// Files above this size, or past this many bytes read for one command, are compared by size and time only.
const MAX_TEXT_BYTES = 1024 * 1024
// The openers the userConfig names, for bin/open-file.sh; empty means the system's default app.
let openerEnv: Record<string, string> = {}
const READ_BUDGET = 16 * 1024 * 1024

type Cursor = { offset: number; pending: Uint8Array }

// The engine's runtime has Uint8Array.fromBase64 (the $.fs.read docs use it); this TypeScript lib does not declare it yet.
function fromBase64(text: string): Uint8Array {
  return (Uint8Array as unknown as { fromBase64: (text: string) => Uint8Array }).fromBase64(text)
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

// Each transcript is read from where the last read stopped, so a long session costs one stat per refresh.
// Module state: a reload starts it over, and session.start then rescans from the first byte.
let mainTranscript: string | null = null
const cursors = new Map<string, Cursor>()
// Each file's transcript edits, for a diff when no copy from before its first change exists. Rebuilt by the scan.
const transcriptEdits = new Map<string, TranscriptEdit[]>()
const decoder = new TextDecoder()
let queue: Promise<void> = Promise.resolve()

// Subagent edits count too: their transcripts sit in <session>/subagents/.
async function transcripts($: EngineInterface, main: string): Promise<string[]> {
  // A new session writes its transcript only after its first message.
  if (!(await $.fs.exists(main))) {
    return []
  }
  const dir = sessionFolder(main) + '/subagents'
  if (!(await $.fs.exists(dir))) {
    return [main]
  }
  const subagents = (await $.fs.list(dir))
    .filter(entry => entry.kind === 'file' && entry.name.endsWith('.jsonl'))
    .map(entry => `${dir}/${entry.name}`)
  return [main, ...subagents]
}

type Found = { edits: TranscriptEdit[]; prompts: Prompt[] }

// Prompts count only in the main transcript: a subagent's prompts come from Claude.
async function readNew($: EngineInterface, path: string, isMain: boolean): Promise<Found> {
  const cursor = cursors.get(path) ?? { offset: 0, pending: new Uint8Array(0) }
  cursors.set(path, cursor)
  const { size } = await $.fs.stat(path)
  if (size < cursor.offset) {
    $.ui.log(`edit-tree: ${path} shrank from ${cursor.offset} to ${size} bytes; reading it again`, { to: 'debug' })
    cursor.offset = 0
    cursor.pending = new Uint8Array(0)
  }
  const found: Found = { edits: [], prompts: [] }
  const skip = (line: string) =>
    $.ui.log(`edit-tree: skipped a line of ${path} that is not JSON or has no time (${line.length} chars)`, {
      to: 'debug',
    })
  while (cursor.offset < size) {
    const length = Math.min(CHUNK, size - cursor.offset)
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset: cursor.offset, length })
    const chunk = fromBase64(base64)
    if (chunk.length === 0) {
      break
    }
    cursor.offset += chunk.length
    const buffer = concat(cursor.pending, chunk)
    const last = buffer.lastIndexOf(NEWLINE)
    // A line still being written stays in `pending` until its newline arrives.
    cursor.pending = buffer.slice(last + 1)
    if (last < 0) {
      continue
    }
    for (const line of decoder.decode(buffer.subarray(0, last)).split('\n')) {
      const change = changeFromLine(line)
      const prompt = isMain ? promptFromLine(line) : null
      if (change === 'invalid' || prompt === 'invalid') skip(line)
      if (change && change !== 'invalid') found.edits.push(change)
      if (prompt && prompt !== 'invalid') found.prompts.push(prompt)
    }
  }
  return found
}

async function scan($: EngineInterface): Promise<void> {
  if (!mainTranscript) {
    return
  }
  const edits: TranscriptEdit[] = []
  const said: Prompt[] = []
  for (const path of await transcripts($, mainTranscript)) {
    const found = await readNew($, path, path === mainTranscript)
    edits.push(...found.edits)
    said.push(...found.prompts)
  }
  for (const edit of edits) {
    transcriptEdits.set(edit.path, [...(transcriptEdits.get(edit.path) ?? []), edit])
  }
  if (edits.length > 0) {
    const timed = edits.map(({ path, added, removed, at }) => ({ path, added, removed, at }))
    await update($, changes, before => [...before, ...timed])
  }
  if (said.length > 0) {
    await update($, prompts, before => [...before, ...said])
  }
}

// Each folder's repository root, or null outside a repository. Module state: a reload looks again.
const repoRoots = new Map<string, string | null>()
const failedRoots = new Set<string>()
let commitQueue: Promise<void> = Promise.resolve()

async function scanCommits($: EngineInterface): Promise<void> {
  const first = (await read($, prompts)).map(p => p.at).sort()[0]
  if (!first) return
  const timed = [...(await read($, changes)), ...(await read($, bashChanges))]
  const paths = [...new Set([...timed.map(c => c.path), ...Object.keys(await read($, untimedBash))])]
  const found = await commitsTouching($, paths, first, repoRoots, (root, why) => {
    if (failedRoots.has(root)) return
    failedRoots.add(root)
    $.ui.log(`edit-tree: no commits shown for ${root}: git log failed: ${why}`)
  })
  // An unchanged list is not written, so the pane is not drawn again for nothing.
  if (JSON.stringify(found) !== JSON.stringify(await read($, commits))) await update($, commits, () => found)
}

// One commit scan at a time, after any transcript scan already queued.
function refreshCommits($: EngineInterface): Promise<void> {
  commitQueue = commitQueue
    .then(() => queue)
    .then(() => scanCommits($))
    .catch(err => $.ui.log(`edit-tree: could not read the commits: ${message(err)}`))
  return commitQueue
}

// One scan at a time: two at once would read the same bytes twice.
function refresh($: EngineInterface): Promise<void> {
  queue = queue
    .then(() => scan($))
    .catch(err => {
      $.ui.log(`edit-tree: could not read the transcript: ${err instanceof Error ? err.message : String(err)}`)
    })
  return queue
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

// `textOk` false: the before pass read this path by size and time only, so the after pass must too.
async function snapshot(
  $: EngineInterface,
  path: string,
  budget: { left: number },
  textOk: boolean,
): Promise<Snapshot | 'dir'> {
  let stat
  try {
    stat = await $.fs.stat(path)
  } catch (err) {
    if (!/ENOENT/.test(message(err))) $.ui.log(`edit-tree: could not stat ${path}: ${message(err)}`, { to: 'debug' })
    return { kind: 'absent' }
  }
  if (stat.kind === 'dir') return 'dir'
  if (stat.kind !== 'file') return { kind: 'absent' }
  const opaque: Snapshot = { kind: 'opaque', size: stat.size, mtimeMs: stat.mtimeMs }
  if (!textOk || stat.size > MAX_TEXT_BYTES || stat.size > budget.left || SECRET.test(path)) return opaque
  budget.left -= stat.size
  const text = await $.fs.read(path)
  return text.includes('\u0000') ? opaque : { kind: 'text', text, lines: splitLines(text) }
}

type Before = Map<string, Snapshot>

async function snapshotBefore($: EngineInterface, command: string): Promise<Before> {
  const named = candidatePaths(command, await $.session.cwd(), await read($, home))
  const budget = { left: READ_BUDGET }
  const found = new Map<string, Snapshot | 'dir'>()
  for (const path of named) found.set(path, await snapshot($, path, budget, true))
  const dirs = new Set([...found].filter(([, s]) => s === 'dir').map(([path]) => path))
  const before: Before = new Map()
  for (const path of withFolderTargets(named, dirs)) {
    const known = found.get(path)
    const shot = known ?? (await snapshot($, path, budget, true))
    if (shot !== 'dir') before.set(path, shot)
  }
  return before
}

async function recordAfter($: EngineInterface, before: Before): Promise<void> {
  const budget = { left: READ_BUDGET }
  const changes: FileChange[] = []
  for (const [path, was] of before) {
    const now = await snapshot($, path, budget, was.kind !== 'opaque')
    if (now === 'dir') continue
    const change = compare(path, was, now)
    if (change) {
      changes.push(change)
      await keepBefore($, path, was)
    }
  }
  if (changes.length === 0) return
  const at = new Date(await $.clock.now()).toISOString()
  await update($, bashChanges, current => [...current, ...changes.map(change => ({ ...change, at }))])
}

// Keeps the text a file had before Claude's first change to it in this session; a later change keeps nothing.
async function keepBefore($: EngineInterface, path: string, was: Snapshot): Promise<void> {
  if (!mainTranscript) return
  if (was.kind === 'opaque') {
    $.ui.log(`edit-tree: no diff for ${path}: binary, over ${MAX_TEXT_BYTES} bytes or a secret`, { to: 'debug' })
    return
  }
  // A file that did not exist is kept as empty: the diff shows all its lines as added.
  // A failure costs only this file's diff: it must not stop the counting of the others.
  await $.fs
    .write(beforePath(mainTranscript, path), was.kind === 'text' ? was.text : '', { ifVersion: 0 })
    .catch(err => $.ui.log(`edit-tree: could not keep ${path} from before its first change: ${message(err)}`))
}

// Edit, Write and NotebookEdit: reads the file before and after the call, the first time Claude changes it.
async function watchEdit<R>($: EngineInterface, path: string, run: () => Promise<R>): Promise<R> {
  let was: Snapshot | 'dir' | null = null
  try {
    if (mainTranscript && path.startsWith('/') && !(await $.fs.exists(beforePath(mainTranscript, path)))) {
      was = await snapshot($, path, { left: MAX_TEXT_BYTES }, true)
    }
  } catch (err) {
    $.ui.log(`edit-tree: could not read ${path} before an edit: ${message(err)}`)
  }
  const ran = await run()
  if (was && was !== 'dir') {
    const before = was
    const keep = async () => {
      const now = await snapshot($, path, { left: MAX_TEXT_BYTES }, before.kind !== 'opaque')
      if (now !== 'dir' && compare(path, before, now)) await keepBefore($, path, before)
    }
    await keep().catch(err => $.ui.log(`edit-tree: could not keep ${path} from before an edit: ${message(err)}`))
  }
  return ran
}

async function timedChanges($: EngineInterface): Promise<TimedChange[]> {
  return [...(await read($, changes)), ...(await read($, bashChanges))]
}

// Every change of the session, summed per file: what the band shows.
async function sessionFiles($: EngineInterface): Promise<Record<string, FileEdits>> {
  return windowFiles(await timedChanges($), await read($, untimedBash), '')
}

// Runs a script of bin/ and answers its output, or null after a toast that says why it failed.
// The reason goes first in each toast: a toast cuts long paths at its end.
async function runScript($: EngineInterface, script: string, args: string[], path: string): Promise<string | null> {
  const ran = await $.process.run(['bash', `${$.plugin.root}/bin/${script}`, ...args], { env: openerEnv })
  if (ran.exitCode !== 0) {
    $.ui.toast(`Could not open (${ran.stderr.trim()}): ${path}`)
    return null
  }
  return ran.stdout.trim()
}

// bin/open-file.sh picks the opener: textOpener for text, else fileOpener.
async function openFile($: EngineInterface, path: string): Promise<void> {
  if (!(await $.fs.exists(path))) {
    $.ui.toast(`Moved or deleted since the edit: ${path}`)
    return
  }
  const opener = await runScript($, 'open-file.sh', [path], path)
  if (opener) $.ui.toast(`Opened ${path} with ${opener}`)
}

// The file now against its copy from before Claude's first change; without one, each edit's patch.
async function openDiff($: EngineInterface, path: string): Promise<void> {
  if (!mainTranscript) {
    $.ui.toast(`No diff: this session keeps no transcript folder: ${path}`)
    return
  }
  const before = beforePath(mainTranscript, path)
  const out = diffPath(mainTranscript, path)
  if (await $.fs.exists(before)) {
    const opener = await runScript($, 'open-diff.sh', [before, path, out], path)
    if (opener === 'same') $.ui.toast(`No difference: the file is as it was before Claude's first change: ${path}`)
    else if (opener) $.ui.toast(`Opened the diff of ${path} with ${opener}`)
    return
  }
  const edits = transcriptEdits.get(path) ?? []
  if (edits.length === 0) {
    $.ui.toast(`No diff: no copy from before a Bash command changed it (binary, large, secret or older): ${path}`)
    return
  }
  await $.fs.write(out, editListing(path, edits))
  const opener = await runScript($, 'open-file.sh', [out], path)
  if (opener) $.ui.toast(`No copy from before the first change: opened each edit's patch of ${path} with ${opener}`)
}

// Session info leaves configRoot empty in some sessions, so ask the environment.
async function findHome($: EngineInterface): Promise<string> {
  const ran = await $.process.run(['printenv', 'HOME'])
  const dir = ran.stdout.trim()
  if (ran.exitCode !== 0 || !dir.startsWith('/')) {
    $.ui.log(`edit-tree: HOME not found (exit ${ran.exitCode}); paths are shown in full, without ~`)
    return ''
  }
  return dir
}

async function togglePane($: EngineInterface): Promise<void> {
  if ((await $.ui.panes()).some(pane => pane.id === PANE)) {
    await $.ui.close({ id: PANE })
    return
  }
  await refresh($)
  void refreshCommits($)
  const opened = await $.ui.open({ id: PANE, title: TITLE })
  if (!opened.isPlaced) {
    $.ui.log(`edit-tree: pane waits to be placed: ${opened.reason}`, { to: 'debug' })
  }
  await update($, isOpen, () => true)
}

function optionText(options: PluginOptions, key: string): string {
  const value = options[key] ?? ''
  if (typeof value !== 'string') throw new Error(`edit-tree: option ${key} is not text`)
  return value.trim()
}

export const register: Register = (on, options) => {
  openerEnv = {
    EDIT_TREE_TEXT_OPENER: optionText(options, 'textOpener'),
    EDIT_TREE_FILE_OPENER: optionText(options, 'fileOpener'),
  }
  on('session.start', async ($, e, next) => {
    const info = await $.session.info()
    // A reload runs this again: the scan starts over, so the counts start over too.
    mainTranscript = info.transcriptPath || null
    cursors.clear()
    transcriptEdits.clear()
    if (!mainTranscript) {
      $.ui.log('edit-tree: this session keeps no transcript on this machine; the tree stays empty')
    }
    const homeDir = await findHome($)
    await update($, home, () => homeDir)
    await update($, changes, () => [])
    await update($, prompts, () => [])
    const isUp = (await $.ui.panes()).some(pane => pane.id === PANE)
    await update($, isOpen, () => isUp)
    await $.command.register({ name: 'edit-tree', description: 'Show or hide the tree of files Claude edited' })
    void refresh($)
    void refreshCommits($)
    return next(e)
  })

  on('command.run', { command: 'edit-tree' }, async $ => {
    await togglePane($)
    return { text: 'Toggled the edited files pane.' }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    void refresh($)
    return ran
  })

  // Reads each file the command names before and after it runs. A failure here never blocks the command.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.run_in_background) {
      $.ui.log('edit-tree: a background command is not tracked; its files change after the call returns', {
        to: 'debug',
      })
      return next(e)
    }
    let before: Before | null = null
    try {
      before = await snapshotBefore($, e.command)
    } catch (err) {
      $.ui.log(`edit-tree: could not read files before a Bash command: ${message(err)}`)
    }
    const ran = await next(e)
    if (before) {
      await recordAfter($, before).catch(err =>
        $.ui.log(`edit-tree: could not read files after a Bash command: ${message(err)}`),
      )
    }
    if (GIT.test(e.command)) void refreshCommits($)
    return ran
  })

  on('tool.call', { tool: 'Edit' }, ($, e, next) => watchEdit($, e.file_path, () => next(e)))
  on('tool.call', { tool: 'Write' }, ($, e, next) => watchEdit($, e.file_path, () => next(e)))
  on('tool.call', { tool: 'NotebookEdit' }, ($, e, next) => watchEdit($, e.notebook_path, () => next(e)))

  on('turn.complete', async ($, e, next) => {
    await refresh($)
    // One git log per repository: a few milliseconds.
    await refreshCommits($)
    return next(e)
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    const closed = await next(e)
    await update($, isOpen, () => false)
    return closed
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) {
      return next(e)
    }
    const list = Object.values(await sessionFiles($))
    if (list.length === 0) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const added = list.reduce((sum, f) => sum + f.added, 0)
    const removed = list.reduce((sum, f) => sum + f.removed, 0)
    const arrow = (await read($, isOpen)) ? '▾' : '▸'

    return (
      <Box>
        <Button key="toggle" plain onPress={() => togglePane($)}>
          <Text>
            {arrow} 🌳 {list.length} {list.length === 1 ? 'file' : 'files'} edited{' '}
            <Text color="green">+{added}</Text> <Text color="red">-{removed}</Text>
          </Text>
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const timed = await timedChanges($)
    const untimed = await read($, untimedBash)
    if (timed.length === 0 && Object.keys(untimed).length === 0) {
      return (
        <Box flexDirection="column">
          <Text dimColor>Claude has not edited a file in this session yet.</Text>
          <Text dimColor>
            Edit, MultiEdit and Write show here, and Bash commands for the files they name. Not shown: files a
            script writes without naming them, background commands, files on other machines.
          </Text>
        </Box>
      )
    }

    const now = await $.clock.now()
    const list = marks(await read($, prompts), await read($, commits))
    const chosen = await read($, since)
    const start = startIndex(chosen, list)
    const map = windowFiles(timed, untimed, list[start]?.at ?? '')
    const choose = (next: Since) => update($, since, () => next)
    const about = caption(chosen, list, start, now)
    // One column per mark; the first column shows when older marks are out of view.
    const shown = visibleRange(list.length, e.props.bodyColumns - 1, start)
    const recent = list.filter(m => m.kind === 'commit').slice(-COMMITS_LISTED).reverse()

    const timeline = (
      <Box flexDirection="column">
        <Text wrap="truncate-end" color={about.isMissing ? 'yellow' : undefined}>
          {about.text}
        </Text>
        <Box flexDirection="row">
          <Button key="since:all" hotkey="a" variant={start < 0 ? 'primary' : undefined} onPress={() => choose(ALL)}>
            All
          </Button>
          <Text> </Text>
          <Button key="older" hotkey="[" onPress={() => choose(step(chosen, list, -1))}>
            ◂ Older
          </Button>
          <Text> </Text>
          <Button key="newer" hotkey="]" onPress={() => choose(step(chosen, list, 1))}>
            Newer ▸
          </Button>
        </Box>
        <Box flexDirection="row">
          <Text dimColor>{shown.from > 0 ? '‹' : ' '}</Text>
          {list.slice(shown.from, shown.to).map((mark, offset) => {
            const index = shown.from + offset
            const place = placeOf(index, start)
            const glyph = mark.kind === 'commit' ? '◆' : place === 'before' ? '○' : '●'
            const color = place === 'start' ? START : mark.kind === 'commit' ? COMMIT : IN_RANGE
            return (
              <Button key={`mark:${index}`} plain dimColor={place === 'before'} onPress={() => choose(sinceOf(mark))}>
                <Text color={color} bold={place === 'start'}>
                  {glyph}
                </Text>
              </Button>
            )
          })}
        </Box>
        {recent.map(mark => {
          if (mark.kind !== 'commit') throw new Error('edit-tree: a commit row holds a prompt')
          return (
            <Button key={`commit:${mark.commit.sha}`} plain onPress={() => choose(sinceOf(mark))}>
              <Text wrap="truncate-end">
                <Text color={list[start] === mark ? START : COMMIT}>◆ {mark.commit.short}</Text>{' '}
                {mark.commit.subject} <Text dimColor>{ago(mark.at, now)}</Text>
              </Text>
            </Button>
          )
        })}
      </Box>
    )

    if (Object.keys(map).length === 0) {
      return (
        <Box flexDirection="column">
          {timeline}
          <Text> </Text>
          <Text dimColor>No file changes in this range.</Text>
        </Box>
      )
    }
    const top = buildTree(map, await read($, home))
    const flipped = new Set(await read($, toggled))
    const max = maxima(top)
    const isExpanded = (node: TreeNode, depth: number) => (depth < 1) !== flipped.has(node.path)

    const rows: { node: TreeNode; depth: number }[] = []
    const allDirs: { path: string; depth: number }[] = []
    const walk = (node: TreeNode, depth: number, isShown: boolean) => {
      if (isShown) rows.push({ node, depth })
      if (node.isDir) allDirs.push({ path: node.path, depth })
      node.children.forEach(child => walk(child, depth + 1, isShown && node.isDir && isExpanded(node, depth)))
    }
    walk(top, 0, true)

    const flip = (path: string) =>
      update($, toggled, list => (list.includes(path) ? list.filter(p => p !== path) : [...list, path]))
    const expandAll = () => update($, toggled, () => allDirs.filter(d => d.depth >= 1).map(d => d.path))
    const collapseAll = () => update($, toggled, () => [])

    const fileCount = Object.keys(map).length
    const legend = Array.from({ length: LEGEND_STEPS }, (_, i) => heat(i / (LEGEND_STEPS - 1)))

    return (
      <Box flexDirection="column">
        {timeline}
        <Text> </Text>
        <Text>
          {fileCount} {fileCount === 1 ? 'file' : 'files'}, {top.edits} edits, <Text color="green">+{top.added}</Text>{' '}
          <Text color="red">-{top.removed}</Text> lines
        </Text>
        <Box flexDirection="row">
          <Text dimColor>fewer lines changed </Text>
          {legend.map(color => (
            <Text color={color}>██</Text>
          ))}
          <Text dimColor> more</Text>
        </Box>
        <Box flexDirection="row">
          <Button key="expand" onPress={expandAll}>
            Expand all
          </Button>
          <Text> </Text>
          <Button key="collapse" onPress={collapseAll}>
            Collapse all
          </Button>
        </Box>
        <Text> </Text>
        {rows.map(({ node, depth }, i) => {
          const color = heat(share(changed(node), node.isDir ? max.dir : max.file))
          const marker = node.isDir ? (isExpanded(node, depth) ? '▾ ' : '▸ ') : '  '
          const label = `${'  '.repeat(depth)}${marker}${node.name}${node.isDir && node.name !== '/' ? '/' : ''}`
          const row = (
            <Text wrap="truncate-middle">
              <Text color={color} bold={node.isDir}>
                {label}
              </Text>
              <Text dimColor>
                {'  '}+{node.added} -{node.removed} ×{node.edits}
              </Text>
            </Text>
          )
          return node.isDir ? (
            <Button key={`dir:${i}`} plain onPress={() => flip(node.path)}>
              {row}
            </Button>
          ) : (
            <Box key={`row:${i}`} flexDirection="row">
              <Box flexShrink={1}>
                <Button key={`file:${i}`} plain onPress={() => openFile($, node.path)}>
                  {row}
                </Button>
              </Box>
              <Text> </Text>
              <Button key={`diff:${i}`} plain dimColor onPress={() => openDiff($, node.path)}>
                diff
              </Button>
            </Box>
          )
        })}
      </Box>
    )
  })
}
