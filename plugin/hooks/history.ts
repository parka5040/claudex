import type { ToolCallResult } from 'claude-code'
import type { Block, Message } from './openai.ts'

export type History = { messages: Message[]; pending: Map<string, Block | null> }
export function startHistory(cwd: string, instructions: string, prompt: string): History {
  return { messages: [{ role: 'user', content: [`Working directory: ${cwd}`, instructions, prompt].filter(Boolean).join('\n\n') }], pending: new Map() }
}
export function historyMessages(history: History): Message[] {
  if (history.pending.size) {
    const results = [...history.pending].map(([id, result]) => result ?? resultBlock(id, 'aborted', true))
    history.messages.push({ role: 'user', content: results })
    history.pending.clear()
  }
  return history.messages
}
export function recordAssistant(history: History, blocks: Block[], ids: string[]): void {
  if (blocks.length) history.messages.push({ role: 'assistant', content: blocks })
  for (const id of ids) history.pending.set(id, null)
}
const resultBlock = (id: string, text: string, error: boolean): Block =>
  ({ type: 'tool_result', tool_use_id: id, content: text, is_error: error })
export function recordToolResult(history: History, id: string, result: ToolCallResult): void {
  if (history.pending.get(id) !== null) return
  let text = result.deny ?? result.text
  if (text === undefined && result.content) {
    text = result.content.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  }
  if (text === undefined) {
    if (typeof result.result === 'string') text = result.result
    else text = JSON.stringify(result.result) ?? ''
  }
  history.pending.set(id, resultBlock(id, text, result.deny !== undefined || result.isError === true))
}
