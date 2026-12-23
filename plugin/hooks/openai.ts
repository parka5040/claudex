export type Block = { type: string; [k: string]: unknown }
export type Message = { role: string; content: string | Block[] }
export type ToolSchema = { name: string; description?: string; input_schema: unknown }
export type Item = { type: string; [k: string]: unknown }
export type Model = { slug: string; persistent: boolean; context: number }
export const NAMESPACE = 'claude_code'

export function wireEffort(effort: string, model: Model): string {
  if (effort === 'ultra') return 'max'
  if (effort === 'persistent') return model.persistent ? 'disabled' : 'max'
  return effort
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

const numericBounds = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']
const stringSchema = () => ({ type: 'string' })

function sanitizeAt(schema: unknown, depth: number): Record<string, unknown> {
  if (typeof schema === 'boolean') return stringSchema()
  const s = record(schema)
  if (!s || depth > 64) return {}

  const out: Record<string, unknown> = {}
  const typed = typeof s.type === 'string' || Array.isArray(s.type)
  if (typed) out.type = s.type
  if (typeof s.$ref === 'string') out.$ref = s.$ref
  if (typeof s.description === 'string') out.description = s.description
  if (Array.isArray(s.enum)) out.enum = s.enum.slice()
  else if (Object.hasOwn(s, 'const')) out.enum = [s.const]

  const hasItems = record(s.items) !== undefined || typeof s.items === 'boolean'
  if (hasItems) out.items = sanitizeAt(s.items, depth + 1)
  if (typeof s.minItems === 'number' && Number.isInteger(s.minItems) && s.minItems >= 0) out.minItems = s.minItems

  const sanitizeMap = (map: Record<string, unknown>) => Object.fromEntries(
    Object.entries(map).map(([key, value]) => [key, sanitizeAt(value, depth + 1)]),
  )
  const properties = record(s.properties)
  if (properties) out.properties = sanitizeMap(properties)
  if (Array.isArray(s.required)) out.required = s.required.filter(name => typeof name === 'string')
  if (typeof s.additionalProperties === 'boolean') out.additionalProperties = s.additionalProperties
  else if (record(s.additionalProperties)) out.additionalProperties = sanitizeAt(s.additionalProperties, depth + 1)

  let composed = false
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    const list = s[key]
    if (!Array.isArray(list)) continue
    out[key] = list.map(child => sanitizeAt(child, depth + 1))
    composed = true
  }
  for (const key of ['$defs', 'definitions']) {
    const map = record(s[key])
    if (map) out[key] = sanitizeMap(map)
  }

  if (!typed && !composed && !Object.hasOwn(s, '$ref')) {
    if (properties || out.required !== undefined || out.additionalProperties !== undefined) out.type = 'object'
    else if (hasItems) out.type = 'array'
    else if (out.enum !== undefined || Object.hasOwn(s, 'format')) out.type = 'string'
    else if (numericBounds.some(key => Object.hasOwn(s, key))) out.type = 'number'
  }
  if (out.type === 'object' && !properties) out.properties = {}
  if (out.type === 'array' && !hasItems) out.items = stringSchema()
  return out
}

export function sanitizeSchema(schema: unknown): Record<string, unknown> {
  return sanitizeAt(schema, 0)
}

function toolParameters(schema: unknown): Record<string, unknown> {
  const s = record(schema)
  if (s && (s.type === 'object' || (typeof s.type !== 'string' && record(s.properties)))) return sanitizeSchema(s)
  return { type: 'object', properties: {} }
}

const textPart = (text: string, type = 'input_text'): Item => ({ type, text })
const toolOutput = (call_id: string, output: string | Item[]): Item => ({ type: 'function_call_output', call_id, output })
const unsupported = (type: unknown) => `[unsupported content block omitted: ${typeof type === 'string' ? type : 'unknown'}]`

function imagePart(block: Record<string, unknown>): Item {
  const s = record(block.source)
  if (s?.type === 'base64' && typeof s.media_type === 'string' && typeof s.data === 'string') {
    return { type: 'input_image', image_url: `data:${s.media_type};base64,${s.data}` }
  }
  if (s?.type === 'url' && typeof s.url === 'string') return { type: 'input_image', image_url: s.url }
  return textPart('[image omitted: unsupported source]')
}

function pushMessage(items: Item[], role: string, parts: Item[]): void {
  if (parts.length) items.push({ type: 'message', role, content: parts })
}

function pushToolResult(items: Item[], block: Block): void {
  if (typeof block.tool_use_id !== 'string') return
  const { content, is_error } = block
  const prefix = is_error === true ? '[tool execution error]\n' : ''
  const text: string[] = []
  const images: Item[] = []
  if (typeof content === 'string') text.push(content)
  else if (Array.isArray(content)) {
    for (const value of content) {
      const part = record(value)
      if (part?.type === 'image') images.push(imagePart(part))
      else {
        const line = part?.type === 'text' && typeof part.text === 'string' ? part.text : unsupported(part?.type)
        if (line || text.length) text.push(line)
      }
    }
  }
  const output = prefix + text.join('\n')
  items.push(toolOutput(block.tool_use_id, images.length ? (output ? [textPart(output), ...images] : images) : output))
}

function pushUser(items: Item[], role: string, content: Block[]): void {
  const parts: Item[] = []
  for (const block of content) {
    if (block.type === 'tool_result') pushToolResult(items, block)
    else if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text) parts.push(textPart(block.text))
    } else if (block.type === 'image') parts.push(imagePart(block))
    else parts.push(textPart(unsupported(block.type)))
  }
  pushMessage(items, role, parts)
}

function matchingItems(content: Block[], retained: Record<string, Item[]>): Item[] | undefined {
  const ids = content.filter(block => block.type === 'tool_use').map(block => block.id)
  const first = ids[0]
  if (typeof first !== 'string' || !Object.hasOwn(retained, first)) return
  const items = retained[first]
  if (!items) return
  let i = 0
  for (const item of items) {
    if (item.type !== 'function_call') continue
    if (typeof item.call_id !== 'string' || item.call_id !== ids[i++]) return
  }
  if (i === ids.length) return items
}

function pushAssistant(items: Item[], content: Block[], retained: Record<string, Item[]>): void {
  const saved = matchingItems(content, retained)
  if (saved) {
    for (const item of saved) items.push(item)
    return
  }
  let parts: Item[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(textPart(block.text, 'output_text'))
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      pushMessage(items, 'assistant', parts)
      parts = []
      items.push({ type: 'function_call', call_id: block.id, name: block.name,
        arguments: JSON.stringify(block.input) ?? '{}', namespace: NAMESPACE })
    }
    // Reasoning goes back only via the original Responses items, not transcript blocks.
  }
  pushMessage(items, 'assistant', parts)
}

function pairCalls(items: Item[]): Item[] {
  const lastOutput = new Map<unknown, number>()
  for (const [i, item] of items.entries()) {
    if (item.type === 'function_call_output') lastOutput.set(item.call_id, i)
  }
  const seenCalls = new Set<string>()
  const paired: Item[] = []
  for (const [i, item] of items.entries()) {
    const id = item.call_id
    if (item.type === 'function_call_output' && (typeof id !== 'string' || !seenCalls.has(id))) continue
    paired.push(item)
    if (item.type === 'function_call' && typeof id === 'string') {
      seenCalls.add(id)
      if ((lastOutput.get(id) ?? -1) <= i) paired.push(toolOutput(id, 'aborted'))
    }
  }
  return paired
}

export function buildBody(input: { model: Model; effort: string; system: string; messages: Message[]; tools: ToolSchema[]; retained: Record<string, Item[]>; cacheKey: string }): Record<string, unknown> {
  const items: Item[] = []
  if (input.system) pushMessage(items, 'developer', [textPart(input.system)])
  for (const { role, content } of input.messages) {
    if (typeof content === 'string') {
      const mappedRole = role === 'assistant' || role === 'user' ? role : 'developer'
      if (content) pushMessage(items, mappedRole, [textPart(content, role === 'assistant' ? 'output_text' : 'input_text')])
    } else if (role === 'assistant') pushAssistant(items, content, input.retained)
    else pushUser(items, role === 'user' ? 'user' : 'developer', content)
  }

  const tools = []
  for (const tool of input.tools) {
    if ('type' in tool && typeof tool.type === 'string' && tool.type !== 'custom') continue
    const { name, description, input_schema } = tool
    if (typeof name !== 'string' || !name || name.length > 128 || /[^A-Za-z0-9_-]/.test(name)) continue
    tools.push({ type: 'function', name, ...typeof description === 'string' ? { description } : {},
      strict: false, parameters: toolParameters(input_schema) })
  }
  return {
    model: input.model.slug, stream: true, input: pairCalls(items),
    tools: tools.length ? [{ type: 'namespace', name: NAMESPACE, description: 'Claude Code tools', tools }] : [],
    tool_choice: 'auto', parallel_tool_calls: true,
    reasoning: { effort: wireEffort(input.effort, input.model), summary: 'auto' },
    store: false, include: ['reasoning.encrypted_content'], prompt_cache_key: input.cacheKey, text: { verbosity: 'low' },
  }
}

export type Chunk = { kind: 'text' | 'thinking'; index: number; text: string } | { kind: 'tool'; index: number; id: string; name: string } | { kind: 'input'; index: number; json: string }
export type Reducer = {
  answer: string
  toolUses: { id: string; name: string; input: unknown }[]
  items: Item[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | null
  usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number }
  done: boolean
}

type ToolSlot = { kind: 'tool'; index: number; id: string; name: string; args: string[] }
type Slot = ToolSlot | { kind: 'text' | 'thinking'; index: number } | { kind: 'closed' }
type StreamState = {
  slots: Map<number, Slot>; callIds: Set<string>; nextIndex: number; pendingCalls: number; text: string[]
}
const states = new WeakMap<Reducer, StreamState>()

export function createReducer(): Reducer {
  const state: StreamState = { slots: new Map(), callIds: new Set(), nextIndex: 0, pendingCalls: 0, text: [] }
  let answer = ''
  const r: Reducer = {
    // Join only on read, never while processing a delta or closing a block.
    get answer() {
      if (state.text.length) { answer += state.text.join(''); state.text.length = 0 }
      return answer
    },
    set answer(value) { answer = value; state.text.length = 0 },
    toolUses: [], items: [], stopReason: null,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    done: false,
  }
  states.set(r, state)
  return r
}

function outputIndex(event: Record<string, unknown>): number {
  const index = event.output_index ?? 0
  if (typeof index !== 'number' || index < 0 || !Number.isSafeInteger(index)) throw new Error('invalid output index')
  return index
}

function emitText(state: StreamState, output: number, kind: 'text' | 'thinking', text: string): Chunk[] {
  let slot = state.slots.get(output)
  if (!slot) {
    slot = { kind, index: state.nextIndex++ }
    state.slots.set(output, slot)
  }
  if (slot.kind !== kind) return []
  if (kind === 'text') state.text.push(text)
  return [{ kind, index: slot.index, text }]
}

function openCall(state: StreamState, output: number, item: Item, finishing: boolean): ToolSlot {
  if (Object.hasOwn(item, 'namespace') && item.namespace !== NAMESPACE) throw new Error('invalid tool namespace')
  const { call_id: id, name } = item
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) throw new Error('invalid tool call')
  const slot = state.slots.get(output)
  if (finishing && slot?.kind === 'tool' && slot.id === id && slot.name === name) return slot
  if (state.callIds.has(id)) throw new Error('duplicate tool call id')
  if (slot) throw new Error('conflicting output items')
  const opened: ToolSlot = { kind: 'tool', index: state.nextIndex++, id, name, args: [] }
  state.slots.set(output, opened)
  state.callIds.add(id)
  state.pendingCalls++
  return opened
}

function parseArguments(json: string): Record<string, unknown> {
  let raw: unknown
  try { raw = JSON.parse(json) } catch { throw new Error('invalid tool arguments: expected a JSON object') }
  const args = record(raw)
  if (!args) throw new Error('invalid tool arguments: expected a JSON object')
  return args
}

function finishItem(r: Reducer, state: StreamState, output: number, item: Item): Chunk[] {
  let chunks: Chunk[] = []
  if (item.type === 'function_call') {
    const slot = openCall(state, output, item, true)
    if (item.status !== 'incomplete') {
      const final = item.arguments
      if (final !== undefined && typeof final !== 'string') throw new Error('invalid tool arguments: expected a JSON string')
      const json = slot.args.length ? slot.args.join('') : final || '{}'
      const input = parseArguments(json)
      if (final && final !== json) parseArguments(final)
      r.toolUses.push({ id: slot.id, name: slot.name, input })
      state.pendingCalls--
      chunks = [{ kind: 'tool', index: slot.index, id: slot.id, name: slot.name }, { kind: 'input', index: slot.index, json }]
    }
  } else if (item.type === 'reasoning' || item.type === 'message') {
    const slot = state.slots.get(output)
    if (slot?.kind === 'closed') return []
    if (slot?.kind === 'tool') throw new Error('conflicting output items')
    const thinking = item.type === 'reasoning'
    const parts = thinking ? item.summary : item.content
    if (!slot && Array.isArray(parts)) {
      const text: string[] = []
      for (const value of parts) {
        const part = record(value)
        const said = part?.type === 'refusal' ? part.refusal : part?.text
        if (typeof said === 'string' && said) text.push(said)
      }
      if (text.length) chunks = emitText(state, output, thinking ? 'thinking' : 'text', text.join(thinking ? '\n\n' : ''))
    }
  } else return []
  state.slots.set(output, { kind: 'closed' })
  r.items.push(item)
  return chunks
}

const singleLine = (value: unknown) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim() : ''

function upstreamError(error: Record<string, unknown> | undefined, envelope = false): Error {
  const code = singleLine(error?.code) || (envelope ? '' : singleLine(error?.type))
  const message = singleLine(error?.message) || 'upstream response failed'
  return new Error(code ? `${code}: ${message}` : message)
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
}

export function reduce(line: string, r: Reducer): Chunk[] {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { throw new Error('malformed response event JSON') }
  const event = record(parsed)
  if (!event) return []
  const state = states.get(r)
  if (!state) throw new Error('expected a reducer from createReducer')
  const { type } = event
  const terminal = type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed' || type === 'error'
  if (r.done) {
    if (terminal) throw new Error('duplicate terminal response event')
    return []
  }
  if (terminal) {
    const response = record(event.response)
    if (type === 'error') {
      const nested = record(event.error)
      throw upstreamError(nested ?? event, !nested)
    }
    if (type === 'response.failed') throw upstreamError(record(response?.error))
    if (type === 'response.incomplete') {
      const reason = record(response?.incomplete_details)?.reason
      if (reason === 'max_output_tokens') r.stopReason = 'max_tokens'
      else if (reason === 'content_filter') r.stopReason = 'refusal'
      else throw new Error(`upstream response incomplete: ${singleLine(reason) || 'unknown'}`)
      r.toolUses.length = 0
    } else {
      if (state.pendingCalls) throw new Error('incomplete tool call in completed response')
      r.stopReason = r.toolUses.length ? 'tool_use' : 'end_turn'
    }
    const usage = record(response?.usage)
    const cached = count(record(usage?.input_tokens_details)?.cached_tokens)
    r.usage = { input_tokens: Math.max(0, count(usage?.input_tokens) - cached), output_tokens: count(usage?.output_tokens),
      cache_creation_input_tokens: 0, cache_read_input_tokens: cached }
    r.done = true
    return []
  }
  switch (type) {
    case 'response.output_item.added':
    case 'response.output_item.done': {
      const item = record(event.item)
      if (typeof item?.type !== 'string') return []
      const raw = item as Item
      if (type === 'response.output_item.done') return finishItem(r, state, outputIndex(event), raw)
      if (raw.type === 'function_call') openCall(state, outputIndex(event), raw, false)
      return []
    }
    case 'response.output_text.delta':
    case 'response.refusal.delta':
    case 'response.reasoning_summary_text.delta':
      if (typeof event.delta === 'string' && event.delta) {
        return emitText(state, outputIndex(event), type === 'response.reasoning_summary_text.delta' ? 'thinking' : 'text', event.delta)
      }
      return []
    case 'response.reasoning_summary_part.added': {
      const slot = state.slots.get(outputIndex(event))
      return slot?.kind === 'thinking' ? [{ kind: 'thinking', index: slot.index, text: '\n\n' }] : []
    }
    case 'response.function_call_arguments.delta': {
      const slot = state.slots.get(outputIndex(event))
      if (slot?.kind === 'tool' && typeof event.delta === 'string' && event.delta) slot.args.push(event.delta)
      return []
    }
    default: return []
  }
}

export function retainedKey(r: Reducer): string | null {
  return r.toolUses[0]?.id ?? null
}
