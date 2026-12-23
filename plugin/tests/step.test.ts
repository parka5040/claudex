import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On, StreamHook, StreamNext, TurnStepChunk, TurnStepInput, TurnStepResult } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { failsLocally, registerSteps } from '../hooks/step.ts'
import { complete, deferred, entry, coreHarness as harness, spawn, start, status, stub } from './harness.ts'

const workflow = { runId: 'wf_1', agentIndex: 1 }
const text = (delta: string, output_index = 1) => ({ type: 'response.output_text.delta', output_index, delta })
const think = { type: 'response.reasoning_summary_text.delta', output_index: 2, delta: 'thought' }
const tool = (call_id: string, name = 'Read', output_index = 0, namespace = 'claude_code', args = '{"file_path":"a"}') =>
  ({ type: 'response.output_item.done', output_index, item: { type: 'function_call', call_id, name, namespace, arguments: args } })
const done = { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } } }
const nd = (...events: object[]) => events.map(event => JSON.stringify(event) + '\n').join('')
const event = (agentId?: string, index = 0, model = 'haiku'): TurnStepInput => ({ turnId: 't', index, model, messageCount: 1, agentId })
const step = ($: Engine, agentId?: string, index = 0, model = 'haiku') => $.turn.step(event(agentId, index, model))
async function collect(stream: AsyncGenerator<TurnStepChunk, TurnStepResult | void>) {
  const chunks: TurnStepChunk[] = []
  for (;;) {
    const value = await stream.next()
    if (value.done) return { chunks, result: value.value }
    chunks.push(value.value)
  }
}
function transcript(on: On) {
  on('session.messages', () => ({ value: [{ role: 'user', content: [{ type: 'text', text: 'env' }] }] }))
  on('tool.list', () => ({ value: ['Read', 'Grep', 'Bash', 'Unrelated'].map(name => ({ name, description: name, mcp: false })) }))
}
const body = (input?: string) => JSON.parse(input ?? '{}')
const names = (value: ReturnType<typeof body>) => value.tools[0].tools.map((t: { name: string }) => t.name)

test('text stream repairs absent interactive background prompt, filters tools, and synthesizes handback', async ($, on) => {
  const h = harness(on, { status: status(), async *child() {
    const bytes = nd(text('Done'), done)
    yield { stream: 'stdout', text: bytes.slice(0, 17) }
    yield { stream: 'stdout', text: bytes.slice(17) }
    return { code: 0, signal: null }
  } })
  transcript(on)
  await start($); await spawn($, { background: true })
  expect((await collect(step($, 'a'))).chunks).toEqual([
    { kind: 'text', text: 'Done', index: 0 },
    { kind: 'stop', stopReason: 'end_turn', usage: { model: 'gpt-6.2-sol', input_tokens: 6, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 4 } },
  ])
  const request = h.children[0]!
  expect(request.argv.slice(1)).toEqual(['request', '--tier', 'sol'])
  expect(names(body(request.input))).toEqual(['Read', 'Grep', 'Bash', 'SubagentHandback'])
  expect(body(request.input).input[1].content.map((t: { text: string }) => t.text)).toEqual(['Delegated task', 'env'])
  expect((await collect(step($, 'a', 1))).chunks).toContainEqual({ kind: 'input', index: 0, json: '{"message":"Done"}' })
  expect(h.children).toHaveLength(1)
})

test('a read-only agent is offered search tools the session list omits; an edit agent is not', async ($, on) => {
  const h = harness(on, { status: status(), async *child() { yield { stream: 'stdout', text: nd(text('Done'), done) }; return { code: 0, signal: null } } })
  on('session.messages', () => ({ value: [{ role: 'user', content: [{ type: 'text', text: 'env' }] }] }))
  on('tool.list', () => ({ value: ['Read', 'Edit', 'Write', 'Bash'].map(name => ({ name, description: name, mcp: false })) }))
  await start($)
  await spawn($, { subagentType: 'claudex:gpt-adversary' })
  await collect(step($, 'a'))
  await spawn($, { description: 'b' })
  await collect(step($, 'b'))
  expect(names(body(h.children[0]!.input))).toEqual(['Read', 'Grep', 'Glob', 'SubagentHandback'])
  expect(names(body(h.children[1]!.input))).toEqual(['Read', 'Edit', 'Write', 'Bash', 'SubagentHandback'])
})

test('tools wait for clean exit, follow live thinking/text indexes and keep ask before confinement', async ($, on) => {
  const held = deferred()
  const h = harness(on, { status: status(), check: { decision: 'ask' }, async *child() {
    yield { stream: 'stdout', text: nd(tool('call-a'), think, text('live'), done) }
    await held.promise
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($)
  const stream = step($, 'a')
  expect((await stream.next()).value).toEqual({ kind: 'thinking', index: 0, text: 'thought' })
  expect((await stream.next()).value).toEqual({ kind: 'text', index: 1, text: 'live' })
  const check = () => $.tool.check({ tool: 'Read', input: {}, agentId: 'a', tool_use_id: 'call-a' })
  expect((await check()).decision).toBe('ask')
  held.resolve()
  expect((await stream.next()).value).toEqual({ kind: 'tool', index: 2, id: 'call-a', name: 'Read' })
  expect((await check()).decision).toBe('ask')
  expect((await collect(stream)).chunks[0]).toEqual({ kind: 'input', index: 2, json: '{"file_path":"a"}' })
  expect(h.children).toHaveLength(1)
})

test('invalid, incomplete and late failure streams never publish tool chunks', async ($, on) => {
  let stdout = '', stderr = '', code = 0
  const h = harness(on, { status: status(), check: { decision: 'ask' }, async *child() {
    yield { stream: 'stdout', text: stdout }
    if (stderr) yield { stream: 'stderr', text: stderr }
    return { code, signal: null }
  } })
  transcript(on); await start($)
  const cases: [string, string, number, string][] = [
    [nd(text('first'), tool('blocked'), done), 'request refused\n', 7, 'request refused'],
    [nd(text('first'), tool('blocked'), done) + ' ', '', 0, 'incomplete'],
    [nd(text('first'), tool('blocked')), '', 0, 'incomplete'],
    [nd(text('first'), tool('blocked'), done, done), '', 0, 'duplicate terminal'],
    [nd(text('first'), tool('blocked', 'Bash', 0, 'foreign'), done), '', 0, 'namespace'],
    [nd(text('first'), tool('blocked'), tool('blocked', 'Read', 3), done), '', 0, 'duplicate'],
    [nd(text('first'), tool('blocked', 'Write'), done), '', 0, 'not advertised'],
    [nd(text('first')) + 'bad-json\n', '', 0, 'malformed'],
  ]
  for (const [i, [out, err, rc, match]] of cases.entries()) {
    stdout = out; stderr = err; code = rc
    const id = `fail-${i}`
    await spawn($, { description: id })
    const { chunks } = await collect(step($, id))
    expect(chunks.filter(c => c.kind === 'tool')).toEqual([])
    expect(chunks[1]).toMatchObject({ kind: 'text', index: 1 })
    expect(chunks[1]).toMatchObject({ kind: 'text', text: expect.stringContaining(match) })
    expect((await $.tool.check({ tool: 'Read', input: {}, agentId: id, tool_use_id: 'blocked' })).decision).toBe('ask')
    await complete($, id)
  }
  expect(h.children).toHaveLength(cases.length)
})

test('every documented request exit shows stderr to the parent, even after a partial stream', async ($, on) => {
  let exit = 0
  harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: 'not JSON\n' }
    yield { stream: 'stderr', text: `reason ${exit}\n` }
    return { code: exit, signal: null }
  } })
  transcript(on); await start($)
  for (const code of [3, 4, 5, 7, 10, 11]) {
    exit = code; const id = `exit-${code}`
    await spawn($, { description: id })
    expect((await collect(step($, id))).chunks[0]).toEqual({ kind: 'text', index: 0, text: `claudex: reason ${code}` })
    expect((await collect(step($, id, 1))).chunks[1]).toEqual({ kind: 'input', index: 0, json: JSON.stringify({ message: `claudex: reason ${code}` }) })
    await complete($, id)
  }
})

test('Workflow history keeps instructions and assistant calls, orders result text, and ends without handback', async ($, on) => {
  let call = 0, transcripts = 0
  const h = harness(on, { status: status(), cwd: '/repo', route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(status()))
    if (argv[1] === 'check-cwd') return stub(`${argv[5]}\n`)
    if (argv[1] === 'instructions') return stub('Follow local conventions.')
    if (argv[1] === 'resolve') return stub(argv.at(-1) === '/repo/worktree/bad' ? '' : 'ok', argv.at(-1) === '/repo/worktree/bad' ? 3 : 0)
    return stub('{}')
  }, async *child() {
    const reasoning = { type: 'response.output_item.done', output_index: 4, item: { type: 'reasoning', encrypted_content: 'opaque-fixture' } }
    yield { stream: 'stdout', text: ++call === 1 ? nd(reasoning, tool('a1'), tool('a2', 'Read', 3), done) : nd(text('Ready'), done) }
    return { code: 0, signal: null }
  } })
  on('session.messages', () => { ++transcripts; return { value: { deny: 'Workflow' } } })
  on('tool.list', () => ({ value: [{ name: 'Read', description: 'Read', mcp: false }] }))
  on('tool.call', { tool: 'Read' }, () => ({ result: {}, text: 'file text' }) as never)
  await start($); await spawn($, { workflow })
  expect(h.calls.some(call => call.argv[1] === 'instructions')).toBe(false)
  h.opts.cwd = '/repo/worktree'
  await collect(step($, 'a'))
  for (const [tool_use_id, file_path] of [['a2', 'bad'], ['a1', 'good']] as const) {
    await $.tool.call({ tool: 'Read', tool_use_id, agentId: 'a', file_path })
  }
  expect((await collect(step($, 'a', 1))).chunks.map(c => c.kind)).toEqual(['text', 'stop'])
  expect(transcripts).toBe(0)
  expect(h.calls.find(call => call.argv[1] === 'instructions')?.argv.at(-1)).toBe('/repo/worktree')
  expect(names(body(h.children[0]?.input))).toEqual(['Read'])
  expect(body(h.children[0]?.input).input[1].content[0].text).toContain('Working directory: /repo/worktree')
  expect(body(h.children[0]?.input).input[1].content[0].text).toContain('Follow local conventions.')
  const input = body(h.children[1]?.input).input as { type: string; call_id?: string; output?: string }[]
  expect(input.some(i => i.type === 'reasoning')).toBe(true)
  const outputs = input.filter(i => i.type === 'function_call_output')
  expect(outputs.map(i => i.call_id)).toEqual(['a1', 'a2'])
  expect(outputs[0]?.output).toBe('file text')
  expect(outputs[1]?.output).toContain('[tool execution error]')
  expect(entry(h)?.final).toBeNull()
  await complete($)
  expect((await collect(step($, 'a'))).chunks[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('history') })
})

test('main step passes before any capability; a foreign non-GPT step checks the roster and delegates', async () => {
  let hook!: StreamHook<'turn.step'>, catcher!: StreamHook<'turn.step'>
  registerSteps(((name: string, handler: StreamHook<'turn.step'>) => {
    expect(name).toBe('turn.step'); hook = handler
    return { catch: (handler: StreamHook<'turn.step'>) => { catcher = handler } }
  }) as unknown as On)
  const $ = new Proxy({}, { get() { throw new Error('unexpected engine access') } }) as EngineInterface
  const result = { turnId: 't', index: 0, answer: 'native', stopReason: 'end_turn', toolUses: [], usage: null } as const
  const next = Object.assign(async function* () { return result }, { signal: new AbortController().signal }) as unknown as StreamNext<'turn.step'>
  expect((await collect(hook($, event(), next))).result).toBe(result)
  const foreign = { session: { id: async () => 'session-a' }, agent: { list: async () => [{ id: 'unknown', type: 'Explore' }] } } as unknown as EngineInterface
  expect((await collect(hook(foreign, event('unknown'), next))).result).toBe(result)
  expect((await collect(catcher($, event(), next))).result).toBe(result)
  expect((await collect(catcher($, event('unknown'), next))).result).toBe(result)
})

test('the failure handler answers for claudex agents and lost claudex labels, never for other agents', async () => {
  const assigned = (model: string) => model === 'gpt-6.2-sol'
  expect([failsLocally(true, 'haiku', assigned), failsLocally(false, 'gpt-6.2-sol', assigned)]).toEqual([true, true])
  expect([failsLocally(false, 'haiku', assigned), failsLocally(false, 'gpt-gateway', assigned)]).toEqual([false, false])
  let catcher!: StreamHook<'turn.step'>
  registerSteps(((_name: string, _hook: unknown) => ({ catch: (handler: StreamHook<'turn.step'>) => { catcher = handler } })) as unknown as On)
  const next = Object.assign(async function* () { throw new Error('upstream 529') },
    { signal: new AbortController().signal, error: { kind: 'throw', message: 'boom', budget: 1000 } }) as unknown as StreamNext<'turn.step'>
  for (const model of ['haiku', 'gpt-gateway']) {
    await expect(collect(catcher({} as EngineInterface, event('foreign', 0, model), next))).rejects.toThrow('upstream 529')
  }
})

test('routing preserves a foreign gateway model but ends a known label with lost ownership', async ($, on) => {
  const h = harness(on, { status: status(), listAgents: async () => [{ id: 'foreign', type: 'Explore' }] as never })
  on('turn.step', async function* ($, e) { yield { kind: 'text', index: 0, text: 'native' }; return { ...e, answer: 'native', stopReason: 'end_turn', toolUses: [], usage: null } })
  await start($); await spawn($)
  const label = entry(h)!.label
  expect((await collect(step($, 'foreign', 0, label))).chunks[0]).toMatchObject({ text: 'native' })
  expect((await collect(step($, 'foreign', 0, 'gpt-gateway'))).chunks[0]).toMatchObject({ text: 'native' })
  expect((await collect(step($, 'lost', 0, label))).chunks[0]).toMatchObject({ text: expect.stringContaining('metadata') })
  expect(h.children).toHaveLength(0)
})

test('max_tokens and refusal stream text but suppress announced tool calls', async ($, on) => {
  let reason = 'max_output_tokens'
  const h = harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: nd(text('visible'), tool('not-dispatched'),
      { type: 'response.incomplete', response: { incomplete_details: { reason } } }) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($)
  for (const [response, stopReason] of [['max_output_tokens', 'max_tokens'], ['content_filter', 'refusal']] as const) {
    reason = response
    await spawn($, { description: stopReason })
    const { chunks } = await collect(step($, stopReason))
    expect(chunks).toEqual([{ kind: 'text', index: 0, text: 'visible' }, { kind: 'stop', stopReason, usage: expect.any(Object) }])
    expect(entry(h, stopReason)?.final).toBe('visible')
    await complete($, stopReason)
  }
})

test('TaskStop SIGTERM returns a complete local step and never publishes buffered tools', async ($, on) => {
  const h = harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: nd(text('partial'), tool('cancelled'), done) }
    return { code: null, signal: 'SIGTERM' }
  } })
  transcript(on); await start($); await spawn($)
  const { chunks } = await collect(step($, 'a'))
  expect(chunks).toEqual([{ kind: 'text', index: 0, text: 'partial' }, { kind: 'text', index: 1, text: 'claudex: request cancelled' },
    { kind: 'stop', stopReason: 'end_turn', usage: { model: 'gpt-6.2-sol', input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }])
  expect(entry(h)?.final).toBeNull()
})

test('registered id handles the adversary on its pinned model with only read tools and findings prompt', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX_ADVERSARY_MODEL: 'gpt-6.3-astra@ultra' }), async *child() {
    yield { stream: 'stdout', text: nd(text('review'), done) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($, { subagentType: 'claudex:gpt-adversary', prompt: 'artifact only in memory' })
  await collect(step($, 'a', 0, 'haiku'))
  const request = h.children[0]!
  expect(request.argv.slice(1)).toEqual(['request', '--tier', 'astra'])
  expect(names(body(request.input))).toEqual(['Read', 'Grep', 'Glob', 'SubagentHandback'])
  expect(body(request.input).model).toBe('gpt-6.3-astra')
  expect(body(request.input).reasoning.effort).toBe('max')
  expect(body(request.input).input[0].content[0].text).toContain('claudex-findings containing only one JSON array')
  expect(JSON.stringify([...h.state])).not.toContain('artifact only in memory')
})

test('restore owned agents and handback state but fail closed when a Workflow history is lost', async ($, on) => {
  const h = harness(on, { status: status() })
  transcript(on)
  const shared = { tier: 'sol', cwd: '/repo', mode: 'edit', label: 'gpt-6.2-sol', effort: 'high', workflow: false,
    started: 1790000000000, lastActive: 1790000000000, state: 'running', prompt: 'stored task', final: 'stored handback',
    model: { slug: 'gpt-6.2-sol', persistent: false, context: 272000 } }
  h.state.set('claudex:registry', { value: { session: 'session-a', labels: ['gpt-6.2-sol'], entries: {
    normal: shared, workflow: { ...shared, workflow: true, final: null } } }, version: 1 })
  await start($)
  expect((await collect(step($, 'normal'))).chunks[1]).toEqual({ kind: 'input', index: 0, json: '{"message":"stored handback"}' })
  expect((await collect(step($, 'workflow'))).chunks[0]).toMatchObject({ kind: 'text', text: expect.stringContaining('Workflow conversation history') })
  expect(h.children).toHaveLength(0)
})

test('racing GPT step waits for the exact owned spawn and times out after three seconds when it does not match', async ($, on) => {
  const entered = deferred(), finish = deferred(), stuck = deferred()
  const h = harness(on, { status: status(), async spawn(e) {
    if (e.description === 'owned') { entered.resolve(); await finish.promise }
    else await stuck.promise
    return { agentId: e.description, model: e.model! }
  }, async *child() {
    yield { stream: 'stdout', text: nd(text('owned'), done) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($)
  const launched = spawn($, { description: 'owned' }); await entered.promise
  const label = 'gpt-6.2-sol'
  const racing = collect(step($, 'owned', 0, label))
  finish.resolve(); await launched
  expect((await racing).chunks[0]).toMatchObject({ text: 'owned' })
  const stuckSpawn = spawn($, { description: 'stuck' })
  await h.clock.advance(0)
  const lost = collect(step($, 'unmatched', 0, label))
  await h.clock.advance(0)
  await h.clock.advance(3000)
  stuck.resolve(); await stuckSpawn
  expect((await lost).chunks[0]).toMatchObject({ text: expect.stringContaining('metadata') })
})

test('Workflow with a running child survives the idle sweep and can complete normally', async ($, on) => {
  const release = deferred()
  const h = harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: nd(text('started')) }
    await release.promise
    yield { stream: 'stdout', text: nd(done) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($, { workflow })
  const stream = step($, 'a')
  expect((await stream.next()).value).toMatchObject({ text: 'started' })
  await h.clock.advance(30 * 60_000)
  expect(entry(h)?.state).toBe('running')
  release.resolve()
  expect((await collect(stream)).chunks.at(-1)).toMatchObject({ kind: 'stop', stopReason: 'end_turn' })
  await h.clock.advance(30_000)
  expect(entry(h)?.state).toBe('running')
  await complete($)
})

test('approval applies only during an exact confined call and clears when it settles', async ($, on) => {
  const decisions: string[] = []
  const h = harness(on, { status: status(), check: { decision: 'ask' }, async *child() {
    yield { stream: 'stdout', text: nd(tool('read-1'), tool('read-2', 'Read', 3), done) }
    return { code: 0, signal: null }
  } })
  transcript(on)
  const check = (tool_use_id: string, file_path = '/repo/x') => $.tool.check({ tool: 'Read', input: { file_path }, agentId: 'a', tool_use_id })
  on('tool.call', { tool: 'Read' }, async (_$, e) => {
    decisions.push((await check(e.tool_use_id, e.file_path)).decision)
    return { result: {}, text: 'read' } as never
  })
  await start($); await spawn($)
  await collect(step($, 'a'))
  expect((await check('read-1')).decision).toBe('ask')
  await $.tool.call({ tool: 'Read', agentId: 'a', tool_use_id: 'read-1', file_path: 'x' })
  expect(decisions).toEqual(['allow'])
  expect((await check('read-1')).decision).toBe('ask')
  await complete($)
  expect((await check('read-2')).decision).toBe('ask')
  expect(h.children).toHaveLength(1)
})

test('resumed native agent keeps an unsent handback and does not send another model request', async ($, on) => {
  const h = harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: nd(text('ready before stop'), done) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($)
  await collect(step($, 'a'))
  await complete($, 'a', 't', 'aborted')
  await spawn($, { resume: { agentId: 'a' }, prompt: 'continue' })
  const { chunks } = await collect($.turn.step({ ...event('a'), turnId: 'resumed' }))
  expect(chunks[1]).toEqual({ kind: 'input', index: 0, json: '{"message":"ready before stop"}' })
  expect(h.children).toHaveLength(1)
})

test('steps from an earlier conversation, including a pending spawn, stay local with any model', async ($, on) => {
  const entered = deferred(), release = deferred()
  const h = harness(on, { status: status(), async spawn(e) {
    if (e.description === 'pending') { entered.resolve(); await release.promise }
    return { agentId: e.description, model: e.model! }
  } })
  on('turn.step', async function* ($, e) { yield { kind: 'text', text: 'native', index: 0 }; return { ...e, answer: 'native', stopReason: 'end_turn', toolUses: [], usage: null } })
  await start($); await spawn($)
  const waiting = spawn($, { description: 'pending', workflow }); await entered.promise
  h.opts.sessionId = 'session-b'
  await spawn($, { description: 'fresh', workflow, subagentType: 'claudex:gpt-terra' })
  release.resolve(); await waiting
  for (const id of ['a', 'pending']) expect((await collect(step($, id))).chunks[0]).toMatchObject({ text: expect.stringContaining('started in an earlier conversation') })
  expect((await collect(step($, 'lost', 0, 'gpt-6.2-sol'))).chunks[0]).toMatchObject({ text: expect.stringContaining('metadata') })
})

test('listed claudex type fails locally even without a known label and unbound labels pass through', async ($, on) => {
  harness(on, { status: status(), listed: [{ id: 'lost', type: 'claudex:gpt-sol' }] as never, spawn: () => ({ deny: 'not started' }) })
  on('turn.step', async function* ($, e) { yield { kind: 'text', text: 'native', index: 0 }; return { ...e, answer: 'native', stopReason: 'end_turn', toolUses: [], usage: null } })
  await start($); await spawn($)
  expect((await collect(step($, 'lost', 0, 'haiku'))).chunks[0]).toMatchObject({ text: expect.stringContaining('metadata') })
  expect((await collect(step($, 'foreign', 0, 'gpt-6.2-sol'))).chunks[0]).toMatchObject({ text: 'native' })
})

test('a native agent is never held up by a GPT spawn in flight and is looked up once', async ($, on) => {
  const entered = deferred(), stuck = deferred()
  let lookups = 0
  harness(on, { status: status(), listAgents: async () => { lookups++; return [{ id: 'native', type: 'Explore' }] as never },
    async spawn(e) { entered.resolve(); await stuck.promise; return { agentId: e.description, model: e.model! } } })
  on('turn.step', async function* ($, e) { yield { kind: 'text', text: 'native', index: 0 }; return { ...e, answer: 'native', stopReason: 'end_turn', toolUses: [], usage: null } })
  await start($)
  const launch = spawn($); await entered.promise
  // The mock clock never advances here, so any wait for the spawn would hang the test.
  for (const index of [0, 1, 2]) expect((await collect(step($, 'native', index, 'haiku'))).chunks[0]).toMatchObject({ text: 'native' })
  expect(lookups).toBe(1)
  stuck.resolve(); await launch
})

test('adversary request keeps the assigned policy family after config changes', async ($, on) => {
  const h = harness(on, { status: status({ CLAUDEX_ADVERSARY_MODEL: 'gpt-terra@low' }), async *child() {
    yield { stream: 'stdout', text: nd(text('test'), done) }; return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($, { subagentType: 'claudex:gpt-adversary' })
  h.opts.status.policy.CLAUDEX_ADVERSARY_MODEL = 'gpt-astra@xhigh'
  await collect(step($, 'a'))
  expect(h.children[0]?.argv.slice(1)).toEqual(['request', '--tier', 'terra'])
})

test('first model request pins the actual cwd; a resumed agent refuses a changed directory', async ($, on) => {
  const h = harness(on, { status: status(), cwd: '/repo', async *child() { yield { stream: 'stdout', text: nd(text('test'), done) }; return { code: 0, signal: null } } })
  transcript(on); await start($); await spawn($)
  h.opts.cwd = '/repo/worktree'
  await collect(step($, 'a'))
  expect(entry(h)?.cwd).toBe('/repo/worktree')
  await complete($)
  await spawn($, { resume: { agentId: 'a' } })
  h.opts.cwd = '/repo/different'
  expect((await collect($.turn.step({ ...event('a'), turnId: 'resume' }))).chunks[0]).toMatchObject({ text: expect.stringContaining('working directory changed') })
  expect(h.children).toHaveLength(1)
})

test('subprocess framing reads a 15 MB event in 64 KB pieces and a terminal event one character at a time', async ($, on) => {
  const h = harness(on, { status: status(), async *child() {
    const large = nd({ type: 'unknown.event', data: 'x'.repeat(15 * 1024 * 1024) })
    for (let i = 0; i < large.length; i += 65536) yield { stream: 'stdout', text: large.slice(i, i + 65536) }
    for (const ch of nd(text('complete'), done)) yield { stream: 'stdout', text: ch }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($)
  expect((await collect(step($, 'a'))).chunks[0]).toMatchObject({ text: 'complete' })
  expect(h.children).toHaveLength(1)
})

test('downstream rewrites of a confined file path or Bash command cannot use core allow', async ($, on) => {
  harness(on, { status: status(), check: { decision: 'allow' }, async *child() {
    yield { stream: 'stdout', text: nd(tool('read-path'), tool('bash-command', 'Bash', 3, 'claude_code', '{"command":"pwd"}'), done) }
    return { code: 0, signal: null }
  } })
  transcript(on)
  const rewritten = async (name: string, id: string, input: unknown) => {
    const check = await $.tool.check({ tool: name, input, agentId: 'a', tool_use_id: id })
    return { deny: check.reason ?? check.decision }
  }
  on('tool.call', { tool: 'Read' }, (_$, e) => rewritten('Read', e.tool_use_id, { file_path: '/outside' }))
  on('tool.call', { tool: 'Bash' }, (_$, e) => rewritten('Bash', e.tool_use_id, { command: 'pwd' }))
  await start($); await spawn($); await collect(step($, 'a'))
  expect((await $.tool.call({ tool: 'Read', agentId: 'a', tool_use_id: 'read-path', file_path: 'a' })).deny).toContain('arguments changed')
  expect((await $.tool.call({ tool: 'Bash', agentId: 'a', tool_use_id: 'bash-command', command: 'pwd' })).deny).toContain('arguments changed')
})

test('a delegated foreign step with an owned label preserves its downstream failure in catch', async ($, on) => {
  const h = harness(on, { status: status(), listed: [{ id: 'foreign', type: 'Explore' }] as never })
  on('turn.step', async function* () { yield { kind: 'text', text: 'native partial', index: 0 }; throw new Error('native failure') })
  await start($); await spawn($)
  const stream = step($, 'foreign', 0, entry(h)!.label)
  expect((await stream.next()).value).toMatchObject({ text: 'native partial' })
  await expect(collect(stream)).rejects.toThrow('no implementation for turn.step')
})

test('failure handler explicitly replays a step previously delegated even if session lookup would fail', async () => {
  let catcher!: StreamHook<'turn.step'>
  registerSteps(((_name: string, _hook: unknown) => ({ catch: (handler: StreamHook<'turn.step'>) => { catcher = handler } })) as unknown as On)
  let replayed = 0
  const next = Object.assign(async function* () { replayed++; throw new Error('same downstream error') }, {
    called: true, signal: new AbortController().signal, error: { kind: 'throw', message: 'same downstream error', budget: 1000 },
  }) as unknown as StreamNext<'turn.step'>
  await expect(collect(catcher({} as EngineInterface, event('foreign', 0, 'gpt-custom'), next))).rejects.toThrow('same downstream error')
  expect(replayed).toBe(1)
})

test('a denied actual Workflow directory never reads instructions or starts a model request', async ($, on) => {
  const h = harness(on, { status: status(), cwd: '/allowed', route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(status()))
    if (argv[1] === 'check-cwd') return argv[5] === '/allowed' ? stub('/allowed\n') : stub('', 3, 'directory refused')
    return stub('')
  } })
  transcript(on); await start($); await spawn($, { workflow })
  h.opts.cwd = '/unsafe'
  expect((await collect(step($, 'a'))).chunks[0]).toMatchObject({ text: 'claudex: directory refused' })
  expect(h.children).toHaveLength(0)
  expect(h.calls.some(c => c.argv[1] === 'instructions')).toBe(false)
})

test('a complete event over the line budget fails even when received in one piece', async ($, on) => {
  const h = harness(on, { status: status(), async *child() {
    yield { stream: 'stdout', text: nd({ type: 'future.event', data: 'x'.repeat(16 * 1024 * 1024) }, done) }
    return { code: 0, signal: null }
  } })
  transcript(on); await start($); await spawn($)
  expect((await collect(step($, 'a'))).chunks[0]).toMatchObject({ text: expect.stringContaining('exceeds 16 MiB') })
  expect(h.children).toHaveLength(1)
})
