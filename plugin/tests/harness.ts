import { mock } from 'claude-code/testing'
import type { AgentInfo, AgentSpawnInput, AgentSpawnResult, On, ProcessRunInit, ProcessSpawnChunk, ProcessSpawnRequest, ProcessSpawnResult } from 'claude-code'
import type { MockClock } from 'claude-code/testing'
import type { ClaudexStatus, Registry } from '../types/index.d.ts'

export type Call = { argv: readonly string[]; init: ProcessRunInit | undefined }
export type StubRun = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: boolean; isStderrTruncated: boolean }
export type Harness = {
  clock: MockClock
  state: Map<string, { value: unknown; version: number }>
  gets: string[]
  calls: Call[]
  checks: { tool: string; input: unknown }[]
  stored: Map<string, unknown>
  children: ProcessSpawnRequest[]
  appended: string[]
  root: string
  statuses: (string | undefined)[]
  toasts: string[]
  opened: string[]
  closed: string[]
  commands: string[]
  tools: string[]
  agents: { name: string; description: string; prompt: string; tools?: readonly string[]; model?: string; effort?: string | number }[]
  listed: AgentInfo[]
  submitted: string[]
  opts: Options
}
export type Options = {
  status: ClaudexStatus
  listed?: AgentInfo[]
  listAgents?: () => Promise<AgentInfo[]>
  sessionId?: string
  cwd?: string
  registerAgent?: (name: string) => Promise<void>
  route?: (call: Call, clock: MockClock) => StubRun | Promise<StubRun>
  spawn?: (e: AgentSpawnInput) => AgentSpawnResult | Promise<AgentSpawnResult>
  child?: (e: ProcessSpawnRequest, signal: AbortSignal) => AsyncGenerator<ProcessSpawnChunk, ProcessSpawnResult>
  drop?: string
  check?: { decision: 'allow' | 'ask' | 'deny'; reason?: string }
  storeError?: boolean
  readState?: (key: string) => Promise<void>
  writeState?: (key: string, value: unknown) => Promise<void>
  readStore?: (key: string) => Promise<void>
  writeStore?: (key: string) => Promise<void>
  readSession?: () => Promise<void>
  submit?: (text: string) => Promise<{ text: string } | { drop: string }>
}

export const stub = (stdout: string, exitCode = 0, stderr = ''): StubRun => ({
  stdout, exitCode, stderr, isStdoutTruncated: false, isStderrTruncated: false,
})

export function harness(on: On, opts: Options): Harness {
  const clock = mock.clock(on, { now: 1_790_000_000_000 })
  const state = new Map<string, { value: unknown; version: number }>()
  const gets: string[] = []
  const calls: Call[] = []
  const checks: { tool: string; input: unknown }[] = []
  const statuses: (string | undefined)[] = []
  const toasts: string[] = []
  const opened: string[] = []
  const closed: string[] = []
  const commands: string[] = []
  const tools: string[] = []
  const agents: Harness['agents'] = []
  const listed = opts.listed ?? []
  const submitted: string[] = []
  const stored = new Map<string, unknown>()
  const children: ProcessSpawnRequest[] = []
  const appended: string[] = []
  let root = '', sessionCwd = '/repo'

  on('session.start', ($, e) => { root = $.plugin.root; sessionCwd = e.cwd; return { cwd: e.cwd } })
  if (opts.cwd !== undefined) on('session.cwd', () => ({ value: opts.cwd ?? sessionCwd }))
  on('session.id', async () => { if (opts.readSession) await opts.readSession(); return { value: opts.sessionId ?? 'session-a' } })
  // The kit exposes no dispatch identity on state.get, so this stub cannot
  // freeze a per-dispatch snapshot. Correctness tests never rely on rereads.
  on('state.get', async ($, e) => {
    const key = `${e.plugin}:${e.key}`
    gets.push(key)
    if (opts.readState) await opts.readState(key)
    return { value: state.get(key) ?? { value: undefined, version: 0 } }
  })
  on('state.set', async ($, e) => {
    const key = `${e.plugin}:${e.key}`
    if (opts.writeState) await opts.writeState(key, e.value)
    const prev = state.get(key)
    const version = prev?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) {
      return { value: { isSet: false as const, version } }
    }
    state.set(key, { value: e.value, version: version + 1 })
    return { value: { isSet: true as const, version: version + 1 } }
  })
  on('store.get', async ($, e) => { if (opts.readStore) await opts.readStore(e.key); return { value: stored.get(e.key) } })
  on('store.set', async ($, e) => {
    if (opts.writeStore) await opts.writeStore(e.key)
    if (opts.storeError) throw new Error('store full')
    stored.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', ($, e) => { stored.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...stored.keys()] }))
  on('tool.register', ($, e) => { tools.push(e.name); return { value: { tool: `mcp__claudex__${e.name}` } } })
  on('agent.register', async ($, e) => { if (opts.registerAgent) await opts.registerAgent(e.name); agents.push(e); return { value: { agent: `claudex:${e.name}` } } })
  on('agent.list', async () => ({ value: opts.listAgents ? await opts.listAgents() : listed }))
  on('tool.check', ($, e) => { checks.push({ tool: e.tool, input: e.input }); return opts.check ?? { decision: 'allow' } })
  on('command.register', ($, e) => { commands.push(e.name); return { value: { command: e.name } } })
  on('ui.status', ($, e) => { statuses.push(e.text); return { value: undefined } })
  on('ui.toast', ($, e) => { toasts.push(e.text); return { value: undefined } })
  on('ui.open', ($, e) => { opened.push(e.id); return { value: { isPlaced: true as const } } })
  on('ui.close', ($, e) => { closed.push(e.id); return { value: undefined } })
  on('ui.invalidate', () => ({ value: undefined }))
  on('prompt.submit', async ($, e) => {
    submitted.push(e.text)
    return opts.submit ? await opts.submit(e.text) : opts.drop ? { drop: opts.drop } : { text: e.text }
  })
  on('agent.spawn', async ($, e) => opts.spawn ? opts.spawn(e) : { agentId: e.description, model: e.model ?? 'haiku' })
  on('agent.report', ($, e) => ({ text: e.text }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('session.append', ($, e, next) => { appended.push(JSON.stringify(e.message)); return next(e) })
  on('process.spawn', async function* ($, e, next) {
    children.push(e)
    const value = opts.child ? yield* opts.child(e, next.signal) : { code: 0, signal: null }
    return { value }
  })
  on('process.run', async ($, e) => {
    const call: Call = { argv: [...e.argv], init: e.init }
    calls.push(call)
    if (opts.route) return { value: await opts.route(call, clock) }
    if (e.argv[1] === 'status') return { value: stub(JSON.stringify(opts.status)) }
    if (e.argv[1] === 'check-cwd') return { value: stub(`${e.argv[5]}\n`) }
    if (e.argv[1] === 'models') return { value: stub(JSON.stringify(opts.status.models)) }
    return { value: stub('') }
  })
  return { clock, state, gets, calls, checks, stored, children, appended, get root() { return root }, statuses, toasts, opened, closed, commands, tools, agents, listed, submitted, opts }
}

export const status = (policy: Record<string, string> = {}): ClaudexStatus => ({
  policy: { CLAUDEX: 'on', CLAUDEX_TIERS: 'luna,terra,sol,astra', CLAUDEX_WORKER_MODE: 'edit',
    CLAUDEX_ADVERSARY: 'on-request', CLAUDEX_ADVERSARY_MODEL: 'gpt-astra@xhigh', CLAUDEX_MAX_PARALLEL: '4', ...policy },
  policy_sources: { CLAUDEX: 'file' }, login: { state: 'ok', days_left: 9 },
  models: null, deprecations: [],
})
export const start = ($: import('claude-code/testing').Engine, cwd = '/repo') => $.session.start({ cwd, surface: 'terminal', isInteractive: true })
export const spawn = ($: import('claude-code/testing').Engine, changes: Partial<AgentSpawnInput> = {}) => $.agent.spawn({
  subagentType: 'claudex:gpt-sol', description: 'a', prompt: 'Delegated task', tool_use_id: 'call-spawn',
  provider: { plugin: 'claudex', tier: 'user' }, parentModel: 'claude-sonnet', background: false, fork: false, ...changes,
})
export const complete = ($: import('claude-code/testing').Engine, agentId = 'a', turnId = 't', reason: 'answer' | 'aborted' = 'answer') =>
  $.turn.complete({ agentId, turnId, reason, answer: '', durationMs: 1, isAborted: reason === 'aborted' })
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

export const registry = (h: Harness): Registry | undefined => h.state.get('claudex:registry')?.value as Registry | undefined
export const entry = (h: Harness, id = 'a') => registry(h)?.entries[id]

// Review tests supply their own per-hook cwd; core tests use this default.
export function coreHarness(on: On, opts: Options): Harness {
  let cwd = opts.cwd
  Object.defineProperty(opts, 'cwd', { get: () => cwd ?? '/repo', set: value => { cwd = value } })
  return harness(on, opts)
}
