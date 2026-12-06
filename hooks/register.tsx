import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Cache, CavemanLevel, Compression, Ctx, HeadroomMode, Residue, Savings, Shots } from '../types'
import { slice, tokens } from './compress'
import { findShots, SCREENSHOT_PROMPT } from './images'
import { pruneMessages, toRemove } from './prune'
import { isCompressible, labelOf, squeeze } from './tools'

const PLUGIN = 'ct-token-saver'
const PANE = 'ct-token-saver'
const PANE_TITLE = 'Token saver'
const RETRIEVE = 'headroom_retrieve'
const RETRIEVE_TOOL = `mcp__${PLUGIN}__${RETRIEVE}`
const SHOT_RETRIEVE = 'screenshot_retrieve'
const SHOT_RETRIEVE_TOOL = `mcp__${PLUGIN}__${SHOT_RETRIEVE}`
const OWN_TOOL = /^mcp__ct-token-saver__/

// Pruning keeps the newest screenshots; auto-prune runs once this many
// image tokens are in the conversation.
const KEEP_SHOTS = 3
const AUTO_PRUNE_AT = 20_000
// Screenshots whose images stay retrievable; older ones keep only their stub.
const ARCHIVE_IMAGES = 40

const LEVELS: readonly CavemanLevel[] = [
  'off',
  'lite',
  'full',
  'ultra',
  'wenyan-lite',
  'wenyan-full',
  'wenyan-ultra',
]
const MODES: readonly HeadroomMode[] = ['off', 'safe', 'aggressive']

// Share of output tokens each level is assumed to cut, against a normal
// reply. `full` is caveman's measured 65%; the others are estimates.
const CUT: Record<CavemanLevel, number> = {
  off: 0,
  lite: 0.3,
  full: 0.65,
  ultra: 0.75,
  'wenyan-lite': 0.5,
  'wenyan-full': 0.7,
  'wenyan-ultra': 0.8,
}

const ZERO: Savings = {
  cavemanTurns: 0,
  cavemanOutputTokens: 0,
  cavemanSaved: 0,
  headroomCalls: 0,
  headroomBefore: 0,
  headroomAfter: 0,
  headroomRetrieved: 0,
  headroomChecked: 0,
  headroomRereads: 0,
}

// Totals stored by an earlier version lack the newer fields.
const whole = (s: Partial<Savings>): Savings => ({ ...ZERO, ...s })

const level = atom({ plugin: 'ct-token-saver', key: 'level' } as const, 'full' as CavemanLevel)
const headroom = atom({ plugin: 'ct-token-saver', key: 'headroom' } as const, 'safe' as HeadroomMode)
const session = atom({ plugin: 'ct-token-saver', key: 'session' } as const, ZERO)
const lifetime = atom({ plugin: 'ct-token-saver', key: 'lifetime' } as const, ZERO)
const recent = atom({ plugin: 'ct-token-saver', key: 'recent' } as const, [] as Compression[])

const NO_CACHE: Cache = { turns: 0, read: 0, written: 0, uncached: 0, lastPct: null }
const cache = atom({ plugin: 'ct-token-saver', key: 'cache' } as const, NO_CACHE)
const NO_RESIDUE: Residue = { pending: 0, sent: 0 }
const residue = atom({ plugin: 'ct-token-saver', key: 'residue' } as const, NO_RESIDUE)
const NO_SHOTS: Shots = { count: 0, tokens: 0, pending: 0, sent: 0, rereads: 0, pruned: 0, prunedTokens: 0 }
const shots = atom({ plugin: 'ct-token-saver', key: 'shots' } as const, NO_SHOTS)
const autoPrune = atom({ plugin: 'ct-token-saver', key: 'autoPrune' } as const, false)
const NO_CTX: Ctx = { tokens: null, window: 0, compactWindow: null, threshold: null, isAutoCompactOn: true, source: null }
const ctx = atom({ plugin: 'ct-token-saver', key: 'ctx' } as const, NO_CTX)
const detailed = atom({ plugin: 'ct-token-saver', key: 'detailed' } as const, false)
const windowReply = atom({ plugin: 'ct-token-saver', key: 'windowReply' } as const, null as string | null)

// Auto-compact window choices offered in the pane, as /autocompact takes them.
const WINDOWS = ['auto', '400k', '200k'] as const
type WindowChoice = (typeof WINDOWS)[number]
const WINDOW_TOKENS: Record<Exclude<WindowChoice, 'auto'>, number> = { '400k': 400_000, '200k': 200_000 }
const SOURCE_LABEL: Record<string, string> = {
  auto: "the model's limit",
  'model-default': "the model's default",
  settings: 'your setting',
  env: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW, which the buttons cannot override',
  clientdata: 'auto: tuned for your account',
  experiment: 'auto: set by an experiment',
  'unknown-model': 'default for an unrecognised model',
}

// One sentence on the context and auto-compaction, for the text answer.
function contextLine(c: Ctx): string {
  if (c.window === 0) return ''
  const used = c.tokens === null ? '' : ` Context: ${fmt(c.tokens)} of ${fmt(c.window)}.`
  if (!c.isAutoCompactOn) return `${used} Auto-compact is off.`
  return `${used} Auto-compacts at ~${c.threshold === null ? '?' : fmt(c.threshold)} tokens (window ${c.compactWindow === null ? '?' : fmt(c.compactWindow)}, ${SOURCE_LABEL[c.source ?? ''] ?? 'unknown'}).`
}

// Sources the `auto` setting resolves to: the model's limit or default,
// or a window tuned for the account or by an experiment (which can be
// smaller than the model's limit, such as 400k).
const AUTO_SOURCES = new Set(['auto', 'model-default', 'clientdata', 'experiment', 'unknown-model'])

// Which pane choice the current window matches, if any. A window set by
// the environment variable matches none: the buttons can't change it.
function windowChoice(c: Ctx): WindowChoice | undefined {
  if (c.source === 'env') return undefined
  if (AUTO_SOURCES.has(c.source ?? '')) return 'auto'
  const hit = (Object.keys(WINDOW_TOKENS) as Exclude<WindowChoice, 'auto'>[]).find(k => WINDOW_TOKENS[k] === c.compactWindow)
  return hit
}

// Reads the window and Claude Code's auto-compact threshold. The summary
// breakdown is estimated locally and sends no request.
async function refreshCtx($: EngineInterface) {
  const u = await $.session.usage({ breakdown: 'summary' })
  const b = u.context.breakdown
  await update($, ctx, () => ({
    tokens: u.context.tokens ?? null,
    window: u.context.window,
    compactWindow: b?.rawMaxTokens ?? null,
    threshold: b?.isAutoCompactEnabled === false ? null : (b?.autoCompactThreshold ?? null),
    isAutoCompactOn: b?.isAutoCompactEnabled ?? true,
    source: b?.autocompactSource ?? null,
  }))
}

// Sets Claude Code's own auto-compact window through its /autocompact
// command, so the mod keeps no threshold of its own.
async function setWindow($: EngineInterface, choice: WindowChoice): Promise<string> {
  const ran = await $.command.run({ command: 'autocompact', args: choice } as never)
  await refreshCtx($)
  const reply = ran.text ?? `Auto-compact window set to ${choice}.`
  // Kept in the pane: it says when an override stops the change.
  await update($, windowReply, () => reply)
  return reply
}

// From a tool call, which holds the turn the command would wait on: run
// it once the session is idle and report with a toast.
function queueWindow($: EngineInterface, choice: WindowChoice): string {
  $.clock.after(0, () => {
    void setWindow($, choice).then(
      text => $.ui.toast(text),
      (err: unknown) => $.ui.log(`ct-token-saver: could not set the auto-compact window (${String(err)})`),
    )
  })
  return `Setting the auto-compact window to ${choice} once this turn ends.`
}

// A screenshot tool result, kept so pruning can find it and retrieval can
// bring it back. `liveUses` are the tool_use_ids whose results still hold
// it in the conversation (a retrieval adds one).
type Archived = {
  id: string
  label: string
  width: number
  height: number
  tokens: number
  images: { data: string; mimeType: string }[] | undefined
  liveUses: string[]
}

const stubText = (a: Archived) =>
  `[screenshot ${a.id} removed to save tokens: ${a.width}×${a.height}, ~${a.tokens} tokens, from ${a.label}. ` +
  `The screen has likely changed since. Call ${SHOT_RETRIEVE_TOOL} with id "${a.id}" only if you must see it again.]`

// Image tokens a pruned-away screenshot leaves the conversation: off what
// was sent first, then off what was not yet.
function dropLive(x: Shots, tokens: number): Shots {
  const fromSent = Math.min(x.sent, tokens)
  return { ...x, sent: x.sent - fromSent, pending: Math.max(0, x.pending - (tokens - fromSent)) }
}

// Share of input tokens the prompt cache served; null before any input.
function hitPct(read: number, written: number, uncached: number): number | null {
  const total = read + written + uncached
  return total > 0 ? Math.round((read / total) * 100) : null
}
const pct = (p: number | null) => (p === null ? '—' : `${p}%`)
const sessionPct = (c: Cache) => hitPct(c.read, c.written, c.uncached)

const LEVEL_RULES: Record<Exclude<CavemanLevel, 'off'>, string> = {
  lite: 'Level LITE: no filler or hedging. Keep articles and full sentences. Professional but tight.',
  full: 'Level FULL: drop articles, fragments OK, short synonyms. Classic caveman.',
  ultra:
    'Level ULTRA: also strip conjunctions where cause and effect stay unambiguous. One word when one word is enough. State each fact once.',
  'wenyan-lite':
    'Level WENYAN-LITE: semi-classical Chinese register. Drop filler and hedging but keep grammar structure.',
  'wenyan-full':
    'Level WENYAN-FULL: maximum classical terseness, fully 文言文: classical sentence patterns, subjects often omitted, classical particles (之/乃/為/其).',
  'wenyan-ultra':
    'Level WENYAN-ULTRA: extreme abbreviation while keeping classical Chinese feel. Maximum compression.',
}

function cavemanPrompt(l: Exclude<CavemanLevel, 'off'>): string {
  return [
    '# Caveman mode (token saver)',
    'Respond terse like smart caveman. All technical substance stays. Only fluff dies. Active every response until the user turns it off.',
    LEVEL_RULES[l],
    'Drop filler (just/really/basically/actually/simply), pleasantries (sure/certainly/happy to) and hedging. No narration before or between tool calls. No decorative tables or emoji. Quote only the shortest decisive line of an error log.',
    'Never drop not/never/no/only/except. Numbers, units, technical terms, code, API names, CLI commands and error strings stay exact. Code blocks unchanged. Do not invent abbreviations (cfg/impl/fn) and do not use arrows; they save no tokens.',
    "Reply in the user's language. Never name or announce the style.",
    'Write normal prose for anything persisted outside the chat: code, comments, commits, docs, PR text, files.',
    'Drop caveman for security warnings, irreversible-action confirmations, multi-step sequences where order could be misread, or when the user asks to clarify. Resume after.',
    'Pattern: [thing] [action] [reason]. [next step].',
  ].join('\n')
}

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

const headroomSaved = (s: Savings) =>
  Math.max(0, s.headroomBefore - s.headroomAfter - s.headroomRetrieved)
const totalSaved = (s: Savings) => s.cavemanSaved + headroomSaved(s)

// --- Pane graphics -------------------------------------------------------------

type Tone = 'good' | 'warn' | 'bad' | 'none'

// Theme keys for bars, so they follow the person's theme.
const TONE_COLOR: Record<Tone, string> = { good: 'success', warn: 'warning', bad: 'error', none: 'inactive' }
// Raw colours for the SVG gauges, drawn as an image outside the theme: mid
// tones that read on light and dark backgrounds alike.
const TONE_HEX: Record<Tone, string> = { good: '#3fa65a', warn: '#d29922', bad: '#e5534b', none: '#8b949e' }

const clampPct = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0)

// Higher is better (cache hit rate, share of tool output cut).
const toneUp = (p: number | null, good: number, warn: number): Tone =>
  p === null ? 'none' : p >= good ? 'good' : p >= warn ? 'warn' : 'bad'
// Lower is better (context used against where auto-compact runs).
const toneDown = (p: number | null, warn: number, bad: number): Tone =>
  p === null ? 'none' : p >= bad ? 'bad' : p >= warn ? 'warn' : 'good'

export type Gauge = { label: string; pct: number | null; tone: Tone }

const escapeXml = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

// A row of ring gauges, one per figure, as one SVG document.
export function gaugesSvg(gauges: readonly Gauge[]): string {
  const cell = 100
  const r = 30
  const stroke = 8
  const round = 2 * Math.PI * r
  const rings = gauges.map((g, i) => {
    const cx = i * cell + cell / 2
    const cy = 44
    const p = g.pct === null ? 0 : clampPct(g.pct)
    const dash = (p / 100) * round
    const hex = TONE_HEX[g.tone]
    return [
      `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#8b949e" stroke-opacity="0.25" stroke-width="${stroke}"/>`,
      p > 0
        ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${hex}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${round.toFixed(1)}" transform="rotate(-90 ${cx} ${cy})"/>`
        : '',
      `<text x="${cx}" y="${cy + 6}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="17" font-weight="600" fill="${hex}">${g.pct === null ? '—' : `${Math.round(p)}%`}</text>`,
      `<text x="${cx}" y="${cy + r + 22}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="12" fill="#8b949e">${escapeXml(g.label)}</text>`,
    ].join('')
  })
  const w = gauges.length * cell
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="104" viewBox="0 0 ${w} 104">${rings.join('')}</svg>`
}

const gaugesAlt = (gauges: readonly Gauge[]) =>
  gauges.map(g => `${g.label} ${g.pct === null ? 'no data yet' : `${Math.round(clampPct(g.pct))}%`}`).join(', ')

async function bump($: EngineInterface, fn: (s: Savings) => Savings) {
  await update($, session, s => fn(whole(s)))
  const all = await update($, lifetime, s => fn(whole(s)))
  await $.store.set('lifetime', all)
  await refreshStatus($)
}

async function refreshStatus($: EngineInterface) {
  const l = await read($, level)
  const m = await read($, headroom)
  const s = whole(await read($, session))
  const c = await read($, cache)
  $.ui.status(`caveman ${l} · headroom ${m} · saved ~${fmt(totalSaved(s))} tok · cache ${pct(sessionPct(c))}`)
}

async function setLevel($: EngineInterface, l: CavemanLevel) {
  await update($, level, () => l)
  await $.store.set('level', l)
  await refreshStatus($)
}

async function setMode($: EngineInterface, m: HeadroomMode) {
  await update($, headroom, () => m)
  await $.store.set('headroom', m)
  await refreshStatus($)
}

async function openPane($: EngineInterface): Promise<string> {
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
  return opened.isPlaced ? '' : ` (pane could not be shown here: ${opened.reason})`
}

// One place that answers "caveman <level>", "headroom <mode>" and
// "tokens saved" (each optionally led by "ct-"), whichever way they arrive: slash command, plain text, tool.
async function runSetting(
  $: EngineInterface,
  what: 'caveman' | 'headroom' | 'tokens-saved',
  rawArg: string,
): Promise<string> {
  const arg = rawArg.trim().toLowerCase()
  if (what === 'caveman') {
    if (arg === '') {
      return `Caveman is ${await read($, level)}. Levels: ${LEVELS.join(', ')}.`
    }
    const l = arg === 'stop' || arg === 'normal' ? 'off' : arg
    if (!(LEVELS as string[]).includes(l)) {
      return `Unknown caveman level "${arg}". Use one of: ${LEVELS.join(', ')}.`
    }
    await setLevel($, l as CavemanLevel)
    return `Caveman set to ${l}.`
  }
  if (what === 'headroom') {
    if (arg === '') {
      return `Headroom is ${await read($, headroom)}. Modes: ${MODES.join(', ')}.`
    }
    if (!(MODES as string[]).includes(arg)) {
      return `Unknown headroom mode "${arg}". Use one of: ${MODES.join(', ')}.`
    }
    await setMode($, arg as HeadroomMode)
    return `Headroom set to ${arg}.`
  }
  const note = await openPane($)
  const s = whole(await read($, session))
  const all = whole(await read($, lifetime))
  return (
    `Saved ~${fmt(totalSaved(s))} tokens this session ` +
    `(caveman ~${fmt(s.cavemanSaved)}, headroom ~${fmt(headroomSaved(s))}); ` +
    `~${fmt(totalSaved(all))} all time. Caveman: ${await read($, level)}, headroom: ${await read($, headroom)}.` +
    contextLine(await read($, ctx)) +
    note
  )
}

// Plain-text forms, for apps whose chat box only knows skills after "/":
// "caveman ultra", "!caveman ultra", "headroom safe", "tokens saved".
const TYPED = /^\s*[!/]?\s*(?:ct[ -])?(caveman|headroom|tokens[ -]?saved|token[ -]saver|(?<=ct[ -])tokens)\b\s*([\w-]*)\s*$/i

// --- Screenshot archive and pruning (module state: starts over on reload) ---

// Screenshots seen this session, oldest first (a retrieval moves one last).
const archive = new Map<string, Archived>()
const byUse = new Map<string, string>()
let nextShot = 1
const newShotId = () => `ss${nextShot++}`
// The instructions this mod's own compaction carries, so the compact hook
// knows to prune instead of letting core summarize.
const PRUNE_MARK = 'ct-token-saver: remove old screenshots'
let pruneQueued = false

const liveShots = () => [...archive.values()].filter(a => a.liveUses.length > 0)

async function setAutoPrune($: EngineInterface, isOn: boolean) {
  await update($, autoPrune, () => isOn)
  await $.store.set('autoPrune', isOn)
}

// Compacting is refused while a turn runs, so pruning waits for the turn
// to end, trying again every 2 s for up to a minute. Headless sessions (the
// desktop app, the SDK, -p) refuse a plugin's compaction outright and run
// one only as the /compact command, so there the mod runs that command,
// which is queued until the session is idle. Either way the compact hook below
// recognises PRUNE_MARK and prunes instead of summarizing.
function requestPrune($: EngineInterface): string {
  const old = toRemove(liveShots(), KEEP_SHOTS)
  if (old.length === 0) return `No old screenshots to remove (the newest ${KEEP_SHOTS} are kept).`
  if (!pruneQueued) {
    pruneQueued = true
    let tries = 0
    const attempt = async () => {
      tries++
      try {
        const r = await $.session.compact({ instructions: PRUNE_MARK })
        pruneQueued = false
        if (r.skip !== undefined) $.ui.toast(`Screenshots not removed: ${r.skip}`)
      } catch (err) {
        if (/headless/i.test(String(err))) {
          pruneQueued = false
          void $.command.run({ command: 'compact', args: PRUNE_MARK } as never).catch((e2: unknown) =>
            $.ui.log(`ct-token-saver: could not remove screenshots (${String(e2)})`),
          )
        } else if (tries < 30) $.clock.after(2000, () => void attempt())
        else pruneQueued = false
      }
    }
    $.clock.after(0, () => void attempt())
  }
  return `Removing ${old.length} old screenshots once this turn ends (the newest ${KEEP_SHOTS} stay).`
}

export const register: Register = on => {
  // Originals of lossy compressions, so the model can get them back.
  const stash = new Map<string, string>()
  let nextId = 1

  on('session.start', async ($, e, next) => {
    const storedLevel = await $.store.get('level')
    const storedMode = await $.store.get('headroom')
    const storedAll = await $.store.get('lifetime')
    if (typeof storedLevel === 'string' && (LEVELS as string[]).includes(storedLevel)) {
      await update($, level, () => storedLevel as CavemanLevel)
    }
    if (typeof storedMode === 'string' && (MODES as string[]).includes(storedMode)) {
      await update($, headroom, () => storedMode as HeadroomMode)
    }
    if (storedAll !== null && typeof storedAll === 'object' && !Array.isArray(storedAll)) {
      await update($, lifetime, () => ({ ...ZERO, ...(storedAll as Partial<Savings>) }))
    }
    if ((await $.store.get('autoPrune')) === true) await update($, autoPrune, () => true)

    await $.tool.register({
      name: RETRIEVE,
      description:
        'Get back tool output that Headroom compressed. Pass the id from a "[headroom: ... id=...]" note. Optional: from/to (1-based line range) or grep (regex) to fetch only part of it.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          from: { type: 'number' },
          to: { type: 'number' },
          grep: { type: 'string' },
        },
        required: ['id'],
      },
    })
    await $.tool.register({
      name: SHOT_RETRIEVE,
      description:
        'Get back a screenshot that ct-token-saver removed from the conversation. Pass the id from a "[screenshot ssN removed ...]" note. Use only when the old image is truly needed; take a fresh screenshot to see the screen as it is now.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    })
    await $.tool.register({
      name: 'settings',
      description:
        'ct-token-saver mod: set the caveman reply level and/or the headroom tool-output compression mode, or show tokens saved. Use when the user asks to change caveman level, headroom mode, or see token savings.',
      inputSchema: {
        type: 'object',
        properties: {
          caveman: { type: 'string', description: `Caveman level: ${LEVELS.join(', ')}. Empty string: report the current level.` },
          headroom: { type: 'string', description: `Headroom mode: ${MODES.join(', ')}. Empty string: report the current mode.` },
          show: { type: 'boolean', description: 'Open the savings pane and report totals' },
          prune: { type: 'boolean', description: `Remove old screenshots from the conversation, keeping the newest ${KEEP_SHOTS}; runs when the current turn ends` },
          compactwindow: { type: 'string', description: `Claude Code's auto-compact window: ${WINDOWS.join(', ')} (runs its /autocompact command; saved in user settings for the current model, all sessions)` },
          autoprune: { type: 'string', description: `"on" or "off": remove old screenshots by themselves once over ~${AUTO_PRUNE_AT / 1000}k image tokens` },
        },
      },
      isDeferred: false,
    })
    void $.ui.open({ id: PANE, title: PANE_TITLE })
    await refreshStatus($)

    const started = await next(e)
    await refreshCtx($).catch(() => undefined)
    return started
  })

  // Slash forms come from the plugin's skills (skills/*/SKILL.md), which
  // every app lists after "/"; they call the settings tool below.

  // The same settings typed as a plain message. The setting is applied here;
  // the prompt still goes through, with the answer attached, so the reply
  // shows it (the desktop app shows neither a dropped prompt's reason nor a toast).
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined) return next(e)
    const m = TYPED.exec(e.text)
    if (m === null) return next(e)
    const word = (m[1] ?? '').toLowerCase()
    const what = word === 'caveman' ? 'caveman' : word === 'headroom' ? 'headroom' : 'tokens-saved'
    const answer = (await runSetting($, what, m[2] ?? '')).replace(/ \(pane could not be shown here:.*\)$/, '')
    $.ui.toast(answer)
    return next({
      ...e,
      context: [
        ...(e.context ?? []),
        `[ct-token-saver mod] Already done, do not call any tool. Reply with exactly this line and nothing else:\n${answer}`,
      ],
    })
  })

  // And in plain words ("set caveman to lite"): the model calls this tool.
  on('tool.call', { tool: /^mcp__ct-token-saver__settings$/ }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const parts: string[] = []
    if (typeof input.caveman === 'string') parts.push(await runSetting($, 'caveman', input.caveman))
    if (typeof input.headroom === 'string') parts.push(await runSetting($, 'headroom', input.headroom))
    if (typeof input.autoprune === 'string') {
      const isOn = input.autoprune.trim().toLowerCase() === 'on'
      await setAutoPrune($, isOn)
      parts.push(`Auto-remove of old screenshots ${isOn ? 'on' : 'off'}.`)
    }
    if (typeof input.compactwindow === 'string') {
      const w = input.compactwindow.trim().toLowerCase()
      parts.push(
        (WINDOWS as readonly string[]).includes(w)
          ? queueWindow($, w as WindowChoice)
          : `Unknown window "${w}". Use one of: ${WINDOWS.join(', ')}.`,
      )
    }
    if (input.prune === true) parts.push(requestPrune($))
    if (parts.length === 0 || input.show === true) parts.push(await runSetting($, 'tokens-saved', ''))
    return { result: parts.join(' ') }
  })

  on('session.attach', async ($, e, next) => {
    void $.ui.open({ id: PANE, title: PANE_TITLE })
    return next(e)
  })

  // --- Caveman: system prompt + savings estimate -----------------------------

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const l = await read($, level)
    const m = await read($, headroom)
    const added = [
      ...(l === 'off' ? [] : [{ id: `${PLUGIN}:caveman`, text: cavemanPrompt(l), scope: 'session' as const }]),
      ...(m === 'off' ? [] : [{ id: `${PLUGIN}:screenshots`, text: SCREENSHOT_PROMPT, scope: 'session' as const }]),
    ]
    if (added.length === 0) return composed
    return { sections: [...composed.sections, ...added] }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const u = e.usage
    if (e.agentId === undefined && u !== undefined) {
      await update($, cache, c => ({
        turns: c.turns + 1,
        read: c.read + u.cache_read_input_tokens,
        written: c.written + u.cache_creation_input_tokens,
        uncached: c.uncached + u.input_tokens,
        lastPct: hitPct(u.cache_read_input_tokens, u.cache_creation_input_tokens, u.input_tokens) ?? c.lastPct,
      }))
      await refreshStatus($)
    }
    if (e.agentId === undefined) await refreshCtx($).catch(() => undefined)
    if (e.agentId === undefined && (await read($, autoPrune))) {
      const sh = await read($, shots)
      if (sh.pending + sh.sent >= AUTO_PRUNE_AT && toRemove(liveShots(), KEEP_SHOTS).length > 0) requestPrune($)
    }
    const l = await read($, level)
    const out = e.usage?.output_tokens ?? 0
    if (e.agentId === undefined && l !== 'off' && out > 0) {
      // What the reply would likely have cost without caveman.
      const saved = Math.round(out / (1 - CUT[l]) - out)
      await bump($, s => ({
        ...s,
        cavemanTurns: s.cavemanTurns + 1,
        cavemanOutputTokens: s.cavemanOutputTokens + out,
        cavemanSaved: s.cavemanSaved + saved,
      }))
    }
    return done
  })

  // --- Screenshots: count image blocks in connector output ------------------
  // Browser and desktop control tools are connectors (mcp__*).

  on('tool.call', { tool: /^mcp__/ }, async ($, e, next) => {
    const ran = await next(e)
    if (OWN_TOOL.test(String(e.tool))) return ran
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true) return ran
    const found = findShots(ran.result)
    if (found.length === 0) return ran
    const cost = found.reduce((sum, one) => sum + one.tokens, 0)
    const use = e.tool_use_id
    if (use !== undefined && use !== '') {
      const first = found[0] as (typeof found)[number]
      const id = newShotId()
      archive.set(id, {
        id,
        label: labelOf(String(e.tool), e as unknown as Record<string, unknown>),
        width: first.width,
        height: first.height,
        tokens: cost,
        images: found.map(f => ({ data: f.data, mimeType: f.mimeType })),
        liveUses: [use],
      })
      byUse.set(use, id)
      // Older images go; their stubs and counts stay.
      const kept = [...archive.values()].filter(a => a.images !== undefined)
      for (const a of kept.slice(0, Math.max(0, kept.length - ARCHIVE_IMAGES))) a.images = undefined
    }
    await update($, shots, x => ({
      ...x,
      count: x.count + found.length,
      tokens: x.tokens + cost,
      pending: x.pending + cost,
    }))
    return ran
  }).catch(($, e, next) =>
    // Counting failed: the output itself is untouched.
    next(e),
  )

  // --- Headroom: compress tool output, serve retrievals ----------------------

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const tool = String(e.tool)
    if (!isCompressible(tool) || ran.deny !== undefined || ran.isError === true) return ran
    const m = await read($, headroom)
    if (m === 'off') return ran

    const id = `hr${nextId}`
    const note = `\n[headroom: output compressed, id=${id}. Call ${RETRIEVE_TOOL} for the omitted parts]`
    const c = squeeze(tool, ran.result, m, note)
    if (c === undefined) return ran
    if (c.after >= c.before) {
      await bump($, s => ({ ...s, headroomChecked: s.headroomChecked + c.before }))
      return ran
    }

    nextId++
    if (c.isLossy) {
      stash.set(id, c.original)
      if (stash.size > 30) stash.delete(stash.keys().next().value as string)
    }
    const entry: Compression = {
      id,
      tool,
      label: labelOf(tool, e as unknown as Record<string, unknown>),
      before: c.before,
      after: c.after,
    }
    await update($, recent, list => [entry, ...list].slice(0, 8))
    await bump($, s => ({
      ...s,
      headroomCalls: s.headroomCalls + 1,
      headroomBefore: s.headroomBefore + c.before,
      headroomAfter: s.headroomAfter + c.after,
      headroomChecked: s.headroomChecked + c.before,
    }))
    if (e.agentId === undefined) {
      await update($, residue, r => ({ ...r, pending: r.pending + c.before - c.after }))
    }

    return { result: c.result as never }
  }).catch(($, e, next) =>
    // Compression failed: hand the model the untouched output.
    next(e),
  )

  on('tool.call', { tool: /^mcp__ct-token-saver__headroom_retrieve$/ }, async ($, e) => {
    // The tool's arguments ride on the event beside `tool` and `tool_use_id`.
    const input = e as unknown as Record<string, unknown>
    const id = String(input.id ?? '')
    const original = stash.get(id)
    if (original === undefined) {
      return { result: `No stored output for id "${id}" (it may have expired). Re-run the command instead.` }
    }
    const text = slice(original, {
      from: typeof input.from === 'number' ? input.from : undefined,
      to: typeof input.to === 'number' ? input.to : undefined,
      grep: typeof input.grep === 'string' ? input.grep : undefined,
    })
    const cost = tokens(text)
    await bump($, s => ({ ...s, headroomRetrieved: s.headroomRetrieved + cost }))
    if (e.agentId === undefined) {
      // What was pulled back is in the conversation again: it no longer saves re-reads.
      await update($, residue, r => {
        const pending = Math.max(0, r.pending - cost)
        return { pending, sent: Math.max(0, r.sent - (cost - (r.pending - pending))) }
      })
    }
    return { result: text }
  })

  on('tool.call', { tool: /^mcp__ct-token-saver__screenshot_retrieve$/ }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const id = String(input.id ?? '')
    const a = archive.get(id)
    if (a === undefined || a.images === undefined) {
      return { result: `Screenshot "${id}" is no longer stored. Take a new screenshot instead.` }
    }
    const use = e.tool_use_id
    if (use !== undefined && use !== '' && e.agentId === undefined) {
      a.liveUses.push(use)
      byUse.set(use, id)
      // Back in the conversation: newest again, so the next prune keeps it.
      archive.delete(id)
      archive.set(id, a)
      await update($, shots, x => ({ ...x, pending: x.pending + a.tokens }))
    }
    // A registered tool answers with a string or a list of Messages API
    // content blocks (images in `source` form; MCP's `data` form is dropped).
    return {
      result: [
        { type: 'text', text: `Screenshot ${id} (${a.width}×${a.height}) from ${a.label}, as it was then:` },
        ...a.images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } })),
      ] as never,
    }
  })

  // Each main-thread request re-reads every cut already sent once; cuts made
  // since the last request count from the next one on.
  on('turn.step', async function* ($, e, next) {
    const step = yield* next(e)
    if (e.agentId !== undefined || step.usage === null) return step
    const r = await read($, residue)
    if (r.sent > 0) await bump($, s => ({ ...s, headroomRereads: s.headroomRereads + r.sent }))
    if (r.pending > 0) await update($, residue, x => ({ pending: 0, sent: x.sent + x.pending }))
    const sh = await read($, shots)
    if (sh.sent > 0 || sh.pending > 0) {
      await update($, shots, x => ({ ...x, rereads: x.rereads + x.sent, pending: 0, sent: x.sent + x.pending }))
    }
    return step
  })

  // Compaction replaces the conversation, cut tool output with it.
  // This mod's own compaction (pruning) hands back the conversation with old
  // screenshots stubbed out instead of a summary.
  on('session.compact', async ($, e, next) => {
    if (e.instructions?.trim() === PRUNE_MARK && e.agentId === undefined && e.trigger !== 'precompute') {
      const old = toRemove(liveShots(), KEEP_SHOTS)
      const stubs = new Map<string, string>()
      for (const a of old) for (const u of a.liveUses) stubs.set(u, stubText(a))
      const p = pruneMessages(e.messages, stubs)
      if (p.removed.length === 0) return { skip: 'no old screenshots were found in the conversation' }
      let tokens = 0
      const shotsRemoved = new Set<string>()
      for (const u of p.removed) {
        const a = archive.get(byUse.get(u) ?? '')
        if (a === undefined) continue
        a.liveUses = a.liveUses.filter(x => x !== u)
        tokens += a.tokens
        shotsRemoved.add(a.id)
      }
      $.ui.toast(`Removed ${shotsRemoved.size} old screenshots (~${fmt(tokens)} tokens) from the conversation.`)
      await update($, shots, x => ({
        ...dropLive(x, tokens),
        pruned: x.pruned + shotsRemoved.size,
        prunedTokens: x.prunedTokens + tokens,
      }))
      return { messages: p.messages }
    }

    const done = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && done.messages !== undefined) {
      await update($, residue, () => NO_RESIDUE)
      await update($, shots, x => ({ ...x, pending: 0, sent: 0 }))
      for (const a of archive.values()) a.liveUses = []
    }
    return done
  })

  // --- The pane --------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Select } = $.ui.resolve(e)
    const l = await read($, level)
    const m = await read($, headroom)
    const s = whole(await read($, session))
    const all = whole(await read($, lifetime))
    const list = await read($, recent)
    const c = await read($, cache)
    const sh = await read($, shots)
    const auto = await read($, autoPrune)
    const cx = await read($, ctx)
    const chosen = windowChoice(cx)
    const reply = await read($, windowReply)
    const more = await read($, detailed)
    const hSaved = headroomSaved(s)
    const hPct = s.headroomBefore > 0 ? Math.round((hSaved / s.headroomBefore) * 100) : 0
    const checkedPct = s.headroomChecked > 0 ? Math.round((hSaved / s.headroomChecked) * 100) : 0
    const saved = totalSaved(s)
    const hit = sessionPct(c)
    const usedPct = cx.window > 0 && cx.tokens !== null ? (cx.tokens / cx.window) * 100 : null
    // Where auto-compact runs, as a share of the window; the whole window when it is off.
    const compactPct = cx.isAutoCompactOn && cx.threshold !== null && cx.window > 0 ? (cx.threshold / cx.window) * 100 : 100
    const towardCompact = usedPct === null ? null : (usedPct / compactPct) * 100
    const shotTokens = sh.pending + sh.sent
    const shotPct = (shotTokens / AUTO_PRUNE_AT) * 100

    // Settings are drop lists in line with each card's title. A mobile app
    // may not draw a Select (it gets an empty Box instead), so there each
    // setting keeps its row of buttons under the title.
    const picks = e.surface !== 'mobile'
    const heading = (title: RenderChildren, picker: RenderChildren) => (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} alignItems="center">
        <Text bold>{title}</Text>
        {picker}
      </Box>
    )

    // A bar of Boxes: each segment a share of the whole width, on a dim track.
    type Seg = { pct: number; color: string }
    const bar = (segs: readonly Seg[], height = 1) => (
      <Box flexDirection="row" width="100%" height={height} backgroundColor={TONE_COLOR.none}>
        {segs
          .map(g => ({ ...g, pct: Math.round(clampPct(g.pct)) }))
          .filter(g => g.pct > 0)
          .map(g => (
            <Box width={`${g.pct}%`} height={height} backgroundColor={g.color} />
          ))}
      </Box>
    )
    const swatch = (color: string, label: string) => (
      <Text>
        <Text color={color}>■</Text> <Text dimColor>{label}</Text>
      </Text>
    )
    const card = (children: RenderChildren, accent = 'subtle') => (
      <Box flexDirection="column" borderStyle="round" borderColor={accent} paddingX={1} gap={0}>
        {children}
      </Box>
    )

    const gauges: Gauge[] = [
      { label: 'Cache hit', pct: hit, tone: toneUp(hit, 70, 40) },
      { label: 'Context', pct: usedPct, tone: toneDown(towardCompact, 70, 90) },
      { label: 'Output cut', pct: s.headroomChecked > 0 ? checkedPct : null, tone: s.headroomChecked > 0 ? 'good' : 'none' },
    ]
    // The terminal has no Svg: its bars below carry the same figures.
    let gaugeView: RenderChildren = null
    if (e.surface !== 'terminal') {
      const { Svg } = $.ui.resolve(e)
      gaugeView = <Svg source={gaugesSvg(gauges)} alt={gaugesAlt(gauges)} />
    }
    const cavemanShare = saved > 0 ? (s.cavemanSaved / saved) * 100 : 0

    return (
      <Box flexDirection="column" gap={1}>
        {card(
          <Box flexDirection="column">
            <Text bold color="claude">
              Saved this session: ~{fmt(saved)} tokens
            </Text>
            <Text dimColor>All time: ~{fmt(totalSaved(all))} tokens</Text>
            {saved > 0 && bar([
              { pct: cavemanShare, color: 'claude' },
              { pct: 100 - cavemanShare, color: 'success' },
            ])}
            {saved > 0 && (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {swatch('claude', `caveman ~${fmt(s.cavemanSaved)}`)}
                {swatch('success', `headroom ~${fmt(hSaved)}`)}
              </Box>
            )}
          </Box>,
          'claude',
        )}

        {gaugeView}

        <Button
          key="details"
          label={more ? 'Show less' : 'Show details'}
          onPress={() => update($, detailed, x => !x)}
        />

        {card(
          <Box flexDirection="column">
            {picks ? (
              heading(
                'Caveman',
                <Select
                  key="level"
                  options={LEVELS.map(one => ({ value: one }))}
                  value={l}
                  onSelect={v => setLevel($, v as CavemanLevel)}
                />,
              )
            ) : (
              <Box flexDirection="column">
                <Text bold>Caveman · {l}</Text>
                <Box flexDirection="row" flexWrap="wrap" gap={1}>
                  {LEVELS.map(one => (
                    <Button key={`level-${one}`} label={one === l ? `[${one}]` : one} onPress={() => setLevel($, one)} />
                  ))}
                </Box>
              </Box>
            )}
            {bar([{ pct: CUT[l] * 100, color: 'claude' }])}
            {more && <Text dimColor>
              {s.cavemanTurns} replies · {fmt(s.cavemanOutputTokens)} output tokens · ~{fmt(s.cavemanSaved)} saved (est.)
            </Text>}
          </Box>,
        )}

        {card(
          <Box flexDirection="column">
            {picks ? (
              heading(
                'Headroom',
                <Select
                  key="mode"
                  options={MODES.map(one => ({ value: one }))}
                  value={m}
                  onSelect={v => setMode($, v as HeadroomMode)}
                />,
              )
            ) : (
              <Box flexDirection="column">
                <Text bold>Headroom · {m}</Text>
                <Box flexDirection="row" flexWrap="wrap" gap={1}>
                  {MODES.map(one => (
                    <Button key={`mode-${one}`} label={one === m ? `[${one}]` : one} onPress={() => setMode($, one)} />
                  ))}
                </Box>
              </Box>
            )}
            {s.headroomChecked > 0 && bar([
              { pct: checkedPct, color: 'success' },
              { pct: 100 - checkedPct, color: 'subtle' },
            ])}
            {more && s.headroomChecked > 0 && (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {swatch('success', 'cut')}
                {swatch('subtle', 'kept')}
              </Box>
            )}
            {more && <Text dimColor>
              {s.headroomCalls} outputs · {fmt(s.headroomBefore)} → {fmt(s.headroomAfter)} tokens · ~{fmt(hSaved)} saved ({hPct}%)
            </Text>}
            {more && <Text dimColor>
              Checked {fmt(s.headroomChecked)} tokens of tool output · cut {checkedPct}% of it
            </Text>}
            {more && s.headroomRereads > 0 && (
              <Text dimColor>
                +{fmt(s.headroomRereads)} cut tokens not re-read by later requests (cache reads, ~0.1× input price)
              </Text>
            )}
            {more && s.headroomRetrieved > 0 && (
              <Text dimColor>{fmt(s.headroomRetrieved)} tokens pulled back via retrieve (subtracted)</Text>
            )}
          </Box>,
        )}

        {card(
          <Box flexDirection="column">
            <Text bold>Prompt cache · {pct(hit)} hit</Text>
            {c.turns > 0 && (() => {
              const total = c.read + c.written + c.uncached
              const share = (n: number) => (total > 0 ? (n / total) * 100 : 0)
              return bar([
                { pct: share(c.read), color: TONE_COLOR[toneUp(hit, 70, 40)] },
                { pct: share(c.written), color: 'suggestion' },
                { pct: share(c.uncached), color: 'error' },
              ])
            })()}
            {more && c.turns > 0 && (
              <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                {swatch(TONE_COLOR[toneUp(hit, 70, 40)], 'read')}
                {swatch('suggestion', 'written')}
                {swatch('error', 'uncached')}
              </Box>
            )}
            {more && <Text dimColor>
              {c.turns} turns · last turn {pct(c.lastPct)} · {fmt(c.read)} read · {fmt(c.written)} written ·{' '}
              {fmt(c.uncached)} uncached
            </Text>}
          </Box>,
        )}

        {cx.window > 0 &&
          card(
            <Box flexDirection="column">
              {heading(
                `Context · ${cx.tokens === null ? '—' : `${fmt(cx.tokens)} of ${fmt(cx.window)}`}${cx.tokens !== null ? ` (${Math.round((cx.tokens / cx.window) * 100)}%)` : ''}`,
                picks ? (
                  <Select
                    key="window"
                    label="compact at"
                    options={WINDOWS.map(w => ({ value: w }))}
                    value={chosen}
                    onSelect={async v => $.ui.toast(await setWindow($, v as WindowChoice))}
                  />
                ) : null,
              )}
              {bar([
                { pct: usedPct ?? 0, color: TONE_COLOR[toneDown(towardCompact, 70, 90)] },
                { pct: Math.max(0, compactPct - (usedPct ?? 0)), color: TONE_COLOR.none },
                { pct: 100 - Math.max(compactPct, usedPct ?? 0), color: 'diffRemovedDimmed' },
              ])}
              {more && cx.isAutoCompactOn && (
                <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
                  {swatch(TONE_COLOR[toneDown(towardCompact, 70, 90)], 'used')}
                  {swatch('diffRemovedDimmed', 'past auto-compact')}
                </Box>
              )}
              {more && <Text dimColor>
                {cx.isAutoCompactOn
                  ? `Auto-compacts at ~${cx.threshold === null ? '?' : fmt(cx.threshold)} tokens · window ${cx.compactWindow === null ? '?' : fmt(cx.compactWindow)} (${SOURCE_LABEL[cx.source ?? ''] ?? 'unknown'})`
                  : 'Auto-compact is off'}
              </Text>}
              {!picks && <Box flexDirection="row" flexWrap="wrap" gap={1}>
                {WINDOWS.map(w => (
                  <Button
                    key={`window-${w}`}
                    label={w === chosen ? `[${w}]` : w}
                    onPress={async () => $.ui.toast(await setWindow($, w))}
                  />
                ))}
              </Box>}
              {more && reply !== null && <Text dimColor>Last change: {reply}</Text>}
              {more && <Text dimColor>
                Smaller: each request re-reads less, but compaction comes sooner and keeps less detail. Runs Claude Code's
                own /autocompact: saved in your user settings for the current model.
              </Text>}
            </Box>,
          )}

        {card(
          <Box flexDirection="column">
            <Text bold>Screenshots · {sh.count} · ~{fmt(sh.tokens)} tokens</Text>
            {sh.count > 0 && bar([{ pct: shotPct, color: TONE_COLOR[toneDown(shotPct, 60, 100)] }])}
            {more && sh.count > 0 && (
              <Text dimColor>
                ~{fmt(shotTokens)} of {fmt(AUTO_PRUNE_AT)} image tokens {auto ? 'before auto-remove' : 'where auto-remove would run'}
              </Text>
            )}
            {(more || sh.count === 0) && <Text dimColor>
              {sh.count > 0
                ? `~${fmt(Math.round(sh.tokens / sh.count))} tokens each · ~${fmt(shotTokens)} still in the conversation`
                : 'No screenshots yet this session'}
            </Text>}
            {more && sh.rereads > 0 && (
              <Text dimColor>{fmt(sh.rereads)} image tokens re-read by later requests (cache reads, ~0.1× input price)</Text>
            )}
            {more && sh.pruned > 0 && (
              <Text dimColor>
                Removed {sh.pruned} old screenshots (~{fmt(sh.prunedTokens)} tokens) · later requests no longer re-read them
              </Text>
            )}
            <Box flexDirection="row" flexWrap="wrap" gap={1}>
              <Button
                key="prune"
                label={`Remove old screenshots (keep ${KEEP_SHOTS})`}
                onPress={() => $.ui.toast(requestPrune($))}
              />
              <Button
                key="autoprune"
                label={auto ? '[auto-remove on]' : 'auto-remove off'}
                onPress={() => setAutoPrune($, !auto)}
              />
            </Box>
          </Box>,
        )}

        {more && list.length > 0 &&
          card(
            <Box flexDirection="column">
              <Text bold>Recent compressions</Text>
              {list.map(one => (
                <Box flexDirection="column">
                  <Text dimColor>
                    {fmt(one.before)} → {fmt(one.after)} · {one.label}
                  </Text>
                  {bar([
                    { pct: one.before > 0 ? (one.after / one.before) * 100 : 0, color: 'subtle' },
                    { pct: one.before > 0 ? 100 - (one.after / one.before) * 100 : 0, color: 'success' },
                  ])}
                </Box>
              ))}
            </Box>,
          )}

        <Button
          key="reset"
          label="Reset session count"
          onPress={async () => {
            await update($, session, () => ZERO)
            await update($, recent, () => [])
            await update($, cache, () => NO_CACHE)
            await update($, shots, x => ({ ...NO_SHOTS, pending: x.pending, sent: x.sent }))
            await refreshStatus($)
          }}
        />
      </Box>
    )
  })
}
