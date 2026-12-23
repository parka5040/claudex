import type { AgentSpawnInput, EngineInterface, On, Origin } from 'claude-code'
import type { ClaudexAgent, Mode, Tier } from '../types/index.d.ts'
import { adversaryModel, checkedOutput, cwdRequest, efforts, families, instructionsRequest, modelsRequest, parseCwd, parseModels, parseStatus, resolveModel, statusRequest } from './cli.ts'
import { clearAgentCalls } from './approve.ts'
import { startHistory } from './history.ts'
import type { History } from './history.ts'
import type { Item } from './openai.ts'
import { ADVERSARY_PROMPT, READ_PROMPT, WRITE_PROMPT, workflowPrompt } from './prompts.ts'
import { agentsChanged, contextCurrent, isCurrent, live, onPolicyChange, onSessionReady, onTick, publishRegistry, syncSessionCurrent } from './session.ts'

export type { ClaudexAgent, Tier } from '../types/index.d.ts'
export const AGENT_PREFIX = 'claudex:gpt-'
const tiers: Tier[] = [...families, 'adversary']
const descriptions: Record<Tier, string> = {
  luna: 'Extraction, classification and summaries from an exact spec; not for writing code.',
  terra: 'Straightforward, well-specified code: mechanical edits, small fixes and tests from an exact spec; complex multi-file work and debugging go to sol.',
  sol: 'Complex multi-file implementation, refactors and debugging, and any code task that is not clearly straightforward.',
  astra: 'Architectural review and peer-level second opinions; not for writing code.',
  adversary: 'Read-only adversarial review, producing structured findings with evidence.',
}
export function tierOf(type: string): Tier | null {
  const tier = type.startsWith(AGENT_PREFIX) ? type.slice(AGENT_PREFIX.length) : ''
  return tiers.includes(tier as Tier) ? tier as Tier : null
}
export function tierEnabled(tier: Tier, policy = live.status?.policy): boolean {
  return policy?.CLAUDEX === 'on' && (policy.CLAUDEX_TIERS ?? '').split(',').includes(tier === 'adversary' ? adversaryModel(policy).family : tier)
}
export const toolsFor = (mode: Mode): string[] => mode === 'read' ? ['Read', 'Grep', 'Glob'] : ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']
export const systemPrompt = (agent: ClaudexAgent): string => agent.tier === 'adversary' ? ADVERSARY_PROMPT :
  agent.workflow ? workflowPrompt(agent.mode === 'read') : agent.mode === 'read' ? READ_PROMPT : WRITE_PROMPT

export type Run = {
  agent: ClaudexAgent; slot: symbol | null; history?: History; retained: Record<string, Item[]>; seen: Set<string>
  child: boolean; activity: number; reported?: boolean; turnId?: string; priorTurn?: string; prepare?: Promise<void>
}
const runs = new Map<string, Run>(), labels = new Set<string>(), slots = new Set<symbol>()
const pending = new Set<Promise<void>>(), stoppingReports = new Map<string, number>()
const ended = new Map<string, string>(), waking = new Map<string, symbol>()
const bound: ((id: string, spawn: AgentSpawnInput, origin: Origin, agent: ClaudexAgent) => void)[] = []
export const onAgentBound = (fn: typeof bound[number]): void => { bound.push(fn) }
let epoch = 0
export const runFor = (id: string): Run | undefined => runs.get(id)
export const agentFor = (id: string): ClaudexAgent | undefined => runFor(id)?.agent
export const runningCount = (): number => slots.size
export const labelAssigned = (model: string): boolean => labels.has(model)
const active = (state: string) => state === 'pending' || state === 'running' || state === 'waiting'

function newRun(agent: ClaudexAgent, slot: symbol | null): Run {
  return { agent, slot, retained: Object.create(null), seen: new Set(), child: false, activity: 0 }
}
function publish(): Promise<void> {
  const entries = Object.fromEntries([...runs].map(([id, { agent, prepare }]) => [id, {
    ...agent, model: { ...agent.model },
    ...(prepare ? { cwdError: 'the agent working directory could not be verified' } : {}),
    // Review artifacts and reports are not part of the published registry.
    ...(agent.tier === 'adversary' ? { prompt: null, final: null } : {}),
  }]))
  agentsChanged(runningCount())
  return publishRegistry({ session: live.session, labels: [...labels], entries })
}
export function setFinal(id: string, run: Run, final: string | null): void {
  if (runFor(id) !== run || run.agent.final === final) return
  run.agent.final = final
  void publish()
}
export function touch(run: Run, now?: number): void {
  ++run.activity
  if (now !== undefined) run.agent.lastActive = Math.max(run.agent.lastActive, now)
}
function finish(id: string, run: Run, state: 'idle' | 'done' = 'done'): void {
  if (run.slot !== null) slots.delete(run.slot)
  run.slot = null
  run.history = undefined
  clearAgentCalls(id)
  run.agent.state = state
  void publish()
}
export async function waitForSpawn($: EngineInterface, id: string, signal: AbortSignal): Promise<void> {
  if (!pending.size || signal.aborted) return
  let stop!: () => void
  const cutoff = new Promise<void>(resolve => { stop = resolve })
  const timer = $.clock.after(3000, stop)
  signal.addEventListener('abort', stop, { once: true })
  try {
    let stopped = false
    const timed = cutoff.then(() => { stopped = true })
    while (!stopped && pending.size && !runFor(id)) await Promise.race([timed, ...pending])
  } finally {
    timer.cancel()
    signal.removeEventListener('abort', stop)
  }
}
async function checkedCwd($: EngineInterface, mode: Mode, path: string): Promise<string> {
  const request = cwdRequest($.plugin.root, mode, path)
  return parseCwd(await $.process.run(request.argv, request.init))
}
function suppliedCwd(e: AgentSpawnInput): string | undefined {
  // The current API exposes cwd; accept a resolved worktree path if the engine supplied one with isolation.
  const isolation = (e as AgentSpawnInput & { isolation?: { cwd?: string; path?: string } }).isolation
  return isolation?.cwd ?? isolation?.path ?? e.cwd
}
async function reconcile(token: number): Promise<void> {
  const ctx = contextCurrent()
  const candidates = [...runs].filter(([, run]) => run.agent.state !== 'done')
    .map(([id, run]) => ({ id, run, activity: run.activity }))
  if (!candidates.length) return
  const now = await ctx.now()
  const normal = candidates.some(({ run }) => !run.agent.workflow)
    ? await ctx.listAgents().then(list => new Map(list.map(agent => [agent.id, agent])), () => null) : null
  if (!isCurrent(token)) return
  for (const { id, run, activity } of candidates) {
    if (runFor(id) !== run || run.activity !== activity || run.child || run.agent.state === 'done') continue
    if (run.agent.workflow) {
      if (now - run.agent.lastActive >= 30 * 60_000) finish(id, run)
      continue
    }
    if (!normal) continue
    const info = normal.get(id)
    if (!info || !tierOf(info.type) || (!active(info.status) && info.status !== 'idle')) finish(id, run)
    else if (info.status === 'idle' && run.agent.state !== 'idle') finish(id, run, 'idle')
    else if (active(info.status)) {
      const state = info.status === 'waiting' ? 'waiting' : 'running'
      if (run.agent.state !== state) { run.agent.state = state; void publish() }
    }
  }
}

export function registerAgents(on: On): void {
  let registration = ''
  onSessionReady(async (_token, snapshot) => {
    ++epoch
    registration = ''
    for (const map of [runs, labels, slots, pending, stoppingReports, ended, waking]) map.clear()
    clearAgentCalls()
    if (snapshot) {
      for (const label of snapshot.labels) labels.add(label)
      for (const [id, agent] of Object.entries(snapshot.entries)) {
        labels.add(agent.label)
        const slot = active(agent.state) ? Symbol() : null
        if (slot) slots.add(slot)
        runs.set(id, newRun({ ...agent }, slot))
      }
    }
    await publish()
  })
  onPolicyChange(async token => {
    if (!live.on) { registration = ''; return }
    const policy = live.status?.policy
    const mode = policy?.CLAUDEX_WORKER_MODE === 'read' ? 'read' : 'edit'
    const signature = JSON.stringify([mode, policy?.CLAUDEX_TIERS, policy?.CLAUDEX_ADVERSARY_MODEL])
    if (registration === signature) return
    for (const tier of tiers) {
      if (!isCurrent(token)) return
      if (!tierEnabled(tier, policy)) continue
      const access = tier === 'adversary' ? 'read' : mode
      const selected = tier === 'adversary' ? adversaryModel(policy) : { family: tier, effort: efforts[tier] }
      await contextCurrent().registerAgent({
        name: `gpt-${tier}`, model: `gpt-${selected.family}`,
        description: `${descriptions[tier]} Runs on GPT through claudex; use only when the claudex policy or the user permits GPT.`,
        prompt: tier === 'adversary' ? ADVERSARY_PROMPT : access === 'read' ? READ_PROMPT : WRITE_PROMPT,
        tools: toolsFor(access), effort: (['low', 'medium', 'high', 'xhigh', 'max'] as const).find(effort => effort === selected.effort),
        maxTurns: 200,
      })
    }
    if (isCurrent(token)) registration = signature
  })
  onTick(reconcile)
  on('agent.offer', { agent: /^claudex:gpt-/ }, ($, e, next) => {
    const tier = tierOf(e.agent)
    return tier && !tierEnabled(tier) ? { isOffered: false } : next(e)
  })
  on('agent.spawn', { subagentType: /^claudex:gpt-/ }, async ($, e, next) => {
    const tier = tierOf(e.subagentType)
    if (!tier) return next(e)
    if (e.isTeammate) return { deny: 'claudex: GPT agent types cannot join a team; spawn them as subagents' }
    if (e.workflow && tier === 'adversary') return { deny: 'claudex: the adversary is not available as a Workflow agent' }
    // Announce even preflight spawns so a racing GPT step can wait without guessing ownership from its tier.
    let settled!: () => void
    const flight = new Promise<void>(resolve => { settled = resolve })
    pending.add(flight)
    let slot: symbol | null = null
    const id = e.resume?.agentId
    let wake: symbol | undefined
    try {
      const token = await syncSessionCurrent()
      const at = epoch
      pending.add(flight)
      const status = statusRequest($.plugin.root)
      const policy = parseStatus(await $.process.run(status.argv, status.init)).policy
      const check = () => {
        if (!isCurrent(token)) throw new Error('session or activation changed during admission')
        if (next.signal.aborted) throw new Error('spawn cancelled')
      }
      check()
      if (policy.CLAUDEX !== 'on') return { deny: 'claudex: claudex is disabled (CLAUDEX=off); not using GPT' }
      if (!tierEnabled(tier, policy)) return { deny: `claudex: tier '${tier === 'adversary' ? adversaryModel(policy).family : tier}' is not enabled (CLAUDEX_TIERS=${policy.CLAUDEX_TIERS})` }
      const prior = id === undefined ? undefined : runFor(id)
      if (id !== undefined && (!prior || prior.agent.tier !== tier || prior.agent.cwdError || !prior.agent.cwd || prior.agent.workflow)) {
        return { deny: `claudex: cannot resume GPT agent ${id}: its confinement metadata is unavailable; spawn a new agent` }
      }
      if (prior?.slot || (id !== undefined && waking.has(id))) return { deny: `claudex: agent ${id} is already running` }
      const parsedLimit = Number(policy.CLAUDEX_MAX_PARALLEL)
      const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 16 ? parsedLimit : 4
      if (slots.size >= limit) return { deny: `claudex: ${limit} GPT agents already running (CLAUDEX_MAX_PARALLEL=${limit})` }
      slot = Symbol()
      slots.add(slot)
      if (id !== undefined) { wake = slot; waking.set(id, slot) }
      agentsChanged(runningCount())
      const access = policy.CLAUDEX_WORKER_MODE === 'read' || prior?.agent.mode === 'read' || tier === 'adversary' ? 'read' : 'edit'
      const parentCwd = (e.parentAgentId ? agentFor(e.parentAgentId)?.cwd : undefined) ?? contextCurrent().cwd
      const supplied = suppliedCwd(e)
      const cwd = await checkedCwd($, access, prior?.agent.cwd ?? supplied ?? parentCwd)
      check()
      const probe = modelsRequest($.plugin.root)
      const catalog = await $.process.run(probe.argv, probe.init).then(parseModels).catch(() => null)
      check()
      // Resume cannot rewrite a model in the engine. Its wire model is pinned here for the new run.
      const selected = resolveModel(tier, catalog, policy)
      const now = await $.clock.now()
      check()
      const run = newRun({ tier, mode: access, cwd, prompt: prior ? prior.agent.prompt : e.prompt, final: prior?.agent.final ?? null,
        model: selected.model, label: selected.model.slug, effort: selected.effort, workflow: !!e.workflow,
        started: now, lastActive: now, state: 'running' }, slot)
      if (prior) { run.retained = prior.retained; run.seen = prior.seen; run.priorTurn = prior.turnId ?? prior.priorTurn }
      if (e.workflow) {
        const request = instructionsRequest($.plugin.root, cwd)
        const instructions = checkedOutput(await $.process.run(request.argv, request.init), 'instructions')
        check()
        run.history = startHistory(cwd, instructions, e.prompt)
      }
      labels.add(run.agent.label)
      if (prior) labels.add(prior.agent.label)
      void publish()
      const spawned = await next(e.resume ? e : { ...e, model: run.agent.label })
      if (!spawned.deny && spawned.agentId && at === epoch) {
        const agentId = spawned.agentId
        runs.set(agentId, run)
        slot = null
        for (const fn of bound) {
          try { fn(agentId, e, next.origin, run.agent) }
          catch { /* A subscriber cannot deny an already started agent. */ }
        }
        // The worktree may only be visible on the returned agent. Pin its run by id
        // immediately, but do not allow requests or tools until the directory is verified.
        if (!e.workflow && !prior && !supplied) {
          run.prepare = (async () => {
            const listed = await $.agent.list().catch(() => [])
            const actual = listed.find(info => info.id === agentId)?.cwd
            if (actual && actual !== cwd) {
              try { run.agent.cwd = await checkedCwd($, access, actual) }
              catch { run.agent.cwdError = 'the agent working directory could not be verified' }
            }
          })()
          try { await run.prepare } finally { run.prepare = undefined }
        }
        if (at !== epoch) return spawned
        await publish()
      }
      return spawned
    } catch (error) {
      return { deny: `claudex: ${error instanceof Error ? error.message : 'admission failed'}` }
    } finally {
      if (slot !== null && slots.delete(slot)) agentsChanged(runningCount())
      if (id !== undefined && wake !== undefined && waking.get(id) === wake) waking.delete(id)
      pending.delete(flight); settled()
    }
  }).catch(() => ({ deny: 'claudex: admission failed' }))
  on('turn.complete', ($, e, next) => {
    const id = e.agentId
    if (!id) return next(e)
    const run = runFor(id)
    if (run && ended.get(id) !== e.turnId && run.priorTurn !== e.turnId && (!run.turnId || run.turnId === e.turnId)) {
      ended.set(id, e.turnId)
      if (!run.reported && !run.agent.workflow && e.isAborted) stoppingReports.set(id, (stoppingReports.get(id) ?? 0) + 1)
      if (run.slot) finish(id, run)
    }
    return next(e)
  })
  on('agent.report', { subagentType: /^claudex:gpt-/ }, ($, e, next) => {
    const run = runFor(e.agentId)
    if (run && !run.agent.workflow && tierOf(e.subagentType) === run.agent.tier) {
      const late = stoppingReports.get(e.agentId) ?? 0
      if (e.status === 'stopped' && late) {
        if (late === 1) stoppingReports.delete(e.agentId)
        else stoppingReports.set(e.agentId, late - 1)
      } else {
        run.reported = true
        if (run.slot) finish(e.agentId, run)
      }
    }
    return next(e)
  })
}
