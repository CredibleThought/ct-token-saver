# ct-token-saver

Cuts Claude's token usage two ways and shows how much you've saved.

## Install

At the prompt of a Claude Code session:

```
/plugin install ct-token-saver --marketplace CredibleThought/ct-token-saver
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```
claude plugin marketplace add CredibleThought/ct-token-saver
claude plugin install ct-token-saver@ct-token-saver
```

In the Claude desktop app: **Customize → Plugins → Add → Add marketplace**, enter `CredibleThought/ct-token-saver`, then install **ct-token-saver**.

## Upgrade

From a shell, refresh the marketplace so it sees the new version, then update the plugin:

```
claude plugin marketplace update ct-token-saver
claude plugin update ct-token-saver@ct-token-saver
```

Restart Claude Code (or start a new session in the desktop app) to load the new version. Your caveman level, headroom mode and all-time totals carry over.

## Commands

| Slash command | Typed (no slash) | Does |
| --- | --- | --- |
| `/ct-tokens` or `/ct-token-saver` | `tokens saved` | Shows the figures and opens the pane |
| `/ct-caveman <level>` | `caveman ultra` | Sets the reply level: `off`, `lite`, `full`, `ultra`, `wenyan-lite`, `wenyan-full`, `wenyan-ultra` |
| `/ct-headroom <mode>` | `headroom safe` | Sets output compression: `off`, `safe`, `aggressive` |

Asking in plain words ("set caveman to lite") works too. Typed forms are answered by the mod itself; slash forms cost one short reply.

## What it does

- **Caveman-style replies** add a terse-reply instruction to the system prompt at the level you pick. Savings are an estimate: actual output tokens against what the reply would likely have cost (`full` uses caveman's measured 65% cut; the other levels are estimates).
- **Headroom-style compression** shrinks tool output before Claude reads it:
  - **Bash** output: `safe` (default) strips ANSI codes, progress-bar redraws, trailing spaces, blank-line runs and repeated lines, and minifies JSON.
  - **Grep** results: lines from the same file are grouped under one path; long file lists are grouped by folder.
  - **Glob** file lists: grouped by folder.
  - **WebFetch** and **connector (MCP) output**, such as browser page text: the same clean-up as Bash.
  - `aggressive` also drops the middle of very long output and most items of big JSON arrays, always keeping error and warning lines. The original is kept so Claude can fetch it with the `headroom_retrieve` tool, and those tokens are subtracted from the savings.
  - Never touched: file reads and edits (Read, Edit, Write) and document connectors (Docs, Sheets, Drive, Notion, Confluence, Word, Excel), where Claude needs the exact text to edit.
- **The pane** shows session and all-time totals, level and mode buttons, the prompt cache hit rate (session and last turn), and recent compressions. Under Headroom it also shows how much tool output was checked (so a small saving reads as little to cut, not a fault) and the cut tokens that later requests no longer re-read. Those re-reads are cache reads, billed at about a tenth of the input price, so they are listed apart from the main total. The status line shows the running total and the session's cache hit rate. Where the app can't draw panes (cloud chats in the desktop app), use the commands above.

Your level, mode and all-time total persist across sessions.

## Credits

Independent plugin, not affiliated with either project it borrows ideas from:

- [caveman](https://github.com/JuliusBrussee/caveman) by Julius Brussee: the terse-reply style and its levels.
- [Headroom](https://github.com/headroomlabs-ai/headroom): context compression for LLM tool output. This plugin reimplements a small part of the idea in TypeScript; it does not use Headroom's code.

MIT licensed.
