import { expect, test } from 'claude-code/testing'
import type { ClaudexFinding } from '../types/index.d.ts'
import { addRound, buildBrief, expiredSnapshot, newReview, parseFindings, recordVerdicts, restoreReviews, reviewHeader, settleRound, snapshotReviews, summarizeRound, WEEK_MS } from '../hooks/reviews.ts'

const finding = (id = 'F1', fields: Partial<ClaudexFinding> = {}): ClaudexFinding => ({
  id, severity: 'high', title: 'Issue', mechanism: 'Mechanism', evidence: 'Evidence', fix: 'Fix', unverified: false, ...fields,
})
const block = (value: unknown) => '```claudex-findings\n' + JSON.stringify(value) + '\n```'

test('findings parser takes the last block, strips extras, and accepts empty findings', () => {
  expect(parseFindings(`${block([finding()])}\nprose\n${block([])}`)).toEqual({ findings: [], findings_error: null })
  expect(parseFindings('prose\n' + block([{ ...finding(), extra: 'discard' }]).replaceAll('\n', '\r\n')))
    .toEqual({ findings: [finding()], findings_error: null })
  expect(parseFindings('plain prose').findings_error).toContain('no claudex-findings block')
  expect(parseFindings(`${block([])}\n\x60\x60\x60claudex-findings\nnot json\n\x60\x60\x60`).findings).toBeNull()
})

test('last unterminated block, duplicate IDs and invalid finding fields are rejected', () => {
  expect(parseFindings(`${block([])}\n\x60\x60\x60claudex-findings\n[]`))
    .toEqual({ findings: null, findings_error: 'unterminated claudex-findings block' })
  for (const items of [[finding(), finding()], [finding('FA')], [finding('F' + '1'.repeat(16))],
    [finding('F1', { title: 'x'.repeat(201) })], [finding('F1', { mechanism: 'x'.repeat(2001) })],
    [finding('F1', { evidence: 'x'.repeat(2001) })], [finding('F1', { fix: 'x'.repeat(2001) })],
    Array.from({ length: 51 }, (_, i) => finding(`F${i}`)), [{ ...finding(), unverified: 'true' }],
    [{ ...finding(), severity: 'major' }], [{ ...finding(), evidence: undefined }], {}]) {
    expect(parseFindings(block(items)).findings_error).toContain('schema, bounds or duplicate ids')
  }
})

test('findings limits count code points and the compact projection in UTF-8 bytes', () => {
  const evidence = '💡'.repeat(2000)
  expect(parseFindings(block([finding('F1', { evidence })])).findings?.[0]?.evidence).toBe(evidence)
  expect(parseFindings(block(Array.from({ length: 33 }, (_, i) => finding(`F${i}`, { evidence })))))
    .toEqual({ findings: null, findings_error: 'findings exceed 256 KiB' })
})

test('settlement is idempotent, uses the exact header, and describes failed empty reports', () => {
  const first = addRound(newReview('R000001', '/repo', 'gpt-6.3-astra', 12), 'agent-1')
  const stopped = settleRound(first, 'agent-1', 'stopped', '')
  expect(stopped.running).toBe(false)
  expect(stopped.rounds[0]?.findings_error).toContain('stopped before producing a report')
  expect(settleRound(stopped, 'agent-1', 'completed', block([]))).toBe(stopped)
  expect(reviewHeader(stopped, stopped.rounds[0]!)).toBe('claudex review R000001 round 1 (agent agent-1)')
  const failure = settleRound(first, 'agent-1', 'failed', '')
  expect(summarizeRound(failure, failure.rounds[0]!, '')).toContain('failed before producing a report')
  const partial = settleRound(first, 'agent-1', 'failed', block([finding()]))
  expect(partial.rounds[0]).toMatchObject({ findings: null, findings_error: 'agent failed before completing the review' })
  expect(summarizeRound(stopped, stopped.rounds[0]!, '').endsWith('answer it in prose and do not call verdict.')).toBe(true)
})

test('store keeps five newest settled reviews and restores only findings, verdicts and identity', () => {
  const now = 1_790_000_000_000
  const reviews = Array.from({ length: 7 }, (_, i) => {
    const review = settleRound(addRound(newReview(`R00000${i}`, '/repo', 'model', now + i), `agent-${i}`), `agent-${i}`, 'completed', block([finding()]))
    review.rounds[0]!.verdicts.F1 = { stance: 'rebutted', note: 'dispute' }
    review.rounds[0]!.decisions.F1 = 'gpt'
    review.rounds[0]!.sent.push('F1')
    return review
  })
  const saved = snapshotReviews(reviews, now + 10)
  const json = JSON.stringify(saved)
  expect(json).not.toContain('decisions')
  expect(json).not.toContain('sent')
  expect(json).not.toContain('report')
  const restored = restoreReviews(JSON.parse(json), now + 10)
  expect(restored.map(r => r.id)).toEqual(['R000002', 'R000003', 'R000004', 'R000005', 'R000006'])
  expect(restored[0]?.rounds[0]?.verdicts.F1).toEqual({ stance: 'rebutted', note: 'dispute' })
  expect(restored[0]?.rounds[0]?.findings).toEqual([finding()])
  expect(restoreReviews(saved, now + 11 + WEEK_MS)).toEqual([])
  expect(restoreReviews({ ...saved, reviews: [{ id: '__proto__', rounds: [] }] }, now + 10)).toEqual([])
  const brief = buildBrief(undefined, restored[0])
  expect(brief).toContain('original artifact is no longer available')
  expect(brief).toContain('Evidence')
  expect(brief).toContain('F1 (rebutted): dispute')
})

test('a changed verdict note or stance clears its unsent decision, while identical votes and sent marks survive', () => {
  const review = settleRound(addRound(newReview('R000001', '/repo', 'model', 20), 'a'), 'a', 'completed',
    block(['F1', 'F2', 'F3', 'F4'].map(id => finding(id))))
  const round = review.rounds[0]!
  for (const f of round.findings!) round.verdicts[f.id] = { stance: 'unresolved', note: 'old note' }
  round.decisions = { F1: 'gpt', F2: 'claude', F3: 'gpt' }
  round.sent = ['F4']
  const result = recordVerdicts(review, review.id, 1, [
    { id: 'F1', stance: 'unresolved', note: 'new note' }, { id: 'F2', stance: 'accepted', note: 'old note' },
    { id: 'F3', stance: 'unresolved', note: 'old note' }, { id: 'F4', stance: 'rebutted', note: 'new note' },
  ])
  expect('review' in result && result.review.rounds[0]).toMatchObject({ decisions: { F3: 'gpt' }, sent: ['F4'] })
  expect('review' in result && result.review.rounds[0]?.decisions).toEqual({ F3: 'gpt' })
})

test('pruning is strictly age-based and a future clock timestamp can be restored', () => {
  const review = settleRound(addRound(newReview('R000001', '/repo', 'model', 12), 'a'), 'a', 'completed', block([]))
  const saved = snapshotReviews([review], 30)
  expect(restoreReviews(saved, 29).map(r => r.id)).toEqual([review.id])
  expect(expiredSnapshot(saved, 30 + WEEK_MS)).toBe(false)
  expect(expiredSnapshot(saved, 31 + WEEK_MS)).toBe(true)
  expect(expiredSnapshot({}, 31 + WEEK_MS)).toBe(false)
})

test('768 KiB store budget admits findings plus notes, dropping whole older rounds first', () => {
  const findings = Array.from({ length: 32 }, (_, i) => finding(`F${i}`, { evidence: '💡'.repeat(1900) }))
  const blockText = block(findings)
  const reviews = Array.from({ length: 3 }, (_, i) => settleRound(
    addRound(newReview(`R00000${i}`, '/repo', 'model', 20 + i), `a${i}`), `a${i}`, 'completed', blockText))
  const newest = settleRound(addRound(reviews[2]!, 'newest'), 'newest', 'completed', blockText)
  for (const f of findings) newest.rounds[1]!.verdicts[f.id] = { stance: 'rebutted', note: 'é'.repeat(1800) }
  const saved = snapshotReviews([reviews[0]!, reviews[1]!, newest], 30)
  const bytes = new TextEncoder().encode(JSON.stringify(saved)).byteLength
  expect(bytes > 256 * 1024 && bytes <= 768 * 1024).toBe(true)
  const restored = restoreReviews(saved, 30)
  expect(restored.map(r => r.id)).toEqual(['R000002'])
  expect(restored[0]?.rounds.map(r => r.agentId)).toEqual(['a2', 'newest'])
  expect(restored[0]?.rounds[1]?.findings).toHaveLength(32)
  expect(restored[0]?.rounds[1]?.verdicts.F0?.note).toBe('é'.repeat(1800))
})
