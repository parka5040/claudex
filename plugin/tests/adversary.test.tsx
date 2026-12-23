import { expect, test } from 'claude-code/testing'
import type { Engine, Plugin, TestBody } from 'claude-code/testing'
import type { AgentSpawnInput } from 'claude-code'
import type { ClaudexReview, Registry } from '../types/index.d.ts'
import { complete, deferred, harness, spawn, start, status, stub } from './harness.ts'

const type = 'claudex:gpt-adversary'
const reviewTool = 'mcp__claudex__review'
const storeKey = 'claudex:v2:session-a'
const provider = { plugin: 'claudex', tier: 'user' } as const
// The kit sends plugin-initiated spawns as the raw Agent input; model the engine's normalization before the hooks see it.
const native: Plugin = { name: 'native-spawn-stub', tier: 'prepend', register(on) {
  on('agent.spawn', ($, e, next) => {
    const raw = e as typeof e & { subagent_type?: string; run_in_background?: boolean }
    if (e.subagentType || !raw.subagent_type) return next(e)
    return next({ ...e, subagentType: raw.subagent_type, background: !!raw.run_in_background })
  })
} }
const nativeTest = (name: string, body: TestBody) => test(name, { plugins: [native] }, body)
const finding = (id: string) => ({ id, severity: 'high', title: `Title ${id}`, mechanism: `Mechanism ${id}`,
  evidence: `Evidence ${id}`, fix: `Fix ${id}`, unverified: id === 'F2' })
const structured = 'private report prose\n```claudex-findings\n' + JSON.stringify([finding('F1'), finding('F2')]) + '\n```'
const report = ($: Engine, agentId: string, text = structured, status: 'completed' | 'failed' | 'stopped' = 'completed') =>
  $.agent.report({ subagentType: type, agentId, text, status, provider })
async function tool($: Engine, name: 'review' | 'verdict', input: Record<string, unknown>) {
  const result = await $.tool.call({ tool: `mcp__claudex__${name}`, ...input })
  return { error: !!result.isError || !!result.deny, text: result.text ?? result.deny ?? String(result.result ?? '') }
}
const review = ($: Engine, artifact = 'private artifact') => tool($, 'review', { artifact, context: 'private context', cwd: '/repo/tree' })
const vote = ($: Engine, id: string, verdicts: { id: string; stance: string; note: string }[], round = 1) =>
  tool($, 'verdict', { review: id, round, verdicts })
const unresolved = (id = 'F1', note = 'need decision') => ({ id, stance: 'unresolved', note })
const rebutted = (id = 'F1', note = 'counter evidence') => ({ id, stance: 'rebutted', note })
const accepted = (id = 'F1', note = 'changed') => ({ id, stance: 'accepted', note })
const command = ($: Engine, args: string) => $.command.run({ command: 'claudex', args, origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 110 } })
const reviews = (h: ReturnType<typeof harness>) => h.state.get('claudex:reviews')?.value as Record<string, ClaudexReview> | undefined
const mount = ($: Engine, surface: 'terminal' | 'desktop' = 'terminal') => $.ui.mount({
  plugin: 'claudex', surface, component: 'Pane', requestId: 'claudex-findings',
  props: { title: 'claudex adversary review', isFocused: true, bodyColumns: 90, placement: 'dock',
    scroll: { offset: 0, bodyRows: 24 }, view: {} },
})
function setup(on: Parameters<typeof harness>[0], opts: Partial<Parameters<typeof harness>[1]> = {}) {
  const spawns: AgentSpawnInput[] = []
  const h = harness(on, { status: status(), ...opts, spawn: e => {
    spawns.push(e)
    return opts.spawn ? opts.spawn(e) : { agentId: e.resume?.agentId ?? `a${spawns.length}`, model: e.model ?? 'gpt-6.3-astra' }
  } })
  return { h, spawns }
}
async function launched($: Engine, artifact?: string) {
  const answer = await review($, artifact)
  const match = /^Started review (R[0-9a-f]{6}) as agent (\S+) \(([^)]+)\)\. Its report will arrive as that agent's hand-back\.$/.exec(answer.text)
  expect(match, answer.text).not.toBeNull()
  return { id: match![1]!, agent: match![2]!, model: match![3]! }
}
async function step($: Engine, agentId: string) {
  for await (const _ of $.turn.step({ agentId, turnId: 't', index: 0, model: 'gpt-6.3-astra', messageCount: 1 })) { /* drain */ }
}
const response = async function* () {
  yield { stream: 'stdout' as const, text: '{"type":"response.completed","response":{"usage":{}}}\n' }
  return { code: 0, signal: null }
}

nativeTest('review validates and gates native launches; placeholder cannot suppress the private brief', async ($, on) => {
  const { h, spawns } = setup(on, { child: response })
  on('session.messages', () => ({ value: [{ role: 'user', content: [{ type: 'text', text: spawns.at(-1)?.prompt ?? 'env' }] }] }))
  on('tool.list', () => ({ value: ['Read', 'Grep', 'Edit', 'Bash'].map(name => ({ name, description: name, mcp: false })) }))
  await start($)
  expect(h.tools).toEqual(['review', 'verdict'])
  for (const input of [{ artifact: '' }, { artifact: 'x'.repeat(200001) }, { artifact: 'x', context: 'y'.repeat(20001) },
    { artifact: 'x', cwd: 'relative' }, { artifact: 'x', wait: true }]) expect((await tool($, 'review', input)).error).toBe(true)
  expect(h.checks).toHaveLength(0)
  for (const decision of ['ask', 'deny'] as const) {
    h.opts.check = { decision, reason: decision === 'deny' ? 'blocked' : undefined }
    expect((await review($)).text).toContain(decision === 'deny' ? 'blocked' : 'needs permission')
  }
  expect(spawns).toHaveLength(0)
  h.opts.check = { decision: 'allow' }
  const { id, agent, model } = await launched($)
  expect(model).toBe('gpt-6.3-astra')
  expect(spawns[0]).toMatchObject({ cwd: '/repo/tree', subagentType: type, background: true, description: `review ${id} round 1` })
  expect(spawns[0]?.prompt).toContain(`${id} round 1`)
  expect(spawns[0]?.prompt).not.toContain('private artifact')
  expect(h.checks.at(-1)).toEqual({ tool: reviewTool, input: { artifact: 'private artifact', context: 'private context', cwd: '/repo/tree' } })
  await step($, agent)
  const body = JSON.parse(h.children[0]?.input ?? '{}')
  expect(body.input[1].content.map((item: { text: string }) => item.text)).toEqual([
    'Context:\nprivate context\n\nArtifact:\nprivate artifact', spawns[0]?.prompt,
  ])
  expect(body.tools[0].tools.map((item: { name: string }) => item.name)).toEqual(['Read', 'Grep', 'Glob', 'SubagentHandback'])
  expect(JSON.stringify([...h.state])).not.toContain('private artifact')
  expect(JSON.stringify([...h.state])).not.toContain('private context')
  expect(reviews(h)?.[id]?.rounds[0]?.agentId).toBe(agent)
  expect((await tool($, 'review', { artifact: '💡'.repeat(200000), context: '💡'.repeat(20000) })).error).toBe(false)
  h.opts.status.policy.CLAUDEX = 'off'
  await command($, 'status')
  expect((await review($)).error).toBe(true)
  expect(spawns).toHaveLength(2)
})

nativeTest('cold-off tools are absent, disabled tier refuses, and a native spawn denial leaves no review', async ($, on) => {
  const { h, spawns } = setup(on, { status: status({ CLAUDEX: 'off' }), spawn: () => ({ deny: 'engine refused this directory' }) })
  await start($)
  expect(h.tools).toEqual([])
  expect((await review($)).error).toBe(true)
  h.opts.status.policy.CLAUDEX = 'on'
  h.opts.status.policy.CLAUDEX_TIERS = 'sol'
  await command($, 'status')
  expect((await review($)).text).toContain('not enabled')
  expect(spawns).toHaveLength(0)
  h.opts.status.policy.CLAUDEX_TIERS = 'sol,astra'
  await command($, 'status')
  expect(await review($)).toMatchObject({ error: true, text: 'engine refused this directory' })
  expect(spawns).toHaveLength(1)
  expect(Object.keys(reviews(h) ?? {})).toEqual([])
})

nativeTest('observing an external switch with status then config keeps review activation synchronized', async ($, on) => {
  const s = status({ CLAUDEX: 'off' })
  const { h } = setup(on, { status: s, route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(s))
    if (argv[1] === 'set') { s.policy.CLAUDEX = argv[3]!; return stub('') }
    if (argv[1] === 'check-cwd') return stub(`${argv[5]}\n`)
    return stub('null')
  } })
  await start($)
  s.policy.CLAUDEX = 'on'; await command($, 'status')
  expect((await command($, 'config CLAUDEX on')).context).toBeUndefined()
  expect(h.tools).toEqual(['review', 'verdict'])
  await launched($)
  s.policy.CLAUDEX = 'off'; await command($, 'status')
  await command($, 'config CLAUDEX off')
  expect((await review($)).text).toContain('claudex is off')
})

nativeTest('config context describes effective policy, not a requested review activation', async ($, on) => {
  const s = status()
  setup(on, { status: s, route: ({ argv }) => {
    if (argv[1] === 'set') { s.policy.CLAUDEX = 'off'; return stub('') }
    return stub(JSON.stringify(s))
  } })
  await start($)
  expect((await command($, 'config CLAUDEX on')).context?.[0]).toContain('CLAUDEX=off')
})

nativeTest('report arrives before launcher resolves, summarizes every finding once, and survives turn.complete and resume', async ($, on) => {
  const entered = deferred(), release = deferred()
  let held = false
  const { h, spawns } = setup(on, { writeState: async (key, value) => {
    if (key === 'claudex:registry' && (value as Registry).entries.a1 && !held) {
      held = true; entered.resolve(); await release.promise
    }
  } })
  await start($)
  const pending = launched($)
  await entered.promise
  const id = spawns[0]?.description.split(' ')[1]!
  expect(id).toMatch(/^R[0-9a-f]{6}$/)
  const result = await report($, 'a1')
  expect(result.text?.startsWith(`claudex review ${id} round 1 (agent a1)`)).toBe(true)
  expect(result.text).toContain('F1 [high] Title F1')
  expect(result.text).toContain('F2 [high] Title F2 UNVERIFIED')
  expect(result.text).toContain('mcp__claudex__verdict')
  expect(result.text).toContain("unresolved findings are the user's to arbitrate")
  release.resolve()
  expect(await pending).toMatchObject({ id, agent: 'a1' })
  await complete($, 'a1')
  const resumed = await spawn($, { subagentType: type, resume: { agentId: 'a1' } })
  expect(resumed.deny).toBeUndefined()
  const repeated = await report($, 'a1', 'follow-up prose')
  expect(repeated.text).toContain(`claudex review ${id} round 1 (agent a1)`)
  expect(repeated.text).toContain('round was already recorded')
  expect(repeated.text).toContain('follow-up prose')
  expect(reviews(h)?.[id]?.rounds).toHaveLength(1)
  expect(reviews(h)?.[id]?.rounds[0]?.findings).toHaveLength(2)
  expect(reviews(h)?.[id]?.running).toBe(false)
  expect(h.submitted).toEqual([])
})

nativeTest('concurrent out-of-order spawns link to exact agents, never to the adversary tier', async ($, on) => {
  const first = deferred(), entered = deferred()
  let n = 0
  const { h, spawns } = setup(on, { async spawn(e) {
    const i = ++n
    if (i === 1) { entered.resolve(); await first.promise }
    return { agentId: `exact-${i}`, model: e.model ?? 'gpt-6.3-astra' }
  } })
  await start($)
  const a = launched($, 'first artifact'); await entered.promise
  const b = await launched($, 'second artifact')
  expect(b.agent).toBe('exact-2')
  await report($, b.agent, 'second-only'); first.resolve()
  const x = await a
  expect(x.agent).toBe('exact-1')
  expect(x.id).not.toBe(b.id)
  expect(spawns.map(s => s.description)).toEqual([`review ${x.id} round 1`, `review ${b.id} round 1`])
  await report($, x.agent)
  expect(reviews(h)?.[x.id]?.rounds[0]?.findings).toHaveLength(2)
  expect(reviews(h)?.[b.id]?.rounds[0]?.findings).toBeNull()
})

test('direct and external-plugin dispatches use their prompt as artifact, and Workflow is refused', {
  plugins: [native, { name: 'foreign', register(on) {
    on('tool.call', { tool: 'mcp__foreign__dispatch' }, async ($) => {
      const result = await $.agent.spawn({ subagentType: 'claudex:gpt-adversary', description: 'review R123abc round 1',
        prompt: 'external artifact', cwd: '/repo/tree' })
      return { result: JSON.stringify(result) }
    })
  } }],
}, async ($, on) => {
  const { h, spawns } = setup(on, { child: response, listed: [{ id: 'a1', cwd: '/repo/worktree', type, status: 'running',
    description: 'direct review', kind: 'local_agent', taskStatus: 'running', label: 'review', startTime: 1790000000000,
    tokenCount: 0, tokenSamples: [], hasRow: true }] })
  on('session.messages', () => ({ value: [] }))
  on('tool.list', () => ({ value: [] }))
  await start($)
  expect((await spawn($, { subagentType: type, workflow: { runId: 'wf', agentIndex: 1 } })).deny).toContain('not available as a Workflow agent')
  expect(Object.keys(reviews(h) ?? {})).toHaveLength(0)
  await spawn($, { subagentType: type, prompt: 'direct artifact', description: 'review R123abc round 1' })
  await $.tool.call({ tool: 'mcp__foreign__dispatch' })
  for (const [agent, artifact] of [['a1', 'direct artifact'], ['a2', 'external artifact']] as const) {
    const state = Object.values(reviews(h) ?? {}).find(r => r.rounds[0]?.agentId === agent)!
    expect(state?.id).toMatch(/^R[0-9a-f]{6}$/)
    await step($, agent)
    expect(h.children.at(-1)?.input).toContain(`Artifact:\\n${artifact}`)
    expect((await report($, agent)).text).toContain(`claudex review ${state.id} round 1 (agent ${agent})`)
    expect(JSON.stringify([...h.state])).not.toContain(artifact)
  }
  expect(h.checks).toEqual([])
  const direct = Object.values(reviews(h) ?? {}).find(r => r.rounds[0]?.agentId === 'a1')!
  await vote($, direct.id, [rebutted()]); await command($, `findings ${direct.id}`)
  const pane = await mount($)
  await pane.press({ key: `round:${direct.id}:1` })
  expect(spawns.at(-1)?.cwd).toBe('/repo/worktree')
  await step($, 'a3')
  expect(h.children.at(-1)?.input).toContain('direct artifact')
  await pane.unmount()
})

nativeTest('unstructured report shows its reason, prose and no-verdict instruction without persisting raw text', async ($, on) => {
  const { h } = setup(on)
  await start($)
  const { id, agent } = await launched($)
  const raw = 'raw prose secret\n```claudex-findings\nnot json\n```'
  const result = await report($, agent, raw)
  expect(result.text?.startsWith(`claudex review ${id} round 1 (agent ${agent})`)).toBe(true)
  expect(result.text).toContain(raw)
  expect(result.text).toContain('invalid findings JSON')
  expect(result.text?.endsWith('answer it in prose and do not call verdict.')).toBe(true)
  expect(reviews(h)?.[id]?.rounds[0]).toMatchObject({ findings: null, findings_error: 'invalid findings JSON, schema, bounds or duplicate ids' })
  expect((await vote($, id, [])).text).toContain('no structured findings')
  expect((await command($, 'findings R999999')).text).toContain('Unknown review')
  expect((await command($, `findings ${id}`)).text).toBe('Findings pane opened.')
  expect(h.state.get('claudex:selected')?.value).toBe(id)
  let pane = await mount($)
  expect(await pane.find({ type: 'Markdown', text: /raw prose secret/ })).toBeDefined()
  await pane.unmount()
  expect(JSON.stringify([...h.state, ...h.stored])).not.toContain('raw prose secret')
  await start($)
  await command($, 'findings')
  pane = await mount($)
  expect(await pane.find({ type: 'Markdown', text: /raw prose secret/ })).toBeUndefined()
  await pane.unmount()
})

nativeTest('stopped and failed reports without text settle even after turn.complete', async ($, on) => {
  const { h } = setup(on)
  await start($)
  for (const status of ['stopped', 'failed'] as const) {
    const { id, agent } = await launched($)
    await complete($, agent, 't', 'aborted')
    expect(reviews(h)?.[id]?.running).toBe(true)
    expect((await report($, agent, '', status)).text).toContain(`${status} before producing a report`)
    expect(reviews(h)?.[id]).toMatchObject({ running: false, rounds: [{ findings: null }] })
  }
  expect((await report($, 'foreign', 'foreign prose')).text).toBe('foreign prose')
})

nativeTest('verdict validates id, round, and findings and opens each unresolved review once on both surfaces', async ($, on) => {
  const { h } = setup(on)
  await start($)
  const first = await launched($)
  await report($, first.agent)
  expect((await vote($, '123-abcdef12', [])).text).toContain('invalid review id')
  expect((await vote($, 'Rffffff', [])).text).toContain('unknown review')
  expect((await vote($, first.id, [], 2)).text).toContain('stale round 2; active is 1')
  expect((await vote($, first.id, [accepted('F3')])).text).toContain('unknown finding F3')
  expect((await vote($, first.id, [accepted()])).text).toBe('Recorded 1. Unanswered: F2.')
  expect((await vote($, first.id, [unresolved('F2')])).text).toBe('All findings answered.')
  await vote($, first.id, [unresolved('F2', 'still unclear')])
  expect(h.opened).toEqual(['claudex-findings'])
  expect(h.toasts.filter(x => x.includes('need your decision'))).toHaveLength(1)
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await mount($, surface)
    expect(await pane.find({ type: 'Text', text: new RegExp(`review ${first.id}`) })).toBeDefined()
    expect(await pane.find({ key: 'claude-F1' })).toBeUndefined()
    expect(await pane.find({ key: 'gpt-F1' })).toBeUndefined()
    expect(await pane.find({ key: 'claude-F2' })).toBeDefined()
    expect(await pane.find({ key: 'gpt-F2' })).toBeDefined()
    await pane.press({ key: 'close' }); await pane.unmount()
  }
  expect(h.closed).toEqual(['claudex-findings', 'claudex-findings'])
  const second = await launched($); await report($, second.agent); await vote($, second.id, [unresolved()])
  expect(h.opened).toEqual(['claudex-findings', 'claudex-findings'])
  expect(h.toasts.filter(x => x.includes('need your decision'))).toHaveLength(2)
})

nativeTest('Send decisions combines toggles, survives off/on acknowledgment, and guards double clicks', async ($, on) => {
  const sent = deferred(), release = deferred()
  const { h } = setup(on, { submit: async text => { sent.resolve(); await release.promise; return { text } } })
  await start($)
  const { id, agent } = await launched($); await report($, agent)
  await vote($, id, [unresolved(), unresolved('F2')])
  const pane = await mount($, 'desktop')
  await pane.press({ key: 'claude-F1' }); await pane.redraw()
  await pane.press({ key: 'claude-F1' }); await pane.redraw()
  expect(reviews(h)?.[id]?.rounds[0]?.decisions.F1).toBeUndefined()
  await pane.press({ key: 'claude-F1' }); await pane.redraw()
  await pane.press({ key: 'gpt-F2' }); await pane.redraw()
  const sending = pane.press({ key: 'send' }); await sent.promise
  h.opts.status.policy.CLAUDEX = 'off'; await command($, 'status')
  h.opts.status.policy.CLAUDEX = 'on'; await command($, 'status')
  await pane.press({ key: 'send' })
  expect(h.submitted).toEqual([`User arbitration on review ${id} round 1: F1 → Claude is right: keep as is; F2 → GPT is right: apply its fix.`])
  release.resolve(); await sending; await pane.redraw()
  expect(reviews(h)?.[id]?.rounds[0]).toMatchObject({ decisions: {}, sent: ['F1', 'F2'] })
  expect(await pane.find({ key: 'send' })).toBeUndefined()
  await pane.unmount()
})

nativeTest('Another round gates ask and deny, prevents double launch, links an early report and appends the agent id', async ($, on) => {
  const release = deferred()
  const { h, spawns } = setup(on, { child: response, writeState: async (key, value) => {
    if (key === 'claudex:registry' && (value as Registry).entries.a2 && !enteredOnce) {
      enteredOnce = true; await release.promise
    }
  } })
  let enteredOnce = false
  on('session.messages', () => ({ value: [] }))
  on('tool.list', () => ({ value: [] }))
  await start($)
  const { id, agent } = await launched($); await report($, agent)
  const pane = await mount($)
  expect(await pane.find({ key: `round:${id}:1` })).toBeUndefined()
  await vote($, id, [rebutted(), unresolved('F2')]); await pane.redraw()
  for (const decision of ['ask', 'deny'] as const) {
    h.opts.check = { decision, reason: decision === 'deny' ? 'blocked again' : undefined }
    await pane.press({ key: `round:${id}:1` })
    expect(spawns).toHaveLength(1)
    expect(h.toasts.at(-1)).toContain(decision === 'deny' ? 'blocked again' : 'needs permission')
  }
  h.opts.check = { decision: 'allow' }
  const pending = pane.press({ key: `round:${id}:1` }); await h.clock.settle()
  expect(enteredOnce, JSON.stringify({ spawns, toasts: h.toasts, appended: h.appended, reviews: reviews(h) })).toBe(true)
  const double = pane.press({ key: `round:${id}:1` }); await h.clock.settle(); await pane.redraw()
  expect(spawns).toHaveLength(2)
  expect(await pane.find({ key: `round:${id}:1` })).toBeUndefined()
  expect(await pane.find({ key: `round:${id}:2` })).toBeUndefined()
  expect(h.checks.at(-1)?.tool).toBe(reviewTool)
  expect(spawns[1]).toMatchObject({ description: `review ${id} round 2`, cwd: '/repo/tree' })
  expect(spawns[1]?.resume).toBeUndefined()
  expect((await vote($, id, [accepted()], 1)).text).toContain('stale round 1; active is 2')
  await step($, 'a2')
  for (const text of ['private artifact', 'private context', 'Evidence F1', 'F1 (rebutted): counter evidence', 'F2 (unresolved): need decision'])
    expect(h.children.at(-1)?.input).toContain(text)
  expect((await report($, 'a2')).text).toContain(`claudex review ${id} round 2 (agent a2)`)
  expect(Object.keys(reviews(h) ?? {})).toEqual([id])
  const announcedBeforeReport = h.appended.length
  release.resolve(); await Promise.all([pending, double])
  expect(announcedBeforeReport).toBe(1)
  expect(h.appended).toHaveLength(1)
  expect(JSON.parse(h.appended[0]!).type).toBe('user')
  expect(h.appended[0]).toContain(`review ${id} round 2 (agent a2)`)
  expect(reviews(h)?.[id]).toMatchObject({ running: false, active_round: 2, rounds: [{ agentId: agent }, { agentId: 'a2' }] })
  await vote($, id, [unresolved()], 2)
  expect(h.opened.filter(x => x === 'claudex-findings')).toHaveLength(2)
  await pane.unmount()
})

nativeTest('session change or off/on during launch cannot bind the old reservation into a new review', async ($, on) => {
  let held = deferred(), entered = deferred()
  const { h } = setup(on, { async spawn(e) { entered.resolve(); await held.promise; return { agentId: e.description, model: e.model ?? 'gpt-6.3-astra' } } })
  await start($)
  let pending = review($); await entered.promise
  h.opts.sessionId = 'session-b'
  await command($, 'status')
  held.resolve(); expect((await pending).error).toBe(true)
  expect(Object.keys(reviews(h) ?? {})).toEqual([])
  expect(h.stored.has('claudex:v2:session-b')).toBe(false)
  held = deferred(); entered = deferred()
  pending = review($); await entered.promise
  h.opts.status.policy.CLAUDEX = 'off'; await command($, 'status')
  h.opts.status.policy.CLAUDEX = 'on'; await command($, 'status')
  held.resolve(); expect((await pending).error).toBe(true)
  expect(Object.keys(reviews(h) ?? {})).toEqual([])
})

nativeTest('an unseen session change during spawn never publishes the old round under the new session', async ($, on) => {
  const entered = deferred(), release = deferred()
  const wrong: unknown[] = []
  const { h } = setup(on, { async spawn(e) {
    entered.resolve(); await release.promise; return { agentId: 'old-agent', model: e.model ?? 'gpt-6.3-astra' }
  }, writeState: async (key, value) => {
    if (h.opts.sessionId === 'session-b' && key === 'claudex:reviews' && Object.keys(value as object).length) wrong.push(value)
  } })
  await start($)
  const pending = review($); await entered.promise
  h.opts.sessionId = 'session-b'; release.resolve()
  expect((await pending).error).toBe(true)
  expect(wrong).toEqual([])
  expect(reviews(h)).toEqual({})
})

nativeTest('Another round delayed across off/on rolls back its reservation once', async ($, on) => {
  const entered = deferred(), release = deferred()
  let n = 0
  const { h, spawns } = setup(on, { async spawn(e) {
    const i = ++n
    if (i === 2) { entered.resolve(); await release.promise }
    return { agentId: `a${i}`, model: e.model ?? 'gpt-6.3-astra' }
  } })
  await start($)
  const { id, agent } = await launched($); await report($, agent); await vote($, id, [rebutted()])
  const pane = await mount($)
  const pending = pane.press({ key: `round:${id}:1` }); await entered.promise
  h.opts.status.policy.CLAUDEX = 'off'; await command($, 'status')
  h.opts.status.policy.CLAUDEX = 'on'; await command($, 'status')
  await pane.press({ key: `round:${id}:1` })
  expect(spawns).toHaveLength(2)
  release.resolve(); await pending
  expect(reviews(h)?.[id]).toMatchObject({ running: false, active_round: 1, rounds: [{ agentId: agent }] })
  expect(h.appended).toEqual([])
  await pane.unmount()
})

nativeTest('store failures toast only once and never discard in-session findings or verdicts', async ($, on) => {
  const { h } = setup(on, { storeError: true })
  await start($)
  for (let i = 0; i < 2; i++) {
    const { id, agent } = await launched($); await report($, agent); await vote($, id, [accepted()])
    expect(reviews(h)?.[id]?.rounds[0]?.verdicts.F1?.note).toBe('changed')
  }
  expect(h.stored.has(storeKey)).toBe(false)
  expect(h.toasts.filter(x => x.includes('persistent review storage'))).toHaveLength(1)
})

nativeTest('restart restores five newest reviews, prunes v1 and expired sessions, and builds a brief without the original', async ($, on) => {
  const { h } = setup(on, { child: response })
  on('session.messages', () => ({ value: [] }))
  on('tool.list', () => ({ value: [] }))
  const now = 1_790_000_000_000
  h.stored.set('claudex:v1:legacy', { v: 1 })
  h.stored.set('claudex:v2:expired', { v: 2, updatedAt: now - 8 * 86400000, reviews: [] })
  h.stored.set('claudex:v2:recent', { v: 2, updatedAt: now - 100, reviews: [] })
  h.stored.set('unrelated', true)
  await start($)
  const ids: string[] = []
  for (let i = 0; i < 7; i++) {
    const { id, agent } = await launched($); ids.push(id)
    await report($, agent); await vote($, id, [rebutted()])
  }
  expect(h.stored.has('claudex:v1:legacy')).toBe(false)
  expect(h.stored.has('claudex:v2:expired')).toBe(false)
  expect(h.stored.has('claudex:v2:recent')).toBe(true)
  expect(h.stored.has('unrelated')).toBe(true)
  const json = JSON.stringify(h.stored.get(storeKey))
  expect(json).toContain('Evidence F1')
  expect(json).toContain('counter evidence')
  for (const secret of ['private artifact', 'private context', 'private report prose', 'decisions', 'sent']) expect(json).not.toContain(secret)
  expect(Object.keys(reviews(h) ?? {})).toHaveLength(7)
  h.state.clear(); await start($)
  expect(Object.keys(reviews(h) ?? {})).toEqual(ids.slice(-5))
  const id = ids.at(-1)!
  expect(reviews(h)?.[id]?.rounds[0]?.findings?.[0]?.id).toBe('F1')
  expect(reviews(h)?.[id]?.rounds[0]?.verdicts.F1?.note).toBe('counter evidence')
  expect((await report($, 'a7', 'later reply')).text).toContain('round was already recorded')
  await command($, `findings ${id}`)
  const pane = await mount($)
  await pane.press({ key: `round:${id}:1` })
  expect(reviews(h)?.[id]?.active_round, JSON.stringify({ toasts: h.toasts, appended: h.appended })).toBe(2)
  await step($, 'a8')
  const input = h.children.at(-1)?.input
  expect(input).not.toContain('private artifact')
  expect(input).toContain('original artifact is no longer available')
  expect(input).toContain('Evidence F1')
  expect(input).toContain('F1 (rebutted): counter evidence')
  expect(h.submitted).toEqual([])
  await pane.unmount()
})

nativeTest('serialized store writes cannot overwrite a newer verdict with an older snapshot', async ($, on) => {
  const entered = deferred(), release = deferred()
  let writes = 0
  const { h } = setup(on, { writeStore: async key => {
    if (key === storeKey && ++writes === 1) { entered.resolve(); await release.promise }
  } })
  await start($)
  const { id, agent } = await launched($)
  const reporting = report($, agent); await entered.promise
  const voting = vote($, id, [accepted()]); await h.clock.settle()
  expect(writes).toBe(1)
  release.resolve(); await reporting; await voting
  expect(writes).toBe(2)
  expect(JSON.stringify(h.stored.get(storeKey))).toContain('changed')
})
