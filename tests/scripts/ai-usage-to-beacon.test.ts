import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyIngestSignature } from '@/ingest/hmac'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/ai-usage-to-beacon.sh')

describe('ai-usage-to-beacon.sh', () => {
  let server: FakeServer
  let status = 201

  beforeEach(async () => {
    status = 201
    server = await startServer(() => ({ status, json: { ok: true } }))
  })
  afterEach(async () => {
    await server.close().catch(() => {})
  })

  const env = (over: Record<string, string> = {}) => ({
    BEACON_URL: `${server.url}/api/ai-usage`,
    BEACON_SERVICE: 'svc',
    BEACON_SECRET: 'topsecret',
    ...over,
  })

  it('ci_docs 0.95 → body 恰為 {source,costUsd} 且簽章可驗', async () => {
    const r = await runBash(SCRIPT, ['ci_docs', '0.95'], env())
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(1)
    const req = server.requests[0]
    expect(req.method).toBe('POST')
    expect(req.path).toBe('/api/ai-usage')
    expect(JSON.parse(req.body)).toEqual({ source: 'ci_docs', costUsd: 0.95 })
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

  it.each(['', 'abc', '-1', '1000000', '1e3x'])('cost 為 %j → 零請求、exit 0', async (cost) => {
    const r = await runBash(SCRIPT, ['ci_docs', cost], env())
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(0)
  })

  it('server 回 500 → exit 0', async () => {
    status = 500
    const r = await runBash(SCRIPT, ['ci_docs', '1.2'], env())
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(1)
  })

  it('server 已關閉 → exit 0', async () => {
    const e = env()
    await server.close()
    const r = await runBash(SCRIPT, ['ci_docs', '1.2'], e)
    expect(r.code).toBe(0)
  })

  it('缺 BEACON_SECRET → 零請求、exit 0', async () => {
    const r = await runBash(SCRIPT, ['ci_docs', '1.2'], env({ BEACON_SECRET: '' }))
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(0)
  })

  it('參數個數錯誤 → exit 2', async () => {
    const r = await runBash(SCRIPT, ['ci_docs'], env())
    expect(r.code).toBe(2)
  })
})
