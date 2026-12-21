import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyIngestSignature } from '@/ingest/hmac'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/docs-pr-to-beacon.sh')
const PR = 'https://github.com/trustnel/trustnel/pull/12'
const RUN = 'https://github.com/thbeacon789/th-beacon/actions/runs/42'

describe('docs-pr-to-beacon.sh', () => {
  let server: FakeServer
  let status = 201

  beforeEach(async () => {
    status = 201
    server = await startServer(() => ({ status, json: { notified: true } }))
  })
  afterEach(async () => {
    await server.close().catch(() => {})
  })

  const env = (over: Record<string, string> = {}) => ({
    BEACON_URL: `${server.url}/api/docs-pr`,
    BEACON_SERVICE: 'svc',
    BEACON_SECRET: 'topsecret',
    ...over,
  })

  it('prUrl＋runUrl → body 恰為 {prUrl,runUrl} 且簽章可驗', async () => {
    const r = await runBash(SCRIPT, [PR, RUN], env())
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(1)
    const req = server.requests[0]
    expect(req.method).toBe('POST')
    expect(req.path).toBe('/api/docs-pr')
    expect(JSON.parse(req.body)).toEqual({ prUrl: PR, runUrl: RUN })
    expect(req.headers['x-beacon-service']).toBe('svc')
    expect(
      verifyIngestSignature({
        secret: 'topsecret',
        rawBody: req.body,
        timestamp: String(req.headers['x-beacon-timestamp']),
        signature: String(req.headers['x-beacon-signature']),
        now: new Date(),
      }),
    ).toEqual({ ok: true })
  })

  it('不給 runUrl → body 只有 prUrl', async () => {
    await runBash(SCRIPT, [PR], env())
    expect(JSON.parse(server.requests[0].body)).toEqual({ prUrl: PR })
  })

  it.each(['', 'abc', 'http://github.com/o/r/pull/1', 'https://github.com/o/r/pull/1 x', 'https://evil.example/o/r/pull/1', '乾跑：已 commit'])(
    'prUrl 為 %j → 零請求、exit 0',
    async (pr) => {
      const r = await runBash(SCRIPT, [pr, RUN], env())
      expect(r.code).toBe(0)
      expect(server.requests).toHaveLength(0)
    },
  )

  it('server 回 500／已關閉 → exit 0', async () => {
    status = 500
    expect((await runBash(SCRIPT, [PR, RUN], env())).code).toBe(0)
    const e = env()
    await server.close()
    expect((await runBash(SCRIPT, [PR, RUN], e)).code).toBe(0)
  })

  it.each([307, 404])('server 回 %i → exit 0 且印出狀態碼（端點未部署時看得出原因）', async (code) => {
    status = code
    const r = await runBash(SCRIPT, [PR, RUN], env())
    expect(r.code).toBe(0)
    expect(r.stderr).toContain(`HTTP ${code}`)
  })

  it('缺 BEACON_SECRET → 零請求、exit 0', async () => {
    const r = await runBash(SCRIPT, [PR, RUN], env({ BEACON_SECRET: '' }))
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(0)
  })

  it('參數個數錯誤 → exit 2', async () => {
    expect((await runBash(SCRIPT, [], env())).code).toBe(2)
    expect((await runBash(SCRIPT, [PR, RUN, 'x'], env())).code).toBe(2)
  })
})
