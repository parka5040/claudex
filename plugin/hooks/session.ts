import { atom, read } from 'claude-code'
import type { EngineInterface, On, Timer, ToolSpec } from 'claude-code'
import type { ClaudexReview, ClaudexStatus, Registry } from '../types/index.d.ts'
import { parseStatus, statusRequest } from './cli.ts'

const stateKey = { plugin: 'claudex', key: 'registry' } as const
const registryState = atom(stateKey, { session: '', labels: [], entries: {} })
export const live = { session: '', token: 0, on: false, status: null as ClaudexStatus | null }
export type CurrentContext = {
  root: string; cwd: string; session: EngineInterface['session']['id']; now: EngineInterface['clock']['now']
  registerTool: (spec: ToolSpec) => Promise<unknown>
  readReviews: () => Promise<{ reviews: Record<string, ClaudexReview> | undefined; selected: string | null | undefined }>
  writeReviews: (reviews: Record<string, ClaudexReview>) => Promise<unknown>
  writeSelected: (id: string | null) => Promise<unknown>
  getStore: (key: string) => Promise<unknown>; setStore: (key: string, value: unknown) => Promise<unknown>
  storeKeys: () => Promise<string[]>; deleteStore: (key: string) => Promise<unknown>
  listAgents: EngineInterface['agent']['list']; registerAgent: EngineInterface['agent']['register']
  readRegistry: () => Promise<Registry>; writeRegistry: (registry: Registry) => Promise<unknown>
  refresh: () => Promise<ClaudexStatus>; every: EngineInterface['clock']['every']
  status: (text: string | undefined) => void; toast: (text: string) => void
}
let context: CurrentContext | undefined
export function contextCurrent(): CurrentContext {
  if (!context) throw new Error('claudex session has not started')
  return context
}
export const currentToken = (): number => live.token
export const isCurrent = (token: number): boolean => live.token === token
const ready: ((token: number, registry: Registry | null) => void | Promise<void>)[] = []
const policyChanged: ((token: number) => void | Promise<void>)[] = []
const ticks: ((token: number) => void | Promise<void>)[] = []
export const onSessionReady = (fn: typeof ready[number]): void => { ready.push(fn) }
export const onPolicyChange = (fn: typeof policyChanged[number]): void => { policyChanged.push(fn) }
export const onTick = (fn: typeof ticks[number]): void => { ticks.push(fn) }

let timer: Timer | undefined, cadence = 0, running = 0, polling = false
let boot: Promise<void> | undefined
let statusQueue = Promise.resolve(), appliedPolicy: string | undefined
let preserveRegistry = false
let writes = Promise.resolve()
export function publishRegistry(registry: Registry): Promise<void> {
  const ctx = contextCurrent()
  writes = writes.then(async () => {
    if (registry.session !== live.session || context !== ctx) return
    if (preserveRegistry && !Object.keys(registry.entries).length) return
    await ctx.writeRegistry(registry)
    if (registry.session === live.session && context === ctx) preserveRegistry = false
  }).catch(() => {})
  return writes
}
export function statusLine(status: ClaudexStatus | null, count: number): string | undefined {
  if (status?.policy.CLAUDEX !== 'on' && !count) return undefined
  const parts = [count ? `${count} running` : 'idle']
  if (status?.login.state !== 'ok') parts.push('sign-in needed')
  else if (status.login.days_left !== null && status.login.days_left < 5) parts.push(`login ${status.login.days_left}d`)
  return parts.join(' · ')
}
function arm(): void {
  const interval = running ? 30_000 : 60_000
  if (timer && cadence === interval) return
  timer?.cancel()
  cadence = interval
  timer = contextCurrent().every(interval, () => { void pollCurrent() })
}
export function agentsChanged(count: number): void {
  running = count
  if (!context) return
  context.status(statusLine(live.status, count))
  arm()
}
export function refreshStatus($: EngineInterface): Promise<ClaudexStatus> {
  const ctx = context, session = live.session
  const task = statusQueue.then(async () => {
    const request = statusRequest($.plugin.root)
    const status = parseStatus(await $.process.run(request.argv, request.init))
    const current = () => context === ctx && live.session === session
    if (!current()) return status
    const on = status.policy.CLAUDEX === 'on'
    if (live.on !== on) ++live.token
    const gen = currentToken()
    live.on = on
    live.status = status
    await $.state.set({ plugin: 'claudex', key: 'status' } as const, status)
    if (!current() || !isCurrent(gen)) return status
    await $.state.set({ plugin: 'claudex', key: 'on' } as const, on)
    if (!current() || !isCurrent(gen)) return status
    await $.state.set({ plugin: 'claudex', key: 'generation' } as const, gen)
    if (!current() || !isCurrent(gen)) return status
    const policy = JSON.stringify(status.policy)
    if (policy !== appliedPolicy) {
      // A partial application may have changed registrations even if policy reverts next time.
      appliedPolicy = undefined
      for (const fn of policyChanged) {
        await fn(gen)
        if (!current() || !isCurrent(gen)) return status
      }
      appliedPolicy = policy
    }
    agentsChanged(running)
    return status
  })
  statusQueue = task.then(() => {}, () => {})
  return task
}
async function begin(ctx: CurrentContext, id: string, restore: boolean): Promise<void> {
  const token = ++live.token
  live.session = id
  live.on = false
  live.status = null
  appliedPolicy = undefined
  preserveRegistry = false
  running = 0
  timer?.cancel()
  timer = undefined
  let snapshot: Registry | null = null
  if (restore) {
    try { snapshot = await ctx.readRegistry().catch(() => ctx.readRegistry()) }
    catch { if (isCurrent(token)) preserveRegistry = true }
  }
  if (!isCurrent(token)) return
  // Restore ownership before asking policy: a failed status read cannot orphan agents.
  for (const fn of ready) {
    await fn(token, snapshot?.session === id ? snapshot : null)
    if (!isCurrent(token)) return
  }
  try { await ctx.refresh() }
  catch { if (context === ctx && live.session === id) ctx.toast('claudex: could not read policy') }
  finally { if (context === ctx && live.session === id) arm() }
}
function bootSession(ctx: CurrentContext, id: string, restore: boolean): Promise<void> {
  const task = begin(ctx, id, restore)
  boot = task
  const clear = () => { if (boot === task) boot = undefined }
  void task.then(clear, clear)
  return task
}
export async function syncSessionCurrent(): Promise<number> {
  const ctx = contextCurrent()
  const id = await ctx.session()
  if (ctx !== context) return syncSessionCurrent()
  if (id !== live.session) await bootSession(ctx, id, false)
  else if (boot) await boot
  return currentToken()
}
export async function pollCurrent(): Promise<void> {
  if (polling || !context) return
  polling = true
  try {
    const gen = await syncSessionCurrent()
    for (const fn of ticks) { if (!isCurrent(gen)) return; await fn(gen) }
    if (isCurrent(gen)) await contextCurrent().refresh()
  } catch { /* Keep the last good policy and try again at the next tick. */ }
  finally { polling = false }
}
export function registerSession(on: On): void {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const ctx: CurrentContext = {
      root: $.plugin.root, cwd: e.cwd, session: () => $.session.id(), now: () => $.clock.now(),
      registerTool: spec => $.tool.register(spec),
      readReviews: async () => {
        const [reviews, selected] = await Promise.all([
          $.state.get({ plugin: 'claudex', key: 'reviews' }), $.state.get({ plugin: 'claudex', key: 'selected' }),
        ])
        return { reviews: reviews.value, selected: selected.value }
      },
      writeReviews: reviews => $.state.set({ plugin: 'claudex', key: 'reviews' } as const, reviews),
      writeSelected: id => $.state.set({ plugin: 'claudex', key: 'selected' } as const, id),
      getStore: key => $.store.get(key), setStore: (key, value) => $.store.set(key, value),
      storeKeys: () => $.store.keys(), deleteStore: key => $.store.delete(key),
      listAgents: () => $.agent.list(), registerAgent: spec => $.agent.register(spec),
      readRegistry: () => read($, registryState), writeRegistry: registry => $.state.set(stateKey, registry),
      refresh: () => refreshStatus($), every: (ms, fn) => $.clock.every(ms, fn),
      status: text => { $.ui.status(text) }, toast: text => { $.ui.toast(text) },
    }
    context = ctx
    await $.command.register({ name: 'claudex', description: 'claudex: status, config, login, logout, workers, findings',
      argumentHint: '[status|config [KEY VALUE]|login|logout|workers|findings [REVIEW]]' })
    const id = await $.session.id()
    if (context === ctx) await bootSession(ctx, id, true)
    return result
  })
}
