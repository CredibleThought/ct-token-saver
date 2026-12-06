export type CavemanLevel =
  | 'off'
  | 'lite'
  | 'full'
  | 'ultra'
  | 'wenyan-lite'
  | 'wenyan-full'
  | 'wenyan-ultra'

export type HeadroomMode = 'off' | 'safe' | 'aggressive'

export type Savings = {
  cavemanTurns: number
  cavemanOutputTokens: number
  cavemanSaved: number
  headroomCalls: number
  headroomBefore: number
  headroomAfter: number
  headroomRetrieved: number
  // Tool output Headroom examined, whether or not it cut anything.
  headroomChecked: number
  // Cut tokens later requests would have re-read from the prompt cache.
  headroomRereads: number
}

// Main-thread tokens Headroom cut that are still in the conversation.
// `pending` has not yet been sent once; `sent` is re-read on each request.
export type Residue = {
  pending: number
  sent: number
}

// Prompt-cache input tokens for the main thread, summed over the session,
// plus the last turn's hit rate.
export type Cache = {
  turns: number
  read: number
  written: number
  uncached: number
  lastPct: number | null
}

// Screenshots (image blocks in tool output) in the main thread this
// session. `pending` and `sent` work as in Residue: image tokens still in
// the conversation, not yet sent once, and re-read on each request.
export type Shots = {
  count: number
  tokens: number
  pending: number
  sent: number
  // Image tokens later requests re-read from the prompt cache.
  rereads: number
  // Screenshots taken out of the conversation by pruning, and their tokens.
  pruned: number
  prunedTokens: number
}

// The context window and Claude Code's own auto-compact setting, as
// $.session.usage() reports them after each turn.
export type Ctx = {
  // Input tokens the last response was answered over; null before one.
  tokens: number | null
  // The model's context window.
  window: number
  // The window auto-compaction measures against, and the token count it
  // runs at; null when unknown or auto-compaction is off.
  compactWindow: number | null
  threshold: number | null
  isAutoCompactOn: boolean
  // Who set the compaction window: auto, model-default, settings, env, ...
  source: string | null
}

export type Compression = {
  id: string
  tool: string
  label: string
  before: number
  after: number
}

declare module 'claude-code' {
  interface PluginState {
    'ct-token-saver': {
      level: CavemanLevel
      headroom: HeadroomMode
      session: Savings
      lifetime: Savings
      recent: Compression[]
      cache: Cache
      residue: Residue
      shots: Shots
      autoPrune: boolean
      ctx: Ctx
      // What Claude Code's /autocompact answered to the last window change.
      windowReply: string | null
      // The pane shows its full figures and explanations, not the simple view.
      detailed: boolean
    }
  }
}
