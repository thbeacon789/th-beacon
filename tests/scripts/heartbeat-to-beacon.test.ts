import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyIngestSignature } from '@/ingest/hmac'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/heartbeat-to-beacon.sh')

describe('heartbeat-to-beacon.sh', () => {
  let dir: string
  let server: FakeServer

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'))
    server = await startServer(() => ({ json: { ok: true } }))
  })
  afterEach(async () => {
    await server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const env = () => ({
    BEACON_URL: `${server.url}/api/heartbeat`,
    BEACON_SERVICE: 'svc',
    BEACON_SECRET: 'topsecret',
  })
  const body = () => JSON.parse(server.requests[0].body) as Record<string, unknown>

  it('第 5 參數為 diagnosis 檔時 payload 含 diagnosis', async () => {
    const diag = { category: 'env', severity: 'P2', reason: 'r', suggestion: 's', model: 'm' }
    const f = path.join(dir, 'd.json')
    fs.writeFileSync(f, JSON.stringify(diag))
    const r = await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum', f], env())
    expect(r.code).toBe(0)
    expect(body().diagnosis).toEqual(diag)
    expect(body().diagnosisError).toBeUndefined()
  })

  it('第 5 參數為 error 檔時 payload 含 diagnosisError', async () => {
    const f = path.join(dir, 'e.json')
    fs.writeFileSync(f, JSON.stringify({ error: 'wif exchange failed: 401' }))
    const r = await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum', f], env())
    expect(r.code).toBe(0)
    expect(body().diagnosisError).toBe('wif exchange failed: 401')
    expect(body().diagnosis).toBeUndefined()
  })

  it('第 5 參數缺省或檔案不存在時 payload 與舊版相同', async () => {
    await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum'], env())
    await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum', path.join(dir, 'nope.json')], env())
    const junk = path.join(dir, 'junk.json')
    fs.writeFileSync(junk, 'not json{')
    await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum', junk], env())
    expect(server.requests).toHaveLength(3)
    for (const r of server.requests) {
      expect(JSON.parse(r.body)).toEqual({ name: 'daily', status: 'fail', runUrl: 'http://run', summary: 'sum' })
    }
  })

  it('diagnosis 檔含多個 JSON 值時忽略，心跳照送', async () => {
    const f = path.join(dir, 'multi.json')
    fs.writeFileSync(f, '{"category":"env","severity":"P2","reason":"r","suggestion":"s"}\n{"error":"x"}\n')
    const r = await runBash(SCRIPT, ['daily', 'fail', 'http://run', 'sum', f], env())
    expect(r.code).toBe(0)
    expect(server.requests).toHaveLength(1)
    expect(body().diagnosis).toBeUndefined()
    expect(body().diagnosisError).toBeUndefined()
  })

  it('簽章仍可被 verifyIngestSignature 驗過', async () => {
    const f = path.join(dir, 'd.json')
    fs.writeFileSync(f, JSON.stringify({ category: 'app', severity: 'P0', reason: '理由', suggestion: 's' }))
    await runBash(SCRIPT, ['daily', 'fail', 'http://run', '摘要', f], env())
    const req = server.requests[0]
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
      const r = await runBash(SCRIPT, ['nightly', 'pass', 'http://run', '3 筆失敗 é'], {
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
