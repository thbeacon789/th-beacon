import { describe, it, expect } from 'vitest'
import { InMemoryStore } from '@/store/memory'
import type { CanonicalEvent } from '@/core/types'
import type { SecurityFindingWrite } from '@/core/security/findings'

const SERVICE = 'svc-1'
function event(over: Partial<CanonicalEvent> = {}): CanonicalEvent {
  return {
    serviceId: SERVICE, fingerprint: 'fp-1', source: 'push', level: 'error', errorType: 'TypeError',
    message: 'boom', occurredAt: '2026-12-18T00:00:00.000Z', metadata: {}, severity: 'P2',
    ...over,
  } as CanonicalEvent
}
const T = (m: number) => `2026-12-18T01:${String(m).padStart(2, '0')}:00.000Z`

describe('InMemoryStore issue 狀態歷程', () => {
  it('每次實際轉換記一列：from／to／actor，依時間升冪', async () => {
    const s = new InMemoryStore()
    const { issue } = await s.upsertIssueWithEvent(event())
    await s.transitionIssueStatus(issue.id, 'acknowledged', ['open'], 'discord:42', T(1))
    await s.transitionIssueStatus(issue.id, 'ignored', ['open', 'acknowledged', 'resolved'], 'a@x.com', T(2))
    await s.transitionIssueStatus(issue.id, 'open', ['acknowledged', 'resolved', 'ignored'], 'b@x.com', T(3))
    const list = await s.listIssueStatusEvents(issue.id)
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'acknowledged', 'discord:42'],
      ['acknowledged', 'ignored', 'a@x.com'],
      ['ignored', 'open', 'b@x.com'],
    ])
    expect(list.map((e) => e.createdAt)).toEqual([T(1), T(2), T(3)])
  })
  it('未實際轉換（現況不在 allowedFrom）不記', async () => {
    const s = new InMemoryStore()
    const { issue } = await s.upsertIssueWithEvent(event())
    const r = await s.transitionIssueStatus(issue.id, 'open', ['acknowledged', 'resolved', 'ignored'], 'a@x.com', T(1))
    expect(r?.changed).toBe(false)
    expect(await s.listIssueStatusEvents(issue.id)).toEqual([])
  })
  it('系統自動恢復 actor 為 null；錯誤復發重開也記一列且 actor 為 null（不沿用上一位操作者）', async () => {
    const s = new InMemoryStore()
    const { issue } = await s.upsertIssueWithEvent(event())
    await s.transitionIssueStatus(issue.id, 'resolved', ['open', 'acknowledged'], 'a@x.com', T(1))
    const again = await s.upsertIssueWithEvent(event({ occurredAt: T(5) }))
    expect(again.reopened).toBe(true)
    await s.transitionIssueStatus(issue.id, 'resolved', ['open', 'acknowledged'], null, T(6))
    const list = await s.listIssueStatusEvents(issue.id)
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'resolved', 'a@x.com'],
      ['resolved', 'open', null],
      ['open', 'resolved', null],
    ])
  })
  it('不同 issue 互不混', async () => {
    const s = new InMemoryStore()
    const a = await s.upsertIssueWithEvent(event())
    const b = await s.upsertIssueWithEvent(event({ fingerprint: 'fp-2' }))
    await s.transitionIssueStatus(a.issue.id, 'ignored', ['open'], 'a@x.com', T(1))
    expect(await s.listIssueStatusEvents(b.issue.id)).toEqual([])
  })
})

describe('InMemoryStore 資安發現狀態歷程', () => {
  const base: SecurityFindingWrite = {
    serviceId: SERVICE, fingerprint: 'logVolume:api', check: 'logVolume', status: 'open', severity: 'high',
    title: 't', recommendation: 'r', keyFallback: false, firstSeenAt: T(0), lastSeenAt: T(0),
    statusChangedAt: T(0), statusChangedBy: 'system', reopenCount: 0, missedCount: 0,
  }
  async function seeded() {
    const s = new InMemoryStore()
    await s.upsertSecurityFindings([base])
    const [f] = await s.listSecurityFindings(SERVICE)
    return { s, f }
  }
  it('新建不記；人工 Ignore／Close 記操作者', async () => {
    const { s, f } = await seeded()
    expect(await s.listSecurityFindingStatusEvents([f.id])).toEqual([])
    expect(await s.setSecurityFindingStatus(f.id, 'ignored', 'open', 'a@x.com', T(1))).toBe(true)
    const list = await s.listSecurityFindingStatusEvents([f.id])
    expect(list.map((e) => [e.findingId, e.from, e.to, e.actor])).toEqual([[f.id, 'open', 'ignored', 'a@x.com']])
  })
  it('expectedFrom 不符（未更新）不記', async () => {
    const { s, f } = await seeded()
    expect(await s.setSecurityFindingStatus(f.id, 'open', 'ignored', 'a@x.com', T(1))).toBe(false)
    expect(await s.listSecurityFindingStatusEvents([f.id])).toEqual([])
  })
  it('掃描造成的自動解決與重開記為系統（actor null），時間取寫入當下而非掃描時間；狀態沒變的更新不記', async () => {
    const { s, f } = await seeded()
    await s.upsertSecurityFindings([{ ...f, expectedStatus: 'open', lastSeenAt: T(1) }])
    await s.upsertSecurityFindings([{ ...f, expectedStatus: 'open', status: 'resolved', statusChangedAt: T(2), statusChangedBy: 'system' }])
    await s.upsertSecurityFindings([{ ...f, expectedStatus: 'resolved', status: 'open', statusChangedAt: T(3), statusChangedBy: 'system', reopenCount: 1 }])
    // expectedStatus 不符：整筆略過，不記
    await s.upsertSecurityFindings([{ ...f, expectedStatus: 'resolved', status: 'open', statusChangedAt: T(4), statusChangedBy: 'system' }])
    const list = await s.listSecurityFindingStatusEvents([f.id])
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'resolved', null],
      ['resolved', 'open', null],
    ])
    expect(list.map((e) => e.createdAt)).not.toContain(T(2))
  })
  it('空陣列回 []', async () => {
    const { s } = await seeded()
    expect(await s.listSecurityFindingStatusEvents([])).toEqual([])
  })
})
