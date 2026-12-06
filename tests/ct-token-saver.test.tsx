import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'ct-token-saver',
  component: 'Pane',
  requestId: 'ct-token-saver',
  props: {
    title: 'Token saver',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

// Mounts the pane with its details shown: most figures live there.
async function mountDetailed($: any, at: { surface: 'terminal' | 'desktop' | 'mobile' }) {
  const ui = await $.ui.mount({ ...PANE, ...at })
  if (await ui.find({ type: 'Button', text: /^Show details$/ })) await ui.press({ key: 'details' })
  return ui
}

// The value a setting's drop list shows.
async function picked(ui: any, key: string): Promise<string | undefined> {
  return (await ui.find({ type: 'Select', key }))?.props.value
}

const noisy =
  '\x1b[32mok\x1b[0m   \n' +
  Array.from({ length: 300 }, (_, i) => (i === 150 ? 'ERROR: boom' : `line ${i % 3 === 0 ? 'same' : i}`)).join('\n')

function base(on: any, statuses: string[] = [], stored: Record<string, unknown> = {}) {
  mock.store(on, stored)
  on('tool.register', () => ({ value: { tool: 'mcp__ct-token-saver__headroom_retrieve' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', (_: unknown, e: { text?: string }) => {
    if (e.text !== undefined) statuses.push(e.text)
    return { value: {} }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', { tool: 'Bash' }, () => ({
    result: { stdout: noisy, stderr: '', interrupted: false },
  }))
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }))
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }))
}

test('headroom compresses Bash output and the pane counts it', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__ct-token-saver__settings', headroom: 'aggressive' } as any)

  const ran = await $.tool.call({ tool: 'Bash', command: 'make' })
  const out = (ran.result as { stdout: string }).stdout
  expect(out.length).toBeLessThan(noisy.length)
  expect(out).toContain('ERROR: boom')
  expect(out).not.toContain('\x1b[')
  expect(out).toContain('id=hr1')

  const back = await $.tool.call({
    tool: 'mcp__ct-token-saver__headroom_retrieve',
    id: 'hr1',
    grep: 'boom',
  } as any)
  expect(String(back.result)).toContain('ERROR: boom')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountDetailed($, { surface })
    expect(await picked(ui, 'mode')).toBe('aggressive')
    expect(await ui.find({ type: 'Text', text: /1 outputs/ })).toBeDefined()
    await ui.select({ key: 'mode', value: 'safe' })
    expect(await picked(ui, 'mode')).toBe('safe')
    await ui.select({ key: 'mode', value: 'aggressive' })
    await ui.unmount()
  }
})

test('caveman adds its prompt section at the chosen level and estimates savings', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__ct-token-saver__settings', caveman: 'ultra' } as any)

  const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as any)
  const section = composed.sections.find(s => s.id === 'ct-token-saver:caveman')
  expect(section?.text).toContain('ULTRA')

  await $.turn.complete({
    answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer',
    usage: { input_tokens: 0, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' },
  } as any)

  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /~300 saved/ })).toBeDefined()
  await ui.select({ key: 'level', value: 'off' })
  expect(await picked(ui, 'level')).toBe('off')
  await ui.unmount()

  const after = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as any)
  expect(after.sections.find(s => s.id === 'ct-token-saver:caveman')).toBeUndefined()
})

test('plain-text settings apply and attach the answer for the reply', async ($, on) => {
  base(on)
  on('prompt.submit', (_: unknown, e: { text: string; context?: readonly string[] }) => ({ text: e.text, context: e.context }))
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const r = await $.prompt.submit({ text: 'caveman lite' } as any)
  expect(String(r.context)).toContain('Caveman set to lite.')
  const h = await $.prompt.submit({ text: '!headroom aggressive' } as any)
  expect(String(h.context)).toContain('Headroom set to aggressive.')
  const t = await $.prompt.submit({ text: 'tokens saved' } as any)
  expect(String(t.context)).toContain('Saved ~0 tokens')
  const normal = await $.prompt.submit({ text: 'what does caveman mean?' } as any)
  expect(normal.text).toBe('what does caveman mean?')

  const tool = await $.tool.call({ tool: 'mcp__ct-token-saver__settings', caveman: 'ultra' } as any)
  expect(String(tool.result)).toBe('Caveman set to ultra.')
})

const files = Array.from({ length: 30 }, (_, i) => `/home/me/projects/app/src/components/widget${i}.tsx`)
const grepContent = files.flatMap((f, i) => [1, 2, 3].map(n => `${f}:${i * 10 + n}:  const value = useThing(${n})`)).join('\n')
const page = Array.from({ length: 200 }, (_, i) => (i === 100 ? 'Error: element not found' : `menu item ${i % 4}`)).join('\n')

test('headroom covers Grep, Glob and connector output, never Read', async ($, on) => {
  mock.store(on)
  on('tool.register', () => ({ value: { tool: 'x' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', { tool: 'Grep' }, (_: unknown, e: { output_mode?: string }) =>
    e.output_mode === 'content'
      ? { result: { mode: 'content', numFiles: 30, filenames: files, content: grepContent } }
      : { result: { mode: 'files_with_matches', numFiles: 30, filenames: files } },
  )
  on('tool.call', { tool: 'Glob' }, () => ({
    result: { durationMs: 1, numFiles: 30, filenames: files, truncated: false },
  }))
  on('tool.call', { tool: 'Read' }, () => ({
    result: { type: 'text', file: { filePath: '/a', content: '   spaced   \n\n\n\n' + 'x\n'.repeat(400), numLines: 400, startLine: 1, totalLines: 400 } },
  }))
  on('tool.call', (_: unknown, e: { tool: string }) =>
    e.tool === 'mcp__browser__get_page_text'
      ? { result: { content: [{ type: 'text', text: page }] } }
      : { result: {} },
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__ct-token-saver__settings', headroom: 'aggressive' } as any)

  const grep = await $.tool.call({ tool: 'Grep', pattern: 'useThing', output_mode: 'content' } as any)
  const content = (grep.result as { content: string }).content
  expect(content.length).toBeLessThan(grepContent.length)
  expect(content).toContain('/home/me/projects/app/src/components/widget7.tsx\n  71: ')

  const glob = await $.tool.call({ tool: 'Glob', pattern: '**/*.tsx' } as any)
  const names = (glob.result as { filenames: string[] }).filenames
  expect(names.length).toBe(1)
  expect(names[0]).toContain('/home/me/projects/app/src/components/: widget0.tsx, widget1.tsx')

  const web = await $.tool.call({ tool: 'mcp__browser__get_page_text' } as any)
  const text = (web.result as { content: { text: string }[] }).content[0]?.text ?? ''
  expect(text.length).toBeLessThan(page.length)
  expect(text).toContain('Error: element not found')
  expect(text).toContain('mcp__ct-token-saver__headroom_retrieve')

  const read = await $.tool.call({ tool: 'Read', file_path: '/a' } as any)
  expect((read.result as { file: { content: string } }).file.content.startsWith('   spaced   \n\n\n\n')).toBe(true)
})

test('prompt cache hit rate shows in the pane and status, and resets', async ($, on) => {
  const statuses: string[] = []
  base(on, statuses)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(statuses[statuses.length - 1]).toContain('cache —')

  const turn = (read: number, written: number, uncached: number) =>
    $.turn.complete({
      answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer',
      usage: { input_tokens: uncached, output_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: written, model: 'm' },
    } as any)
  await turn(0, 900, 100)
  await turn(9000, 500, 500)

  // Session: 9000 read of 11000 input. Last turn: 9000 of 10000.
  expect(statuses[statuses.length - 1]).toContain('cache 82%')
  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Prompt cache · 82% hit/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /2 turns · last turn 90%/ })).toBeDefined()
  await ui.press({ key: 'reset' })
  expect(await ui.find({ type: 'Text', text: /Prompt cache · — hit/ })).toBeDefined()
  await ui.unmount()
})

test('headroom counts checked output and cut tokens later requests skip re-reading', async ($, on) => {
  base(on)
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' }
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage }
  })
  const summary = [{ role: 'user', text: 'summary', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))
  on('tool.call', { tool: 'Glob' }, () => ({ result: { filenames: ['/a/x.ts'], numFiles: 1 } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__ct-token-saver__settings', headroom: 'aggressive' } as any)

  // Nothing to cut: checked, not saved.
  await $.tool.call({ tool: 'Glob', pattern: '*' } as any)
  await $.tool.call({ tool: 'Bash', command: 'make' })
  const step = async (index: number) => {
    const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1 } as any)
    for await (const _ of stream);
    return stream.result
  }
  await step(0) // first request sends the cut output once
  await step(1) // second request would have re-read the cut tokens
  await step(2)

  const rereadLine = async () => {
    const ui = await mountDetailed($, { surface: 'desktop' })
    const t = await ui.find({ type: 'Text', text: /cut tokens not re-read/ })
    await ui.unmount()
    return t?.text
  }
  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Checked \S+ tokens of tool output · cut \d+% of it/ })).toBeDefined()
  await ui.unmount()
  const two = await rereadLine()
  expect(two).toBeDefined()

  // After compaction the cut output is gone, so no more re-reads accrue.
  await $.session.compact({ trigger: 'manual', messages: summary } as any)
  await step(3)
  expect(await rereadLine()).toBe(two)
})

test('totals stored by v0.5.0 load without the new fields', async ($, on) => {
  base(on, [], {
    lifetime: {
      cavemanTurns: 1, cavemanOutputTokens: 10, cavemanSaved: 20,
      headroomCalls: 0, headroomBefore: 0, headroomAfter: 0, headroomRetrieved: 0,
    },
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'make' })
  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /NaN/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Checked \S+ tokens/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /All time: ~2\d tokens/ })).toBeDefined()
  await ui.unmount()
})

// Headers only: a 1280 x 800 PNG and an 800 x 600 JPEG behind an EXIF segment.
const PNG_1280x800 = 'iVBORw0KGgoAAAANSUhEUgAABQAAAAMgCAYAAAAAAAAAAAAAAA=='
const JPEG_800x600 = '/9j/4QASRXhpZgAAAAAAAAAAAAAAAP/AABEIAlgDIAMAAAAAAAAAAAA='

test('screenshots in tool output are counted and their re-reads tallied', async ($, on) => {
  base(on)
  const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' }
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage }
  })
  const summary = [{ role: 'user', text: 'summary', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))
  on('tool.call', (_: unknown, e: { tool: string }) =>
    e.tool === 'mcp__browser__screenshot'
      ? { result: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: PNG_1280x800, mimeType: 'image/png' }] } }
      : e.tool === 'mcp__desktop__screenshot'
        ? { result: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG_800x600 } }] }
        : { result: {} },
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const shot = await $.tool.call({ tool: 'mcp__browser__screenshot' } as any)
  // The image reaches the model untouched.
  expect((shot.result as { content: { data?: string }[] }).content[1]?.data).toBe(PNG_1280x800)
  await $.tool.call({ tool: 'mcp__desktop__screenshot' } as any)

  const line = async (text: RegExp) => {
    const ui = await mountDetailed($, { surface: 'desktop' })
    const t = await ui.find({ type: 'Text', text })
    await ui.unmount()
    return t?.text
  }
  // 1280 x 800 / 750 = 1366, 800 x 600 / 750 = 640.
  expect(await line(/Screenshots · 2 · ~2\.0k tokens/)).toBeDefined()
  expect(await line(/~1\.0k tokens each · ~2\.0k still in the conversation/)).toBeDefined()

  const step = async (index: number) => {
    const stream = $.turn.step({ turnId: 't', index, model: 'm', messageCount: 1 } as any)
    for await (const _ of stream);
  }
  await step(0)
  await step(1)
  expect(await line(/2\.0k image tokens re-read/)).toBeDefined()

  await $.session.compact({ trigger: 'manual', messages: summary } as any)
  expect(await line(/~0 still in the conversation/)).toBeDefined()
})

test('the screenshot guidance joins the system prompt while headroom is on', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ids = async () =>
    (await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as any)).sections.map((s: { id: string }) => s.id)
  expect(await ids()).toContain('ct-token-saver:screenshots')
  await $.tool.call({ tool: 'mcp__ct-token-saver__settings', headroom: 'off' } as any)
  expect(await ids()).not.toContain('ct-token-saver:screenshots')
})

test('pruning stubs out old screenshots, keeps the newest three, and retrieves one', async ($, on) => {
  base(on)
  // Holds the queued prune's timer; the test runs the compaction itself.
  mock.clock(on)
  on('tool.call', (_: unknown, e: { tool: string }) =>
    e.tool === 'mcp__browser__screenshot'
      ? { result: { content: [{ type: 'image', data: PNG_1280x800, mimeType: 'image/png' }] } }
      : { result: {} },
  )
  // The transcript as the engine hands it to a compaction: one tool call and
  // its result per screenshot, each message with its handle.
  const transcript: any[] = []
  for (let i = 1; i <= 5; i++) {
    transcript.push({ role: 'assistant', text: '', handle: `a${i}`, toolUses: [{ tool_use_id: `u${i}`, tool: 'mcp__browser__screenshot', input: {} }] })
    transcript.push({ role: 'user', text: 'note', handle: `r${i}`, toolUses: [], toolResults: [{ tool_use_id: `u${i}`, text: '', isError: false }] })
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (let i = 1; i <= 5; i++) {
    await $.tool.call({ tool: 'mcp__browser__screenshot', tool_use_id: `u${i}` } as any)
  }

  const said = await $.tool.call({ tool: 'mcp__ct-token-saver__settings', prune: true } as any)
  expect(String(said.result)).toContain('Removing 2 old screenshots')

  // The compaction the request starts, with the engine's transcript.
  const done = await $.session.compact({
    trigger: 'plugin',
    instructions: 'ct-token-saver: remove old screenshots',
    messages: transcript,
  } as any)
  const out = done.messages as any[]
  expect(out.length).toBe(10)
  // Assistant messages and the three newest results keep their handles.
  expect(out.filter(m => m.handle !== undefined).length).toBe(8)
  const stubbed = out.filter(m => m.handle === undefined)
  expect(stubbed.map(m => m.toolResults[0].tool_use_id)).toEqual(['u1', 'u2'])
  expect(stubbed[0].text).toBe('note')
  expect(stubbed[0].toolResults[0].text).toContain('[screenshot ss1 removed')
  expect(stubbed[0].toolResults[0].text).toContain('mcp__ct-token-saver__screenshot_retrieve')

  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Removed 2 old screenshots \(~2\.7k tokens\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /~4\.1k still in the conversation/ })).toBeDefined()
  await ui.unmount()

  // Retrieval brings the image back as an image block.
  const back = await $.tool.call({ tool: 'mcp__ct-token-saver__screenshot_retrieve', id: 'ss1', tool_use_id: 'u6' } as any)
  const content = back.result as { type: string; source?: { data: string } }[]
  expect(content.some(c => c.type === 'image' && c.source?.data === PNG_1280x800)).toBe(true)

  // A second prune removes nothing new beyond the newest three.
  const again = await $.tool.call({ tool: 'mcp__ct-token-saver__settings', prune: true } as any)
  expect(String(again.result)).toContain('Removing 1 old screenshots')
})

test('pruning leaves a compaction from anyone else to core', async ($, on) => {
  base(on)
  const summary = [{ role: 'user', text: 'summary', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const done = await $.session.compact({ trigger: 'plugin', messages: [] } as any)
  expect((done.messages as any[])[0].text).toBe('summary')
})

test('the pane shows the context window and sets Claude Code\'s auto-compact window', async ($, on) => {
  base(on)
  const clock = mock.clock(on)
  on('ui.toast', () => ({ value: undefined }))
  let window = { size: 1_000_000, source: 'model-default' }
  const ran: string[] = []
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        tokens: 120_000,
        window: 1_000_000,
        percent: 12,
        breakdown: {
          rawMaxTokens: window.size,
          autocompactSource: window.source,
          autoCompactThreshold: window.size - 20_000,
          isAutoCompactEnabled: true,
        },
      },
    },
  }))
  on('command.run', (_: unknown, e: { command: string; args: string }) => {
    ran.push(`${e.command} ${e.args}`)
    window = { size: 200_000, source: 'settings' }
    return { text: 'Auto-compact window set to 200k' }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountDetailed($, { surface })
    expect(await ui.find({ type: 'Text', text: /Context · 120k of 1\.0M \(12%\)/ })).toBeDefined()
    await ui.unmount()
  }
  const ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Auto-compacts at ~980k tokens · window 1\.0M \(the model's default\)/ })).toBeDefined()
  await ui.select({ key: 'window', value: '200k' })
  expect(ran).toEqual(['autocompact 200k'])
  expect(await ui.find({ type: 'Text', text: /Auto-compacts at ~180k tokens · window 200k \(your setting\)/ })).toBeDefined()
  await ui.unmount()

  // From a tool call the command waits until the turn is over.
  const said = await $.tool.call({ tool: 'mcp__ct-token-saver__settings', compactwindow: 'auto' } as any)
  expect(String(said.result)).toContain('once this turn ends')
  await clock.advance(0)
  expect(ran).toEqual(['autocompact 200k', 'autocompact auto'])
})

test('the screenshots section shows before any screenshot, with auto-remove', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountDetailed($, { surface })
    expect(await ui.find({ type: 'Text', text: /Screenshots · 0 · ~0 tokens/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /No screenshots yet this session/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /NaN/ })).toBeUndefined()
    await ui.unmount()
  }
  const ui = await mountDetailed($, { surface: 'desktop' })
  await ui.press({ key: 'autoprune' })
  expect(await ui.find({ key: 'autoprune' } as any)).toBeDefined()
  await ui.unmount()
  const said = await $.tool.call({ tool: 'mcp__ct-token-saver__settings', prune: true } as any)
  expect(String(said.result)).toContain('No old screenshots to remove')
})

test('a window auto picks for the account counts as auto, and an env override as none', async ($, on) => {
  base(on)
  let source = 'clientdata'
  on('session.usage', () => ({
    value: {
      startedAt: 0, rateLimits: [],
      context: {
        tokens: 50_000, window: 1_000_000, percent: 5,
        breakdown: { rawMaxTokens: 400_000, autocompactSource: source, autoCompactThreshold: 367_000, isAutoCompactEnabled: true },
      },
    },
  }))
  on('command.run', () => ({ text: 'Auto-compact window for Opus 5.5 set to auto, but a higher-priority override is active (400k tokens)' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  let ui = await mountDetailed($, { surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /window 400k \(auto: tuned for your account\)/ })).toBeDefined()
  expect(await picked(ui, 'window')).toBe('auto')
  await ui.unmount()

  source = 'env'
  ui = await mountDetailed($, { surface: 'desktop' })
  await ui.select({ key: 'window', value: 'auto' })
  expect(await ui.find({ type: 'Text', text: /cannot override/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Last change: .*higher-priority override/ })).toBeDefined()
  await ui.unmount()
})

test('the simple view hides the details until asked, and the desktop draws gauges', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'make' })

  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await desk.find({ type: 'Text', text: /Saved this session/ })).toBeDefined()
  expect(await picked(desk, 'mode')).toBe('safe')
  expect(await desk.find({ type: 'Text', text: /Headroom · / })).toBeUndefined()
  expect(await desk.find({ type: 'Text', text: /Checked \S+ tokens of tool output/ })).toBeUndefined()
  const gauges = await desk.find({ type: 'Svg' } as any)
  expect(gauges).toBeDefined()
  expect(String((gauges as any).props.alt)).toMatch(/Cache hit .*Context .*Output cut \d+%/)
  expect(String((gauges as any).props.source)).not.toContain('NaN')

  await desk.press({ key: 'details' })
  expect(await desk.find({ type: 'Text', text: /Checked \S+ tokens of tool output/ })).toBeDefined()
  expect(await desk.find({ type: 'Button', text: /^Show less$/ })).toBeDefined()
  await desk.press({ key: 'details' })
  expect(await desk.find({ type: 'Text', text: /Checked \S+ tokens of tool output/ })).toBeUndefined()

  const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await term.find({ type: 'Svg' } as any)).toBeUndefined()
  expect(await term.find({ type: 'Text', text: /Saved this session/ })).toBeDefined()
})

test('mobile keeps button rows for the settings, since it may not draw a Select', async ($, on) => {
  base(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await mountDetailed($, { surface: 'mobile' })
  expect(await ui.find({ type: 'Select' } as any)).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Caveman · full/ })).toBeDefined()
  await ui.press({ key: 'mode-aggressive' })
  expect(await ui.find({ type: 'Text', text: /Headroom · aggressive/ })).toBeDefined()
  await ui.unmount()
})
