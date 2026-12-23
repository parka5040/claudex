import { expect, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'
import { assertNewCall, recordConfinedCall, recordGptCall, registerApproval, settleGptCall } from '../hooks/approve.ts'

test('approval needs exact call id, agent id and tool; ask only is upgraded', async () => {
  type Verdict = { decision: 'ask' | 'allow' | 'deny'; reason?: string }
  type Event = { tool: string; tool_use_id?: string; agentId?: string; input: unknown }
  type Handler = ($: EngineInterface, e: Event, next: (e: Event) => Promise<Verdict>) => Promise<Verdict>
  let hook!: Handler
  registerApproval(((_name: string, handler: Handler) => { hook = handler }) as unknown as On)
  let core: Verdict = { decision: 'ask' }
  const $ = new Proxy({}, { get() { throw new Error('unexpected capability') } }) as EngineInterface
  recordGptCall('call-1', 'a', 'Read')
  const check = (agentId: string | undefined, tool = 'Read', id = 'call-1') =>
    hook($, { tool, input: {}, tool_use_id: id, agentId }, async () => core)
  expect((await check(undefined)).decision).toBe('ask')
  expect((await check('b')).decision).toBe('ask')
  expect((await check('a', 'Write')).decision).toBe('ask')
  expect((await check('a', 'Read', 'wrong')).decision).toBe('ask')
  expect((await check('a')).decision).toBe('ask')
  recordConfinedCall('call-1', 'a', 'Read', {})
  expect((await check('a')).decision).toBe('allow')
  core = { decision: 'allow' }
  expect(await check('a')).toBe(core)
  core = { decision: 'deny', reason: 'disabled by rule' }
  expect(await check('a')).toBe(core)
  core = { decision: 'ask' }
  expect((await check('a')).decision).toBe('ask')
  recordGptCall('handback', 'a', 'SubagentHandback')
  expect((await check('a', 'SubagentHandback', 'handback')).decision).toBe('ask')
})

test('duplicate recorded call id fails and only the matching call settles', () => {
  recordGptCall('duplicate', 'a', 'Read')
  expect(() => assertNewCall('duplicate')).toThrow('duplicate')
  settleGptCall('duplicate', 'b', 'Read')
  expect(() => assertNewCall('duplicate')).toThrow('duplicate')
  settleGptCall('duplicate', 'a', 'Read')
  assertNewCall('duplicate')
})
