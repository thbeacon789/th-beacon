import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyIngestSignature } from '@/ingest/hmac'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/report-to-beacon.sh')

describe('report-to-beacon.sh', () => {
  let server: FakeServer

  beforeEach(async () => {
    server = await startServer(() => ({ json: { ok: true } }))
  })
  afterEach(async () => {
    await server.close()
  })

  const env = () => ({
    BEACON_URL: `${server.url}/api/ingest`,
    BEACON_SERVICE: 'svc',
    BEACON_SECRET: 'topsecret',
  })
  const body = () => JSON.parse(server.requests[0].body) as Record<string, unknown>

  it('第 4 參數有值時 metadata 含 summary', async () => {
    const r = await runBash(SCRIPT, ['m', '', 'payment_error', '本輪出現 3 次'], env())
    expect(r.code).toBe(0)
    expect(body()).toEqual({
      message: 'm',
      errorType: 'payment_error',
      level: 'error',
      metadata: { summary: '本輪出現 3 次' },
    })
  })

  it('runUrl 與 summary 並存', async () => {
    const r = await runBash(SCRIPT, ['m', 'http://run', 'x', 's'], env())
    expect(r.code).toBe(0)
    expect(body().metadata).toEqual({ runUrl: 'http://run', summary: 's' })
  })

  it('省略第 4 參數時 payload 與舊版相同，簽章可驗', async () => {
    const r = await runBash(SCRIPT, ['m', 'http://run'], env())
    expect(r.code).toBe(0)
    const req = server.requests[0]
    // 比對原始字串：舊版 payload 要逐位元組相同（含鍵順序）
    expect(req.body).toBe('{"message":"m","errorType":"test_failure","level":"error","metadata":{"runUrl":"http://run"}}')
    const res = verifyIngestSignature({
      secret: 'topsecret',
      rawBody: req.body,
      timestamp: String(req.headers['x-beacon-timestamp']),
      signature: String(req.headers['x-beacon-signature']),
      now: new Date(),
    })
    expect(res).toEqual({ ok: true })
  })

  it('金鑰不出現在簽章指令的命令列參數，且不受 PERL_UNICODE 影響', async () => {
    // PATH 最前面放 perl／openssl 的包裝器：記下收到的參數，再轉呼叫真的。
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'argv-spy-'))
    const seen = path.join(bin, 'argv.txt')
    for (const tool of ['perl', 'openssl']) {
      const real = execSync(`command -v ${tool}`, { shell: '/bin/sh' }).toString().trim()
      fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${seen}"\nexec "${real}" "$@"\n`, { mode: 0o755 })
    }
    try {
      const r = await runBash(SCRIPT, ['付款失敗 é', 'http://run'], {
        ...env(),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        PERL_UNICODE: 'SD',
      })
      expect(r.code).toBe(0)
      const argv = fs.readFileSync(seen, 'utf8')
      expect(argv).toContain('perl ')
      expect(argv).not.toContain('topsecret')
      const req = server.requests[0]
      expect(
        verifyIngestSignature({
          secret: 'topsecret',
          rawBody: req.body,
          timestamp: String(req.headers['x-beacon-timestamp']),
          signature: String(req.headers['x-beacon-signature']),
          now: new Date(),
        }),
      ).toEqual({ ok: true })
    } finally {
      fs.rmSync(bin, { recursive: true, force: true })
    }
  })
})
