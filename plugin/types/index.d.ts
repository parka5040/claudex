export type Family = 'luna' | 'terra' | 'sol' | 'astra'
export type Tier = Family | 'adversary'
export type Mode = 'read' | 'edit'
export type CatalogModel = { slug: string; persistent: boolean; context: number }
export type Catalog = { models: Partial<Record<Family, CatalogModel>>; source: 'backend' | 'cache' | 'fallback'; age_s: number }
export type ClaudexStatus = {
  policy: Record<string, string>
  policy_sources: Record<string, 'default' | 'file' | 'env'>
  login: { state: 'ok' | 'none' | 'expired'; days_left: number | null }
  models: Catalog | null
  deprecations: string[]
}
export type ClaudexAgent = {
  tier: Tier; cwd: string; mode: Mode; model: CatalogModel; label: string; effort: string
  workflow: boolean; started: number; lastActive: number; state: 'running' | 'waiting' | 'idle' | 'done'
  prompt: string | null; final: string | null; cwdError?: string; cwdPinned?: boolean; expectedCwd?: string; family?: Family
}
export type Registry = { session: string; labels: string[]; entries: Record<string, ClaudexAgent> }

export type ClaudexFinding = {
  id: string; severity: 'critical' | 'high' | 'medium' | 'low'
  title: string; mechanism: string; evidence: string; fix: string; unverified: boolean
}
export type ClaudexVerdict = { stance: 'accepted' | 'rebutted' | 'unresolved'; note: string }
export type ClaudexDecision = 'claude' | 'gpt'
export type ClaudexRound = {
  round: number; agentId: string; settled: boolean; findings: ClaudexFinding[] | null; findings_error: string | null
  verdicts: Record<string, ClaudexVerdict>; decisions: Record<string, ClaudexDecision>; sent: string[]
}
export type ClaudexReview = {
  id: string; cwd: string; model: string; createdAt: number; active_round: number; running: boolean; rounds: ClaudexRound[]
}

declare module 'claude-code' {
  interface PluginState {
    claudex: {
      generation: number; on: boolean; status: ClaudexStatus | null; registry: Registry
      reviews: Record<string, ClaudexReview>; selected: string | null
    }
  }
}
