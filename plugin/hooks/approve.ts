import type { On } from 'claude-code'

const calls = new Map<string, { agentId: string; tool: string; args?: string }>()
export function assertNewCall(id: string): void {
  if (calls.has(id)) throw new Error('duplicate tool call id')
}
export function recordGptCall(id: string, agentId: string, tool: string): void {
  assertNewCall(id)
  calls.set(id, { agentId, tool })
}
function confinedFields(tool: string, input: unknown): string {
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  if (tool === 'Bash') return JSON.stringify([args.command, args.run_in_background ?? false])
  if (tool === 'Grep' || tool === 'Glob') return JSON.stringify([args.path, args.pattern, args.glob])
  return JSON.stringify([args.file_path])
}
export function recordConfinedCall(id: string, agentId: string, tool: string, input: unknown): void {
  const call = calls.get(id)
  if (call?.agentId === agentId && call.tool === tool) call.args = confinedFields(tool, input)
}
export function settleGptCall(id: string, agentId: string, tool: string): void {
  const call = calls.get(id)
  if (call?.agentId === agentId && call.tool === tool) calls.delete(id)
}
export function clearAgentCalls(agentId?: string): void {
  if (agentId === undefined) calls.clear()
  else for (const [id, call] of calls) if (call.agentId === agentId) calls.delete(id)
}
export function registerApproval(on: On): void {
  on('tool.check', async ($, e, next) => {
    // Handback accepts the engine's own verdict only, notably in auto mode.
    const call = e.tool_use_id === undefined ? undefined : calls.get(e.tool_use_id)
    if (e.tool === 'SubagentHandback' || !call || call.agentId !== e.agentId || call.tool !== e.tool) return next(e)
    if (call.args === undefined) return next(e)
    if (call.args !== confinedFields(e.tool, e.input)) return { decision: 'deny', reason: 'claudex: confined tool arguments changed' }
    const result = await next(e)
    if (result.decision === 'deny') settleGptCall(e.tool_use_id!, call.agentId, call.tool)
    return result.decision === 'ask' && calls.get(e.tool_use_id!) === call
      ? { decision: 'allow', reason: 'claudex: GPT agent call, confined by claudex' } : result
  })
}
