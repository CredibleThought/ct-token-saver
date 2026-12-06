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
| `/ct-prune` · `/ct-prune on` | | Removes old screenshots now, keeping the newest 3 · turns auto-remove on or off |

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
- **Screenshot guidance and counts** (while Headroom is on): browser and desktop control send many screenshots, each costing about width × height / 750 input tokens and re-read on every later request. A short system-prompt section steers Claude to page text, the accessibility tree or find tools when it only needs to read or locate something, to a `scale` of about 0.5 for overview shots, and away from screenshots that only confirm a successful action. Screenshots are never shrunk after the fact: Claude picks click positions from the image, so a resized copy would make clicks miss. The pane counts screenshots, their tokens, how many are still in the conversation and the image tokens later requests re-read.
- **Removing old screenshots**: old screenshots are rarely needed again, since the screen has changed. `/ct-prune` or the pane's button replaces every screenshot but the newest 3 with a one-line note, once the current turn ends (in the desktop app and other SDK sessions this shows as a `/compact` run that makes no summary), so later requests stop re-reading them. The images are kept in memory for the session (the newest 40; screenshots from before a restart or a plugin reload can't be removed): Claude can get one back with the `screenshot_retrieve` tool if it truly needs it. Auto-remove (off by default) does the same whenever screenshots in the conversation pass ~20k tokens. Each removal rewrites the conversation, so the next request writes the prompt cache afresh (about 1.25× input price for the rest of the conversation once); that is why it runs only past a threshold or when asked, not after every screenshot.
- **Context and auto-compact window**: the pane shows how full the context is and where Claude Code will auto-compact (by default close to the model's 1M window). The `auto` / `400k` / `200k` choices in its drop list, or asking Claude ("set the compact window to 200k"), run Claude Code's own `/autocompact`, which saves the window in your user settings for the current model. A smaller window makes each request cheaper, since every request re-reads the whole conversation from the cache, but compaction comes sooner, costs a summary and keeps less detail. In screenshot-heavy sessions, removing old screenshots is usually the better first step.
- **The pane** opens in a simple view: the session total with a bar splitting it between Caveman and Headroom, ring gauges for cache hit rate, context used and tool output cut (in the desktop app, VS Code and mobile; the terminal shows the bars alone), and one coloured bar per section. Caveman level, Headroom mode and the auto-compact window are drop lists in line with each section's title (the mobile app, which may not draw drop lists, keeps rows of buttons). Bars turn amber and red as the cache hit rate drops or the context nears auto-compact. **Show details** adds the figures behind each bar, legends, explanations and recent compressions. In detail it shows session and all-time totals, the prompt cache hit rate (session and last turn), and recent compressions. Under Headroom it also shows how much tool output was checked (so a small saving reads as little to cut, not a fault) and the cut tokens that later requests no longer re-read. Those re-reads are cache reads, billed at about a tenth of the input price, so they are listed apart from the main total. The status line shows the running total and the session's cache hit rate. Where the app can't draw panes (cloud chats in the desktop app), use the commands above.

Your level, mode and all-time total persist across sessions.

## Credits

Independent plugin, not affiliated with either project it borrows ideas from:

- [caveman](https://github.com/JuliusBrussee/caveman) by Julius Brussee: the terse-reply style and its levels.
- [Headroom](https://github.com/headroomlabs-ai/headroom): context compression for LLM tool output. This plugin reimplements a small part of the idea in TypeScript; it does not use Headroom's code.

MIT licensed.
