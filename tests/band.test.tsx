import { expect, test } from 'claude-code/testing'

// The band without the widget (a cloud session): it asks Anthropic itself,
// with the session's sign-in handle, for the plan, the month's usage and the
// credit balance. Each hook below stands for the engine.

const BAND = {
  plugin: 'cf-usage-band',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 200, scroll: { offset: 0, bodyRows: 3 } },
} as const

const ANSWERS: Record<string, unknown> = {
  '/api/oauth/profile': { organization: { uuid: 'org-1', organization_type: 'claude_pro', rate_limit_tier: 'default_claude_ai' } },
  '/api/oauth/usage': {
    five_hour: { utilization: 6 },
    extra_usage: { is_enabled: true, monthly_limit: 2000, used_credits: 287, currency: 'USD' },
  },
  '/api/oauth/organizations/org-1/prepaid/credits': { amount: 4973, currency: 'USD' },
}

const RELAY = 'https://cfninjas-usage-app-download.dan4277.workers.dev/relay/v1'
const CODE = 'abcdefghijklmnopqrstuvwxyz234567'
// What the widget sent the relay: a Max plan, its own figures.
const RELAYED = { plan: 'Max', noFiveHour: false, usedDollars: 7.5, limitDollars: 50, balanceDollars: 12.25, currency: 'USD', fetchedAt: 1_000_000 - 60_000 }

// Cloud: no widget file, a subscription sign-in, Anthropic answering.
// `link` puts a code in CF_USAGE_LINK; `relay` is what the relay answers.
function engine(
  on: any,
  opts: { auth?: boolean; failing?: string[]; link?: string; relay?: object | number | 'unreachable'; now?: () => number; tokens?: number; limits?: () => { kind: string; percentUsed: number; resetsAt?: string }[] } = {},
) {
  const seen: { url: string; auth?: string; authorization?: string }[] = []
  const store = new Map<string, unknown>()
  on('store.get', (_: unknown, e: { key: string }) => ({ value: store.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => (store.set(e.key, e.value), { value: undefined }))
  on('store.delete', (_: unknown, e: { key: string }) => (store.delete(e.key), { value: undefined }))
  on('env.get', ($: unknown, e: { name: string }) => ({
    value: e.name === 'HOME' ? '/home/x' : e.name === 'CF_USAGE_LINK' ? opts.link : undefined,
  }))
  on('fs.exists', () => ({ value: false }))
  on('clock.now', () => ({ value: opts.now ? opts.now() : 1_000_000 }))
  on('clock.every', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'usage-band' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.authorize', () => ({ value: opts.auth === false ? null : { handle: 'h1', kind: 'bearer' } }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { window: 1000000, tokens: opts.tokens },
      rateLimits: opts.limits ? opts.limits() : [
        { kind: 'five_hour', percentUsed: 6, source: 'api' },
        { kind: 'seven_day', percentUsed: 1, source: 'api' },
      ],
    },
  }))
  on('http.fetch', (_: unknown, e: { url: string; init?: { auth?: string; headers?: Record<string, string> } }) => {
    seen.push({ url: e.url, auth: e.init?.auth, authorization: e.init?.headers?.Authorization })
    if (e.url === RELAY) {
      if (opts.relay === 'unreachable') throw new Error('connect ECONNREFUSED')
      if (typeof opts.relay === 'number') return { value: { status: opts.relay, ok: false, headers: {}, text: '{}' } }
      if (!opts.relay) return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(opts.relay) } }
    }
    const path = e.url.replace('https://api.anthropic.com', '')
    if ((opts.failing || []).includes(path)) return { value: { status: 403, ok: false, headers: {}, text: '{}' } }
    const body = ANSWERS[path]
    return body
      ? { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
      : { value: { status: 404, ok: false, headers: {}, text: '' } }
  })
  return seen
}

test('without the widget the band fills in plan, monthly usage and credits itself', async ($, on) => {
  const seen = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // The first fetch runs unawaited at start; the command waits for its own.
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain('plan: Pro')
  expect(out.text).toContain('monthly usage: $2.87 of $20.00')
  expect(out.text).toContain('credit balance: $49.73')
  expect(out.text).toContain("cloud link: none")
  expect(seen.every(s => s.url.startsWith('https://api.anthropic.com/') && s.auth === 'h1')).toBe(true)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Pro · 5h 6% · week 1%/ }))?.text).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /monthly usage\/limit \$2\.87 \/ \$20\.00/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /usage credits \$49\.73/ }))).toBeTruthy()
    await ui.unmount()
  }
})

test('a refused credits request leaves the rest of the band', async ($, on) => {
  engine(on, { failing: ['/api/oauth/organizations/org-1/prepaid/credits'] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain('credit balance: HTTP 403')
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /monthly usage\/limit \$2\.87/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /usage credits/ })).toBeFalsy()
  await ui.unmount()
})

test('with no sign-in to use, the band is what it was: cache and 5h/week', async ($, on) => {
  const seen = engine(on, { auth: false })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain('sign-in: none')
  expect(seen.length).toBe(0)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /5h 6% · week 1%/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /monthly usage/ })).toBeFalsy()
  await ui.unmount()
})

test("linked through the relay: the widget's figures, and no Anthropic requests", async ($, on) => {
  const seen = engine(on, { link: CODE, relay: RELAYED, failing: ['/api/oauth/profile', '/api/oauth/usage'] })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain('cloud link: abcd…, from CF_USAGE_LINK; figures from the widget 1 min ago')
  expect(out.text).not.toContain(CODE) // never the whole code
  expect(out.text).toContain('monthly usage: $7.50 of $50.00')
  // The relay gets the code in a header and never the sign-in; Anthropic isn't asked.
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.every(s => s.url === RELAY && s.authorization === `Bearer ${CODE}` && s.auth === undefined)).toBe(true)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Max · 5h 6% · week 1%/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /monthly usage\/limit \$7\.50 \/ \$50\.00/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /usage credits \$12\.25/ })).toBeTruthy()
  await ui.unmount()
})

test('/usage-band link keeps a code for the session; a bad one is refused', async ($, on) => {
  const seen = engine(on, { relay: RELAYED })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const bad = await $.command.run({ command: 'usage-band', args: 'link nope' })
  expect(bad.text).toContain("isn't a link code")
  const out = await $.command.run({ command: 'usage-band', args: `link ${CODE.toUpperCase()}` })
  expect(out.text).toContain('from /usage-band link; figures from the widget')
  expect(seen.some(s => s.url === RELAY)).toBe(true)
  const gone = await $.command.run({ command: 'usage-band', args: 'unlink' })
  expect(gone.text).toContain('cloud link: none')
})

test('a linked relay with nothing yet, or out of reach, falls back to asking Anthropic', async ($, on) => {
  engine(on, { link: CODE, relay: 'unreachable' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain("couldn't reach the relay")
  expect(out.text).toContain('allow cfninjas-usage-app-download.dan4277.workers.dev')
  expect(out.text).toContain('plan: Pro')
})

test('stale relay figures are not drawn', async ($, on) => {
  engine(on, { link: CODE, relay: { ...RELAYED, fetchedAt: 1_000_000 - 45 * 60_000 }, auth: false })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run({ command: 'usage-band', args: '' })
  expect(out.text).toContain('too old to show')
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /monthly usage/ })).toBeFalsy()
  await ui.unmount()
})

test('a cold cache on a big chat says how much the next message re-reads', async ($, on) => {
  let now = 1_000_000
  engine(on, { auth: false, now: () => now, tokens: 312_400 })
  on('turn.complete', () => ({ text: '', usage: { ephemeral_1h_input_tokens: 10 } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  now += 2 * 60 * 60 * 1000 // two hours idle: past the hour cache
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /cache cold · next message re-reads 312k/ })).toBeTruthy()
  await ui.unmount()
})

test('a cold cache on a small chat stays a plain cold mark', async ($, on) => {
  let now = 1_000_000
  engine(on, { auth: false, now: () => now, tokens: 40_000 })
  on('turn.complete', () => ({ text: '', usage: { ephemeral_1h_input_tokens: 10 } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  now += 2 * 60 * 60 * 1000
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^○ cache cold$/ })).toBeTruthy()
  await ui.unmount()
})

// The 98% hard stop.
function limitsAt(fiveHour: number, week: number) {
  return () => [
    { kind: 'five_hour', percentUsed: fiveHour, resetsAt: '2026-12-12T20:00:00Z' },
    { kind: 'seven_day', percentUsed: week, resetsAt: '2026-12-15T20:00:00Z' },
  ]
}

test('under 98% tool calls run as usual', async ($, on) => {
  engine(on, { auth: false, limits: limitsAt(97.9, 50) })
  on('tool.call', () => ({ result: 'ran' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const r = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(r.deny).toBeUndefined()
  await $.command.run({ command: 'usage-band', args: '' }) // let the start-up fetch settle
})

test('at 98% of either limit every tool call is refused, except telling Dan', async ($, on) => {
  let five = 98
  let week = 10
  engine(on, { auth: false, limits: () => limitsAt(five, week)() })
  on('tool.call', () => ({ result: 'ran' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const r = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(r.deny).toContain('Usage hard stop: the 5-hour limit at 98%')
  expect(r.deny).toContain('ask what to do')
  const tell = await $.tool.call({ tool: 'mcp__hearthbot__post_message', text: 'stopped' } as never)
  expect(tell.deny).toBeUndefined()
  five = 40
  week = 99
  const w = await $.tool.call({ tool: 'Read', file_path: '/x' })
  expect(w.deny).toContain('weekly limit at 99%')
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /STOPPED at 98%/ })).toBeTruthy()
  await ui.unmount()
})

test('resume carries on until the window resets, then the stop is armed again', async ($, on) => {
  let five = 99
  engine(on, { auth: false, limits: () => limitsAt(five, 10)() })
  on('tool.call', () => ({ result: 'ran' }))
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeTruthy()
  await $.prompt.submit({ text: 'ok, resume past 98 for this one' } as never)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  five = 3 // the window reset
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
  five = 98.5
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeTruthy()
  const out = await $.command.run({ command: 'usage-band', args: 'resume' })
  expect(out.text).toContain('carrying on past the 98% stop')
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).deny).toBeUndefined()
})
