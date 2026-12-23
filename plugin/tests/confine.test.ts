import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import { insideCwd, registerConfinement } from '../hooks/confine.ts'
import { coreHarness as harness, spawn, start, status, stub } from './harness.ts'

type E = { tool: string; agentId?: string; tool_use_id: string; [key: string]: unknown }
type Handler = ($: EngineInterface, e: E, next: (e: E) => Promise<unknown>) => Promise<unknown>
function hooks() {
  const handlers = new Map<string, Handler>(), catches = new Map<string, Handler>()
  registerConfinement(((_name: string, pattern: { tool: string | RegExp }, handler: Handler) => {
    const name = typeof pattern.tool === 'string' ? pattern.tool : pattern.tool.source.replace(/^\^|\$$/g, '')
    handlers.set(name, handler)
    return { catch: (handler: Handler) => { catches.set(name, handler) } }
  }) as unknown as On)
  return { handlers, catches }
}
const noop = async (e: E) => e
const call = (tool: string, input: Record<string, unknown> = {}, agentId = 'a') => ({ tool, agentId, tool_use_id: 'tool-id', ...input }) as never

test('lexical path containment handles relative and absolute components and sibling prefixes', () => {
  for (const path of ['/r', 'nested/../a', './a', '/r/a']) expect(insideCwd('/r', path)).toBe(true)
  for (const path of ['../a', '/root', '/r/../../a']) expect(insideCwd('/r', path)).toBe(false)
})

test('all six tools pass main and unregistered agents without touching engine capabilities', async () => {
  const $ = new Proxy({}, { get() { throw new Error('foreign capability') } }) as EngineInterface
  const { handlers, catches } = hooks()
  expect(handlers.size).toBe(6)
  for (const hook of [...handlers.values(), ...catches.values()]) {
    const base = { tool: 'Read', tool_use_id: 'id' }
    expect(await hook($, base, noop)).toBe(base)
    const foreign = { ...base, agentId: 'stranger' }
    expect(await hook($, foreign, noop)).toBe(foreign)
  }
})

async function pin($: import('claude-code/testing').Engine, agentId = 'a') {
  const stream = $.turn.step({ agentId, turnId: 'test', index: 0, model: 'haiku', messageCount: 1 })
  for await (const _ of stream) { /* Directory is pinned before the stubbed request. */ }
}
const installStep = (on: On) => {
  on('session.messages', () => ({ value: [] }))
  on('tool.list', () => ({ value: [] }))
}

test('all file tools resolve after lexical checks, anchor relative paths, and fail closed on resolver denial or error', async ($, on) => {
  let rc = 0
  const h = harness(on, { status: status(), route: ({ argv }) => {
    if (argv[1] === 'status') return stub(JSON.stringify(status()))
    if (argv[1] === 'check-cwd') return stub('/repo/worker\n')
    if (argv[1] === 'resolve') return stub('', rc)
    return stub('{}')
  } })
  const forwarded: Record<string, unknown>[] = []
  on('tool.call', ($, e) => { forwarded.push(e); return { result: 'ok' } as never })
  installStep(on)
  await start($); await spawn($, { cwd: '/repo/worker' })
  expect((await $.tool.call(call('Read', { file_path: 'a' }))).deny).toContain('metadata')
  await pin($)
  for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep']) {
    const name = ['Glob', 'Grep'].includes(tool) ? 'path' : 'file_path'
    const other = tool === 'Glob' || tool === 'Grep' ? { pattern: '*' } : tool === 'Write' ? { content: 'text' } :
      tool === 'Edit' ? { old_string: 'old', new_string: 'new' } : {}
    const n = h.calls.length
    expect(await $.tool.call(call(tool, { ...other, [name]: '../escape' }))).toMatchObject({ deny: expect.stringContaining('outside') })
    expect(h.calls).toHaveLength(n)
    rc = 0
    await $.tool.call(call(tool, { ...other, [name]: 'inside' }))
    expect(forwarded.at(-1)).toMatchObject({ [name]: '/repo/worker/inside' })
    expect(h.calls.at(-1)?.argv.slice(1)).toEqual(['resolve', '--cwd', '/repo/worker', '/repo/worker/inside'])
    rc = 3
    expect(await $.tool.call(call(tool, { ...other, [name]: 'link' }))).toMatchObject({ deny: expect.stringContaining('resolves outside') })
    rc = 2
    expect(await $.tool.call(call(tool, { ...other, [name]: 'bad' }))).toMatchObject({ deny: expect.stringContaining('could not verify') })
  }
  rc = 0
  await $.tool.call(call('Grep', { pattern: 'needle' }))
  expect(forwarded.at(-1)).toMatchObject({ path: '/repo/worker' })
  for (const pattern of ['/abs', '../a', 'a/../b']) expect(await $.tool.call(call('Glob', { pattern }))).toMatchObject({ deny: expect.stringContaining('Glob pattern') })
})

test('Bash checks original input first, preserves fields, confines execution and denies background and read-only modes', async ($, on) => {
  const h = harness(on, { status: status(), check: { decision: 'deny', reason: 'blocked original' } })
  const forwarded: Record<string, unknown>[] = []
  on('tool.call', ($, e) => { forwarded.push(e); return { result: 'ok' } as never })
  installStep(on)
  await start($); await spawn($); await pin($)
  const input = { command: 'pwd', description: 'Print cwd', timeout: 5000 }
  expect(await $.tool.call(call('Bash', input))).toEqual({ deny: 'blocked original' })
  expect(h.checks).toContainEqual({ tool: 'Bash', input })
  h.opts.check = { decision: 'allow' }
  expect(await $.tool.call(call('Bash', input))).toEqual({ result: 'ok' })
  expect(forwarded.at(-1)).toMatchObject({ description: 'Print cwd', timeout: 5000,
    command: expect.stringContaining(`'/repo' --path "$PATH" -c 'pwd'`) })
  expect(await $.tool.call(call('Bash', { ...input, run_in_background: true }))).toMatchObject({ deny: expect.stringContaining('background') })
  await spawn($, { subagentType: 'claudex:gpt-adversary', description: 'read-only' }); await pin($, 'read-only')
  for (const [tool, args] of [['Bash', input], ['Edit', { file_path: 'a', old_string: 'old', new_string: 'new' }], ['Write', { file_path: 'a', content: 'text' }]] as const) {
    expect(await $.tool.call(call(tool, args, 'read-only'))).toMatchObject({ deny: expect.stringContaining('read-only') })
  }
})

test('a tool from a previous conversation never forwards through an old confinement record', async ($, on) => {
  const h = harness(on, { status: status() })
  let forwarded = 0
  on('tool.call', { tool: 'Read' }, () => { ++forwarded; return { result: {} } as never })
  installStep(on)
  await start($); await spawn($); await pin($)
  h.opts.sessionId = 'session-b'
  expect((await $.tool.call(call('Read', { file_path: 'a' }))).deny).toContain('started in an earlier conversation')
  expect(forwarded).toBe(0)
})
