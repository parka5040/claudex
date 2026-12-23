import type { ClaudexDecision, ClaudexFinding, ClaudexReview, ClaudexRound, ClaudexVerdict } from '../types/index.d.ts'

export const REVIEW_ID = /^R[0-9a-f]{6}$/
export const WEEK_MS = 7 * 24 * 60 * 60_000
const FINDINGS_LIMIT = 256 * 1024
const STORE_LIMIT = 768 * 1024
export const BRIEF_LOST = 'review brief was lost in a reload'
const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {}
const within = (value: unknown, max: number): value is string =>
  typeof value === 'string' && (value.length <= max || (value.length <= 2 * max && [...value].length <= max))
const nonempty = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !!value.trim()
const positiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const severityOk = (s: unknown): s is ClaudexFinding['severity'] => s === 'critical' || s === 'high' || s === 'medium' || s === 'low'
const stanceOk = (s: unknown): s is ClaudexVerdict['stance'] => s === 'accepted' || s === 'rebutted' || s === 'unresolved'
export type ReviewArtifact = { artifact: string; context?: string }
export type ReviewInput = ReviewArtifact & { cwd?: string }
export type Vote = ClaudexVerdict & { id: string }
type Found = Pick<ClaudexRound, 'findings' | 'findings_error'>

export function reviewInput(input: Record<string, unknown>): string | undefined {
  if (!within(input.artifact, 200000) || !input.artifact.trim()) return 'artifact must be non-empty and at most 200000 characters'
  if (input.context !== undefined && !within(input.context, 20000)) return 'context must be at most 20000 characters'
  if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.startsWith('/') || input.cwd.includes('\0'))) return 'cwd must be an absolute path'
  if (Object.keys(input).some(key => key !== 'artifact' && key !== 'context' && key !== 'cwd')) return 'review accepts only artifact, context and cwd'
}
export function verdictInput(input: Record<string, unknown>): string | undefined {
  if (typeof input.review !== 'string' || !REVIEW_ID.test(input.review)) return 'invalid review id'
  if (!positiveInteger(input.round)) return 'round must be a positive integer'
  if (!Array.isArray(input.verdicts) || input.verdicts.length > 50) return 'verdicts must be an array of at most 50 items'
  for (const entry of input.verdicts) {
    const { id, stance, note } = object(entry)
    if (typeof id !== 'string' || !stanceOk(stance) || !nonempty(note, 2000)) return 'invalid verdict (id, stance, and note are required)'
  }
}

function findingArray(value: unknown): Found {
  const invalid = { findings: null, findings_error: 'invalid findings JSON, schema, bounds or duplicate ids' }
  if (!Array.isArray(value) || value.length > 50) return invalid
  const findings: ClaudexFinding[] = [], ids = new Set<string>()
  for (const entry of value) {
    const { id, severity, title, mechanism, evidence, fix, unverified } = object(entry)
    if (typeof id !== 'string' || !/^F[0-9]{1,15}$/.test(id) || ids.has(id) || !severityOk(severity) ||
        !within(title, 200) || !within(mechanism, 2000) || !within(evidence, 2000) || !within(fix, 2000) || typeof unverified !== 'boolean') return invalid
    ids.add(id)
    findings.push({ id, severity, title, mechanism, evidence, fix, unverified })
  }
  // Match the compact findings file, including its trailing newline.
  return bytes(findings) + 1 <= FINDINGS_LIMIT ? { findings, findings_error: null } : { findings: null, findings_error: 'findings exceed 256 KiB' }
}
export function parseFindings(text: string): Found {
  let start = -1, end = -1
  for (const match of text.matchAll(/(?:^|\n)```(claudex-findings)?[^\S\r\n]*\r?(?=\n|$)/g)) {
    if (match[1]) { start = match.index + match[0].length; end = -1 }
    else if (start >= 0 && end < 0) end = match.index
  }
  if (start < 0) return { findings: null, findings_error: 'no claudex-findings block' }
  if (end < 0) return { findings: null, findings_error: 'unterminated claudex-findings block' }
  try { return findingArray(JSON.parse(text.slice(start, end))) }
  catch { return findingArray(null) }
}

export const newReview = (id: string, cwd: string, model: string, createdAt: number): ClaudexReview =>
  ({ id, cwd, model, createdAt, active_round: 0, running: false, rounds: [] })
export const activeRound = (review: ClaudexReview): ClaudexRound | undefined => review.rounds.at(-1)
export function addRound(review: ClaudexReview, agentId: string): ClaudexReview {
  const round: ClaudexRound = { round: review.active_round + 1, agentId, settled: false, findings: null,
    findings_error: null, verdicts: {}, decisions: {}, sent: [] }
  return { ...review, active_round: round.round, running: true, rounds: [...review.rounds, round] }
}
const updateRound = (review: ClaudexReview, round: ClaudexRound): ClaudexReview =>
  ({ ...review, rounds: review.rounds.map(item => item.round === round.round ? round : item) })
export function settleRound(review: ClaudexReview, agentId: string, status: 'completed' | 'stopped' | 'failed', text: string, failure?: string): ClaudexReview {
  const round = review.rounds.find(item => item.agentId === agentId)
  if (!round || round.settled) return review
  const found = failure ? { findings: null, findings_error: failure } : status === 'completed' ? parseFindings(text) : { findings: null,
    findings_error: `agent ${status} before ${text.trim() ? 'completing the review' : 'producing a report'}` }
  return updateRound({ ...review, running: round.round !== review.active_round && review.running }, { ...round, ...found, settled: true })
}
export function recordVerdicts(review: ClaudexReview | undefined, id: string, n: number, votes: Vote[]): { error: string } | {
  review: ClaudexReview; unanswered: string[]; unresolved: number
} {
  if (!review) return { error: `unknown review ${id}` }
  if (n !== review.active_round) return { error: `stale round ${n}; active is ${review.active_round}` }
  const round = activeRound(review)
  if (!round?.findings) return { error: `review ${id} has no structured findings` }
  for (const vote of votes) if (!round.findings.some(f => f.id === vote.id)) return { error: `unknown finding ${vote.id}` }
  const verdicts = { ...round.verdicts, ...Object.fromEntries(votes.map(({ id, stance, note }) => [id, { stance, note }])) }
  const decisions = { ...round.decisions }
  for (const id of Object.keys(decisions)) {
    if (round.verdicts[id]?.stance !== verdicts[id]?.stance || round.verdicts[id]?.note !== verdicts[id]?.note) delete decisions[id]
  }
  return { review: updateRound(review, { ...round, verdicts, decisions }), unanswered: round.findings.filter(f => !verdicts[f.id]).map(f => f.id),
    unresolved: Object.values(verdicts).filter(vote => vote.stance === 'unresolved').length }
}
export function toggleDecision(review: ClaudexReview, finding: string, side: ClaudexDecision): ClaudexReview {
  const round = activeRound(review)
  if (!round || round.verdicts[finding]?.stance !== 'unresolved' || round.sent.includes(finding)) return review
  const decisions = { ...round.decisions }
  if (decisions[finding] === side) delete decisions[finding]
  else decisions[finding] = side
  return updateRound(review, { ...round, decisions })
}
export const pendingDecisions = (round: ClaudexRound): string[] => (round.findings ?? []).map(f => f.id).filter(id =>
  round.verdicts[id]?.stance === 'unresolved' && round.decisions[id] && !round.sent.includes(id))
export function markSent(review: ClaudexReview, n: number, ids: string[]): ClaudexReview {
  const round = review.rounds.find(item => item.round === n)
  if (!round) return review
  const decisions = { ...round.decisions }
  for (const id of ids) delete decisions[id]
  return updateRound(review, { ...round, decisions, sent: [...new Set([...round.sent, ...ids])] })
}
export const disputes = (round: ClaudexRound): string[] => (round.findings ?? []).flatMap(f => {
  const vote = round.verdicts[f.id]
  return vote?.stance === 'rebutted' || vote?.stance === 'unresolved' ? [`${f.id} (${vote.stance}): ${vote.note}`] : []
})
export function buildBrief(input?: ReviewArtifact, review?: ClaudexReview): string {
  const artifact = input ? `Context:\n${input.context || '(none)'}\n\nArtifact:\n${input.artifact}` : 'The original artifact is no longer available. Work from the stored findings and disputes below.'
  const prior = review && activeRound(review)
  return prior ? `${artifact}\n\nPrior findings (round ${prior.round}):\n${JSON.stringify(prior.findings ?? [], null, 2)}\n\nDisputed verdicts:\n${disputes(prior).join('\n')}` : artifact
}
export const reviewHeader = (review: ClaudexReview, round: ClaudexRound): string =>
  `claudex review ${review.id} round ${round.round} (agent ${round.agentId})`
export function summarizeRound(review: ClaudexReview, round: ClaudexRound, raw: string): string {
  const header = reviewHeader(review, round)
  if (round.findings === null) return `${header}\n\n${raw.trim() ? raw + '\n\n' : ''}${round.findings_error ?? ''}\n` +
    'no structured findings were returned; answer it in prose and do not call verdict.'
  const lines = round.findings.map(f =>
    `${f.id} [${f.severity}] ${f.title}${f.unverified ? ' UNVERIFIED' : ''} — ${f.evidence} — ${f.fix}`)
  return `${header}\n${lines.length ? lines.join('\n') : 'No findings.'}\n\n` +
    `Answer every finding with mcp__claudex__verdict (review: ${review.id}, round: ${round.round}, id, stance: accepted + what changed / rebutted + evidence / unresolved); ` +
    'unresolved findings are the user\'s to arbitrate in the findings pane — do not settle them yourself.'
}

export const STORE_PREFIX = 'claudex:v2:'
type StoredRound = Pick<ClaudexRound, 'round' | 'agentId' | 'findings' | 'verdicts'>
type StoredReview = Pick<ClaudexReview, 'id' | 'cwd' | 'model' | 'createdAt'> & { rounds: StoredRound[] }
type Snapshot = { v: 2; updatedAt: number; reviews: StoredReview[] }
export function expiredSnapshot(value: unknown, now: number): boolean {
  const { updatedAt } = object(value)
  return typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt < now - WEEK_MS
}
export const newestReviews = (reviews: readonly ClaudexReview[]): ClaudexReview[] =>
  [...reviews].sort((a, b) => a.createdAt - b.createdAt).slice(-5)
export function buildSnapshot(reviews: readonly ClaudexReview[], now: number): { value: Snapshot; oversized?: { id: string; round: number } } {
  const value: Snapshot = { v: 2, updatedAt: now, reviews: [] }
  let oversized: { id: string; round: number } | undefined
  const newest = newestReviews(reviews.filter(r => r.rounds.some(round => round.settled))).reverse()
  for (const review of newest) {
    const { id, cwd, model, createdAt } = review
    const saved: StoredReview = { id, cwd, model, createdAt, rounds: [] }
    value.reviews.unshift(saved)
    for (const { round, agentId, findings, verdicts, settled } of [...review.rounds].reverse()) {
      if (!settled) continue
      saved.rounds.unshift({ round, agentId, findings, verdicts })
      if (bytes(value) > STORE_LIMIT) {
        if (!oversized && saved.rounds.length === 1 && bytes({ ...value, reviews: [saved] }) > STORE_LIMIT) oversized = { id, round }
        saved.rounds.shift()
        break
      }
    }
    if (!saved.rounds.length) value.reviews.shift()
  }
  return { value, oversized }
}
export const snapshotReviews = (reviews: readonly ClaudexReview[], now: number): Snapshot => buildSnapshot(reviews, now).value
export function restoreReviews(value: unknown, now: number): ClaudexReview[] {
  const raw = object(value)
  if (raw.v !== 2 || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || expiredSnapshot(value, now) ||
      !Array.isArray(raw.reviews) || bytes(value) > STORE_LIMIT) return []
  const reviews: ClaudexReview[] = [], ids = new Set<string>(), agents = new Set<string>()
  for (const entry of raw.reviews.slice(-5)) {
    const { id, cwd, model, createdAt, rounds } = object(entry)
    if (typeof id !== 'string' || !REVIEW_ID.test(id) || ids.has(id) || typeof cwd !== 'string' || !cwd.startsWith('/') ||
        typeof model !== 'string' || typeof createdAt !== 'number' || !Number.isFinite(createdAt) || !Array.isArray(rounds)) continue
    const restored: ClaudexRound[] = []
    let last = 0
    for (const stored of rounds) {
      const { round, agentId, findings, verdicts } = object(stored)
      if (!positiveInteger(round) || round <= last || typeof agentId !== 'string' || !agentId || agents.has(agentId)) continue
      const found = findings === null ? null : findingArray(findings).findings
      if (findings !== null && found === null) continue
      const votes = object(verdicts)
      const stances = Object.fromEntries((found ?? []).flatMap(({ id }) => {
        const { stance, note } = object(votes[id])
        return stanceOk(stance) && nonempty(note, 2000) ? [[id, { stance, note }]] : []
      }))
      restored.push({ round, agentId, findings: found, findings_error: null, settled: true, verdicts: stances, decisions: {}, sent: [] })
      agents.add(agentId); last = round
    }
    if (restored.length) {
      ids.add(id)
      reviews.push({ ...newReview(id, cwd, model, createdAt), active_round: last, rounds: restored })
    }
  }
  return reviews
}
