import type { TranscriptEdit } from './tree'

// The mod keeps its files beside the session's transcript, in the folder that also holds its subagents.
export function sessionFolder(transcript: string): string {
  return transcript.replace(/\.jsonl$/, '')
}

// A copy of the file as it was before Claude's first change to it in this session.
export function beforePath(transcript: string, path: string): string {
  if (!path.startsWith('/')) throw new Error(`edit-tree: path is not absolute: ${path}`)
  return `${sessionFolder(transcript)}/edit-tree/before${path}`
}

// The diff opened for the file. Its name ends in the file's own name, so the editor's tab says which file.
export function diffPath(transcript: string, path: string): string {
  return `${sessionFolder(transcript)}/edit-tree/diffs${path}.diff`
}

const header = (h: TranscriptEdit['hunks'][number]) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`

// Without a copy from before the first change, the diff lists each edit's patch in time order.
export function editListing(path: string, edits: readonly TranscriptEdit[]): string {
  const sorted = [...edits].sort((a, b) => a.at.localeCompare(b.at))
  const out = [
    `# ${path}`,
    '# No copy of this file from before the first change in this session, so this lists the patch of each',
    '# Edit and Write in time order. Changes made by Bash commands are not in this list.',
  ]
  sorted.forEach((edit, i) => {
    out.push('', `# Edit ${i + 1} of ${sorted.length}${edit.at ? `, ${edit.at}` : ''}`, `--- ${path}`, `+++ ${path}`)
    for (const hunk of edit.hunks) out.push(header(hunk), ...hunk.lines)
  })
  return out.join('\n') + '\n'
}
