import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'
import type { ClaudexDecision, ClaudexReview } from '../types/index.d.ts'
import { agentFor, onAgentBound, tierEnabled } from './agents.ts'
import { parseStatus, statusRequest } from './cli.ts'
import { onFindingsCommand } from './commands.ts'
import { activeRound, addRound, BRIEF_LOST, buildBrief, buildSnapshot, disputes, expiredSnapshot, markSent, newReview, newestReviews,
  pendingDecisions, recordVerdicts, restoreReviews, reviewHeader, reviewInput, settleRound, STORE_PREFIX, summarizeRound, toggleDecision, verdictInput } from './reviews.ts'
import type { ReviewArtifact, ReviewInput, Vote } from './reviews.ts'
import { contextCurrent, currentToken, isCurrent, live, onPolicyChange, onSessionReady, syncSessionCurrent } from './session.ts'
import type { CurrentContext } from './session.ts'

const FINDINGS_PANE = 'claudex-findings'
const ADVERSARY = 'claudex:gpt-adversary'
const REVIEW_TOOL = 'mcp__claudex__review'
const reviewsKey = { plugin: 'claudex', key: 'reviews' } as const
const selectedKey = { plugin: 'claudex', key: 'selected' } as const
const reviewsState = atom(reviewsKey, {})
const selectedState = atom(selectedKey, null)
const changed = 'claudex: session or activation changed during review launch'
const sessionChanged = 'claudex: session changed during review launch'
const explanation = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback

type Scope = {
  session: string; ctx: CurrentContext; reviews: Map<string, ClaudexReview>; selected: string | null
  artifacts: Map<string, ReviewArtifact>; links: Map<string, string>; raw: Map<string, string>
  alerted: Set<string>; sending: Set<string>; launching: Set<string>; announcements: Map<string, Promise<string | undefined>>
}
type Reservation = {
  scope: Scope; review: ClaudexReview; artifact?: ReviewArtifact; brief: string; agentId?: string
  announce?: (id: string) => Promise<string | undefined>; announcement?: Promise<string | undefined>
}
let scope: Scope | undefined, registeredFor: CurrentContext | undefined, storeWarned = false
const reservations = new Map<string, Reservation>()
let stateWrites = Promise.resolve(), storeWrites = Promise.resolve()
const here = (s: Scope): boolean => scope === s && live.session === s.session && contextCurrent() === s.ctx
const current = (s: Scope, token: number): boolean => here(s) && isCurrent(token)
const sameSession = async (s: Scope): Promise<boolean> => here(s) && s.session === await s.ctx.session() && here(s)
async function sync(s: Scope, token: number): Promise<boolean> {
  await syncSessionCurrent()
  return current(s, token)
}
async function syncScope(s: Scope): Promise<boolean> {
  await syncSessionCurrent()
  return here(s)
}
const visibleId = (s: Scope) => s.selected ?? [...s.reviews.keys()].at(-1)
function prunePrivate(s: Scope): void {
  const keep = new Set(newestReviews([...s.reviews.values()]).map(r => r.id))
  for (const review of s.reviews.values()) if (review.running) keep.add(review.id)
  for (const id of s.artifacts.keys()) {
    if (keep.has(id)) continue
    s.artifacts.delete(id)
    // The native registry also retains the brief for prompt repair on resume.
    for (const round of s.reviews.get(id)?.rounds ?? []) {
      const agent = agentFor(round.agentId)
      if (agent?.tier === 'adversary') agent.prompt = null
    }
  }
  for (const agent of s.raw.keys()) if (!keep.has(s.links.get(agent) ?? '')) s.raw.delete(agent)
}
function publish(s: Scope): Promise<void> {
  const reviews = Object.fromEntries(s.reviews), selected = s.selected
  stateWrites = stateWrites.then(async () => {
    if (!await sameSession(s)) return
    await s.ctx.writeReviews(reviews)
    if (await sameSession(s)) await s.ctx.writeSelected(selected)
  }).catch(() => {})
  return stateWrites
}
function storeWarning(s: Scope, reason = 'persistent review storage unavailable'): void {
  if (storeWarned || !here(s)) return
  storeWarned = true
  s.ctx.toast(`claudex: ${reason}; findings remain in this session`)
}
function persist(s: Scope): Promise<void> {
  const reviews = [...s.reviews.values()]
  storeWrites = storeWrites.then(async () => {
    if (!here(s)) return
    const now = await s.ctx.now()
    if (await sameSession(s)) {
      const { value, oversized } = buildSnapshot(reviews, now)
      await s.ctx.setStore(STORE_PREFIX + s.session, value)
      if (oversized) storeWarning(s, `review ${oversized.id} round ${oversized.round} exceeds 768 KiB and could not be saved`)
    }
  }).catch(() => storeWarning(s))
  return storeWrites
}
function restoreReview(s: Scope, review: ClaudexReview): void {
  s.reviews.set(review.id, review)
  for (const round of review.rounds) s.links.set(round.agentId, review.id)
}
function restore(s: Scope, fromState: boolean): Promise<void> {
  storeWrites = storeWrites.then(async () => {
    if (fromState) {
      const kept = await s.ctx.readReviews().catch(() => null)
      if (!await sameSession(s)) return
      if (kept?.reviews) {
        for (const review of Object.values(kept.reviews)) restoreReview(s, review)
        if (kept.selected && s.reviews.has(kept.selected)) s.selected = kept.selected
        for (const review of s.reviews.values()) for (const round of review.rounds) {
          if (Object.values(round.verdicts).some(v => v.stance === 'unresolved')) s.alerted.add(`${review.id}:${round.round}`)
        }
      }
    }
    const key = STORE_PREFIX + s.session
    const now = await s.ctx.now()
    if (!await sameSession(s)) return
    const saved = await s.ctx.getStore(key)
    if (!await sameSession(s)) return
    if (!s.reviews.size) for (const review of restoreReviews(saved, now)) restoreReview(s, review)
    const keys = await s.ctx.storeKeys()
    for (const name of keys) {
      if (!here(s)) return
      if (name.startsWith('claudex:v1:')) await s.ctx.deleteStore(name)
      else if (name.startsWith(STORE_PREFIX)) {
        const value = name === key ? saved : await s.ctx.getStore(name)
        if (expiredSnapshot(value, now) && await sameSession(s)) await s.ctx.deleteStore(name)
      }
    }
  }).catch(() => storeWarning(s))
  return storeWrites
}
function nextId(s: Scope): string {
  let id: string
  do { id = 'R' + Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, '0') }
  while (s.reviews.has(id) || [...reservations.values()].some(item => item.review.id === id))
  return id
}
function bind(s: Scope, reservation: Reservation, id: string, cwd: string, model: string): void {
  const latest = s.reviews.get(reservation.review.id) ?? reservation.review
  const review = addRound({ ...latest, cwd, model }, id)
  s.reviews.set(review.id, review)
  s.links.set(id, review.id)
  if (reservation.artifact) s.artifacts.set(review.id, reservation.artifact)
  prunePrivate(s)
  reservation.agentId = id
  // The report can reach us before the launcher returns; let the parent learn this id first.
  if (reservation.announce) {
    const announcement = reservation.announce(id)
    reservation.announcement = announcement
    s.announcements.set(id, announcement)
    void announcement.then(() => s.announcements.delete(id))
  }
  void publish(s)
}

async function announceRound($: EngineInterface, s: Scope, review: string, n: number, id: string): Promise<string | undefined> {
  try {
    if (!await sameSession(s)) return sessionChanged
    const appended = await $.session.append({ message: { type: 'user', content: [{ type: 'text',
      text: `Started claudex review ${review} round ${n} (agent ${id}). Its report will arrive as that agent's hand-back.` }] } })
    return appended.deny
  } catch (cause) { return explanation(cause, 'could not append the announcement') }
}

type Launch = { result: string } | { deny: string }
async function launchReview($: EngineInterface, s: Scope, token: number, input?: ReviewInput, prior?: ClaudexReview, parentAgentId?: string): Promise<Launch> {
  if (!current(s, token) || !live.on) return { deny: 'claudex is off' }
  if (prior && (prior.running || s.launching.has(prior.id))) return { deny: 'claudex: a review round is already launching or running' }
  if (prior) s.launching.add(prior.id)
  let description: string | undefined
  try {
    const artifact = input ? { artifact: input.artifact, context: input.context } : prior && s.artifacts.get(prior.id)
    const cwd = input?.cwd ?? await $.session.cwd()
    if (!await sync(s, token)) return { deny: changed }
    const brief = buildBrief(artifact, prior)
    const permission = await $.tool.check({ tool: REVIEW_TOOL, input: input ?? { artifact: artifact?.artifact ?? brief,
      ...(artifact?.context !== undefined ? { context: artifact.context } : {}), cwd } })
    if (!await sync(s, token)) return { deny: changed }
    if (permission.decision === 'ask') return { deny: `claudex: ${REVIEW_TOOL} needs permission; allow it in Claude Code settings` }
    if (permission.decision === 'deny') return { deny: permission.reason ?? 'denied by permission rules' }
    const request = statusRequest($.plugin.root)
    const policy = parseStatus(await $.process.run(request.argv, request.init)).policy
    if (!await sync(s, token)) return { deny: changed }
    if (policy.CLAUDEX !== 'on') return { deny: 'claudex is off' }
    if (!tierEnabled('adversary', policy)) return { deny: `claudex: the adversary model's tier is not enabled (CLAUDEX_TIERS=${policy.CLAUDEX_TIERS})` }
    const now = await $.clock.now()
    if (!await sync(s, token)) return { deny: changed }
    const latest = prior && s.reviews.get(prior.id)
    if (prior && (!latest || latest.active_round !== prior.active_round || latest.running)) return { deny: 'claudex: review changed; retry Another round' }
    const review = latest ?? newReview(nextId(s), cwd, 'adversary', now)
    const n = review.active_round + 1
    description = `review ${review.id} round ${n}`
    const reservation: Reservation = { scope: s, review, artifact, brief,
      announce: prior ? id => announceRound($, s, review.id, n, id) : undefined }
    reservations.set(description, reservation)
    const spawned = await $.agent.spawn({ subagentType: ADVERSARY, description, prompt: `claudex ${description}`, cwd, parentAgentId })
    if (!await syncScope(s)) return { deny: sessionChanged }
    if (spawned.deny) return { deny: spawned.deny }
    // The exact id from the inner native spawn is authoritative; the outer result's id is optional.
    const id = reservation.agentId
    if (!id || (spawned.agentId && spawned.agentId !== id)) return { deny: 'claudex: the review launch did not return a bound agent id' }
    const model = s.reviews.get(review.id)?.model ?? spawned.model ?? 'adversary'
    const announcementError = await reservation.announcement
    await stateWrites
    if (!await syncScope(s)) return { deny: sessionChanged }
    if (announcementError) return { deny: `claudex: review ${review.id} round ${n} started as agent ${id}, but announcement failed: ${announcementError}` }
    return { result: `Started review ${review.id} as agent ${id} (${model}). Its report will arrive as that agent's hand-back.` }
  } catch (cause) {
    return { deny: here(s) ? `claudex: ${explanation(cause, 'review launch failed')}` : sessionChanged }
  } finally {
    if (description) reservations.delete(description)
    if (prior) s.launching.delete(prior.id)
  }
}

const fields = (e: unknown): Record<string, unknown> => {
  const { tool: _tool, tool_use_id: _id, agentId: _agent, consent: _consent, requestMeta: _meta, ...input } = e as Record<string, unknown>
  return input
}
const error = (result: string) => ({ result, isError: true as const })
const open = ($: EngineInterface) => $.ui.open({ id: FINDINGS_PANE, title: 'claudex adversary review' })

async function changeDecision(s: Scope, id: string, n: number, finding: string, side: ClaudexDecision): Promise<void> {
  const token = currentToken()
  if (!here(s) || !await sync(s, token) || !live.on || visibleId(s) !== id || s.sending.has(`${id}:${n}`)) return
  const review = s.reviews.get(id)
  if (review?.active_round !== n) return
  s.reviews.set(id, toggleDecision(review, finding, side))
  await publish(s)
}
async function sendDecisions($: EngineInterface, s: Scope, id: string, n: number): Promise<void> {
  const key = `${id}:${n}`, token = currentToken()
  if (!here(s) || s.sending.has(key)) return
  s.sending.add(key)
  try {
    if (!await sync(s, token) || !live.on || visibleId(s) !== id) return
    const review = s.reviews.get(id)
    const round = review?.active_round === n && activeRound(review)
    if (!round) return
    const decisions = pendingDecisions(round)
    if (!decisions.length) return
    const text = `User arbitration on review ${id} round ${n}: ` + decisions.map(finding =>
      `${finding} → ${round.decisions[finding] === 'gpt' ? 'GPT is right: apply its fix' : 'Claude is right: keep as is'}`).join('; ') + '.'
    const response = await $.prompt.submit({ text })
    await syncSessionCurrent()
    if (!here(s)) return
    if (response.drop) { $.ui.toast(`claudex: decisions not sent: ${response.drop}`); return }
    // An accepted prompt cannot be unsent: acknowledge it even across off/on in this same session.
    const latest = s.reviews.get(id)
    if (latest) { s.reviews.set(id, markSent(latest, n, decisions)); await publish(s) }
  } catch (cause) {
    if (here(s)) $.ui.toast(`claudex: decisions not sent: ${explanation(cause, 'submission failed')}`)
  } finally { s.sending.delete(key) }
}

export function registerAdversary(on: On): void {
  onSessionReady(async (_token, registry) => {
    const s: Scope = { session: live.session, ctx: contextCurrent(), reviews: new Map(), selected: null,
      artifacts: new Map(), links: new Map(), raw: new Map(), alerted: new Set(), sending: new Set(), launching: new Set(), announcements: new Map() }
    scope = s
    await restore(s, registry?.session === s.session)
    if (here(s)) await publish(s)
  })
  onPolicyChange(async token => {
    const s = scope
    if (!s || !current(s, token) || !live.on || registeredFor === s.ctx) return
    await s.ctx.registerTool({ name: 'review', description: 'Start a read-only GPT adversary review in the background. The report arrives as the named agent’s hand-back.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        artifact: { type: 'string', minLength: 1, maxLength: 200000 }, context: { type: 'string', maxLength: 20000 },
        cwd: { type: 'string', pattern: '^/' },
      }, required: ['artifact'] } })
    if (!current(s, token)) return
    await s.ctx.registerTool({ name: 'verdict', description: 'Record a stance on each finding in the active adversary round.',
      inputSchema: { type: 'object', properties: {
        review: { type: 'string', pattern: '^R[0-9a-f]{6}$' }, round: { type: 'integer' },
        verdicts: { type: 'array', items: { type: 'object', properties: {
          id: { type: 'string' }, stance: { type: 'string', enum: ['accepted', 'rebutted', 'unresolved'] }, note: { type: 'string' },
        }, required: ['id', 'stance', 'note'] } },
      }, required: ['review', 'round', 'verdicts'] } })
    if (current(s, token)) registeredFor = s.ctx
  })
  onAgentBound((id, spawn, origin, agent) => {
    const s = scope
    if (agent.tier !== 'adversary' || spawn.resume || !s || !here(s) || s.links.has(id)) return
    const reserved = origin.plugin === 'claudex' ? reservations.get(spawn.description) : undefined
    if (reserved) {
      if (reserved.scope !== s || reserved.agentId) return
      agent.prompt = reserved.brief
      bind(s, reserved, id, agent.cwd, agent.model.slug)
    } else {
      const artifact = { artifact: spawn.prompt }
      const brief = buildBrief(artifact)
      agent.prompt = brief
      bind(s, { scope: s, artifact, brief,
        review: newReview(nextId(s), agent.cwd, agent.model.slug, agent.started) }, id, agent.cwd, agent.model.slug)
    }
  })
  on('tool.call', { tool: REVIEW_TOOL }, async ($, e) => {
    const input = fields(e)
    const invalid = reviewInput(input)
    if (invalid) return error(invalid)
    await syncSessionCurrent()
    if (!scope) return error('claudex session has not started')
    return await launchReview($, scope, currentToken(), input as ReviewInput, undefined, e.agentId)
  }).catch(() => error('claudex: review launch failed'))
  on('tool.call', { tool: 'mcp__claudex__verdict' }, async ($, e) => {
    const input = fields(e)
    const invalid = verdictInput(input)
    if (invalid) return error(invalid)
    await syncSessionCurrent()
    const s = scope, token = currentToken()
    if (!s || !here(s) || !live.on) return error('claudex is off')
    const id = input.review as string, n = input.round as number, votes = input.verdicts as Vote[]
    const result = recordVerdicts(s.reviews.get(id), id, n, votes)
    if ('error' in result) return error(result.error)
    s.reviews.set(id, result.review)
    const key = `${id}:${n}`, alert = !!result.unresolved && !s.alerted.has(key)
    if (result.unresolved) s.selected = id
    if (alert) s.alerted.add(key)
    await Promise.all([publish(s), persist(s)])
    if (!await sync(s, token)) return error('claudex: review activation changed')
    if (alert) {
      await open($)
      if (await sync(s, token)) $.ui.toast(`claudex: ${result.unresolved} findings need your decision — /claudex findings`)
    }
    return { result: result.unanswered.length ? `Recorded ${votes.length}. Unanswered: ${result.unanswered.join(', ')}.` : 'All findings answered.' }
  }).catch(() => error('claudex: verdict failed'))
  on('agent.report', { subagentType: ADVERSARY }, async ($, e, next) => {
    const session = live.session
    await syncSessionCurrent()
    const s = scope
    if (!s || !here(s) || (session && session !== s.session)) return next(e)
    const id = s.links.get(e.agentId)
    if (!id) return next(e)
    const previous = s.reviews.get(id)
    const round = previous?.rounds.find(item => item.agentId === e.agentId)
    if (!previous || !round) return next(e)
    let text: string, saved: Promise<unknown> | undefined
    if (round.settled) {
      text = `${reviewHeader(previous, round)}\nThis round was already recorded.${e.text ? `\n\n${e.text}` : ''}`
    } else {
      const agent = agentFor(e.agentId)
      const reason = e.text.trim() === `claudex: ${BRIEF_LOST}` ? BRIEF_LOST : undefined
      const review = settleRound(agent && !agent.cwdError ? { ...previous, cwd: agent.cwd } : previous, e.agentId, e.status, e.text, reason)
      const settled = review.rounds.find(item => item.agentId === e.agentId)!
      s.reviews.set(id, review)
      if (!settled.findings && e.text.trim() && !reason) s.raw.set(e.agentId, e.text)
      prunePrivate(s)
      text = summarizeRound(review, settled, reason ? '' : e.text)
      saved = Promise.all([publish(s), persist(s)])
    }
    const result = await next(e)
    await Promise.all([saved, s.announcements.get(e.agentId)])
    return result.consumed !== undefined ? result : { ...result, text }
  })
  onFindingsCommand(async (args, show) => {
    const s = scope, token = currentToken()
    if (args.length > 1) return { text: 'Usage: /claudex findings [REVIEW]' }
    if (!s || !here(s)) return { text: 'No adversary reviews yet.' }
    const id = args[0]
    if (id && !s.reviews.has(id)) return { text: `Unknown review ${id}.` }
    s.selected = id ?? [...s.reviews.keys()].at(-1) ?? null
    await publish(s)
    if (!await sync(s, token)) return { text: 'claudex: session changed; retry the command' }
    await show()
    return { text: 'Findings pane opened.' }
  })
  // Keep the launch in a normal hook dispatch so our agent.spawn hook can bind it.
  on('ui.press', { plugin: 'claudex', component: 'Pane', requestId: FINDINGS_PANE, element: /^round:R[0-9a-f]{6}:[1-9][0-9]*$/ }, async ($, e) => {
    const s = scope, token = currentToken()
    const [, id, n] = e.element.split(':') as [string, string, string]
    if (s && here(s) && await sync(s, token) && visibleId(s) === id && !s.launching.has(id)) {
      const latest = s.reviews.get(id), previous = latest && activeRound(latest)
      if (latest && previous && !latest.running && previous.round === Number(n) && disputes(previous).length) {
        const answer = await launchReview($, s, token, undefined, latest)
        if ('deny' in answer && current(s, token)) $.ui.toast(answer.deny)
      }
    }
    return { element: e.element }
  })
  on('ui.render', { component: 'Pane', requestId: FINDINGS_PANE }, async ($, e) => {
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const s = scope
    const [reviews, selected] = await Promise.all([read($, reviewsState), read($, selectedState)])
    const review = s && await sameSession(s) ? (selected && reviews[selected]) || Object.values(reviews).at(-1) : undefined
    const round = review && activeRound(review)
    const findings = round?.findings ?? []
    const counts = { accepted: 0, rebutted: 0, unresolved: 0, pending: 0 }
    for (const finding of findings) ++counts[round?.verdicts[finding.id]?.stance ?? 'pending']
    const pending = round ? pendingDecisions(round).length : 0
    const canRound = round && !review?.running && disputes(round).length > 0
    const raw = round && s?.raw.get(round.agentId)
    const width = Math.max(20, e.props.bodyColumns)
    const fit = (text: string) => text.length > width ? text.slice(0, width - 3) + '...' : text
    return (
      <Box flexDirection="column">
        {!review && <Text dimColor>No adversary reviews yet.</Text>}
        {s && review && round && <Box flexDirection="column">
          <Text bold>{fit(`review ${review.id} · ${review.model} · round ${round.round} · accepted ${counts.accepted} · rebutted ${counts.rebutted} · unresolved ${counts.unresolved} · pending ${counts.pending}`)}</Text>
          {round.findings === null && !review.running && <Box flexDirection="column">
            <Text dimColor>No structured findings were returned. Answer this review in prose; do not call verdict.</Text>
            {round.findings_error && <Text dimColor>{fit(round.findings_error)}</Text>}
            {raw && <Markdown text={raw.slice(0, 9500).replace(/[^\P{Cc}\t\n]/gu, '') + (raw.length > 9500 ? '\n\n[Report shortened; see the agent’s hand-back.]' : '')} />}
          </Box>}
          {review.running && <Text dimColor>Review round is running.</Text>}
          {findings.map(f => <Box key={f.id} flexDirection="column">
            <Text bold>{fit(`${f.severity} ${f.id} ${f.title}${f.unverified ? ' UNVERIFIED' : ''}`)}</Text>
            <Text dimColor>{fit(`Evidence: ${f.evidence}`)}</Text>
            <Text>{fit(`Fix: ${f.fix}`)}</Text>
            <Text>{fit(`${round.verdicts[f.id]?.stance ?? 'pending'}${round.verdicts[f.id] ? ': ' + round.verdicts[f.id]!.note : ''}`)}</Text>
            {round.verdicts[f.id]?.stance === 'unresolved' && !round.sent.includes(f.id) && <Box>
              <Button key={`claude:${review.id}:${round.round}:${f.id}`} label={`Claude is right${round.decisions[f.id] === 'claude' ? ' (selected)' : ''}`} onPress={() =>
                changeDecision(s, review.id, round.round, f.id, 'claude')} />
              <Button key={`gpt:${review.id}:${round.round}:${f.id}`} label={`GPT is right${round.decisions[f.id] === 'gpt' ? ' (selected)' : ''}`} onPress={() =>
                changeDecision(s, review.id, round.round, f.id, 'gpt')} />
            </Box>}
          </Box>)}
          {pending > 0 && <Button key={`send:${review.id}:${round.round}`} label={`Send decisions (${pending})`} onPress={() => sendDecisions($, s, review.id, round.round)} />}
          {canRound && <Button key={`round:${review.id}:${round.round}`} label="Another round" onPress={() => {}} />}
        </Box>}
        <Button key="close" label="Close" role="dismiss" onPress={() => $.ui.close({ id: FINDINGS_PANE })} />
      </Box>
    )
  })
}
