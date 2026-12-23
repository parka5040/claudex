import type { CommandRunResult, EngineInterface, On, ProcessSpawnChunk, ProcessSpawnResult, HookStream, Timer } from 'claude-code'
import { firstLine, loginArgv, logoutArgv, policyDescriptions, policyKeys, setRequest } from './cli.ts'
import { WORKERS_PANE } from './panes.tsx'
import { isCurrent, live, onSessionReady, refreshStatus, syncSessionCurrent } from './session.ts'
import type { ClaudexStatus } from '../types/index.d.ts'

const usage = 'Usage: /claudex [status|config [KEY VALUE]|login|logout|workers]'
const header = 'Key                       Effective                Source  Meaning'
const loginText = (text: string): CommandRunResult => ({ text, isTextDisplayOnly: true })
const policyLine = (s: ClaudexStatus, key: string): string =>
  `${key.padEnd(25)} ${(s.policy[key] ?? '?').padEnd(24)} ${s.policy_sources[key] ?? '?'}  ${policyDescriptions[key]}`

type Login = { reply: Promise<CommandRunResult>; cancelled: boolean; cancel: () => void }
let pending: Login | undefined
function login($: EngineInterface): Promise<CommandRunResult> {
  if (pending) return pending.cancelled ? Promise.resolve(loginText('claudex: previous sign-in is ending; retry shortly')) : pending.reply
  let resolve!: (answer: CommandRunResult) => void
  const reply = new Promise<CommandRunResult>(done => { resolve = done })
  let child: HookStream<ProcessSpawnChunk, ProcessSpawnResult> | undefined
  let timer: Timer | undefined, hadUrl = false
  const attempt: Login = { reply, cancelled: false, cancel() {
    if (attempt.cancelled) return
    attempt.cancelled = true
    timer?.cancel()
    resolve(loginText('claudex: sign-in cancelled'))
    if (child) void child.return({ code: null, signal: 'SIGTERM' }).catch(() => {})
  } }
  pending = attempt
  const session = live.session
  const toast = (text: string) => { if (!attempt.cancelled && live.session === session) $.ui.toast(text) }
  void (async () => {
    try {
      timer = $.clock.after(600_000, () => {
        toast('claudex: sign-in timed out')
        resolve(loginText('claudex: sign-in timed out'))
        attempt.cancel()
      })
      child = $.process.spawn({ argv: loginArgv($.plugin.root) })
      const exitResult = child.result
      void exitResult.catch(() => {})
      let first = '', lineRead = false
      for await (const chunk of child) {
        if (attempt.cancelled) break
        if (chunk.stream !== 'stdout' || lineRead) continue // Keep draining both pipes after the URL.
        first += chunk.text
        const end = first.indexOf('\n')
        if (end === -1 && first.length <= 8192) continue
        lineRead = true
        const url = end >= 0 && end <= 8192 ? firstLine(first).match(/^URL (https:\/\/\S+)$/)?.[1] : undefined
        first = ''
        if (url) {
          hadUrl = true
          resolve(loginText(`Open this URL to sign in with ChatGPT:\n${url}`))
        }
      }
      if (attempt.cancelled) return
      const exit = await exitResult
      if (attempt.cancelled) return
      const text = hadUrl && exit.code === 0 ? 'claudex: signed in' : exit.code === 6 ? 'claudex: sign-in declined' : 'claudex: sign-in failed'
      resolve(loginText(text))
      toast(text)
      if (session === live.session) void refreshStatus($).catch(() => {})
    } catch {
      resolve(loginText('claudex: sign-in failed'))
      toast('claudex: sign-in failed')
    } finally {
      timer?.cancel()
      if (pending === attempt) pending = undefined
    }
  })()
  return reply
}
async function logout($: EngineInterface): Promise<CommandRunResult> {
  pending?.cancel()
  const result = await $.process.run(logoutArgv($.plugin.root), { timeoutMs: 60_000 })
  await refreshStatus($).catch(() => {})
  return loginText(result.exitCode === 0 ? firstLine(result.stdout) : firstLine(result.stderr) || 'claudex: sign-out failed')
}
async function showStatus($: EngineInterface): Promise<CommandRunResult> {
  const status = await refreshStatus($)
  const models = status.models
  return { text: [header, ...policyKeys.map(key => policyLine(status, key)),
    `ChatGPT sign-in: ${status.login.state}${status.login.days_left === null ? '' : ` (${status.login.days_left} days left)`}`,
    'Usage: https://chatgpt.com/settings/usage',
    ...(models ? [`Models: ${Object.entries(models.models).map(([tier, model]) => `${tier}=${model.slug}`).join(' ')} (${models.source})`] : []),
    ...status.deprecations].join('\n') }
}
async function showConfig($: EngineInterface, args: string[]): Promise<CommandRunResult> {
  if (!args.length) {
    const status = await refreshStatus($)
    return { text: [header, ...policyKeys.map(key => policyLine(status, key))].join('\n') }
  }
  if (args.length !== 2 || !policyKeys.includes(args[0] ?? '')) return { text: usage }
  const [key, value] = args as [string, string]
  const before = await refreshStatus($)
  const request = setRequest($.plugin.root, key, value)
  const result = await $.process.run(request.argv, request.init)
  if (result.exitCode !== 0) return { text: firstLine(result.stderr) || `claudex: set exited ${result.exitCode}` }
  const after = await refreshStatus($)
  if (after.policy[key] !== before.policy[key]) return { text: policyLine(after, key),
    context: [`claudex policy changed: ${key}=${after.policy[key]}. This overrides the session-start policy line for the rest of this session.`] }
  if (after.policy_sources[key] === 'env') return { text:
    `${key}=${value} stored in the config file, but this session's environment sets ${key}=${after.policy[key]} which wins; it takes effect in a new session without that variable.` }
  return { text: policyLine(after, key) }
}

// Task 4b can add findings to the same command without a second command.run hook.
let findings: ((args: string[], open: () => Promise<unknown>) => Promise<CommandRunResult>) | undefined
export function onFindingsCommand(fn: NonNullable<typeof findings>): void { findings = fn }
export function registerCommands(on: On): void {
  onSessionReady(() => { pending?.cancel() })
  on('command.run', { command: 'claudex' }, async ($, e) => {
    const [name = 'status', ...args] = e.args.trim().split(/\s+/).filter(Boolean)
    try {
      const gen = await syncSessionCurrent()
      if (!isCurrent(gen)) return { text: 'claudex: session changed; retry the command' }
      if (name === 'config') return await showConfig($, args)
      if (name === 'findings' && findings) return await findings(args, () => $.ui.open({ id: 'claudex-findings', title: 'claudex adversary review' }))
      if (args.length) return { text: usage }
      if (name === 'status') return await showStatus($)
      if (name === 'login') return await login($)
      if (name === 'logout') return await logout($)
      if (name === 'workers') {
        await $.ui.open({ id: WORKERS_PANE, title: 'claudex workers' })
        return { text: 'Workers pane opened.' }
      }
      return { text: usage }
    } catch (error) { return { text: `claudex: ${error instanceof Error ? error.message : 'command failed'}` } }
  })
}
