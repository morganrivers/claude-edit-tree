# edit-tree

A Claude Code mod that shows which files Claude changed in the current session.

A row above the prompt counts the files and lines Claude changed. Click it, or type `/edit-tree`, to open a pane with a tree of those files. Each file and folder shows lines added, lines removed and the number of edits. Colour shows how much each file changed.

- Click a file name to open the file.
- Click `diff` next to a file to open its diff: the file now, against its copy from before Claude's first change in this session.

## Show only recent changes

The top of the pane has a timeline of the session. Each `●` is a prompt you sent, oldest at the left. Each `◆` is a commit, on the checked-out branch, that touches a file Claude changed. Click a mark to count only the changes made after it. The tree and its colours then show only those changes.

- `[` and `]` (or `◂ Older` and `Newer ▸`) move the start one mark back or forward.
- `a` (or `All`) shows the whole session again.
- The last 3 commits are listed under the timeline. Click one to show the changes since it.

The row above the prompt always counts the whole session.

It counts changes made by the Edit and Write tools, by subagents, and by Bash commands that name the files they change.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install edit-tree --marketplace morganrivers/claude-edit-tree
```

Answer `y` to add the marketplace, then press Enter to pick the user scope.

From a shell:

```
claude plugin install edit-tree --marketplace morganrivers/claude-edit-tree
```

In the desktop app: click + next to the prompt box, then Plugins, then Add marketplace with `morganrivers/claude-edit-tree`, then Add plugin.

## Settings

Type `/config` and search for "opener".

- **Opener for text files and diffs**: a command such as `code`, `subl` or `gedit`.
- **Opener for other files**: a command for images, PDFs and other binary files.

Empty means the system's default app: `xdg-open` on Linux, `open` on macOS.

## How diffs work

Before Claude first changes a file, the mod keeps a copy of it in the session's folder: `~/.claude/projects/<project>/<session>/edit-tree/before/`. The diff compares the file now with that copy. It includes changes you made yourself since.

The mod keeps no copy of binary files, files over 1 MB, or files whose names suggest secrets (such as `.env` or a name with "token"). For a file without a copy, `diff` lists the patch of each Edit and Write from the session transcript.

## Needs

Linux or macOS, with `bash`, `file` and `diff`.

## License

MIT
