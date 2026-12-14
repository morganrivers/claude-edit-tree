export type FileEdits = { edits: number; added: number; removed: number }

// One change and its time: an ISO time in UTC, or '' when unknown.
export type TimedChange = { path: string; added: number; removed: number; at: string }

// A message the person sent: typed, queued, or sent while Claude worked.
export type Prompt = { at: string; text: string }

// A commit on a repository's checked-out branch that touches an edited file.
export type Commit = { sha: string; short: string; at: string; subject: string }

// Where the summed changes start: the whole session, the last `count` prompts, or a commit.
export type Since = { kind: 'all' } | { kind: 'prompts'; count: number } | { kind: 'commit'; sha: string }

declare module 'claude-code' {
  interface PluginState {
    'edit-tree': {
      changes: Shaped<TimedChange[]>
      toggled: Shaped<string[]>
      isOpen: boolean
      home: string
      // Bash changes as version 0.2.0 kept them, without times: read, never written.
      bashFiles: Shaped<Record<string, FileEdits>>
      bashChanges: Shaped<TimedChange[]>
      prompts: Shaped<Prompt[]>
      commits: Shaped<Commit[]>
      since: Shaped<Since>
    }
  }
}
