import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { candidatePaths, compare, lineDiff, withFolderTargets } from '../hooks/bash'
import { beforePath, editListing } from '../hooks/diff'
import { buildTree, changeFromLine, heat } from '../hooks/tree'

const HOME = '/home/u'
const TRANSCRIPT = `${HOME}/.claude/projects/p/s.jsonl`

const AT = '2026-12-14T01:00:00.000Z'
const edit = (filePath: string, lines: string[]) =>
  JSON.stringify({
    type: 'user',
    timestamp: AT,
    toolUseResult: { filePath, structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines }] },
  })
const create = (filePath: string, content: string) =>
  JSON.stringify({ type: 'user', toolUseResult: { type: 'create', filePath, content, structuredPatch: [] } })

const LINES = [
  edit(`${HOME}/Code/app/src/a.ts`, [' ctx', '-x', '+y', '+z']),
  JSON.stringify({ type: 'user', toolUseResult: { file: { filePath: `${HOME}/x.ts` } } }),
  create(`${HOME}/Code/app/README.md`, 'a\nb\nc\n'),
  edit(`${HOME}/Code/app/src/a.ts`, ['-q', '+r']),
]
// The last line has no newline yet: the scan must wait for it.
const TEXT = LINES.join('\n') + '\n' + edit(`${HOME}/Code/app/late.ts`, ['+1'])

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text) as unknown as { toBase64: () => string }
  return bytes.toBase64()
}

const BAND = {
  plugin: 'edit-tree',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 5,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 5 },
    view: {},
  },
} as const
const PANE = {
  plugin: 'edit-tree',
  component: 'Pane',
  requestId: 'edit-tree',
  props: {
    title: 'Edited files',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('a transcript line becomes a change', () => {
  expect(changeFromLine(LINES[0] ?? '')).toEqual({
    path: `${HOME}/Code/app/src/a.ts`,
    added: 2,
    removed: 1,
    at: AT,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' ctx', '-x', '+y', '+z'] }],
  })
  expect(changeFromLine(LINES[1] ?? '')).toBe(null)
  expect(changeFromLine(LINES[2] ?? '')).toEqual({
    path: `${HOME}/Code/app/README.md`,
    added: 3,
    removed: 0,
    at: '',
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, lines: ['+a', '+b', '+c'] }],
  })
  expect(changeFromLine('{"structuredPatch": [')).toBe('invalid')
})

test('the tree joins single folders and sorts by lines changed', () => {
  const top = buildTree(
    {
      [`${HOME}/Code/app/src/a.ts`]: { edits: 2, added: 3, removed: 2 },
      [`${HOME}/Code/app/README.md`]: { edits: 1, added: 3, removed: 0 },
    },
    HOME,
  )
  expect(top.name).toBe('~/Code/app')
  expect(top.edits).toBe(3)
  expect(top.children.map(c => c.name)).toEqual(['src', 'README.md'])
  expect(heat(0)).toBe('#4a6fa5')
  expect(heat(1)).toBe('#e5484d')
})

test('a Bash command names the files it may write', () => {
  const paths = candidatePaths(
    `cd ~/proj && sed -i 's/a/b/' notes.md; cp x.txt "/home/u/My Notes/" && rm -rf build/ && curl https://x.org/a.json > $OUT/y.json`,
    '/start',
    HOME,
  )
  expect(paths).toContain(`${HOME}/proj/notes.md`)
  expect(paths).toContain('/start/notes.md')
  expect(paths).toContain(`${HOME}/proj/x.txt`)
  expect(paths).toContain(`${HOME}/My Notes`)
  expect(paths).toContain(`${HOME}/proj/build`)
  expect(paths.some(p => p.includes('x.org') || p.includes('$') || p.endsWith('-rf'))).toBe(false)
  expect(withFolderTargets(['/a/x.txt', '/d'], new Set(['/d']))).toEqual(['/a/x.txt', '/d/x.txt'])
})

test('line counts match a unified diff', () => {
  expect(lineDiff(['a', 'b', 'c'], ['a', 'x', 'c'])).toEqual({ added: 1, removed: 1, isExact: true })
  expect(lineDiff(['a', 'c'], ['a', 'b', 'c'])).toEqual({ added: 1, removed: 0, isExact: true })
  expect(lineDiff(['a', 'b', 'c', 'd'], ['b', 'a', 'd'])).toEqual({ added: 1, removed: 2, isExact: true })
  const big = Array.from({ length: 6000 }, (_, i) => `line ${i}`)
  const moved = big.map((line, i) => (i % 2 === 0 ? `${line} new` : line))
  expect(lineDiff(big, moved)).toEqual({ added: 3000, removed: 3000, isExact: false })
  expect(compare('/f', { kind: 'absent' }, { kind: 'text', text: 'a\nb\n', lines: ['a', 'b'] })).toEqual({
    path: '/f',
    added: 2,
    removed: 0,
  })
  expect(compare('/f', { kind: 'opaque', size: 1, mtimeMs: 1 }, { kind: 'opaque', size: 1, mtimeMs: 1 })).toBe(null)
})

type TestOn = Parameters<TestBody>[1]

// Stands in for the engine. `text` is the transcript; null is a new session that has not written one yet.
// `disk` holds the other files, by absolute path; `dirs` the folders.
function stubEngine(on: TestOn, text: string | null, disk = new Map<string, string>(), dirs = new Set<string>()) {
  const seen = {
    isPaneUp: false,
    opened: [] as string[][],
    openerEnvs: [] as Record<string, string>[],
    toasts: [] as string[],
    logs: [] as string[],
    textReads: [] as string[],
    writes: [] as string[],
  }
  const pathOf = (e: unknown) => (e as { path: string }).path
  on('session.info', () => ({ value: { transcriptPath: TRANSCRIPT, configRoot: '' } }))
  on('session.cwd', () => ({ value: `${HOME}/start` }))
  on('fs.exists', (_, e) => ({
    value: pathOf(e) === TRANSCRIPT ? text !== null : disk.has(pathOf(e)) || dirs.has(pathOf(e)),
  }))
  on('fs.stat', (_, e) => {
    const path = pathOf(e)
    if (dirs.has(path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    const body = path === TRANSCRIPT ? text : disk.get(path)
    // A `deny` rejects the call, as the host does for a missing file.
    if (body === null || body === undefined) return { deny: `stat ${path} failed: ENOENT` }
    return { value: { kind: 'file', size: new TextEncoder().encode(body).length, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', (_, e) => {
    const args = e as unknown as { path: string; as?: string; offset?: number; length?: number }
    if (args.as !== 'bytes') {
      seen.textReads.push(args.path)
      return { value: disk.get(args.path) ?? '' }
    }
    const bytes = new TextEncoder().encode(text ?? '')
    const offset = args.offset ?? 0
    const slice = bytes.slice(offset, offset + (args.length ?? bytes.length))
    return { value: { base64: toBase64(new TextDecoder().decode(slice)) } }
  })
  on('fs.write', (_, e) => {
    const args = e as unknown as { path: string; text: string; ifVersion?: number }
    seen.writes.push(args.path)
    if (args.ifVersion === 0 && disk.has(args.path)) return { value: { isSet: false, version: 1 } }
    disk.set(args.path, args.text)
    return { value: args.ifVersion === undefined ? undefined : { isSet: true, version: 1 } }
  })
  on('ui.panes', () => ({
    value: seen.isPaneUp
      ? [{ id: 'edit-tree', title: 'Edited files', isShown: true, isFocused: false, isPlaced: true }]
      : [],
  }))
  on('ui.open', () => {
    seen.isPaneUp = true
    return { value: { isPlaced: true } }
  })
  on('command.register', () => ({ value: { command: 'edit-tree' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', (_, e) => {
    const run = e as unknown as { argv: string[]; init?: { env?: Record<string, string> } }
    const argv = [...run.argv]
    const stdout = argv[0] === 'printenv' ? `${HOME}\n` : 'u\n'
    if (argv[0] !== 'printenv') {
      seen.opened.push(argv)
      seen.openerEnvs.push({ ...run.init?.env })
    }
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push((e as unknown as { text: string }).text)
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    seen.logs.push((e as unknown as { text: string }).text)
    return { value: undefined }
  })
  return seen
}

const TURN = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('a new session without a transcript shows no button and logs no error', async ($, on) => {
  const seen = stubEngine(on, null)
  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.turn.complete(TURN)

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Button' })).toBeUndefined()
  await band.unmount()
  expect(seen.logs.filter(line => line.includes('edit-tree'))).toEqual([])
})

test('band and pane show the edited files from the transcript', { options: { textOpener: ' subl -n ' } }, async ($, on) => {
  const seen = stubEngine(on, TEXT, new Map([[`${HOME}/Code/app/README.md`, 'a\nb\nc\n']]))

  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.turn.complete(TURN)

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const line = await band.find({ type: 'Text', text: /files edited/ })
  expect(line?.text).toMatch(/2 files edited \+6 -2/)
  await band.press({ key: 'toggle' })
  expect(seen.isPaneUp).toBe(true)
  await band.unmount()

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /~\/Code\/app/ }))?.text).toMatch(/▾ ~\/Code\/app\//)
  expect((await pane.find({ type: 'Text', text: /README\.md/ }))?.text).toMatch(/\+3 -0 ×1/)
  expect(await pane.find({ type: 'Text', text: /a\.ts/ })).toBeUndefined()
  await pane.press({ key: 'dir:1' })
  expect((await pane.find({ type: 'Text', text: /a\.ts/ }))?.text).toMatch(/\+3 -2 ×2/)
  expect(await pane.find({ type: 'Text', text: /late\.ts/ })).toBeUndefined()
  await pane.press({ key: 'file:3' })
  expect(seen.opened[0]?.[1]).toMatch(/bin\/open-file\.sh$/)
  expect(seen.opened[0]?.[2]).toBe(`${HOME}/Code/app/README.md`)
  expect(seen.toasts).toContain(`Opened ${HOME}/Code/app/README.md with u`)
  expect(seen.openerEnvs[0]).toEqual({ EDIT_TREE_TEXT_OPENER: 'subl -n', EDIT_TREE_FILE_OPENER: '' })
  await pane.unmount()
})

test('a Bash command that changes files shows in the band; secrets are not read', async ($, on) => {
  const notes = `${HOME}/proj/notes.md`
  const made = `${HOME}/proj/out/new.txt`
  const env = `${HOME}/proj/.env`
  const disk = new Map([
    [notes, 'a\nb\nc\n'],
    [env, 'K=1\n'],
  ])
  const seen = stubEngine(on, '', disk, new Set([`${HOME}/proj/out`]))
  on('tool.call', () => {
    disk.set(notes, 'a\nx\nc\nd\n')
    disk.set(made, 'one\ntwo\n')
    disk.set(env, 'K=22\n')
    return { result: {} }
  })

  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: `cd ~/proj && python3 fix.py notes.md .env && cp /src/new.txt out/` })
  await $.tool.call({ tool: 'Bash', command: 'sleep 1 > ~/proj/later.txt', run_in_background: true })
  await $.turn.complete(TURN)

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /files edited/ }))?.text).toMatch(/3 files edited \+4 -1/)
  await band.unmount()
  expect(seen.textReads).not.toContain(env)
  expect(seen.textReads.filter(p => p === notes).length).toBe(2)
  expect(disk.get(beforePath(TRANSCRIPT, notes))).toBe('a\nb\nc\n')
  expect(disk.get(beforePath(TRANSCRIPT, made))).toBe('')
  expect(disk.has(beforePath(TRANSCRIPT, env))).toBe(false)
})

test('a file moved away since the edit says so first', async ($, on) => {
  const seen = stubEngine(on, TEXT)
  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.turn.complete(TURN)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Open src first, as above, so README.md is row 3.
  await pane.press({ key: 'dir:1' })
  await pane.press({ key: 'file:3' })
  expect(seen.opened).toEqual([])
  expect(seen.toasts).toContain(`Moved or deleted since the edit: ${HOME}/Code/app/README.md`)
  await pane.unmount()
})

test('a diff compares the file now with its copy from before the first edit', async ($, on) => {
  const file = `${HOME}/Code/app/README.md`
  const disk = new Map([[file, 'a\nb\n']])
  const seen = stubEngine(on, TEXT, disk)
  on('tool.call', () => {
    disk.set(file, 'a\nb\nc\n')
    return { result: {} }
  })
  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Edit', file_path: file, old_string: 'b', new_string: 'b\nc' })
  // A second edit keeps the first copy.
  await $.tool.call({ tool: 'Edit', file_path: file, old_string: 'c', new_string: 'd' })
  await $.turn.complete(TURN)
  const before = beforePath(TRANSCRIPT, file)
  expect(before).toBe(`${HOME}/.claude/projects/p/s/edit-tree/before${file}`)
  expect(disk.get(before)).toBe('a\nb\n')

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'dir:1' })
  await pane.press({ key: 'diff:3' })
  const ran = seen.opened.at(-1) ?? []
  expect(ran[1]).toMatch(/bin\/open-diff\.sh$/)
  expect(ran.slice(2)).toEqual([before, file, `${HOME}/.claude/projects/p/s/edit-tree/diffs${file}.diff`])
  await pane.unmount()
})

test('without a copy from before, the diff lists each edit of the transcript', async ($, on) => {
  const file = `${HOME}/Code/app/src/a.ts`
  const disk = new Map([[file, 'y\nz\n']])
  const seen = stubEngine(on, TEXT, disk)
  await $.session.start({ cwd: HOME, surface: 'terminal', isInteractive: true })
  await $.turn.complete(TURN)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'dir:1' })
  await pane.press({ key: 'diff:2' })
  const out = `${HOME}/.claude/projects/p/s/edit-tree/diffs${file}.diff`
  expect(disk.get(out)).toBe(
    editListing(file, [
      { path: file, added: 2, removed: 1, at: AT, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' ctx', '-x', '+y', '+z'] }] },
      { path: file, added: 1, removed: 1, at: AT, hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: ['-q', '+r'] }] },
    ]),
  )
  expect(disk.get(out)).toMatch(/# Edit 2 of 2/)
  expect(seen.opened.at(-1)?.slice(1)).toEqual([expect.stringMatching(/bin\/open-file\.sh$/), out])
  await pane.unmount()
})
