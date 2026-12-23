import type { EngineInterface, On, TurnStepChunk, TurnStepInput, TurnStepResult, TurnStepToolUse, TurnUsage } from 'claude-code'
import { initializeDirectory, labelAssigned, ownershipError, runFor, setFinal, systemPrompt, tierOf, toolsFor, touch, waitForSpawn } from './agents.ts'
import type { Run } from './agents.ts'
import { assertNewCall, recordGptCall } from './approve.ts'
import { firstLine, requestArgv } from './cli.ts'
import { historyMessages, recordAssistant } from './history.ts'
import { buildBody, createReducer, reduce, retainedKey } from './openai.ts'
import type { Block, Message, Reducer, ToolSchema } from './openai.ts'
import { currentToken, isCurrent } from './session.ts'
import { HANDBACK_SCHEMA, TOOL_SCHEMAS } from './tool-schemas.ts'

type Stop = NonNullable<TurnStepResult['stopReason']>
const emptyUsage = (model: string): TurnUsage => ({ model, input_tokens: 0, output_tokens: 0,
  cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })
function result(e: TurnStepInput, answer: string, stopReason: Stop, usage: TurnUsage, toolUses: TurnStepToolUse[] = []): TurnStepResult {
  return { turnId: e.turnId, index: e.index, answer, stopReason, usage, toolUses }
}
function* localError(e: TurnStepInput, error: string, run?: Run, index = 0, partial = '', cancelled = false): Generator<TurnStepChunk, TurnStepResult> {
  const text = `claudex: ${error}`
  const usage = emptyUsage(run?.agent.label ?? e.model)
  if (e.agentId && run && !run.agent.workflow && !cancelled) setFinal(e.agentId, run, text)
  yield { kind: 'text', index, text }
  yield { kind: 'stop', stopReason: 'end_turn', usage }
  return result(e, partial + text, 'end_turn', usage)
}

function repairPrompt(messages: Message[], prompt: string | null): Message[] {
  if (!prompt) return messages
  const hasPrompt = messages.some(m => m.role === 'user' && (typeof m.content === 'string' ? m.content.includes(prompt) :
    m.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.includes(prompt))))
  if (hasPrompt) return messages
  const copy = messages.slice()
  const i = messages.findIndex(m => m.role === 'user')
  const first = messages[i]?.content
  const block = { type: 'text', text: prompt }
  if (first === undefined) copy.unshift({ role: 'user', content: [block] })
  else copy[i] = { role: 'user', content: [block, ...typeof first === 'string' ? [{ type: 'text', text: first }] : first] }
  return copy
}
export function buildRequest(run: Run, messages: Message[], available: string[], cacheKey: string): { body: Record<string, unknown>; advertised: Set<string> } {
  const agent = run.agent
  const installed = new Set(available)
  // Claude Code may list no Grep or Glob because main has Bash, yet it serves both to an agent without Bash.
  if (agent.mode === 'read') { installed.add('Grep'); installed.add('Glob') }
  const tools = toolsFor(agent.mode).filter(name => installed.has(name)).map(name => TOOL_SCHEMAS[name])
    .filter((schema): schema is ToolSchema & NonNullable<typeof schema> => !!schema)
  if (!agent.workflow) tools.push(HANDBACK_SCHEMA)
  return { body: buildBody({ model: agent.model, effort: agent.effort, system: systemPrompt(agent),
    messages: agent.workflow ? messages : repairPrompt(messages, agent.prompt), tools, retained: run.retained, cacheKey }),
    advertised: new Set(tools.map(t => t.name)) }
}

const announced = new Set<string>()
function reserveTools(reducer: Reducer, advertised: Set<string>, run: Run): string[] {
  const ids = new Set<string>()
  for (const call of reducer.toolUses) {
    if (!advertised.has(call.name)) throw new Error(`tool ${call.name} was not advertised`)
    if (run.seen.has(call.id) || ids.has(call.id) || announced.has(call.id)) throw new Error('duplicate tool call id')
    assertNewCall(call.id)
    ids.add(call.id)
  }
  for (const id of ids) announced.add(id)
  return [...ids]
}
const message = (error: unknown) => error instanceof Error ? error.message : 'request failed'

// Another agent's own failure is not ours to answer; a claudex step, even one whose owner is lost, must stay local.
export const failsLocally = (owned: boolean, model: string, assigned = labelAssigned): boolean => owned || assigned(model)

// Agents the host lists under another type. Their later steps cost nothing here.
const foreign = new Set<string>()
function rememberForeign(id: string): void {
  foreign.add(id)
  if (foreign.size > 1000) foreign.delete(foreign.values().next().value!)
}
async function previousOwnership($: EngineInterface, id: string): Promise<string | undefined> {
  try { return ownershipError(id, await $.session.id()) }
  catch { return ownershipError(id) }
}

export function registerSteps(on: On): void {
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) return yield* next(e)
    const id = e.agentId
    let run = runFor(id)
    if (!run) {
      if (foreign.has(id)) return yield* next(e)
      // Only a GPT label can belong to a spawn still in flight; never hold up another agent for one.
      if (e.model.startsWith('gpt-')) await waitForSpawn($, id, next.signal)
      const known = await previousOwnership($, id)
      if (known) return yield* localError(e, known)
      run = runFor(id)
      if (!run) {
        const info = await $.agent.list().then(list => list.find(agent => agent.id === id), () => undefined)
        const known = ownershipError(id)
        if (known) return yield* localError(e, known)
        run = runFor(id)
        if (!run) {
          if (info && !tierOf(info.type)) rememberForeign(id)
          if (info ? !tierOf(info.type) : !labelAssigned(e.model)) return yield* next(e)
          return yield* localError(e, next.signal.aborted ? 'request cancelled' : 'agent ownership metadata is unavailable; spawn a new agent')
        }
      }
    }
    const gen = currentToken()
    const owned = run
    let highest = -1
    const streamed: string[] = []
    let reserved: string[] = []
    let working = false
    const check = () => {
      if (next.signal.aborted) throw new Error('request cancelled')
      if (!isCurrent(gen) || runFor(id) !== owned) throw new Error('session or activation changed during request')
      if (working && !owned.slot) throw new Error('agent run ended')
    }
    try {
      check()
      const known = await previousOwnership($, id)
      if (known) return yield* localError(e, known)
      check()
      if (!owned.slot) throw new Error('agent is not running; resume or spawn a new agent')
      if (owned.turnId && owned.turnId !== e.turnId) throw new Error('agent turn changed without a resume')
      if (owned.child) throw new Error('another step is already running for this agent')
      owned.turnId = e.turnId
      working = owned.child = true
      touch(owned)
      touch(owned, await $.clock.now())
      check()
      // A refused directory may still hand its error back without opening any tools or files.
      if (!owned.agent.cwdError) {
        try { await initializeDirectory($, owned, check) }
        catch (error) {
          check()
          owned.agent.cwdError = message(error)
          throw error
        }
      }
      if (owned.agent.final !== null) {
        const input = { message: owned.agent.final }, handback = `toolu_claudex_${crypto.randomUUID()}`
        const usage = emptyUsage(owned.agent.label)
        setFinal(id, owned, null)
        recordGptCall(handback, id, 'SubagentHandback')
        yield { kind: 'tool', index: 0, id: handback, name: 'SubagentHandback' }
        yield { kind: 'input', index: 0, json: JSON.stringify(input) }
        yield { kind: 'stop', stopReason: 'tool_use', usage }
        return result(e, '', 'tool_use', usage, [{ name: 'SubagentHandback', input }])
      }
      if (owned.agent.cwdError) throw new Error(owned.agent.cwdError)
      if (owned.agent.workflow && !owned.history) throw new Error('Workflow conversation history is unavailable; start a new Workflow agent')
      const messages = owned.history ? historyMessages(owned.history) : await $.session.messages({ as: 'api', agentId: id })
      if (!Array.isArray(messages)) throw new Error('could not read the agent transcript')
      const tools = (await $.tool.list()).map(tool => tool.name)
      check()
      const { body, advertised } = buildRequest(owned, messages, tools, id)
      const child = $.process.spawn({ argv: requestArgv($.plugin.root, owned.family), input: JSON.stringify(body) })
      const exitResult = child.result
      void exitResult.catch(() => {})
      const reducer = createReducer(), blocks = new Map<number, Block>(), liveIndexes = new Map<number, number>()
      // Drain both pipes even after a reducer error: non-zero exits own the diagnostic.
      const fragments: string[] = []
      let lineLength = 0, stderr = '', malformed: unknown
      const maxLine = 16 * 1024 * 1024
      for await (const piece of child) {
        check()
        if (piece.stream === 'stderr') { stderr += piece.text.slice(0, Math.max(0, 1024 - stderr.length)); continue }
        if (malformed) continue
        let start = 0
        while (start < piece.text.length) {
          const end = piece.text.indexOf('\n', start)
          const length = (end === -1 ? piece.text.length : end) - start
          lineLength += length
          if (lineLength > maxLine) { malformed = new Error('response event exceeds 16 MiB'); break }
          const segment = piece.text.slice(start, start + length)
          if (end === -1) { fragments.push(segment); break }
          let line = segment
          if (fragments.length) { fragments.push(segment); line = fragments.join('') }
          fragments.length = lineLength = 0
          try {
            for (const chunk of reduce(line, reducer)) {
              if (chunk.kind !== 'text' && chunk.kind !== 'thinking') continue
              // Buffered calls do not open an engine block. Allocate its indexes
              // only for live chunks now, and for accepted calls after exit.
              let index = liveIndexes.get(chunk.index)
              if (index === undefined) { index = ++highest; liveIndexes.set(chunk.index, index) }
              if (chunk.kind === 'text') streamed.push(chunk.text)
              if (owned.history) {
                const block = blocks.get(index) ?? { type: chunk.kind, [chunk.kind]: '' }
                block[chunk.kind] += chunk.text
                blocks.set(index, block)
              }
              yield { ...chunk, index }
              check()
            }
          } catch (error) { malformed = error; break }
          start = end + 1
        }
        if (malformed) fragments.length = 0
      }
      const exit = await exitResult
      if (next.signal.aborted || exit.signal) return yield* localError(e, 'request cancelled', owned, highest + 1, streamed.join(''), true)
      if (owned.history) touch(owned, await $.clock.now())
      check()
      if (exit.code !== 0) throw new Error(firstLine(stderr) || `request exited ${exit.code}`)
      if (malformed) throw malformed
      if (lineLength || !reducer.done || !reducer.stopReason) throw new Error('incomplete response stream')
      const { stopReason, answer, toolUses } = reducer
      reserved = reserveTools(reducer, advertised, owned)
      if (owned.history) {
        const assistant = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block)
        for (const { id, name, input } of toolUses) assistant.push({ type: 'tool_use', id, name, input })
        recordAssistant(owned.history, assistant, reserved)
      }
      const key = retainedKey(reducer)
      if (key) owned.retained[key] = reducer.items
      if (!owned.agent.workflow) setFinal(id, owned, toolUses.length ? null : answer)
      for (const call of toolUses) {
        check()
        const index = ++highest
        owned.seen.add(call.id)
        recordGptCall(call.id, id, call.name)
        yield { kind: 'tool', index, id: call.id, name: call.name }
        yield { kind: 'input', index, json: JSON.stringify(call.input) }
      }
      const usage = { model: owned.agent.label, ...reducer.usage }
      yield { kind: 'stop', stopReason, usage }
      return result(e, answer, stopReason, usage, toolUses.map(({ name, input }) => ({ name, input })))
    } catch (error) {
      return yield* localError(e, next.signal.aborted ? 'request cancelled' : message(error), owned, highest + 1, streamed.join(''), next.signal.aborted)
    } finally {
      if (working) owned.child = false
      for (const id of reserved) announced.delete(id)
    }
  }).catch(async function* ($, e, next) {
    if (!e.agentId || next.called) return yield* next(e)
    const run = runFor(e.agentId)
    const known = ownershipError(e.agentId)
    if (known) return yield* localError(e, known)
    if (!failsLocally(!!run, e.model)) return yield* next(e)
    const reason = next.signal.aborted ? 'request cancelled' : next.error?.message ||
      (next.error?.kind === 'timeout' ? 'request hook timed out' : 'request hook failed')
    return yield* localError(e, reason, run, 0, '', next.signal.aborted)
  })
}
