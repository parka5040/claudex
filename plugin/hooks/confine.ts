import type { EngineInterface, On, ToolCallResult } from 'claude-code'
import { ownershipError, runFor, touch } from './agents.ts'
import type { Run } from './agents.ts'
import { recordConfinedCall, settleGptCall } from './approve.ts'
import { resolveRequest, sandboxCommand } from './cli.ts'
import { recordToolResult } from './history.ts'

type Event = { agentId?: string; tool: string; tool_use_id: string }
const deny = (text: string) => ({ deny: `claudex: ${text}` })
function normalized(path: string): string[] {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts
}
export function insideCwd(cwd: string, path: string): boolean {
  const root = normalized(cwd), target = normalized(path.startsWith('/') ? path : `${cwd}/${path}`)
  return root.every((part, index) => target[index] === part)
}
function settle(run: Run, id: string, e: Event, result: ToolCallResult): ToolCallResult {
  if (runFor(id) === run) {
    settleGptCall(e.tool_use_id, id, e.tool)
    if (run.history) recordToolResult(run.history, e.tool_use_id, result)
  }
  return result
}
async function guard<T extends Event>($: EngineInterface, e: T, next: (e: T) => Promise<ToolCallResult>,
  handle: (run: Run, forward: (e: T) => Promise<ToolCallResult>) => ToolCallResult | Promise<ToolCallResult>): Promise<ToolCallResult> {
  const id = e.agentId
  const run = id && runFor(id)
  if (!id) return next(e)
  if (!run) {
    const reason = ownershipError(id)
    return reason ? deny(reason) : next(e)
  }
  let result: ToolCallResult
  try {
    touch(run)
    if (run.agent.workflow) touch(run, await $.clock.now())
    const reason = ownershipError(id, await $.session.id())
    if (reason) result = deny(reason)
    else if (runFor(id) !== run || !run.slot || !run.agent.cwdPinned || run.agent.cwdError) result = deny('agent confinement metadata is unavailable')
    else result = await handle(run, args => {
      if (runFor(id) !== run || !run.slot) return Promise.resolve(deny('agent run ended'))
      recordConfinedCall(e.tool_use_id, id, e.tool, args)
      return next(args)
    })
  } catch { result = deny('confinement check or tool execution failed') }
  const settled = settle(run, id, e, result)
  if (run.history) {
    touch(run)
    const now = await $.clock.now().catch(() => undefined)
    if (runFor(id) === run) touch(run, now)
  }
  return settled
}
function failed<T extends Event>(e: T, next: (e: T) => Promise<ToolCallResult>): ToolCallResult | Promise<ToolCallResult> {
  const id = e.agentId, run = id && runFor(id)
  if (run && id) return settle(run, id, e, deny('confinement check failed'))
  const reason = id && ownershipError(id)
  return reason ? deny(reason) : next(e)
}
function file<T extends Event, K extends keyof T>($: EngineInterface, e: T, next: (e: T) => Promise<ToolCallResult>, key: K, pattern?: string) {
  return guard($, e, next, async ({ agent }, forward) => {
    const { cwd, mode } = agent
    if (mode === 'read' && (e.tool === 'Write' || e.tool === 'Edit')) return deny(`${e.tool} is not available to read-only GPT agents`)
    const raw: unknown = e[key]
    if (raw !== undefined && typeof raw !== 'string') return deny(`invalid ${e.tool} path`)
    const path = typeof raw === 'string' && raw ? raw : cwd
    if (!insideCwd(cwd, path)) return deny(`${e.tool} outside ${cwd} refused`)
    if (e.tool === 'Glob' && pattern && (pattern.startsWith('/') || pattern.split('/').includes('..'))) {
      return deny('Glob pattern must stay inside the agent cwd')
    }
    // The engine may not run a Workflow tool from the session's cwd.
    const absolute = path.startsWith('/') ? path : `${cwd}/${path}`
    const request = resolveRequest($.plugin.root, cwd, absolute)
    const result = await $.process.run(request.argv, request.init)
    if (result.exitCode === 3) return deny(`${e.tool} target resolves outside ${cwd} or into the credential root`)
    if (result.exitCode !== 0) return deny(`could not verify ${e.tool} path`)
    return forward(absolute === raw ? e : { ...e, [key]: absolute })
  })
}
export function registerConfinement(on: On): void {
  on('tool.call', { tool: 'Read' }, ($, e, next) => file($, e, next, 'file_path')).catch(($, e, next) => failed(e, next))
  on('tool.call', { tool: 'Write' }, ($, e, next) => file($, e, next, 'file_path')).catch(($, e, next) => failed(e, next))
  on('tool.call', { tool: 'Edit' }, ($, e, next) => file($, e, next, 'file_path')).catch(($, e, next) => failed(e, next))
  on('tool.call', { tool: /^Grep$/ }, ($, e, next) => file($, e as typeof e & { path?: string }, next, 'path')).catch(($, e, next) => failed(e, next))
  on('tool.call', { tool: /^Glob$/ }, ($, e, next) => file($, e as typeof e & { path?: string }, next, 'path',
    (e as { pattern?: string }).pattern)).catch(($, e, next) => failed(e, next))
  on('tool.call', { tool: 'Bash' }, ($, e, next) => guard($, e, next, async ({ agent }, forward) => {
    if (agent.mode === 'read') return deny('Bash is not available to read-only GPT agents')
    if (e.run_in_background === true) return deny('background Bash is not available to GPT agents')
    const { tool: _tool, tool_use_id: _id, agentId: _agentId, ...input } = e
    const decision = await $.tool.check({ tool: 'Bash', input })
    if (decision.decision === 'deny') return { deny: decision.reason ?? 'denied by permission rules' }
    return forward({ ...e, command: sandboxCommand($.plugin.root, agent.cwd, e.command) })
  })).catch(($, e, next) => failed(e, next))
}
