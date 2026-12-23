import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HookOf, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { onSessionReady, publishRegistry, registerSession, statusLine } from '../hooks/session.ts'
import { deferred, coreHarness as harness, spawn, start, status, stub } from './harness.ts'

const command = ($: Engine, args = '') => $.command.run({ command: 'claudex', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })

test('status line is idle, running, sign-in needed and login days under five', () => {
  const s = status()
  expect(statusLine(s, 0)).toBe('idle')
  s.login = { state: 'ok', days_left: 4 }
  expect(statusLine(s, 2)).toBe('2 running · login 4d')
  s.login = { state: 'expired', days_left: null }
  expect(statusLine(s, 0)).toBe('idle · sign-in needed')
  s.policy.CLAUDEX = 'off'
  expect(statusLine(s, 0)).toBeUndefined()
})

test('refresh cadence is sixty seconds idle and thirty running; off still observes external changes', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX: 'off' }) })
  await start($)
  expect(h.commands).toEqual(['claudex'])
  expect(h.agents).toHaveLength(0)
  h.opts.status.policy.CLAUDEX = 'on'
  await h.clock.advance(59999)
  expect(h.agents).toHaveLength(0)
  await h.clock.advance(1)
  expect(h.agents.map(a => a.name)).toEqual(['gpt-luna', 'gpt-terra', 'gpt-sol', 'gpt-astra', 'gpt-adversary'])
  expect(h.statuses.at(-1)).toBe('idle')
  await spawn($, { workflow: { runId: 'wf_1', agentIndex: 1 } })
  expect(h.statuses.at(-1)).toBe('1 running')
  const n = h.calls.length
  await h.clock.advance(29999)
  expect(h.calls).toHaveLength(n)
  await h.clock.advance(1)
  expect(h.calls.slice(n).map(c => c.argv[1])).toEqual(['status'])
})

test('login returns split URL immediately, shares one reader, drains stderr and clears ownership', async ($, on) => {
  const url = 'https://example.invalid/authorize'
  const finish = deferred(), drained = deferred()
  let attempts = 0
  const h = harness(on, { status: status(), async *child() {
    ++attempts
    yield { stream: 'stdout', text: 'URL https://exam' }
    yield { stream: 'stdout', text: 'ple.invalid/authorize\n' }
    await finish.promise
    yield { stream: 'stderr', text: 'ignored diagnostic\n' }
    yield { stream: 'stdout', text: 'OK signed in\n' }
    drained.resolve()
    return { code: 0, signal: null }
  } })
  await start($)
  const first = await command($, 'login')
  expect(first.text).toContain(url)
  expect(first.isTextDisplayOnly).toBe(true)
  expect(await command($, 'login')).toMatchObject({ text: first.text, isTextDisplayOnly: true })
  expect(attempts).toBe(1)
  expect(JSON.stringify([...h.state])).not.toContain(url)
  finish.resolve(); await drained.promise; await h.clock.advance(0)
  expect(h.toasts).toContain('claudex: signed in')
  await command($, 'login')
  expect(attempts).toBe(2)
})

test('logout ends a pending login and suppresses its late toast; auth state has only allowed fields', async ($, on) => {
  const waiting = deferred()
  const h = harness(on, { status: status(), route: ({ argv }) => argv[1] === 'logout' ? stub('OK signed out\n') :
    stub(JSON.stringify({ ...status(), login: { state: 'none', days_left: null, private_detail: 'must-not-publish' } })), async *child() {
    try { yield { stream: 'stdout', text: 'URL https://example.invalid/authorize\n' }; await waiting.promise }
    finally { waiting.resolve() }
    return { code: 6, signal: null }
  } })
  await start($); await command($, 'login')
  const logout = await command($, 'logout')
  waiting.resolve(); await h.clock.advance(0)
  expect(logout.text).toBe('OK signed out')
  expect(h.toasts).toEqual([])
  expect(JSON.stringify([...h.state])).not.toContain('private_detail')
})

test('config preserves env precedence, argv validation and effective policy context', async ($, on) => {
  const s = status({ CLAUDEX: 'off' })
  const h = harness(on, { status: s, route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(s))
    if (argv[1] === 'set' && s.policy_sources.CLAUDEX !== 'env') s.policy.CLAUDEX = argv[3]!
    return stub('')
  } })
  await start($)
  expect((await command($, 'status')).text).toContain('ChatGPT sign-in: ok')
  expect((await command($, 'config BAD on')).text).toContain('Usage:')
  expect((await command($, 'config CLAUDEX on')).context?.[0]).toContain('CLAUDEX=on')
  expect(h.calls.find(c => c.argv[1] === 'set')?.argv.slice(1)).toEqual(['set', 'CLAUDEX', 'on'])
  s.policy_sources.CLAUDEX = 'env'
  expect((await command($, 'config CLAUDEX off')).text).toContain('which wins')
})

test('workers pane renders native live tier, slug, state, elapsed time and cwd on both surfaces', async ($, on) => {
  const h = harness(on, { status: status() })
  await start($); await spawn($, { cwd: '/repo/worktree' })
  await h.clock.advance(1000)
  expect((await command($, 'workers')).text).toBe('Workers pane opened.')
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'claudex', surface, component: 'Pane', requestId: 'claudex-workers',
      props: { title: 'claudex workers', isFocused: true, bodyColumns: 90, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
    expect(await pane.find({ type: 'Text', text: /sol gpt-6\.2-sol running 1s worktree/ })).toBeDefined()
    await pane.press({ key: 'close' }); expect(h.closed.at(-1)).toBe('claudex-workers'); await pane.unmount()
  }
})

test('stale status cannot undo a newer switch and a new session clears the registry', async ($, on) => {
  const hold = deferred(), entered = deferred()
  let blocked = false, off = false
  const h = harness(on, { status: status(), async route({ argv }) {
    if (argv[1] === 'status') {
      if (blocked) { blocked = false; entered.resolve(); await hold.promise; return stub(JSON.stringify(status())) }
      return stub(JSON.stringify(status({ CLAUDEX: off ? 'off' : 'on' })))
    }
    if (argv[1] === 'check-cwd') return stub('/repo\n')
    return stub('{}')
  } })
  await start($); await spawn($)
  blocked = true
  const stale = command($, 'status'); await entered.promise
  off = true
  const newer = command($, 'status')
  await h.clock.advance(0)
  const countBeforeRelease = h.calls.filter(c => c.argv[1] === 'status').length
  hold.resolve(); await stale
  expect((await newer).text).toContain('off')
  expect(h.calls.filter(c => c.argv[1] === 'status')).toHaveLength(countBeforeRelease + 1)
  expect(h.state.get('claudex:on')?.value).toBe(false)
  h.opts.sessionId = 'session-b'
  await command($, 'status')
  expect(h.state.get('claudex:registry')?.value).toEqual({ session: 'session-b', labels: [], entries: {} })
})

test('malformed, failed and timed-out login attempts never pin a stale URL or toast private output', async ($, on) => {
  let n = 0
  const release = deferred()
  const h = harness(on, { status: status(), async *child() {
    if (++n === 1) {
      yield { stream: 'stderr', text: 'private diagnostic' }
      yield { stream: 'stdout', text: 'not a URL\n' }
      return { code: 7, signal: null }
    }
    if (n === 2) await release.promise
    yield { stream: 'stdout', text: 'URL https://example.invalid/sign-in\n' }
    return { code: 0, signal: null }
  } })
  await start($)
  expect((await command($, 'login')).text).toBe('claudex: sign-in failed')
  const waiting = command($, 'login')
  await h.clock.advance(0); await h.clock.advance(600_000)
  expect((await waiting).text).toBe('claudex: sign-in timed out')
  expect((await command($, 'login')).text).not.toContain('https://')
  release.resolve(); await h.clock.advance(0)
  expect((await command($, 'login')).text).toContain('https://example.invalid/sign-in')
  expect(h.toasts).toContain('claudex: sign-in timed out')
  expect(h.toasts.join('\n')).not.toContain('private diagnostic')
})

test('after logout a cancelled reader never hands a second invocation its old URL', async ($, on) => {
  const released = deferred(), closed = deferred()
  let attempts = 0
  harness(on, { status: status(), async *child() {
    const attempt = ++attempts
    try {
      yield { stream: 'stdout', text: `URL https://example.invalid/attempt-${attempt}\n` }
      if (attempt === 1) await released.promise
    } finally { if (attempt === 1) closed.resolve() }
    return { code: 0, signal: null }
  }, route: ({ argv }) => argv[1] === 'logout' ? stub('OK signed out\n') : stub(JSON.stringify(status())) })
  await start($)
  expect((await command($, 'login')).text).toContain('attempt-1')
  await command($, 'logout')
  expect((await command($, 'login')).text).not.toContain('attempt-1')
  released.resolve(); await closed.promise
})

test('an unapplied policy retries subscribers even without a new policy change', async ($, on) => {
  let fail = true, calls = 0
  const h = harness(on, { status: status(), async registerAgent() {
    ++calls
    if (fail) throw new Error('temporary registration failure')
  } })
  await start($)
  fail = false
  await command($, 'status')
  expect(calls).toBeGreaterThan(1)
  expect(h.agents.map(a => a.name)).toContain('gpt-sol')
})

test('registry read retries once and a double failure leaves stored metadata untouched until a new spawn', async () => {
  let hook!: HookOf<'session.start'>, reads = 0
  registerSession(((_name: string, handler: typeof hook) => { hook = handler }) as unknown as On)
  const saved = { session: 'session-a', labels: ['gpt-6.2-sol'], entries: {} }
  let stored = saved
  onSessionReady(() => publishRegistry({ session: 'session-a', labels: [], entries: {} }))
  const $ = {
    plugin: { root: '/plugin' }, session: { id: async () => 'session-a' },
    state: { get: async () => { ++reads; throw new Error('state unavailable') },
      set: async (ref: { key: string }, value: typeof saved) => { if (ref.key === 'registry') stored = value; return { isSet: true, version: 1 } } },
    command: { register: async () => ({}) }, clock: { every: () => ({ cancel() {} }) },
    process: { run: async () => stub(JSON.stringify(status())) }, ui: { status() {}, toast() {} },
  } as unknown as EngineInterface
  const e = { cwd: '/repo', surface: null, isInteractive: false }
  const next = (async () => ({ cwd: '/repo' })) as unknown as Parameters<typeof hook>[2]
  await hook($, e, next)
  expect(reads).toBe(2)
  expect(stored).toBe(saved)
  await publishRegistry({ ...saved, entries: { a: { tier: 'sol' } as never } })
  expect(stored).toMatchObject({ entries: { a: { tier: 'sol' } } })
})
