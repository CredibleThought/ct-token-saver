---
name: ct-prune
description: "Remove old screenshots from the conversation (ct-token-saver), keeping the newest three; 'on' or 'off' sets auto-remove."
argument-hint: "[on|off]"
disable-model-invocation: true
---

If `$ARGUMENTS` is `on` or `off`, call the `mcp__ct-token-saver__settings` tool with `{"autoprune": "$ARGUMENTS"}`. Otherwise call it with `{"prune": true}`. Do not call any other tool. Reply with exactly the text the tool returns and nothing else.
