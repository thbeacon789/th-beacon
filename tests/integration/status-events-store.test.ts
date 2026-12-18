import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import { execSync } from 'node:child_process'
import { createClient } from '@supabase/supabase-js'
import { createServiceRoleClient, cleanDatabase, getLocalSupabaseEnv } from './helpers'
import { SupabaseStore } from '@/store/supabase'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/db/database.types'
import type { CanonicalEvent } from '@/core/types'
import type { SecurityFindingWrite } from '@/core/security/findings'

let client: SupabaseClient<Database>
let store: SupabaseStore
let serviceId: string

const event = (over: Partial<CanonicalEvent> = {}): CanonicalEvent => ({
  serviceId, fingerprint: 'fp-1', source: 'push', level: 'error', errorType: 'TypeError',
  message: 'boom', occurredAt: '2026-12-18T00:00:00.000Z', metadata: {}, ...over,
})
const at = (m: number) => new Date(Date.UTC(2026, 11, 18, 1, m)).toISOString()
const ms = (iso: string) => Date.parse(iso)

beforeAll(() => {
  client = createServiceRoleClient()
  store = new SupabaseStore(client)
})

beforeEach(async () => {
  await cleanDatabase(client)
  const a = await client.from('services').insert({ name: 'svc-status-events' }).select('id').single()
  if (a.error) throw a.error
  serviceId = a.data.id
})

describe('issue 狀態歷程（trigger）', () => {
  it('新建 issue 與未變更狀態的事件不記', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.upsertIssueWithEvent(event({ occurredAt: at(1) }))
    expect(await store.listIssueStatusEvents(issue.id)).toEqual([])
  })

  it('每次人工轉換記一列，含 ignored 與人工重開的操作者', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.transitionIssueStatus(issue.id, 'acknowledged', ['open'], 'discord:42', at(1))
    await store.transitionIssueStatus(issue.id, 'ignored', ['open', 'acknowledged', 'resolved'], 'a@x.com', at(2))
    await store.transitionIssueStatus(issue.id, 'open', ['acknowledged', 'resolved', 'ignored'], 'b@x.com', at(3))
    const list = await store.listIssueStatusEvents(issue.id)
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'acknowledged', 'discord:42'],
      ['acknowledged', 'ignored', 'a@x.com'],
      ['ignored', 'open', 'b@x.com'],
    ])
  })

  it('現況不在 allowedFrom（未轉換）不記', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    const r = await store.transitionIssueStatus(issue.id, 'open', ['acknowledged', 'resolved', 'ignored'], 'a@x.com', at(1))
    expect(r?.changed).toBe(false)
    expect(await store.listIssueStatusEvents(issue.id)).toEqual([])
  })

  it('錯誤復發重開記為系統，不沿用上次按 Close 的人；之後的系統自動恢復也是 null', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.transitionIssueStatus(issue.id, 'resolved', ['open', 'acknowledged'], 'a@x.com', at(1))
    const again = await store.upsertIssueWithEvent(event({ occurredAt: at(5) }))
    expect(again.reopened).toBe(true)
    await store.transitionIssueStatus(issue.id, 'resolved', ['open', 'acknowledged'], null, at(6))
    const list = await store.listIssueStatusEvents(issue.id)
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'resolved', 'a@x.com'],
      ['resolved', 'open', null],
      ['open', 'resolved', null],
    ])
    const row = await client.from('issues').select('status_changed_by').eq('id', issue.id).single()
    expect(row.data?.status_changed_by).toBeNull()
  })

  it('復發後欄位不殘留上一位操作者', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.transitionIssueStatus(issue.id, 'resolved', ['open', 'acknowledged'], 'a@x.com', at(1))
    await store.upsertIssueWithEvent(event({ occurredAt: at(5) }))
    const row = await client.from('issues').select('status,status_changed_by').eq('id', issue.id).single()
    expect(row.data).toEqual({ status: 'open', status_changed_by: null })
  })

  it('刪除 issue 會 cascade 刪除歷程', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.transitionIssueStatus(issue.id, 'ignored', ['open'], 'a@x.com', at(1))
    await client.from('events').delete().eq('issue_id', issue.id)
    const del = await client.from('issues').delete().eq('id', issue.id)
    expect(del.error).toBeNull()
    const left = await client.from('issue_status_events').select('id')
    expect(left.data).toHaveLength(0)
  })
})

describe('資安發現狀態歷程（trigger）', () => {
  const write = (over: Partial<SecurityFindingWrite> = {}): SecurityFindingWrite => ({
    serviceId, fingerprint: 'logVolume:api', check: 'logVolume', status: 'open', severity: 'high',
    title: 't', recommendation: 'r', keyFallback: false, firstSeenAt: at(0), lastSeenAt: at(0),
    statusChangedAt: at(0), statusChangedBy: 'system', reopenCount: 0, missedCount: 0, ...over,
  })
  async function seeded() {
    await store.upsertSecurityFindings([write()])
    const [f] = await store.listSecurityFindings(serviceId)
    return f
  }

  it('新建不記；人工 Ignore 記操作者', async () => {
    const f = await seeded()
    expect(await store.listSecurityFindingStatusEvents([f.id])).toEqual([])
    expect(await store.setSecurityFindingStatus(f.id, 'ignored', 'open', 'a@x.com', at(1))).toBe(true)
    const list = await store.listSecurityFindingStatusEvents([f.id])
    expect(list.map((e) => [e.findingId, e.from, e.to, e.actor])).toEqual([[f.id, 'open', 'ignored', 'a@x.com']])
  })

  it('expectedFrom 不符（未更新）不記', async () => {
    const f = await seeded()
    expect(await store.setSecurityFindingStatus(f.id, 'open', 'ignored', 'a@x.com', at(1))).toBe(false)
    expect(await store.listSecurityFindingStatusEvents([f.id])).toEqual([])
  })

  it('掃描的自動解決與重開記為系統（null），時間取寫入當下而非掃描時間；狀態沒變與 expectedStatus 不符的寫入不記', async () => {
    const f = await seeded()
    await store.upsertSecurityFindings([{ ...f, expectedStatus: 'open', lastSeenAt: at(1) }])
    await store.upsertSecurityFindings([{ ...f, expectedStatus: 'open', status: 'resolved', statusChangedAt: at(2), statusChangedBy: 'system' }])
    await store.upsertSecurityFindings([{ ...f, expectedStatus: 'resolved', status: 'open', statusChangedAt: at(3), statusChangedBy: 'system', reopenCount: 1 }])
    await store.upsertSecurityFindings([{ ...f, expectedStatus: 'resolved', status: 'open', statusChangedAt: at(4), statusChangedBy: 'system' }])
    const list = await store.listSecurityFindingStatusEvents([f.id])
    expect(list.map((e) => [e.from, e.to, e.actor])).toEqual([
      ['open', 'resolved', null],
      ['resolved', 'open', null],
    ])
    // at(n) 是 2026-12-18 的掃描時間；寫入時間必為測試執行當下
    for (const e of list) expect(Date.now() - ms(e.createdAt)).toBeLessThan(60_000)
  })

  it('空陣列回 []；刪除發現會 cascade 刪除歷程', async () => {
    const f = await seeded()
    await store.setSecurityFindingStatus(f.id, 'ignored', 'open', 'a@x.com', at(1))
    expect(await store.listSecurityFindingStatusEvents([])).toEqual([])
    await client.from('security_findings').delete().eq('id', f.id)
    const left = await client.from('security_finding_status_events').select('id')
    expect(left.data).toHaveLength(0)
  })
})

describe('狀態歷程表的 RLS', () => {
  it('兩張表 deny-by-default：anon 讀不到既有列，也寫不進去', async () => {
    const { issue } = await store.upsertIssueWithEvent(event())
    await store.transitionIssueStatus(issue.id, 'ignored', ['open'], 'a@x.com', at(1))
    expect(await store.listIssueStatusEvents(issue.id)).toHaveLength(1)

    const { url } = getLocalSupabaseEnv()
    const statusEnv = execSync('supabase status -o env', { encoding: 'utf8' })
    const anonKey = statusEnv.match(/^PUBLISHABLE_KEY="?([^"\n]+)"?$/m)?.[1]
    if (anonKey === undefined) throw new Error('PUBLISHABLE_KEY not found in supabase status')
    const anon = createClient<Database>(url, anonKey, { auth: { persistSession: false } })

    for (const table of ['issue_status_events', 'security_finding_status_events'] as const) {
      const read = await anon.from(table).select('id')
      expect(read.data ?? []).toEqual([])
    }
    const write = await anon.from('issue_status_events').insert({ issue_id: issue.id, from_status: 'open', to_status: 'resolved', actor: 'evil' })
    expect(write.error).not.toBeNull()
    expect(await store.listIssueStatusEvents(issue.id)).toHaveLength(1)
  })
})
