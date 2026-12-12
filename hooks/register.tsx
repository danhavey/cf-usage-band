import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CacheInfo, DirectFigures, WidgetCredits } from '../types'

// A band above the prompt: is this session's prompt cache warm and how long
// is left, the plan's 5-hour and weekly usage, and - from the CF Ninjas usage
// widget on this computer - monthly usage against its limit and the
// usage-credit balance. The widget also says which plan this is (Free to
// Ultra), and whether it has a 5-hour limit at all (Ultra does not).
//
// Installing the band is the opt-in. The widget's tray menu ("Show usage band
// in Claude Code") adds it to the claude.ai account, which syncs it to every
// session signed in to that account, cloud sessions included.
//
// Where the widget is on this computer, its switch rules: unticked
// (store.json `showClaudeCodeBand: false`) hides the band. Where there is no
// widget - a cloud session, or a computer without it - the band shows what the
// session itself knows: the cache timer and the 5-hour and weekly figures.
//
// Without the widget the band asks Anthropic itself, with the session's own
// sign-in (fetchDirect): the plan, monthly usage against its limit and the
// usage-credit balance, the same requests Claude Code makes for /usage. The
// sign-in never reaches this code: $.session.authorize() gives a handle that
// $.http.fetch spends on Anthropic's own host only. So cloud sessions show the
// full band too. Where the widget is on this computer and fresh, its figures
// win. /usage-band says where each figure came from.
//
// That works on a computer. In a cloud session Anthropic refuses the
// session's sign-in for these (HTTP 403: it may run models, not read the plan
// or billing), so there the figures come through the CF Ninjas relay instead
// (fetchRelay): the widget on the person's computer sends them to the Worker
// every few minutes, and the band reads them back with the link code the
// widget made, from the cloud environment's CF_USAGE_LINK variable or from
// /usage-band link <code>. The code goes in a header, never a URL.
//
// No cost estimates: everyone using it is on a subscription, where list-price
// dollars for tokens would only confuse.

const cache = atom({ plugin: 'cf-usage-band', key: 'cache' } as const, null)
const warnedAt = atom({ plugin: 'cf-usage-band', key: 'warnedAt' } as const, 0)
// Bumped every 30s so the minutes-left figure redraws.
const tick = atom({ plugin: 'cf-usage-band', key: 'tick' } as const, 0)
const credits = atom({ plugin: 'cf-usage-band', key: 'credits' } as const, null)
const direct = atom({ plugin: 'cf-usage-band', key: 'direct' } as const, null)
// The 98% hard stop (Dan, 2026-12-12): the stop message last toasted, and
// whether this session was told to carry on past it until the window resets.
const stopNoticed = atom({ plugin: 'cf-usage-band', key: 'stopNoticed' } as const, '')
const stopOverride = atom({ plugin: 'cf-usage-band', key: 'stopOverride' } as const, false)

// Hard stop: at this share of the 5-hour or weekly limit every tool call is
// refused, so the work stops and Claude tells the person and asks what to do.
// Claude's own warning comes at 90%; this is the stop just short of the wall.
export const STOP_AT = 98
// Still allowed while stopped: telling the person (project threads reply
// through hearthbot, a push notification on a computer).
const ALLOWED_WHEN_STOPPED = /^(mcp__hearthbot__|PushNotification$)/
// Typed by the person (Code prompt or a project thread message): carry on
// past the stop until the window resets.
const RESUME_PHRASE = /\bresume past 98\b/i

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
const LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' }

/** The 5-hour or weekly windows at or past STOP_AT, if any. */
export function limitsHit(rateLimits: readonly Limit[]): Limit[] {
  return rateLimits.filter(r => (r.kind === 'five_hour' || r.kind === 'seven_day') && r.percentUsed >= STOP_AT)
}

function stopMessage(hit: Limit[]): string {
  const which = hit
    .map(r => `${LIMIT_NAMES[r.kind] ?? r.kind} limit at ${Math.round(r.percentUsed)}%` + (r.resetsAt ? ` (resets ${new Date(r.resetsAt).toLocaleString()})` : ''))
    .join(' and ')
  return (
    `Usage hard stop: the ${which}. ` +
    'Stop the current work now: do not retry or work around this. Tell Dan you stopped at 98%, say what was done and what is left, and ask what to do. ' +
    'Dan can type "resume past 98" (or /usage-band resume) to carry on until the window resets.'
  )
}

const HOUR = 60 * 60 * 1000
const FIVE_MIN = 5 * 60 * 1000
const WARN_BEFORE = 5 * 60 * 1000
// A cold cache on a chat this big makes the next message expensive: say so.
const BIG_CONTEXT = 150_000
// The widget polls every few minutes; older than this and the figures are
// not shown rather than shown stale.
const CREDITS_MAX_AGE = 30 * 60 * 1000

// The widget's data folder keeps its first name (main.js INTERNAL_NAME),
// though the app is now called Claude Usage Monitor.
const STORE_DIR = 'CF Ninjas AI Usage Widget'

const money = (n: number, currency?: string | null) =>
  currency && currency.toUpperCase() !== 'USD' ? `${n.toFixed(2)} ${currency.toUpperCase()}` : `$${n.toFixed(2)}`

// Anthropic's API host, where Claude Code's own /usage figures come from.
// Not a published API: if a request stops working, its figure just isn't shown.
const API = 'https://api.anthropic.com'
const DIRECT_EVERY = 5 * 60 * 1000
const OAUTH_HEADERS = { 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' }

// The CF Ninjas relay (worker/src/index.js). The workers.dev name: the custom
// domain challenges non-browser clients.
const RELAY = 'https://cfninjas-usage-app-download.dan4277.workers.dev/relay/v1'
const LINK_ENV = 'CF_USAGE_LINK'
const LINK_KEY = 'link'
const CODE_RE = /^[a-z2-7]{32}$/


// The widget's store.json: %APPDATA% on Windows, Application Support on a Mac.
async function storePath($: EngineInterface): Promise<string | null> {
  const appData = await $.env.get('APPDATA')
  if (appData) return `${appData}\\${STORE_DIR}\\store.json`
  const home = await $.env.get('HOME')
  if (!home) return null
  const mac = `${home}/Library/Application Support/${STORE_DIR}/store.json`
  if (await $.fs.exists(mac)) return mac
  return `${home}/.config/${STORE_DIR}/store.json`
}

// No widget here: nothing to add, and no switch to say no.
const NO_WIDGET: WidgetCredits = {
  hasWidget: false,
  isBandOn: true,
  plan: null,
  noFiveHour: false,
  usedDollars: null,
  limitDollars: null,
  balanceDollars: null,
  fetchedAt: 0,
}

// null only when the store is there but can't be read right now (mid-write);
// the caller then keeps what it had.
async function readWidgetCredits($: EngineInterface): Promise<WidgetCredits | null> {
  try {
    const p = await storePath($)
    if (!p || !(await $.fs.exists(p))) return NO_WIDGET
    const store = JSON.parse(String(await $.fs.read(p)))
    const isBandOn = !!store && store.showClaudeCodeBand !== false
    const s = store && store.claudeUsageStats
    const plan = s && typeof s.plan === 'string' && s.plan ? s.plan : null
    const noFiveHour = !!(s && s.ok && s.fiveHour && s.fiveHour.none === true)
    const cr = s && s.ok && s.credits && s.credits.enabled && typeof s.fetchedAt === 'number' ? s.credits : null
    const num = (v: unknown) => (cr && typeof v === 'number' ? v : null)
    return {
      hasWidget: true,
      isBandOn,
      plan,
      noFiveHour,
      usedDollars: num(cr && cr.usedDollars),
      limitDollars: num(cr && cr.limitDollars),
      balanceDollars: num(cr && cr.balanceDollars),
      fetchedAt: cr ? s.fetchedAt : 0,
    }
  } catch {
    return null // mid-write, or an older shape
  }
}

// The plan's name from the profile's organization, as the widget names it.
function planFromProfile(org: unknown): string | null {
  if (!org || typeof org !== 'object') return null
  const o = org as { organization_type?: unknown; rate_limit_tier?: unknown }
  const type = typeof o.organization_type === 'string' ? o.organization_type : ''
  const tier = typeof o.rate_limit_tier === 'string' ? o.rate_limit_tier.toLowerCase() : ''
  if (type === 'claude_enterprise') return 'Enterprise'
  if (type === 'claude_team') return 'Team'
  if (type === 'claude_max') return tier.includes('ultra') || tier.includes('20x') ? 'Ultra' : 'Max'
  if (type === 'claude_pro') return 'Pro'
  if (type === 'claude_free') return 'Free'
  return null
}

type Got = { ok: true; data: any } | { ok: false; why: string }

async function getJson($: EngineInterface, path: string, handle: string): Promise<Got> {
  try {
    const r = await $.http.fetch(API + path, { method: 'GET', headers: OAUTH_HEADERS, auth: handle })
    if (!r.ok) return { ok: false, why: `HTTP ${r.status}` }
    return { ok: true, data: JSON.parse(r.text) }
  } catch (err) {
    return { ok: false, why: String((err as Error)?.message ?? err).slice(0, 120) }
  }
}

const cents = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v / 100 : null)

// Asks Anthropic for the plan, the month's usage against its limit, and the
// credit balance. A request that fails keeps what `prev` had for its figures.
async function fetchDirect($: EngineInterface, prev: DirectFigures | null): Promise<DirectFigures> {
  const out: DirectFigures = prev ? { ...prev, report: [] } : blank()
  let handle: string | null = null
  try {
    const a = await $.session.authorize()
    handle = a && a.kind === 'bearer' ? a.handle : null
    out.report.push(a ? `sign-in: ${a.kind}` : 'sign-in: none (not a Claude subscription login)')
  } catch (err) {
    out.report.push(`sign-in: refused (${String((err as Error)?.message ?? err).slice(0, 120)})`)
  }
  if (!handle) return out

  let org: string | null = null
  const profile = await getJson($, '/api/oauth/profile', handle)
  if (profile.ok) {
    const o = profile.data && profile.data.organization
    org = o && typeof o.uuid === 'string' ? o.uuid : null
    out.plan = planFromProfile(o) ?? out.plan
    out.report.push(`plan: ${out.plan ?? 'unknown'} (${(o && o.organization_type) || 'no organization type'})`)
  } else out.report.push(`plan: ${profile.why}`)

  const usage = await getJson($, '/api/oauth/usage', handle)
  if (usage.ok) {
    const x = usage.data && usage.data.extra_usage
    if (x && x.is_enabled && cents(x.monthly_limit) !== null) {
      out.usedDollars = cents(x.used_credits) ?? 0
      out.limitDollars = cents(x.monthly_limit)
      out.currency = typeof x.currency === 'string' ? x.currency : null
      out.report.push(`monthly usage: ${money(out.usedDollars, out.currency)} of ${money(out.limitDollars ?? 0, out.currency)}`)
    } else {
      out.usedDollars = out.limitDollars = null
      out.report.push('monthly usage: usage credits are off for this account')
    }
  } else out.report.push(`monthly usage: ${usage.why}`)

  if (org) {
    const pre = await getJson($, `/api/oauth/organizations/${encodeURIComponent(org)}/prepaid/credits`, handle)
    if (pre.ok && cents(pre.data && pre.data.amount) !== null) {
      out.balanceDollars = cents(pre.data.amount)
      if (typeof pre.data.currency === 'string') out.currency = out.currency ?? pre.data.currency
      out.report.push(`credit balance: ${money(out.balanceDollars ?? 0, out.currency)}`)
    } else out.report.push(`credit balance: ${pre.ok ? 'no amount in the answer' : pre.why}`)
  } else out.report.push('credit balance: skipped (no organization from the profile)')

  if (profile.ok || usage.ok) out.fetchedAt = await $.clock.now()
  return out
}

const blank = (): DirectFigures => ({
  plan: null, usedDollars: null, limitDollars: null, balanceDollars: null, currency: null,
  noFiveHour: false, source: null, fetchedAt: 0, report: [],
})

// The link code: the cloud environment's variable, else one given to this
// session with /usage-band link. Never shown in full.
async function linkCode($: EngineInterface): Promise<{ code: string; from: string } | null> {
  const env = String((await $.env.get('CF_USAGE_LINK')) ?? '').trim().toLowerCase()
  if (CODE_RE.test(env)) return { code: env, from: LINK_ENV }
  const saved = await $.store.get(LINK_KEY)
  if (typeof saved === 'string' && CODE_RE.test(saved)) return { code: saved, from: '/usage-band link' }
  return null
}

const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

// The widget's figures, back from the relay. Null with a reason when there
// are none to use.
async function fetchRelay($: EngineInterface, out: DirectFigures): Promise<boolean> {
  const link = await linkCode($)
  if (!link) {
    out.report.push("cloud link: none (in the widget's menu, choose Link Cloud Sessions…)")
    return false
  }
  const shown = `${link.code.slice(0, 4)}…, from ${link.from}`
  try {
    const r = await $.http.fetch(RELAY, { method: 'GET', headers: { Authorization: `Bearer ${link.code}` } })
    if (r.status === 404) {
      out.report.push(`cloud link: ${shown}; no figures yet (is the widget running with the band ticked?)`)
      return false
    }
    if (!r.ok) {
      out.report.push(`cloud link: ${shown}; relay answered HTTP ${r.status}`)
      return false
    }
    const x = JSON.parse(r.text)
    const at = numOrNull(x && x.fetchedAt)
    if (!at) {
      out.report.push(`cloud link: ${shown}; the relay's answer had no time`)
      return false
    }
    out.plan = typeof x.plan === 'string' && x.plan ? x.plan : null
    out.noFiveHour = x.noFiveHour === true
    out.usedDollars = numOrNull(x.usedDollars)
    out.limitDollars = numOrNull(x.limitDollars)
    out.balanceDollars = numOrNull(x.balanceDollars)
    out.currency = typeof x.currency === 'string' ? x.currency : null
    out.fetchedAt = at
    out.source = 'relay'
    const age = Math.round(((await $.clock.now()) - at) / 60000)
    out.report.push(
      `cloud link: ${shown}; figures from the widget ${age <= 0 ? 'just now' : `${age} min ago`}` +
        (age * 60000 > CREDITS_MAX_AGE ? ' (too old to show: is the computer with the widget awake?)' : ''),
    )
    if (out.plan) out.report.push(`plan: ${out.plan}`)
    if (out.usedDollars !== null && out.limitDollars !== null) {
      out.report.push(`monthly usage: ${money(out.usedDollars, out.currency)} of ${money(out.limitDollars, out.currency)}`)
    }
    if (out.balanceDollars !== null) out.report.push(`credit balance: ${money(out.balanceDollars, out.currency)}`)
    return true
  } catch (err) {
    out.report.push(
      `cloud link: ${shown}; couldn't reach the relay (${String((err as Error)?.message ?? err).slice(0, 120)}). ` +
        "If the cloud environment's network access is limited, allow cfninjas-usage-app-download.dan4277.workers.dev",
    )
    return false
  }
}

// The relay first where there's a link code; Anthropic's API otherwise, or
// when the relay has nothing.
async function fetchFigures($: EngineInterface, prev: DirectFigures | null): Promise<DirectFigures> {
  const viaRelay = blank()
  if (await fetchRelay($, viaRelay)) return viaRelay
  const d = await fetchDirect($, prev && prev.source === 'api' ? prev : null)
  if (d.fetchedAt) d.source = 'api'
  return { ...d, report: [...viaRelay.report, ...d.report] }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await update($, credits, () => null)
    const refreshCredits = async () => {
      const c = await readWidgetCredits($)
      if (c) await update($, credits, () => c)
    }
    await refreshCredits()

    // The direct figures: skipped while the widget here has fresh ones, or
    // its switch is off.
    let lastDirect = 0
    const refreshDirect = async () => {
      const now = await $.clock.now()
      const cr = await read($, credits)
      if (now - lastDirect < DIRECT_EVERY) return
      if (cr && !cr.isBandOn) return
      if (cr && cr.hasWidget && now - cr.fetchedAt <= CREDITS_MAX_AGE && cr.plan) return
      lastDirect = now
      const d = await fetchFigures($, await read($, direct))
      await update($, direct, () => d)
    }
    void refreshDirect()
    await $.command.register({
      name: 'usage-band',
      description: "Show where the usage band's figures come from; link <code> to link this session to the widget; resume to carry on past the 98% stop",
    })

    $.clock.every(30_000, async () => {
      void refreshDirect()
      await update($, tick, n => n + 1)
      await refreshCredits()
      const c = await read($, cache)
      // Switched off in the widget: no band, and no warnings either.
      if (!c || !(await read($, credits))?.isBandOn) return
      const left = c.at + c.ttlMs - (await $.clock.now())
      // One warning per cache refresh, in the last five minutes.
      if (left > 0 && left <= WARN_BEFORE && (await read($, warnedAt)) !== c.at) {
        await update($, warnedAt, () => c.at)
        const tokens = (await $.session.usage()).context.tokens ?? 0
        $.ui.toast(
          `Prompt cache goes cold in ${Math.ceil(left / 60000)} min. ` +
            'After that, your next message re-reads the whole conversation and uses more of your limit; a short message now keeps it warm.' +
            (tokens >= BIG_CONTEXT
              ? ` This chat holds about ${Math.round(tokens / 1000)}k tokens: if you are stepping away, run /end (or a handoff) and start fresh instead.`
              : ''),
        )
      }
    })
    return next(e)
  })

  // The hard stop. Runs for subagents too, so a fan-out stops as well. The
  // override lasts until every window is back under STOP_AT (a reset).
  on('tool.call', async ($, e, next) => {
    const hit = limitsHit((await $.session.usage()).rateLimits)
    if (!hit.length) {
      if (await read($, stopOverride)) await update($, stopOverride, () => false)
      return next(e)
    }
    if (ALLOWED_WHEN_STOPPED.test(e.tool) || (await read($, stopOverride))) return next(e)
    const msg = stopMessage(hit)
    const key = hit.map(r => `${r.kind}:${r.resetsAt ?? ''}`).join('|')
    if ((await read($, stopNoticed)) !== key) {
      await update($, stopNoticed, () => key)
      $.ui.toast(`Stopped at ${STOP_AT}% of your Claude usage limit. Claude will ask what to do next.`)
    }
    return { deny: msg }
  })

  on('prompt.submit', async ($, e, next) => {
    if (RESUME_PHRASE.test(String(e.text ?? ''))) await update($, stopOverride, () => true)
    return next(e)
  })

  on('command.run', { command: 'usage-band' }, async ($, e) => {
    const [verb, arg] = String(e.args ?? '').trim().split(/\s+/)
    if (verb === 'resume') {
      await update($, stopOverride, () => true)
      return { text: `Usage band: carrying on past the ${STOP_AT}% stop in this session until the limit resets.` }
    }
    if (verb === 'link') {
      const code = String(arg ?? '').trim().toLowerCase()
      if (!CODE_RE.test(code)) {
        return { text: "That isn't a link code. In the widget's menu choose Link Cloud Sessions… and copy the code after CF_USAGE_LINK=." }
      }
      await $.store.set(LINK_KEY, code)
    } else if (verb === 'unlink') {
      await $.store.delete(LINK_KEY)
    }
    const cr = await read($, credits)
    const d = await fetchFigures($, await read($, direct))
    await update($, direct, () => d)
    const widget = !cr || !cr.hasWidget
      ? 'widget: not on this computer'
      : `widget: on this computer, band ${cr.isBandOn ? 'on' : 'off'}, figures from ${cr.fetchedAt ? new Date(cr.fetchedAt).toLocaleString() : 'never'}`
    return { text: ['Usage band', widget, ...d.report].join('\n') }
  })

  // The main loop's turn just made requests, so the cache was refreshed now.
  // Subagents have caches of their own and leave this one alone.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) return result
    const u = result.usage
    const prev = await read($, cache)
    // The request says which lifetime it wrote; otherwise keep what we knew,
    // else assume a subscription's hour when rate-limit windows are reported.
    let ttlMs = prev?.ttlMs ?? 0
    if (u?.ephemeral_1h_input_tokens) ttlMs = HOUR
    else if (u?.ephemeral_5m_input_tokens) ttlMs = FIVE_MIN
    if (!ttlMs) ttlMs = (await $.session.usage()).rateLimits.length ? HOUR : FIVE_MIN
    const info: CacheInfo = { at: await $.clock.now(), ttlMs }
    await update($, cache, () => info)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    await read($, tick) // redraw on the 30s tick
    const cr = await read($, credits)
    if (!cr || !cr.isBandOn) return next(e)
    const c = await read($, cache)
    const d = await read($, direct)
    const usage = await $.session.usage()
    const now = await $.clock.now()
    const { Box, Text } = $.ui.resolve(e)

    const parts: JSX.Element[] = []
    const sep = (k: string) => <Text key={k} dimColor>{' | '}</Text>

    if (!c) {
      parts.push(<Text key="cache" dimColor>cache: no requests yet</Text>)
    } else {
      const left = c.at + c.ttlMs - now
      const mins = Math.max(0, Math.ceil(left / 60000))
      const color = left <= 0 ? 'error' : left <= WARN_BEFORE ? 'warning' : 'success'
      const tokens = usage.context.tokens ?? 0
      const cold = tokens >= BIG_CONTEXT
        ? `○ cache cold · next message re-reads ${Math.round(tokens / 1000)}k`
        : '○ cache cold'
      parts.push(
        <Text key="cache" color={color}>
          {left > 0 ? `● cache warm ${mins}m` : cold}
        </Text>,
      )
    }

    // Plan, then its limits: "Pro · 5h 61% · week 32%", or on Ultra, which has
    // no 5-hour limit, "Ultra · no 5h limit · week 32%".
    const pct = (kind: string) => usage.rateLimits.find(r => r.kind === kind)?.percentUsed
    const fh = pct('five_hour')
    const wk = pct('seven_day')
    const plan = cr.plan ?? d?.plan ?? null
    const bits = [
      plan,
      fh !== undefined
        ? `5h ${Math.round(fh)}%`
        : cr.noFiveHour || d?.noFiveHour || plan === 'Ultra' || (!cr.hasWidget && wk !== undefined)
          ? 'no 5h limit' // without the widget: a weekly reading and no 5-hour one
          : null,
      wk !== undefined ? `week ${Math.round(wk)}%` : null,
    ].filter(Boolean)
    if (bits.length) parts.push(sep('s2'), <Text key="rl" dimColor>{bits.join(' · ')}</Text>)
    if (limitsHit(usage.rateLimits).length) {
      const over = await read($, stopOverride)
      parts.push(sep('s5'), <Text key="stop" color="error">{over ? `past ${STOP_AT}%: resumed` : `STOPPED at ${STOP_AT}%`}</Text>)
    }

    // The widget's figures when fresh (its fetchedAt is wall-clock epoch ms, as
    // $.clock.now() is), else the band's own.
    const w = cr.hasWidget && now - cr.fetchedAt <= CREDITS_MAX_AGE ? cr : null
    const own = d && now - d.fetchedAt <= CREDITS_MAX_AGE ? d : null
    const used = w?.usedDollars ?? own?.usedDollars ?? null
    const limit = w?.limitDollars ?? own?.limitDollars ?? null
    const balance = w?.balanceDollars ?? own?.balanceDollars ?? null
    const cur = w && w.usedDollars !== null ? null : own?.currency ?? null
    if (used !== null && limit !== null) {
      parts.push(sep('s3'), <Text key="mo" dimColor>monthly usage/limit {money(used, cur)} / {money(limit, cur)}</Text>)
    }
    if (balance !== null) {
      parts.push(sep('s4'), <Text key="bal" dimColor>usage credits {money(balance, cur)}</Text>)
    }

    return <Box>{parts}</Box>
  })
}
