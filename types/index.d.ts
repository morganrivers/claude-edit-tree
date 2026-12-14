export type FileEdits = { edits: number; added: number; removed: number }

declare module 'claude-code' {
  interface PluginState {
    'edit-tree': {
      files: Shaped<Record<string, FileEdits>>
      toggled: Shaped<string[]>
      isOpen: boolean
      home: string
      bashFiles: Shaped<Record<string, FileEdits>>
    }
  }
}
