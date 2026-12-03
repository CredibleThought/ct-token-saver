// Screenshot pruning: rebuilds the conversation with old screenshots
// replaced by a short stub. Pure: no `$`.
//
// A message handed back to the engine with its `handle` stands exactly as
// the engine has it, images included. One handed back without a handle is
// rebuilt from its role, text and tool blocks, which carry no images. So
// only the user messages holding an old screenshot's tool result lose their
// handle; every other message is passed through untouched.

import type { SessionMessage } from 'claude-code'

export type Pruned = {
  messages: SessionMessage[]
  // tool_use_ids whose screenshots were removed.
  removed: string[]
}

// `stubs` maps a tool_use_id whose screenshot should go to the text that
// replaces it.
export function pruneMessages(messages: readonly SessionMessage[], stubs: ReadonlyMap<string, string>): Pruned {
  const removed: string[] = []
  const out = messages.map(m => {
    const results = m.toolResults
    if (m.role !== 'user' || results === undefined || !results.some(r => stubs.has(r.tool_use_id))) return m
    return {
      role: m.role,
      text: m.text,
      toolUses: [],
      toolResults: results.map(r => {
        const stub = stubs.get(r.tool_use_id)
        if (stub === undefined) return r
        removed.push(r.tool_use_id)
        return {
          tool_use_id: r.tool_use_id,
          isError: r.isError,
          text: r.text === '' ? stub : `${r.text}\n${stub}`,
        }
      }),
    } satisfies SessionMessage
  })
  return { messages: out, removed }
}

// The ids of screenshots to remove: every one still in the conversation
// except the newest `keep`. `live` is oldest first.
export function toRemove<T>(live: readonly T[], keep: number): T[] {
  return live.slice(0, Math.max(0, live.length - Math.max(0, keep)))
}
