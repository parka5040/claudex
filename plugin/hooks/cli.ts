import type { ProcessRunResult } from 'claude-code'
import type { Catalog, CatalogModel, ClaudexStatus, Family, Mode, Tier } from '../types/index.d.ts'

export const families: Family[] = ['luna', 'terra', 'sol', 'astra']
export const efforts: Record<Family, string> = { luna: 'low', terra: 'medium', sol: 'high', astra: 'xhigh' }
const fallback: Record<Family, CatalogModel> = {
  luna: { slug: 'gpt-6-luna', persistent: false, context: 272000 },
  terra: { slug: 'gpt-6.1-terra', persistent: false, context: 272000 },
  sol: { slug: 'gpt-6.2-sol', persistent: false, context: 272000 },
  astra: { slug: 'gpt-6.3-astra', persistent: true, context: 272000 },
}
export const policyDescriptions: Record<string, string> = {
  CLAUDEX: 'master switch',
  CLAUDEX_DELEGATION: 'on-request, suggest, auto, off',
  CLAUDEX_ADVERSARY: 'on-request, plans, plans+diffs, off',
  CLAUDEX_TIERS: 'enabled worker tiers',
  CLAUDEX_DEFAULT_WORKER: 'default worker tier',
  CLAUDEX_ADVERSARY_MODEL: 'adversary model and effort',
  CLAUDEX_MAX_PARALLEL: '1-16; maximum concurrent agents',
  CLAUDEX_WORKER_MODE: 'edit or read',
}
export const policyKeys = Object.keys(policyDescriptions)
export const logoutArgv = (root: string) => argv(root, 'logout')
export const loginArgv = (root: string) => argv(root, 'login')
export const requestArgv = (root: string, tier: Family) => argv(root, 'request', '--tier', tier)
const argv = (root: string, ...args: string[]) => [`${root}/bin/claudex`, ...args]
const command = (root: string, timeoutMs: number, ...args: string[]) => ({ argv: argv(root, ...args), init: { timeoutMs } })
export const statusRequest = (root: string) => command(root, 10_000, 'status', '--json')
export const modelsRequest = (root: string) => command(root, 10_000, 'models')
export const setRequest = (root: string, key: string, value: string) => command(root, 10_000, 'set', key, value)
export const cwdRequest = (root: string, mode: Mode, cwd: string) => command(root, 5000, 'check-cwd', '--mode', mode, '--cwd', cwd)
export const instructionsRequest = (root: string, cwd: string) => command(root, 5000, 'instructions', '--cwd', cwd)
export const resolveRequest = (root: string, cwd: string, path: string) => command(root, 5000, 'resolve', '--cwd', cwd, path)

export function firstLine(s: string): string { return (s.split('\n', 1)[0] ?? '').trim() }
export function checkedOutput(result: ProcessRunResult, name: string): string {
  if (result.exitCode !== 0) throw new Error(firstLine(result.stderr) || `${name} exited ${result.exitCode}`)
  if (result.isStdoutTruncated) throw new Error(`${name} output was truncated`)
  return result.stdout
}
function json(result: ProcessRunResult, name: string): unknown {
  const output = checkedOutput(result, name)
  try { return JSON.parse(output) } catch { throw new Error(`${name} returned invalid JSON`) }
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const slug = /^gpt-\d+(?:\.\d+)?-(?:luna|terra|sol|astra)$/
function catalog(value: unknown): Catalog | null {
  const raw = object(value)
  if (!raw.models || typeof raw.models !== 'object') return null
  const models: Catalog['models'] = {}
  for (const tier of families) {
    const entry = object(object(raw.models)[tier])
    if (typeof entry.slug === 'string' && slug.test(entry.slug) && entry.slug !== 'gpt-5.6-terra' &&
        typeof entry.persistent === 'boolean' && typeof entry.context === 'number' && Number.isSafeInteger(entry.context) && entry.context > 0) {
      models[tier] = { slug: entry.slug, persistent: entry.persistent, context: entry.context }
    }
  }
  const source = raw.source === 'backend' || raw.source === 'cache' ? raw.source : 'fallback'
  return { models, source, age_s: typeof raw.age_s === 'number' && Number.isFinite(raw.age_s) ? raw.age_s : 0 }
}
export function parseModels(result: ProcessRunResult): Catalog | null { return catalog(json(result, 'models')) }
export function parseStatus(result: ProcessRunResult): ClaudexStatus {
  const raw = object(json(result, 'status')), policy = object(raw.policy), sources = object(raw.policy_sources), login = object(raw.login)
  if (policy.CLAUDEX !== 'on' && policy.CLAUDEX !== 'off') throw new Error('status did not return claudex policy')
  return {
    policy: Object.fromEntries(policyKeys.filter(key => typeof policy[key] === 'string').map(key => [key, policy[key] as string])),
    policy_sources: Object.fromEntries(policyKeys.flatMap(key => {
      const source = sources[key]
      return source === 'default' || source === 'file' || source === 'env' ? [[key, source]] : []
    })),
    login: { state: login.state === 'ok' || login.state === 'expired' ? login.state : 'none',
      days_left: typeof login.days_left === 'number' && Number.isSafeInteger(login.days_left) && login.days_left >= 0 ? login.days_left : null },
    models: catalog(raw.models),
    deprecations: Array.isArray(raw.deprecations) ? raw.deprecations.filter((line): line is string => typeof line === 'string') : [],
  }
}
export function parseCwd(result: ProcessRunResult): string {
  const path = checkedOutput(result, 'check-cwd').replace(/\n$/, '')
  if (!path.startsWith('/') || path === '/' || path.includes('\0')) throw new Error('check-cwd did not return an absolute agent directory')
  return path
}
export function adversaryModel(policy: ClaudexStatus['policy'] | undefined): { family: Family; effort: string } {
  const [name, effort] = (policy?.CLAUDEX_ADVERSARY_MODEL ?? 'gpt-astra@xhigh').split('@')
  const family = families.find(tier => name?.endsWith(`-${tier}`)) ?? 'astra'
  return { family, effort: effort || efforts[family] }
}
export function resolveModel(tier: Tier, catalog: Catalog | null, policy: ClaudexStatus['policy']): { model: CatalogModel; effort: string } {
  const choice = tier === 'adversary' ? adversaryModel(policy) : { family: tier, effort: efforts[tier] }
  // A versioned adversary name means its family's current model, so a retired version keeps working.
  const model = catalog ? catalog.models[choice.family] ?? catalog.models.sol ?? fallback.sol : fallback[choice.family]
  return { model, effort: choice.effort }
}
export function shellQuote(s: string): string { return `'${s.replaceAll("'", "'\\''")}'` }
export function sandboxCommand(root: string, cwd: string, script: string): string {
  return `/usr/bin/env -i HOME="$HOME" XDG_CONFIG_HOME="\${XDG_CONFIG_HOME-}" PATH=/usr/bin:/bin /bin/bash ${shellQuote(root + '/bin/claudex')} sandbox --cwd ${shellQuote(cwd)} --path "$PATH" -c ${shellQuote(script)}`
}
