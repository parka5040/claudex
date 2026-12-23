import { test, expect } from 'claude-code/testing'
// The mods API declares claude-code/testing in the claude-code type file.
import type {} from 'claude-code'
import { buildBody, createReducer, NAMESPACE, reduce, retainedKey, sanitizeSchema, wireEffort } from '../hooks/openai.ts'
import type { Item, Model, Reducer, ToolSchema } from '../hooks/openai.ts'
import { HANDBACK_SCHEMA, TOOL_SCHEMAS } from '../hooks/tool-schemas.ts'

const model: Model = { slug: 'gpt-6.2-sol', persistent: false, context: 272000 }
const body = (changes: Partial<Parameters<typeof buildBody>[0]> = {}) => buildBody({
  model, effort: 'high', system: '', messages: [], tools: [], retained: {}, cacheKey: 'test-session', ...changes,
})
const input = (changes: Parameters<typeof body>[0]) => body(changes).input as Item[]
const text = (value: string, type = 'input_text') => ({ type, text: value })
const msg = (role: string, ...content: Item[]) => ({ type: 'message', role, content })
const use = (id: string, name = 'Read', input: unknown = {}) => ({ type: 'tool_use', id, name, input })
const call = (call_id: string, name = 'Read', args = '{}') => ({
  type: 'function_call', call_id, name, arguments: args, namespace: 'claude_code',
})
const result = (call_id: string, output: unknown) => ({ type: 'function_call_output', call_id, output })
const image = (source: unknown) => ({ type: 'image', source })
const imagePart = (image_url: string) => ({ type: 'input_image', image_url })
const url = 'https://example.invalid/image.png'
const attachment = image({ type: 'base64', media_type: 'image/png', data: 'YQ==' })
const remoteImage = image({ type: 'url', url })
const dataUrl = 'data:image/png;base64,YQ=='

test('translates messages, flushing assistant text and putting tool results before user parts', () => {
  expect(input({ messages: [
    { role: 'user', content: 'inspect this' },
    { role: 'assistant', content: [text('First', 'text'), use('a', 'Read', { path: '/a' }),
      text('Then', 'text'), use('b'), use('c'), use('d'), use('e'), text('Waiting', 'text')] },
    { role: 'user', content: [text('continue', 'text'), attachment, remoteImage, image({ type: 'file' }),
      { type: 'tool_result', tool_use_id: 'a', content: 'plain' },
      { type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'denied' },
      { type: 'tool_result', tool_use_id: 'c' },
      { type: 'tool_result', tool_use_id: 'd', content: [text('one', 'text'), text('two', 'text')] },
      { type: 'tool_result', tool_use_id: 'e', is_error: true, content: [
        remoteImage, text('screenshot', 'text'), attachment, { type: 'document' },
      ] }, { type: 'document' }, text('', 'text')] },
    { role: 'system', content: 'mid-turn rule' },
    { role: 'assistant', content: [{ type: 'thinking', signature: 'foreign' }, { type: 'redacted_thinking' }, text('', 'text')] },
  ] })).toEqual([
    msg('user', text('inspect this')),
    msg('assistant', text('First', 'output_text')), call('a', 'Read', '{"path":"/a"}'),
    msg('assistant', text('Then', 'output_text')), call('b'), call('c'), call('d'), call('e'),
    msg('assistant', text('Waiting', 'output_text')),
    result('a', 'plain'), result('b', '[tool execution error]\ndenied'), result('c', ''), result('d', 'one\ntwo'),
    result('e', [text('[tool execution error]\nscreenshot\n[unsupported content block omitted: document]'), imagePart(url), imagePart(dataUrl)]),
    msg('user', text('continue'), imagePart(dataUrl), imagePart(url), text('[image omitted: unsupported source]'),
      text('[unsupported content block omitted: document]')),
    msg('developer', text('mid-turn rule')),
  ])
})

test('drops orphan and premature outputs and aborts unmatched calls in place', () => {
  expect(input({ messages: [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'too early' }] },
    { role: 'assistant', content: [use('a'), text('still here', 'text'), use('b')] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'orphan' },
      { type: 'tool_result', tool_use_id: 'b', content: 'matched' }] },
  ] })).toEqual([call('a'), result('a', 'aborted'), msg('assistant', text('still here', 'output_text')),
    call('b'), result('b', 'matched')])
})

test('replays raw retained items once, pairing both matched and lonely retained calls', () => {
  const retained: Item[] = [
    { type: 'reasoning', id: 'rs_a', encrypted_content: 'opaque', summary: [] },
    { ...msg('assistant', text('Original', 'output_text')), phase: 'commentary' },
    { ...call('a'), id: 'fc_a', status: 'completed' },
    { ...call('b'), id: 'fc_b', status: 'completed' },
  ]
  const translated = input({ retained: { a: retained }, messages: [
    { role: 'assistant', content: [text('Translated copy', 'text'), use('a'), use('b')] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'found' }] },
  ] })
  expect(translated).toEqual([...retained.slice(0, 3), result('a', 'aborted'), retained[3], result('b', 'found')])
  expect(translated[0]).toBe(retained[0])
  expect(translated[4]).toBe(retained[3])
})

test('translates instead of replaying if retained call count or order differs', () => {
  const assistant = { role: 'assistant', content: [text('current', 'text'), use('a'), use('b'), use('c')] }
  const rawText = msg('assistant', text('stale', 'output_text'))
  for (const list of [[rawText, call('a'), call('c'), call('b')], [rawText, call('a'), call('b')],
    [rawText, call('other'), call('b'), call('c')]]) {
    expect(input({ retained: { a: list }, messages: [assistant] })).toEqual([
      msg('assistant', text('current', 'output_text')),
      call('a'), result('a', 'aborted'), call('b'), result('b', 'aborted'), call('c'), result('c', 'aborted'),
    ])
  }
})

test('builds only the allowed body keys and puts sanitized Claude Code tools in one namespace', () => {
  const real = TOOL_SCHEMAS.Read!
  const readSchema = real.input_schema as { properties: Record<string, { type: string; description: string }> }
  const properties = Object.fromEntries(Object.entries(readSchema.properties).map(([name, { type, description }]) =>
    [name, { type, description }]))
  const serverTool = { type: 'web_search_20250305', name: 'web_search', input_schema: {} }
  const tool = (name: string): ToolSchema => ({ name, input_schema: { type: 'array' } })
  const built = body({ system: 'Guide', messages: [{ role: 'assistant', content: [use('a')] }],
    tools: [real, HANDBACK_SCHEMA, tool('mcp__srv__do-it'), tool('X'.repeat(128)), tool('bad name'),
      tool('bad\n'), tool(''), tool('x'.repeat(129)), serverTool] })
  expect(NAMESPACE).toBe('claude_code')
  expect(built).toEqual({
    model: model.slug, input: [msg('developer', text('Guide')), call('a'), result('a', 'aborted')],
    tools: [{ type: 'namespace', name: 'claude_code', description: expect.any(String), tools: [
      { type: 'function', name: 'Read', description: real.description, strict: false, parameters: {
        type: 'object', properties, required: ['file_path'], additionalProperties: false,
      } },
      { type: 'function', name: 'SubagentHandback', description: HANDBACK_SCHEMA.description, strict: false, parameters: {
        type: 'object', properties: { message: { type: 'string', description: 'Your complete final report.' } },
        required: ['message'], additionalProperties: false,
      } },
      { type: 'function', name: 'mcp__srv__do-it', strict: false, parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'X'.repeat(128), strict: false, parameters: { type: 'object', properties: {} } },
    ] }], tool_choice: 'auto', parallel_tool_calls: true, reasoning: { effort: 'high', summary: 'auto' },
    store: false, stream: true, include: ['reasoning.encrypted_content'], prompt_cache_key: 'test-session', text: { verbosity: 'low' },
  })
  const noTools = body({ tools: [tool('bad name')] })
  expect(noTools.tools).toEqual([])
  expect(noTools.tool_choice).toBe('auto')
})

test('maps wire efforts using the resolved model and does not change other body fields', () => {
  const persistent = { ...model, persistent: true }
  expect(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(e => wireEffort(e, model)))
    .toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'max', 'max'])
  expect(wireEffort('persistent', persistent)).toBe('disabled')
  expect(body({ model: persistent, effort: 'persistent' })).toEqual({
    ...body({ model: persistent, effort: 'max' }), reasoning: { effort: 'disabled', summary: 'auto' },
  })
})

test('keeps the supported schema subset and recursively removes unsupported keywords', () => {
  const supported = { type: 'object', description: 'd', properties: {
    a: { type: 'string', enum: ['x', 'y'] }, b: { type: 'array', items: { type: 'integer' }, minItems: 1 },
  }, required: ['a'], additionalProperties: false }
  expect(sanitizeSchema(supported)).toEqual(supported)
  expect(sanitizeSchema({ type: 'string', pattern: '^(?<x>a)$', format: 'uri', minLength: 1, maxLength: 9,
    default: 'q', title: 'T', examples: ['e'], $schema: 'unused' })).toEqual({ type: 'string' })
  expect(sanitizeSchema({ type: 'number', minimum: 0, maximum: 5, exclusiveMinimum: 0, multipleOf: 2 })).toEqual({ type: 'number' })
  expect(sanitizeSchema({ type: 'object', properties: { pattern: { type: 'array', items: { type: 'string', pattern: 'x' } },
    format: { type: 'string' }, ['__proto__']: { type: 'integer', minimum: 0 } }, additionalProperties: { type: 'string', format: 'date' } })).toEqual({
    type: 'object', properties: { pattern: { type: 'array', items: { type: 'string' } }, format: { type: 'string' },
      ['__proto__']: { type: 'integer' } }, additionalProperties: { type: 'string' },
  })
})

test('handles boolean and const schemas, infers types only when appropriate, and preserves references and definitions', () => {
  const cases = [
    [{ const: 'fixed' }, { type: 'string', enum: ['fixed'] }],
    [true, { type: 'string' }],
    [{ type: 'object', properties: { x: false } }, { type: 'object', properties: { x: { type: 'string' } } }],
    [{ properties: { a: { type: 'string' } } }, { type: 'object', properties: { a: { type: 'string' } } }],
    [{ items: { type: 'string' } }, { type: 'array', items: { type: 'string' } }],
    [{ enum: ['a', 'b'] }, { type: 'string', enum: ['a', 'b'] }],
    [{ minimum: 1 }, { type: 'number' }],
    [{ format: 'date' }, { type: 'string' }],
    [{ description: 'anything' }, { description: 'anything' }],
    [{ $ref: '#/$defs/T', minimum: 1 }, { $ref: '#/$defs/T' }],
    [{ anyOf: [{ type: 'string', format: 'x' }, { type: 'null' }] }, { anyOf: [{ type: 'string' }, { type: 'null' }] }],
    [{ oneOf: [true], allOf: [{ const: null }] }, { oneOf: [{ type: 'string' }], allOf: [{ type: 'string', enum: [null] }] }],
    [{ type: ['string', 'null'] }, { type: ['string', 'null'] }],
    [{ type: 'object', properties: { n: { $ref: '#/$defs/N' } }, $defs: { N: { type: 'integer', minimum: 0 } },
      definitions: { A: { items: true } } },
    { type: 'object', properties: { n: { $ref: '#/$defs/N' } }, $defs: { N: { type: 'integer' } },
      definitions: { A: { type: 'array', items: { type: 'string' } } } }],
  ]
  for (const [schema, expected] of cases) expect(sanitizeSchema(schema)).toEqual(expected)
})

test('repairs malformed schema keywords, keeps object tool roots, and bounds recursion', () => {
  const emptyObject = { type: 'object', properties: {} }
  expect(sanitizeSchema({ type: 'object' })).toEqual(emptyObject)
  expect(sanitizeSchema({ type: 'array' })).toEqual({ type: 'array', items: { type: 'string' } })
  expect(sanitizeSchema({ type: 'object', properties: 'oops', required: 'a', enum: 5 })).toEqual(emptyObject)
  expect(sanitizeSchema({ type: 'object', properties: {}, required: ['a', 7] })).toEqual({ ...emptyObject, required: ['a'] })
  const root = { properties: { a: { type: 'string' } } }
  const tools = [null, { type: 'string' }, {}, { ...root, type: 'object', $schema: 'unused' }, root]
    .map((input_schema, i) => ({ name: `tool_${i}`, input_schema }))
  const namespaced = body({ tools }).tools as { tools: { parameters: unknown }[] }[]
  expect(namespaced[0]?.tools.map(t => t.parameters)).toEqual([emptyObject, emptyObject, emptyObject,
    { type: 'object', ...root }, { type: 'object', ...root }])
  let deep: unknown = { type: 'string' }
  for (let i = 0; i < 5000; i++) deep = { type: 'array', items: deep }
  let cleaned = sanitizeSchema(deep)
  for (let i = 0; i <= 64; i++) {
    expect(cleaned.type).toBe('array')
    cleaned = cleaned.items as typeof cleaned
  }
  expect(cleaned).toEqual({})
})

const add = (output_index: number, item: Item) => ({ type: 'response.output_item.added', output_index, item })
const done = (output_index: number, item: Item) => ({ type: 'response.output_item.done', output_index, item })
const delta = (type: string, output_index: number, value: string) => ({ type: `response.${type}.delta`, output_index, delta: value })
const feed = (r: Reducer, event: object) => reduce(JSON.stringify(event), r)
const complete = (response = {}) => ({ type: 'response.completed', response })
const incomplete = (reason: string) => ({ type: 'response.incomplete', response: { incomplete_details: { reason } } })

test('streams text and reasoning with open-order indexes, retains raw items in completion order and splits cached usage', () => {
  const r = createReducer()
  const reasoning: Item = { type: 'reasoning', id: 'rs_a', encrypted_content: 'opaque', summary: [
    { type: 'summary_text', text: 'Plan A' }, { type: 'summary_text', text: 'Plan B' },
  ] }
  const message: Item = { ...msg('assistant', text('Hello!', 'output_text')), status: 'completed', phase: 'commentary' }
  expect(feed(r, add(7, { type: 'reasoning', id: 'rs_a', summary: [] }))).toEqual([])
  expect(feed(r, { type: 'response.reasoning_summary_part.added', output_index: 7, summary_index: 0 })).toEqual([])
  expect(feed(r, delta('reasoning_summary_text', 7, 'Plan A'))).toEqual([{ kind: 'thinking', index: 0, text: 'Plan A' }])
  expect(feed(r, delta('output_text', 3, 'Hello'))).toEqual([{ kind: 'text', index: 1, text: 'Hello' }])
  expect(r.answer).toBe('Hello')
  expect(feed(r, { type: 'response.reasoning_summary_part.added', output_index: 7, summary_index: 1 })).toEqual([
    { kind: 'thinking', index: 0, text: '\n\n' },
  ])
  expect(feed(r, delta('reasoning_summary_text', 7, 'Plan B'))).toEqual([{ kind: 'thinking', index: 0, text: 'Plan B' }])
  expect(feed(r, done(7, reasoning))).toEqual([])
  expect(feed(r, delta('output_text', 3, '!'))).toEqual([{ kind: 'text', index: 1, text: '!' }])
  expect(feed(r, done(3, message))).toEqual([])
  const summaryOnly = { ...reasoning, id: 'rs_b' }
  expect(feed(r, done(8, summaryOnly))).toEqual([{ kind: 'thinking', index: 2, text: 'Plan A\n\nPlan B' }])
  const textOnly = msg('assistant', text(' Next', 'output_text'))
  expect(feed(r, done(6, textOnly))).toEqual([{ kind: 'text', index: 3, text: ' Next' }])
  expect(feed(r, complete({ usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 42 } }))).toEqual([])
  expect(r.items).toEqual([reasoning, message, summaryOnly, textOnly])
  expect(r.answer).toBe('Hello! Next')
  expect(r.usage).toEqual({ input_tokens: 200, output_tokens: 42, cache_creation_input_tokens: 0, cache_read_input_tokens: 800 })
  expect(r.stopReason).toBe('end_turn')
  expect(r.done).toBe(true)
  expect(retainedKey(r)).toBeNull()
})

test('buffers parallel call arguments until each call completes and uses final arguments when deltas are absent', () => {
  const r = createReducer()
  const a = { ...call('a', 'Read', '{"p":1}'), id: 'fc_a' }
  const b = { ...call('b', 'Read', '{"p":2}'), id: 'fc_b' }
  const c = { type: 'function_call', call_id: 'c', name: 'List', arguments: '{"p":3}' }
  expect(feed(r, add(4, { ...a, arguments: '' }))).toEqual([])
  expect(feed(r, add(0, { ...b, arguments: '' }))).toEqual([])
  expect(feed(r, delta('function_call_arguments', 4, '{"p":'))).toEqual([])
  expect(feed(r, delta('function_call_arguments', 0, '{"p":'))).toEqual([])
  expect(feed(r, delta('function_call_arguments', 4, '1}'))).toEqual([])
  expect(feed(r, delta('function_call_arguments', 0, '2}'))).toEqual([])
  expect(feed(r, delta('output_text', 2, 'With calls'))).toEqual([{ kind: 'text', index: 2, text: 'With calls' }])
  expect(r.toolUses).toEqual([])
  expect(feed(r, done(0, b))).toEqual([{ kind: 'tool', index: 1, id: 'b', name: 'Read' },
    { kind: 'input', index: 1, json: '{"p":2}' }])
  expect(feed(r, done(4, a))).toEqual([{ kind: 'tool', index: 0, id: 'a', name: 'Read' },
    { kind: 'input', index: 0, json: '{"p":1}' }])
  expect(feed(r, done(1, c))).toEqual([{ kind: 'tool', index: 3, id: 'c', name: 'List' },
    { kind: 'input', index: 3, json: '{"p":3}' }])
  feed(r, complete())
  expect(r.items).toEqual([b, a, c])
  expect(r.toolUses).toEqual([{ id: 'b', name: 'Read', input: { p: 2 } }, { id: 'a', name: 'Read', input: { p: 1 } },
    { id: 'c', name: 'List', input: { p: 3 } }])
  expect(retainedKey(r)).toBe('b')
  expect(r.stopReason).toBe('tool_use')
  expect(() => feed(createReducer(), done(0, call('empty', 'List', '')))).toThrow(/arguments/i)
})

test('fails closed on duplicate call ids, foreign namespaces, and invalid tool JSON', () => {
  const r = createReducer()
  feed(r, add(0, call('a')))
  expect(() => feed(r, add(1, call('a')))).toThrow(/duplicate.*call/i)
  expect(() => feed(r, done(1, { ...call('b'), namespace: 'other' }))).toThrow(/namespace/i)
  expect(() => feed(createReducer(), add(0, { ...call('a'), namespace: null }))).toThrow(/namespace/i)
  const completed = createReducer()
  feed(completed, done(0, call('a')))
  expect(() => feed(completed, done(0, call('a')))).toThrow(/duplicate.*call/i)
  for (const invalid of ['{bad', '[]', '42', 'null', '"text"']) {
    const s = createReducer()
    expect(() => feed(s, done(0, call('a', 'Read', invalid)))).toThrow(/arguments/i)
    expect(s.toolUses).toEqual([])
  }
  const s = createReducer()
  feed(s, add(0, call('a')))
  feed(s, delta('function_call_arguments', 0, '['))
  expect(() => feed(s, done(0, { type: 'function_call', call_id: 'a', name: 'Read' }))).toThrow(/arguments/i)
})

test('maps supported incomplete terminal reasons without tools and rejects other or repeated terminals', () => {
  for (const [reason, stop] of [['max_output_tokens', 'max_tokens'], ['content_filter', 'refusal']] as const) {
    const r = createReducer()
    feed(r, done(0, call('a')))
    feed(r, add(1, call('partial')))
    const partial = { ...call('partial', 'Read', '{"partial":'), status: 'incomplete' }
    expect(feed(r, done(1, partial))).toEqual([])
    expect(r.items[1]).toEqual(partial)
    feed(r, delta('output_text', 3, 'Partial answer'))
    expect(feed(r, incomplete(reason))).toEqual([])
    expect(r.stopReason).toBe(stop)
    expect(r.answer).toBe('Partial answer')
    expect(r.toolUses).toEqual([])
    expect(retainedKey(r)).toBeNull()
    expect(r.done).toBe(true)
    expect(() => feed(r, complete())).toThrow(/terminal/i)
  }
  expect(() => feed(createReducer(), incomplete('interrupted'))).toThrow(/interrupted/i)
  expect(() => feed(createReducer(), incomplete('unexpected'))).toThrow(/unexpected/)
  const r = createReducer()
  feed(r, add(0, call('partial')))
  expect(() => feed(r, complete())).toThrow(/incomplete.*call/i)
})

test('reports only the single-line upstream code and message, rejects malformed JSON and ignores unknown events', () => {
  const nested = { code: 'overloaded', message: 'Try again\r\nsoon', details: { irrelevant: true } }
  const r = createReducer()
  expect(feed(r, { type: 'response.brand_new_thing' })).toEqual([])
  expect(feed(r, { no_type: true })).toEqual([])
  expect(() => reduce('{not JSON', r)).toThrow(/JSON/)
  expect(() => feed(r, { type: 'response.failed', response: { error: nested } })).toThrow(/^overloaded: Try again soon$/)
  expect(() => feed(createReducer(), { type: 'error', code: 'bad_request', message: 'Invalid', param: 'irrelevant' }))
    .toThrow(/^bad_request: Invalid$/)
  expect(() => feed(createReducer(), { type: 'error', error: { type: 'invalid_prompt', message: 'Denied' } }))
    .toThrow(/^invalid_prompt: Denied$/)
})

test('shows a refusal as text, streamed or only in the finished message', () => {
  const item = { type: 'message', content: [{ type: 'refusal', refusal: 'I cannot do that.' }] }
  for (const events of [
    [{ type: 'response.refusal.delta', output_index: 0, delta: 'I cannot do that.' }, { type: 'response.output_item.done', output_index: 0, item }],
    [{ type: 'response.output_item.done', output_index: 0, item }],
  ]) {
    const r = createReducer()
    const chunks = [...events, { type: 'response.completed', response: {} }].flatMap(e => reduce(JSON.stringify(e), r))
    expect(chunks).toEqual([{ kind: 'text', index: 0, text: 'I cannot do that.' }])
    expect(r.answer).toBe('I cannot do that.')
    expect(r.stopReason).toBe('end_turn')
  }
})

test('accumulates 30 MB of text from 100,000 events without duplicating deltas', () => {
  const r = createReducer()
  const fragment = 'ab'.repeat(150)
  const line = JSON.stringify(delta('output_text', 0, fragment))
  for (let i = 0; i < 100_000; i++) reduce(line, r)
  feed(r, complete())
  expect(r.answer.length).toBe(30_000_000)
  expect(r.answer.slice(-300)).toBe(fragment)
})

test('authoritative finished tool arguments beat deltas; missing arguments are retained from deltas', () => {
  const r = createReducer()
  feed(r, add(0, call('a')))
  feed(r, delta('function_call_arguments', 0, '{"file_path":"draft"}'))
  expect(feed(r, done(0, call('a', 'Read', '{"file_path":"final"}'))).at(-1)).toMatchObject({ json: '{"file_path":"final"}' })
  feed(r, add(1, call('b')))
  feed(r, delta('function_call_arguments', 1, '{"file_path":"kept"}'))
  feed(r, done(1, { type: 'function_call', call_id: 'b', name: 'Read' }))
  expect(r.items[1]).toMatchObject({ arguments: '{"file_path":"kept"}' })
  expect(r.toolUses.map(t => t.input)).toEqual([{ file_path: 'final' }, { file_path: 'kept' }])
})
