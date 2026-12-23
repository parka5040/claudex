import { expect, test } from 'claude-code/testing'
import { resolveModel, sandboxCommand, shellQuote } from '../hooks/cli.ts'
import { complete, deferred, entry, coreHarness as harness, spawn, start, status, stub } from './harness.ts'

const workflow = { runId: 'wf_1', agentIndex: 1 }

test('sandbox wrapper quotes literals and keeps XDG_CONFIG_HOME through env -i', () => {
  expect(shellQuote("a'b\n$c")).toBe("'a'\\''b\n$c'")
  expect(shellQuote('')).toBe("''")
  expect(sandboxCommand('/p x', '/r x', "don't")).toBe(
    `/usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="\${XDG_CONFIG_HOME-}" PATH=/usr/bin:/bin /bin/bash '/p x/bin/claudex' sandbox --cwd '/r x' --path "$PATH" -c 'don'\\''t'`)
})

test('registration, offers and admission respect configured tiers, including adversary family', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX_TIERS: 'terra,astra', CLAUDEX_WORKER_MODE: 'read', CLAUDEX_ADVERSARY_MODEL: 'gpt-6.3-astra@persistent' }) })
  await start($)
  expect(h.agents.map(a => a.name)).toEqual(['gpt-terra', 'gpt-astra', 'gpt-adversary'])
  expect(h.agents[0]?.tools).toEqual(['Read', 'Grep', 'Glob'])
  expect(h.agents[0]?.description).toContain('Straightforward')
  expect((await spawn($)).deny).toContain('tier')
  expect((await spawn($, { subagentType: 'claudex:gpt-adversary', workflow })).deny).toContain('Workflow')
  expect((await spawn($, { subagentType: 'claudex:gpt-astra', isTeammate: true })).deny).toContain('team')
  expect((await spawn($, { subagentType: 'claudex:gpt-adversary' })).agentId).toBe('a')
  expect(entry(h, 'a')).toMatchObject({ mode: 'read', label: 'gpt-6.3-astra', effort: 'persistent' })
  h.opts.status.policy.CLAUDEX_TIERS = 'terra'
  expect((await spawn($, { subagentType: 'claudex:gpt-adversary' })).deny).toContain('astra')
})

test('spawn checks and stores canonical cwd, pinned model, persistent bit, label and effort', async ($, on) => {
  const h = harness(on, { status: status(), route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(status()))
    if (argv[1] === 'check-cwd') return argv[5] === '/alias' ? stub('/real/worktree\n') : stub('', 3, 'unsafe cwd')
    if (argv[1] === 'models') return stub(JSON.stringify({ models: { sol: { slug: 'gpt-7.1-sol', persistent: true, context: 1000 } } }))
    return stub('')
  } })
  await start($)
  expect((await spawn($, { cwd: '/', model: 'haiku' })).deny).toContain('unsafe cwd')
  expect(await spawn($, { cwd: '/alias', model: 'haiku' })).toMatchObject({ agentId: 'a', model: 'gpt-7.1-sol' })
  expect(h.calls.find(c => c.argv[1] === 'models')?.init?.timeoutMs).toBe(10000)
  expect(entry(h, 'a')).toMatchObject({ cwd: '/real/worktree', label: 'gpt-7.1-sol', model: { persistent: true }, effort: 'high' })
})

test('parallel same-tier workflows reserve synchronously and bind exact returned ids', async ($, on) => {
  const a = deferred(), b = deferred(), entered = deferred()
  let count = 0
  const h = harness(on, { status: status({ CLAUDEX_MAX_PARALLEL: '2' }), async spawn(e) {
    if (++count === 2) entered.resolve()
    await (e.description === 'a' ? a.promise : b.promise)
    return { agentId: `id-${e.description}`, model: e.model! }
  } })
  await start($)
  const first = spawn($, { workflow, prompt: 'first' })
  const second = spawn($, { workflow: { ...workflow, agentIndex: 2 }, description: 'b', prompt: 'second' })
  await entered.promise
  expect((await spawn($, { workflow })).deny).toBe('claudex: 2 GPT agents already running (CLAUDEX_MAX_PARALLEL=2)')
  b.resolve(); await second
  a.resolve(); await first
  expect(entry(h, 'id-a')?.prompt).toBe('first')
  expect(entry(h, 'id-b')?.prompt).toBe('second')
  await complete($, 'id-a'); await complete($, 'id-a')
  expect(h.statuses.at(-1)).toBe('1 running')
})

test('cap releases on deny, throw and completion, then is reacquired on resume', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX_MAX_PARALLEL: '1' }), spawn(e) {
    if (e.description === 'deny') return { deny: 'downstream' }
    if (e.description === 'throw') throw new Error('boom')
    return { agentId: e.resume?.agentId ?? e.description, model: e.model ?? 'haiku' }
  } })
  await start($)
  expect((await spawn($, { description: 'deny' })).deny).toBe('downstream')
  await spawn($, { description: 'throw' })
  expect(h.statuses.at(-1)).toBe('idle')
  await spawn($)
  await $.agent.report({ agentId: 'a', subagentType: 'claudex:gpt-sol', provider: { plugin: 'claudex', tier: 'user' }, status: 'completed', text: 'answer' })
  await complete($)
  expect(h.statuses.at(-1)).toBe('idle')
  h.opts.status.policy.CLAUDEX_WORKER_MODE = 'read'
  expect((await spawn($, { resume: { agentId: 'a' } })).agentId).toBe('a')
  expect(h.calls.filter(c => c.argv[1] === 'check-cwd').at(-1)?.argv.slice(2)).toEqual(['--mode', 'read', '--cwd', '/repo'])
  expect(entry(h, 'a')?.mode).toBe('read')
  expect(h.statuses.at(-1)).toBe('1 running')
  await complete($, 'a', 'resume', 'aborted')
  await $.agent.report({ agentId: 'a', subagentType: 'claudex:gpt-sol', provider: { plugin: 'claudex', tier: 'user' }, status: 'stopped', text: '' })
  expect(h.statuses.at(-1)).toBe('idle')
  expect((await spawn($, { resume: { agentId: 'missing' } })).deny).toContain('metadata')
})

test('reconciliation releases missing normal runs but waits thirty minutes on workflows', async ($, on) => {
  const h = harness(on, { status: status() })
  await start($)
  await spawn($)
  await spawn($, { workflow, description: 'wf' })
  await h.clock.advance(30000)
  expect(h.statuses.at(-1)).toBe('1 running')
  expect(entry(h, 'a')?.state).toBe('done')
  expect(entry(h, 'wf')?.state).toBe('running')
  await h.clock.advance(30 * 60000)
  expect(h.statuses.at(-1)).toBe('idle')
})

test('foreign spawns pass untouched and never run claudex commands', async ($, on) => {
  const h = harness(on, { status: status() })
  await start($)
  const calls = h.calls.length
  expect(await spawn($, { subagentType: 'Explore', model: 'gpt-gateway' })).toEqual({ agentId: 'a', model: 'gpt-gateway' })
  expect(h.calls).toHaveLength(calls)
  expect(entry(h, 'a')).toBeUndefined()
})

test('unusable catalog entries never select retired terra and fall back to sol', async ($, on) => {
  const h = harness(on, { status: status(), route: ({ argv }) => argv[1] === 'status' ? stub(JSON.stringify(status())) :
    argv[1] === 'check-cwd' ? stub('/repo\n') : stub(JSON.stringify({ models: { terra: { slug: 'gpt-5.6-terra', persistent: true, context: 400 } } })) })
  await start($)
  const result = await spawn($, { subagentType: 'claudex:gpt-terra' })
  expect(result.model).toBe('gpt-6.2-sol')
  expect(entry(h)?.effort).toBe('medium')
})

test('a denied or duplicate resume is fenced; a stopped report cannot free the resumed slot', async ($, on) => {
  const lock = deferred(), entered = deferred()
  const h = harness(on, { status: status(), async spawn(e) {
    if (e.description === 'deny') {
      entered.resolve(); await lock.promise; return { deny: 'resume denied' }
    }
    return { agentId: e.description, model: e.model ?? 'gpt-6.2-sol' }
  } })
  await start($); await spawn($); await complete($, 'a', 'prior', 'aborted')
  const resume = { agentId: 'a' }
  const denied = spawn($, { resume, description: 'deny' })
  await entered.promise
  expect((await spawn($, { resume })).deny).toContain('already running')
  lock.resolve(); expect((await denied).deny).toBe('resume denied')
  expect(entry(h)?.state).toBe('done')
  await spawn($, { resume })
  await $.agent.report({ agentId: 'a', subagentType: 'claudex:gpt-sol', provider: { plugin: 'claudex', tier: 'user' }, status: 'stopped', text: '' })
  await complete($, 'a', 'prior', 'aborted')
  expect(entry(h)?.state).toBe('running')
  await complete($, 'a', 'current')
  expect(h.statuses.at(-1)).toBe('idle')
})

test('a versioned adversary model means the family current model', () => {
  const catalog = { source: 'backend' as const, age_s: 0, models: { astra: { slug: 'gpt-6.3-astra', persistent: true, context: 1 } } }
  expect(resolveModel('adversary', catalog, { CLAUDEX_ADVERSARY_MODEL: 'gpt-6.2-astra@max' })).toEqual({ model: catalog.models.astra, effort: 'max' })
  expect(resolveModel('adversary', null, { CLAUDEX_ADVERSARY_MODEL: 'gpt-5.6-terra' })).toMatchObject({ model: { slug: 'gpt-6.1-terra' }, effort: 'medium' })
})

test('spawn uses the parent directory at dispatch and does not bind a rewritten native type', async ($, on) => {
  const h = harness(on, { status: status(), cwd: '/parent-current', listed: [{ id: 'a', type: 'Explore' }] as never })
  await start($, '/original')
  expect((await spawn($)).agentId).toBe('a')
  expect(h.calls.find(c => c.argv[1] === 'check-cwd')?.argv[5]).toBe('/parent-current')
  expect(entry(h)).toBeUndefined()
  expect(h.statuses.at(-1)).toBe('idle')
})

test('agent report holds capacity and an immediate resume waits for turn.complete', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX_MAX_PARALLEL: '1' }) })
  await start($); await spawn($)
  await $.agent.report({ agentId: 'a', subagentType: 'claudex:gpt-sol', provider: { plugin: 'claudex', tier: 'user' }, status: 'completed', text: 'answer' })
  expect((await spawn($, { description: 'b' })).deny).toContain('1 GPT agents already running')
  const resume = spawn($, { resume: { agentId: 'a' } })
  await h.clock.advance(0)
  await complete($)
  expect((await resume).agentId).toBe('a')
})

test('keeps only one hundred finished runs and treats the oldest as unavailable to resume', async ($, on) => {
  const h = harness(on, { status: status() })
  await start($)
  for (let i = 0; i <= 100; i++) { await spawn($, { description: `run-${i}` }); await complete($, `run-${i}`) }
  expect(Object.keys((h.state.get('claudex:registry')?.value as { entries: object }).entries)).toHaveLength(100)
  expect(entry(h, 'run-0')).toBeUndefined()
  expect((await spawn($, { resume: { agentId: 'run-0' } })).deny).toContain('metadata')
})
