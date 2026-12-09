import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_PAGES, collectHostedLogs } from '../../scripts/security/lib/hosted-logs.ts'
import type { HostedLogSource } from '../../src/core/security/collect/assemble.ts'

const FIX = new URL('../core/security/collect/fixtures/', import.meta.url)
const fx = (n: string) => JSON.parse(readFileSync(new URL(n, FIX), 'utf8'))
const railwayHttp = fx('railway-http.json')
const deployments = fx('railway-deployments.json').response
const supa = fx('supabase-auth.json').responses
const DRY_DIR = new URL('./fixtures/security/hosted-logs', import.meta.url).pathname

const RAILWAY_TOKEN = 'test-railway-token'
const SUPABASE_TOKEN = 'test-supabase-token'
const ENV = { RAILWAY_LOG_TOKEN: RAILWAY_TOKEN, SUPABASE_LOG_TOKEN: SUPABASE_TOKEN }
const NOW = new Date('2026-12-09T06:25:00.000Z')
const SOURCES: HostedLogSource[] = [
  { name: 'api-http', type: 'railway-http', projectId: 'p', environmentId: 'e', serviceId: 's' },
  { name: 'auth', type: 'supabase-auth', projectRef: 'abcdefgh' },
]
const [RAIL] = SOURCES
const FIXTURE_IPS = ['203.0.113.']

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
const page = (rows: Array<{ timestamp: string; httpStatus?: number; srcIp?: string; path?: string }>) => ({
  data: { httpLogs: rows.map((r) => ({ httpStatus: 200, srcIp: '203.0.113.1', path: '/x', ...r })) },
})
const depsOf = (...ids: Array<[string, string]>) => ({
  data: { deployments: { edges: ids.map(([id, createdAt]) => ({ node: { id, status: 'SUCCESS', createdAt } })) } },
})

interface Call { url: string; init: RequestInit; body?: { query: string; variables: Record<string, unknown> } }
function mockFetch(handler: (c: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const c: Call = { url: String(url), init: init ?? {}, body: raw }
    calls.push(c)
    return handler(c, calls.length)
  }) as unknown as typeof fetch
  return { impl, calls }
}

/** 依 URL／查詢種類分派：Railway 與 Supabase 各一個處理器 */
function routed(rail: (c: Call, n: number) => Response, sb: (c: Call, n: number) => Response = defaultSupabase) {
  let rn = 0
  let sn = 0
  return mockFetch((c) => (c.url.includes('railway.com') ? rail(c, ++rn) : sb(c, ++sn)))
}
const defaultSupabase = (c: Call, n: number): Response =>
  json(supa[['hourly', 'failed', 'topSources'][n - 1]])
const happyRailway = (c: Call): Response => {
  if (c.body!.query.includes('deployments(')) return json(deployments)
  const a = c.body!.variables.a
  if (a === '2026-12-09T06:25:00.000Z') return json(railwayHttp.pages[0])
  if (a === '2026-12-09T06:00:48.715529922Z') return json(railwayHttp.pages[1])
  // 第二頁最舊 05:44 之前：一筆早於視窗起點（2026-12-08T06:25）的列，代表視窗起點已被涵蓋
  if (a === railwayHttp.pages[1].data.httpLogs[0].timestamp) return json(page([{ timestamp: '2026-12-08T05:00:00.000000001Z' }]))
  return json({ data: { httpLogs: [] } })
}

let out: string[]
beforeEach(() => {
  out = []
  const grab = (...a: unknown[]) => void out.push(a.map(String).join(' '))
  vi.spyOn(console, 'log').mockImplementation(grab)
  vi.spyOn(console, 'error').mockImplementation(grab)
})
afterEach(() => vi.restoreAllMocks())

function expectNoLeak(result: unknown): void {
  const all = JSON.stringify(result) + out.join('\n')
  for (const s of [RAILWAY_TOKEN, SUPABASE_TOKEN, ...FIXTURE_IPS]) expect(all).not.toContain(s)
}

describe('collectHostedLogs 線上', () => {
  it('兩個來源都成功，帶正確 header 與時間參數', async () => {
    const { impl, calls } = routed(happyRailway)
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(r.logVolume.map((v) => v.source)).toEqual(['api-http', 'auth'])
    expect(r.logVolume[0].hourly!.length).toBeGreaterThan(0)
    expect(r.logVolume[1].hourly!.length).toBeGreaterThan(0)
    expect(r.facts.rejected).toBeDefined()
    expect(r.facts.authAttempts).toEqual({ failed: 0, topSources: [] })

    const rail = calls.filter((c) => c.url.includes('railway.com'))
    for (const c of rail) {
      const h = c.init.headers as Record<string, string>
      expect(h['Project-Access-Token']).toBe(RAILWAY_TOKEN)
      expect(h.Authorization).toBeUndefined()
      expect(c.init.redirect).toBe('manual')
    }
    const sb = calls.filter((c) => c.url.includes('supabase.com'))
    expect(sb).toHaveLength(3)
    for (const c of sb) {
      expect((c.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SUPABASE_TOKEN}`)
      const u = new URL(c.url)
      const s = u.searchParams.get('iso_timestamp_start')!
      const e = u.searchParams.get('iso_timestamp_end')!
      expect(s).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      expect(e).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      expect(Date.parse(e) - Date.parse(s)).toBe(24 * 3_600_000)
      expect(u.pathname).toBe('/v1/projects/abcdefgh/analytics/endpoints/logs')
    }
    expectNoLeak(r)
  })

  it('Railway 分頁：第二次請求的錨點是第一頁最舊一筆的原始字串，重複錨點只算一次', async () => {
    const { impl, calls } = routed(happyRailway)
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    const logCalls = calls.filter((c) => c.body!.query.includes('httpLogs('))
    expect(logCalls).toHaveLength(3) // 第三次：第二頁最舊 05:44 之前有一筆早於視窗起點的列（涵蓋視窗，停止）
    expect(logCalls[0].body!.variables.a).toBe('2026-12-09T06:25:00.000Z')
    expect(logCalls[0].body!.variables.b).toBe(5000)
    expect(logCalls[1].body!.variables.a).toBe('2026-12-09T06:00:48.715529922Z')
    const total = r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)
    expect(total).toBe(151 + 151 - 1)
  })

  it('Railway：早於視窗起點的列不計入，且該 deployment 停止往前', async () => {
    const { impl, calls } = routed((c) => {
      if (c.body!.query.includes('deployments(')) return json(depsOf(['d1', '2026-12-01T00:00:00Z']))
      return json(page([
        { timestamp: '2026-12-08T05:00:00.000000001Z' }, // 早於視窗起點（06:25）
        { timestamp: '2026-12-08T07:00:00.000000001Z' },
        { timestamp: '2026-12-09T01:00:00.000000001Z' },
      ]))
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)).toBe(2)
    expect(calls.filter((c) => c.body!.query.includes('httpLogs('))).toHaveLength(1)
  })

  it('Railway：新 deployment 讀不到早於視窗起點的列時繼續查更舊的，筆數相加', async () => {
    const { impl, calls } = routed((c) => {
      if (c.body!.query.includes('deployments(')) {
        return json(depsOf(['new', '2026-12-09T03:00:00Z'], ['old', '2026-12-01T00:00:00Z']))
      }
      const d = c.body!.variables.d
      const a = c.body!.variables.a
      if (a !== '2026-12-09T06:25:00.000Z') return json(page([]))
      return json(page(d === 'new'
        ? [{ timestamp: '2026-12-09T04:00:00.000000001Z' }, { timestamp: '2026-12-09T05:00:00.000000001Z' }]
        : [{ timestamp: '2026-12-09T01:00:00.000000001Z' }, { timestamp: '2026-12-08T05:00:00.000000001Z' }])) // old 含早於視窗起點的列
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)).toBe(3)
    const ds = new Set(calls.filter((c) => c.body!.query.includes('httpLogs(')).map((c) => c.body!.variables.d))
    expect(ds).toEqual(new Set(['new', 'old']))
  })

  it('Railway 第二頁 500 重試仍 500 → 該來源 error，不回部分筆數，Supabase 不受影響', async () => {
    let logPages = 0
    const { impl } = routed((c) => {
      if (c.body!.query.includes('deployments(')) return json(deployments)
      logPages += 1
      return logPages === 1 ? json(railwayHttp.pages[0]) : new Response('boom', { status: 500 })
    })
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.facts.rejected).toBeUndefined()
    expect(r.logVolume[1].hourly).toBeDefined()
    expect(r.facts.authAttempts).toBeDefined()
    expect(out.join('\n')).toContain('HTTP 500')
    expectNoLeak(r)
  })

  it('第一次 429、重試成功 → 正常', async () => {
    const { impl } = routed((c, n) => (n === 1 ? new Response('', { status: 429 }) : happyRailway(c)))
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(r.logVolume[0].hourly).toBeDefined()
  })

  it('網路錯誤重試一次後仍失敗 → error，只帶 e.name', async () => {
    const impl = vi.fn(async () => {
      throw Object.assign(new TypeError(`connect ${RAILWAY_TOKEN} 203.0.113.1`), { name: 'TypeError' })
    }) as unknown as typeof fetch
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(impl).toHaveBeenCalledTimes(2)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(out.join('\n')).toContain('TypeError')
    expectNoLeak(r)
  })

  it('永遠回滿頁（無窮分頁）→ 請求數受 MAX_PAGES 限制，error', async () => {
    let n = 0
    const { impl, calls } = routed((c) => {
      if (c.body!.query.includes('deployments(')) return json(deployments)
      n += 1
      // 每頁往回推 1 小時內的不同奈秒時間，維持在視窗內且持續前進
      const sec = String(59 - (n % 60)).padStart(2, '0')
      const min = String(59 - Math.floor(n / 60) % 60).padStart(2, '0')
      return json(page([{ timestamp: `2026-12-09T05:${min}:${sec}.000000${String(n).padStart(3, '0')}Z` }, { timestamp: `2026-12-09T06:00:00.000000${String(n).padStart(3, '0')}Z` }]))
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(calls.length).toBeLessThanOrEqual(MAX_PAGES + 1)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
  })

  it('Railway 回 errors → error，不重試', async () => {
    const { impl, calls } = routed(() => json({ errors: [{ message: `bad ${RAILWAY_TOKEN}` }] }))
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(calls.filter((c) => c.url.includes('railway.com'))).toHaveLength(1)
    expectNoLeak(r)
  })

  it('HTTP 401 不重試，輸出狀態碼', async () => {
    const { impl, calls } = routed(() => new Response('nope', { status: 401 }))
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW, impl)
    expect(r.logVolume[0].error).toBe(true)
    expect(calls).toHaveLength(1)
    expect(out.join('\n')).toContain('HTTP 401')
  })

  it('Supabase 第二條查詢回 error → error，facts.authAttempts 不存在', async () => {
    const { impl } = routed(happyRailway, (_c, n) => (n === 2 ? json(fx('supabase-auth-error.json').response) : json(supa.hourly)))
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(r.logVolume[1]).toEqual({ source: 'auth', error: true })
    expect(r.facts.authAttempts).toBeUndefined()
    expect(r.logVolume[0].hourly).toBeDefined()
  })

  it('有來源讀不到時 facts.unavailableSources 列出名稱；全部讀得到時沒有這個 key', async () => {
    const ok = routed(happyRailway)
    const r1 = await collectHostedLogs(SOURCES, ENV, undefined, NOW, ok.impl)
    expect(r1.facts).not.toHaveProperty('unavailableSources')
    const half = routed(happyRailway, () => new Response('nope', { status: 401 }))
    const r2 = await collectHostedLogs(SOURCES, ENV, undefined, NOW, half.impl)
    expect(r2.facts.unavailableSources).toEqual(['auth'])
    const only = routed(happyRailway)
    const r3 = await collectHostedLogs([RAIL], ENV, undefined, NOW, only.impl) // 只設定一種來源：另一種不算讀不到
    expect(r3.facts).not.toHaveProperty('unavailableSources')
  })

  it('Supabase topSources 有格式不符的列 → 該來源 error，不當成「沒有集中來源」', async () => {
    const bad = { result: [{ ip: '203.0.113.9', n: 30 }, { ip: 'garbage', n: 99 }] }
    const { impl } = routed(happyRailway, (_c, n) => json(n === 3 ? bad : supa[['hourly', 'failed', 'topSources'][n - 1]]))
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(r.logVolume[1]).toEqual({ source: 'auth', error: true })
    expect(r.facts.authAttempts).toBeUndefined()
    expectNoLeak(r)
  })

  it('權杖為空字串或未設定 → error 且不對該平台發請求', async () => {
    const { impl, calls } = routed(happyRailway)
    const r = await collectHostedLogs(SOURCES, { RAILWAY_LOG_TOKEN: '' }, undefined, NOW, impl)
    expect(r.logVolume.map((v) => v.error)).toEqual([true, true])
    expect(calls).toHaveLength(0)
  })

  it('同種來源有多個時各自收集，facts 以第一個成功者為準', async () => {
    const second = { ...RAIL, name: 'api-2', serviceId: 's2' } as HostedLogSource
    // 第一個來源回 401 列、第二個回 403 列（以 serviceId 區分）
    const { impl: impl2 } = routed((c) => {
      const v = c.body!.variables as { i?: { serviceId: string }; a?: string }
      if (c.body!.query.includes('deployments(')) return json(depsOf([v.i!.serviceId, '2026-12-01T00:00:00Z']))
      const st = c.body!.variables.d === 's' ? 401 : 403
      return json(c.body!.variables.a === '2026-12-09T06:25:00.000Z' ? page([{ timestamp: '2026-12-09T05:00:00.000000001Z', httpStatus: st }, { timestamp: '2026-12-08T05:00:00.000000001Z', httpStatus: st }]) : page([]))
    })
    const r = await collectHostedLogs([RAIL, second], ENV, undefined, NOW, impl2)
    expect(r.logVolume.map((v) => v.source)).toEqual(['api-http', 'api-2'])
    expect(r.logVolume.every((v) => v.hourly)).toBe(true)
    expect(r.facts.rejected!.byStatus).toEqual({ '401': 1, '403': 0, '429': 0 })
  })

  it('解析層丟例外也不會 reject，其他來源不受影響', async () => {
    const boom = { status: 200, body: null, json: async () => ({ get data(): never { throw new RangeError('x') } }) }
    const { impl } = routed((c) => (c.body!.query.includes('deployments(') ? (boom as unknown as Response) : json({})))
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.logVolume[1].hourly).toBeDefined()
    expect(r.facts.rejected).toBeUndefined()
    expect(out.join('\n')).toContain('RangeError')
  })

  it('Supabase HTTP 401 不重試，該來源 error', async () => {
    const { impl, calls } = routed(happyRailway, () => new Response('nope', { status: 401 }))
    const r = await collectHostedLogs(SOURCES, ENV, undefined, NOW, impl)
    expect(calls.filter((c) => c.url.includes('supabase.com'))).toHaveLength(1)
    expect(r.logVolume[1]).toEqual({ source: 'auth', error: true })
    expect(r.facts.authAttempts).toBeUndefined()
    expect(r.logVolume[0].hourly).toBeDefined()
  })
})

describe('Railway 分頁邊界', () => {
  const A = '2026-12-09T03:00:00.000000001Z'
  const B = '2026-12-09T04:00:00.000000001Z'
  const C = '2026-12-09T05:00:00.000000001Z'
  const early = '2026-12-09T02:00:00.000000001Z'
  const run = (pages: Array<unknown>) => {
    let n = 0
    // d1 為被測分頁；d2 只提供一筆早於視窗起點的列（涵蓋證明），不影響筆數
    const m = routed((c) => {
      if (c.body!.query.includes('deployments(')) return json(depsOf(['d1', '2026-12-09T01:00:00Z'], ['d2', '2026-12-01T00:00:00Z']))
      if (c.body!.variables.d === 'd2') return json(page([{ timestamp: '2026-12-08T05:00:00.000000001Z' }]))
      return json(pages[n++] ?? page([]))
    })
    return collectHostedLogs([RAIL], ENV, undefined, NOW, m.impl).then((r) => ({ r, calls: m.calls }))
  }
  const total = (r: { logVolume: Array<{ hourly?: Array<{ count: number }> }> }) => r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)
  const logCalls = (calls: Call[]) => calls.filter((c) => c.body!.query.includes('httpLogs(') && c.body!.variables.d === 'd1').length

  it('第二頁只剩錨點本身 → 去重後為空，正常結束', async () => {
    const { r, calls } = await run([page([{ timestamp: A }, { timestamp: B }]), page([{ timestamp: A }])])
    expect(total(r)).toBe(2)
    expect(logCalls(calls)).toBe(2)
  })

  it('第二頁去重後最舊一筆仍等於錨點（無法往前推進）→ error，不回部分筆數', async () => {
    const { r, calls } = await run([
      page([{ timestamp: A }, { timestamp: B }]),
      page([{ timestamp: A }, { timestamp: A }]),
      page([{ timestamp: early }]),
    ])
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.facts.rejected).toBeUndefined()
    expect(logCalls(calls)).toBe(2)
  })

  it('at 無法解析的列不計入、也不當錨點', async () => {
    const { r, calls } = await run([page([{ timestamp: 'garbage' }, { timestamp: B }, { timestamp: C }]), page([{ timestamp: B }])])
    expect(total(r)).toBe(2)
    const logs = calls.filter((c) => c.body!.query.includes('httpLogs('))
    expect(logs[1].body!.variables.a).toBe(B)
  })

  it('整頁 at 都無法解析 → error，不回前面頁的部分筆數', async () => {
    const { r } = await run([page([{ timestamp: A }, { timestamp: B }]), page([{ timestamp: 'x1' }, { timestamp: 'x2' }])])
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.facts.rejected).toBeUndefined()
  })

  it('錨點 timestamp 在上一頁出現 k 筆，下一頁尾端的 k 筆都要丟掉', async () => {
    const { r } = await run([
      page([{ timestamp: A }, { timestamp: A }, { timestamp: B }, { timestamp: C }]),
      page([{ timestamp: early }, { timestamp: '2026-12-09T02:30:00.000000001Z' }, { timestamp: A }, { timestamp: A }]),
    ])
    expect(total(r)).toBe(4 + 4 - 2)
  })
})

describe('Railway deployment 選取與視窗涵蓋', () => {
  const NOW2 = new Date('2026-12-08T22:07:00.000Z') // 視窗起點 2026-12-07T22:07Z
  const PRE = '2026-12-07T20:00:00.000000001Z' // 早於視窗起點
  const IN = (h: number) => `2026-12-08T${String(h).padStart(2, '0')}:00:00.000000001Z`
  const ids = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
  const NOW_ISO = '2026-12-08T22:07:00.000Z'

  /** 每個 deployment 的第一頁（錨點為 now）回指定列，其後回空頁；記錄被查詢的 deployment */
  function byDeployment(rows: Record<string, Array<{ timestamp: string; httpStatus?: number }>>, list: unknown = deployments) {
    return routed((c) => {
      if (c.body!.query.includes('deployments(')) return json(list)
      const d = String(c.body!.variables.d)
      return json(c.body!.variables.a === NOW_ISO ? page(rows[d] ?? []) : page([]))
    })
  }
  const queried = (calls: Call[]) => [...new Set(calls.filter((c) => c.body!.query.includes('httpLogs(')).map((c) => c.body!.variables.d))]
  const total = (r: { logVolume: Array<{ hourly?: Array<{ count: number }> }> }) => r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)

  it('真實清單：SKIPPED 的 deployment 回空頁時，仍查到尾號 003 並計入它的紀錄', async () => {
    const { impl, calls } = byDeployment({
      [ids(0)]: [{ timestamp: IN(10) }],
      [ids(1)]: [{ timestamp: IN(5) }],
      [ids(2)]: [], // SKIPPED：從未接過流量
      [ids(3)]: [{ timestamp: IN(1) }, { timestamp: IN(2) }, { timestamp: PRE }],
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(queried(calls)).toContain(ids(3))
    expect(r.logVolume[0].error).toBeUndefined()
    expect(total(r)).toBe(1 + 1 + 2) // 003 的兩筆視窗內紀錄有計入，早於起點的不計
  })

  it('某 deployment 讀到早於視窗起點的列後，更舊的 deployment 不再查詢', async () => {
    const { impl, calls } = byDeployment({
      [ids(0)]: [{ timestamp: IN(10) }],
      [ids(1)]: [{ timestamp: IN(5) }, { timestamp: PRE }],
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(queried(calls)).toEqual([ids(0), ids(1)])
    expect(total(r)).toBe(2)
  })

  it('清單查完仍沒有任何 deployment 讀到早於視窗起點的列 → error，不回部分筆數', async () => {
    const { impl, calls } = byDeployment({ [ids(0)]: [{ timestamp: IN(10) }], [ids(3)]: [{ timestamp: IN(1) }] })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(queried(calls)).toEqual([ids(0), ids(1), ids(2), ids(3), ids(4)])
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.logVolume[0]).not.toHaveProperty('hourly')
    expect(r.facts.rejected).toBeUndefined()
  })

  it('deployment 清單為空 → error', async () => {
    const { impl } = byDeployment({}, depsOf())
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.facts.rejected).toBeUndefined()
  })

  it('視窗內總筆數為 0（只讀到早於起點的列）→ error', async () => {
    const { impl } = byDeployment({ [ids(0)]: [{ timestamp: PRE }] })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(r.logVolume[0]).toEqual({ source: 'api-http', error: true })
    expect(r.logVolume[0]).not.toHaveProperty('hourly')
    expect(r.facts.rejected).toBeUndefined()
  })

  it('時間晚於 now 的紀錄不計入，也不產生未來的小時桶', async () => {
    const { impl } = byDeployment({
      [ids(0)]: [{ timestamp: '2026-12-08T23:30:00.000000001Z' }, { timestamp: IN(10) }, { timestamp: PRE }],
    })
    const r = await collectHostedLogs([RAIL], ENV, undefined, NOW2, impl)
    expect(total(r)).toBe(1)
    expect(r.logVolume[0].hourly!.map((h) => h.hour)).toEqual(['2026-12-08T10:00:00.000Z'])
  })
})

describe('collectHostedLogs 乾跑', () => {
  it('讀 fixture 目錄，與線上成功相同形狀，且不呼叫 fetch', async () => {
    const impl = vi.fn() as unknown as typeof fetch
    const r = await collectHostedLogs(SOURCES, {}, DRY_DIR, NOW, impl)
    expect(impl).not.toHaveBeenCalled()
    expect(r.logVolume.map((v) => v.source)).toEqual(['api-http', 'auth'])
    // 兩頁各 151 列，錨點重複減 1；皆在視窗內（第三頁一筆早於視窗起點，不計入）
    expect(r.logVolume[0].hourly!.reduce((n, h) => n + h.count, 0)).toBe(301)
    expect(r.logVolume[1].hourly).toHaveLength(24)
    expect(r.facts.rejected).toBeDefined()
    expect(r.facts.authAttempts).toEqual({ failed: 0, topSources: [] })
  })

  it('缺檔的來源為 error', async () => {
    const r = await collectHostedLogs([{ ...RAIL, name: 'nope' } as HostedLogSource], {}, DRY_DIR, NOW)
    expect(r.logVolume).toEqual([{ source: 'nope', error: true }])
  })

  it('JSON 壞掉或 now 無法解析 → error', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'hl-'))
    writeFileSync(join(dir, 'logs-auth.json'), '{oops')
    writeFileSync(join(dir, 'logs-api-http.json'), JSON.stringify({ now: 'not-a-date', deployments, pages: {} }))
    const r = await collectHostedLogs(SOURCES, {}, dir, NOW)
    expect(r.logVolume.map((v) => v.error)).toEqual([true, true])
  })
})
