import type { EngineInterface } from 'claude-code'

import type { Commit } from '../types'
import { LOG_FORMAT, parseLog } from './timeline'

const parent = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'

// The repository that holds `dir`: the nearest folder with a .git entry (a folder, or a file in a worktree).
// `known` keeps the answer for every folder walked, so each folder is looked at once per load.
export async function repoRoot(
  $: EngineInterface,
  dir: string,
  known: Map<string, string | null>,
): Promise<string | null> {
  const walked: string[] = []
  let root: string | null = null
  for (let at = dir; ; at = parent(at)) {
    const cached = known.get(at)
    if (cached !== undefined) {
      root = cached
      break
    }
    walked.push(at)
    if (await $.fs.exists(`${at}/.git`)) {
      root = at
      break
    }
    if (at === '/') break
  }
  for (const at of walked) known.set(at, root)
  return root
}

// Commits on each repository's checked-out branch since `since` that touch one of `paths`, oldest first.
// A repository whose git log fails is passed to `onError` and left out.
export async function commitsTouching(
  $: EngineInterface,
  paths: readonly string[],
  since: string,
  known: Map<string, string | null>,
  onError: (root: string, why: string) => void,
): Promise<Commit[]> {
  const byRoot = new Map<string, string[]>()
  for (const path of paths) {
    const root = await repoRoot($, parent(path), known)
    if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), path.slice(root === '/' ? 1 : root.length + 1)])
  }
  const seconds = Math.floor(Date.parse(since) / 1000)
  if (!Number.isInteger(seconds)) throw new Error(`edit-tree: not a time: ${since}`)
  const found = new Map<string, Commit>()
  for (const [root, rel] of byRoot) {
    const argv = ['git', '--literal-pathspecs', '-C', root, 'log', 'HEAD', `--since=@${seconds}`, `--format=${LOG_FORMAT}`]
    const ran = await $.process.run([...argv, '--', ...rel])
    if (ran.exitCode !== 0 || ran.isStdoutTruncated) {
      onError(root, ran.isStdoutTruncated ? 'its output was cut' : ran.stderr.trim())
      continue
    }
    // Worktrees of one repository share commits: each is kept once.
    for (const commit of parseLog(ran.stdout)) found.set(commit.sha, commit)
  }
  return [...found.values()].sort((a, b) => a.at.localeCompare(b.at))
}
