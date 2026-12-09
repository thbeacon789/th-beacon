import { createHmac } from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseSecurityScanPayload } from '@/core/security/payload'
import { startServer, type FakeServer, type Handler } from './helpers'

const ROOT = path.resolve(__dirname, '../..')
const SCAN = path.join(ROOT, 'scripts/security/scan.mts')
const FIX = path.join(__dirname, 'fixtures/security')
const SECRET = 'test-secret-value-9f3a'

const VM_TARGET = {
  service: 'vmsvc', secretEnv: 'X', kind: 'vm', domains: ['app.example.test'],
  expectedPublicPorts: [80, 443], changesIgnore: { users: ['alice'] },
}
const HOSTED_TARGET = { service: 'hostedsvc', secretEnv: 'X', kind: 'hosted', domains: ['www.example.test'] }
const LOG_SOURCES = [
  { name: 'api-http', type: 'railway-http', projectId: 'p', environmentId: 'e', serviceId: 's' },
  { name: 'auth', type: 'supabase-auth', projectRef: 'r' },
]
const HOSTED_LOGS_TARGET = { ...HOSTED_TARGET, service: 'hostedlogs', logSources: LOG_SOURCES }
const BAD_SOURCE_TARGET = {
  ...HOSTED_TARGET, service: 'badsource', logSources: [{ name: 'x', type: 'journal', unit: 'ssh' }],
}
const FAKE_TOKENS = { RAILWAY_LOG_TOKEN: 'fake-railway-token-7c1e', SUPABASE_LOG_TOKEN: 'fake-supabase-token-4b8d' }

interface Run { code: number | null; stdout: string; stderr: string }

describe('scripts/security/scan.mts', () => {
  let dir: string
  let server: FakeServer | undefined

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secscan-'))
    fs.writeFileSync(path.join(dir, 'targets.json'), JSON.stringify([VM_TARGET, HOSTED_TARGET, HOSTED_LOGS_TARGET, BAD_SOURCE_TARGET]))
  })
  afterEach(async () => {
    await server?.close()
    server = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const start = async (h: Handler) => (server = await startServer(h))
  const okHandler: Handler = () => ({ status: 201, json: { id: 'x' } })

  function run(args: string[], env: Record<string, string> = {}): Promise<Run> {
    return new Promise((resolve) => {
      execFile(
        'node', [SCAN, ...args],
        {
          cwd: ROOT,
          env: {
            PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
            SECURITY_TARGETS_FILE: path.join(dir, 'targets.json'),
            BEACON_URL: server?.url ?? 'http://127.0.0.1:9', BEACON_SECRET: SECRET,
            ...env,
          },
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
          resolve({ code, stdout, stderr })
        },
      )
    })
  }

  /** 複製 fixture 到暫存目錄以便刪改檔案 */
  function fixture(name: 'vm' | 'hosted' | 'hosted-logs', mutate?: (d: string) => void): string {
    const d = path.join(dir, `fx-${name}`)
    fs.cpSync(path.join(FIX, name), d, { recursive: true })
    mutate?.(d)
    return d
  }

  const scans = () => server!.requests.filter((r) => r.path === '/api/security-scan')
  const usages = () => server!.requests.filter((r) => r.path === '/api/ai-usage')

  it('未知的 target exit 2', async () => {
    await start(okHandler)
    const r = await run(['--target', 'nope', '--dry-run', fixture('vm')])
    expect(r.code).toBe(2)
    expect(server!.requests).toHaveLength(0)
  })

  it('vm 乾跑：payload 可通過驗證，簽章正確，exit 0', async () => {
    await start(okHandler)
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')])
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(scans()).toHaveLength(1)
    const req = scans()[0]
    expect(req.headers['x-beacon-service']).toBe('vmsvc')
    const ts = req.headers['x-beacon-timestamp'] as string
    const expected = createHmac('sha256', SECRET).update(`${ts}.${req.body}`).digest('hex')
    expect(req.headers['x-beacon-signature']).toBe(`sha256=${expected}`)

    const body = JSON.parse(req.body)
    const parsed = parseSecurityScanPayload(body, new Date())
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
    expect(body.kind).toBe('vm')
    expect(body.inventory.users).not.toContain('alice')
    expect(body.inventory.users).toContain('deploy')
    expect(body.inventory.sshKeys.map((k: { user: string }) => k.user)).not.toContain('alice')
    expect(body.checks.updates.status).toBe('warn')
  })

  const BACKEND_HEX = 'b1'.repeat(32)

  it('vm 乾跑：deps 依映像檔 fixture 判燈（caddy critical → bad），backend 帶 api 與 worker', async () => {
    await start(okHandler)
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')])
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const body = JSON.parse(scans()[0].body)
    expect(body.checks.deps.status).toBe('bad')
    expect(body.deps).toHaveLength(2)
    const backend = body.deps.find((d: { digest: string }) => d.digest === `sha256:${BACKEND_HEX}`)
    expect(backend.containers).toEqual(['api', 'worker'])
    expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
  })

  it('images 區段 ERROR：deps 為 unknown，其他檢查照常推送，exit 1', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => {
      const p = path.join(x, 'vm-dump.txt')
      const text = fs.readFileSync(p, 'utf8')
      const re = /(@@BEACON:0{32}:images@@\n)[\s\S]*?(?=@@BEACON:0{32}:log:nginx@@)/
      expect(re.test(text)).toBe(true)
      fs.writeFileSync(p, text.replace(re, '$1ERROR\n'))
    })
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    expect(scans()).toHaveLength(1)
    const body = JSON.parse(scans()[0].body)
    expect(body.checks.deps.status).toBe('unknown')
    expect(body.checks.updates.status).toBe('warn')
    expect(body.deps).toEqual([])
  })

  it('某映像檔 fixture 缺失：該映像檔帶 error，快照仍推送，exit 1', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => fs.rmSync(path.join(x, 'osv', `${BACKEND_HEX}.json`)))
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    expect(scans()).toHaveLength(1)
    const body = JSON.parse(scans()[0].body)
    const backend = body.deps.find((x: { digest: string }) => x.digest === `sha256:${BACKEND_HEX}`)
    expect(backend.error).toBe('fixture 不存在')
    expect(body.checks.deps.status).toBe('bad')
  })

  it('deps 欄位驗證失敗：歸咎 deps 而非判讀（判讀三項不被洗成 unknown）', async () => {
    await start(okHandler)
    // 51 個映像檔超過 payload 上限 50；改成 deps 的 error 後仍超過，所以不會推送，
    // 重點是錯誤訊息指向 deps、不拿判讀開刀
    const d = fixture('vm', (x) => {
      const p = path.join(x, 'vm-dump.txt')
      const text = fs.readFileSync(p, 'utf8')
      const extra = Array.from({ length: 51 }, (_, i) => `c${i}\timg${i}:1\tsha256:${String(i).padStart(2, '0').repeat(32)}\timg${i}@sha256:${String(i).padStart(2, '0').repeat(32)}`).join('\n')
      fs.writeFileSync(p, text.replace(/(@@BEACON:0{32}:images@@\n)/, `$1${extra}\n`))
    })
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.stderr).toContain('deps 輸出未通過驗證')
    expect(r.stderr).not.toContain('判讀輸出未通過驗證')
    expect(r.code).toBe(1)
  })

  it('hosted 乾跑：payload 不含 deps', async () => {
    await start(okHandler)
    await run(['--target', 'hostedsvc', '--dry-run', fixture('hosted')])
    const body = JSON.parse(scans()[0].body)
    expect(body).not.toHaveProperty('deps')
    expect(body.checks).not.toHaveProperty('deps')
  })

  it('判讀輸出有空白 title：仍推送快照（憑證與暴露面保留），三項為 unknown，exit 1', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => {
      const p = path.join(x, 'judgment.json')
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      j.findings[0].title = '   '
      fs.writeFileSync(p, JSON.stringify(j))
    })
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code, r.stdout + r.stderr).toBe(1)
    expect(scans()).toHaveLength(1)
    const body = JSON.parse(scans()[0].body)
    for (const k of ['ports', 'updates', 'logins']) expect(body.checks[k].status).toBe('unknown')
    // 判讀 findings 被清空；deps 的 findings 由排程端確定性產生，不受影響
    expect(body.findings.filter((f: { check: string }) => f.check !== 'deps')).toEqual([])
    expect(body.certs.length).toBeGreaterThan(0)
    expect(body.exposure.length).toBeGreaterThan(0)
    expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
  })

  it('輸出不含 BEACON_SECRET', async () => {
    await start(okHandler)
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')])
    expect(r.stdout + r.stderr).not.toContain(SECRET)
  })

  it('vm 乾跑且判讀成功時另送 source 為 ci_security 的 ai-usage', async () => {
    await start(okHandler)
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')])
    expect(r.code).toBe(0)
    expect(usages()).toHaveLength(1)
    expect(JSON.parse(usages()[0].body)).toEqual({
      source: 'ci_security', model: 'claude-sonnet-5-5', inputTokens: 1200, outputTokens: 300,
    })
    expect(usages()[0].headers['x-beacon-service']).toBe('vmsvc')
  })

  it('判讀失敗（無 judgment.json）：仍推快照，三項為 unknown，exit 1，不送 ai-usage', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => fs.rmSync(path.join(x, 'judgment.json')))
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    expect(scans()).toHaveLength(1)
    const body = JSON.parse(scans()[0].body)
    for (const k of ['ports', 'updates', 'logins']) expect(body.checks[k].status).toBe('unknown')
    expect(usages()).toHaveLength(0)
  })

  it('hosted 乾跑：不含 logVolume 與 inventory，ports 與 logins 為 na', async () => {
    await start(okHandler)
    const r = await run(['--target', 'hostedsvc', '--dry-run', fixture('hosted')])
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const body = JSON.parse(scans()[0].body)
    expect(body.kind).toBe('hosted')
    expect(body).not.toHaveProperty('logVolume')
    expect(body).not.toHaveProperty('inventory')
    expect(body.checks.ports.status).toBe('na')
    expect(body.checks.logins.status).toBe('na')
    expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
  })

  it('beacon 回 401 時 exit 1', async () => {
    await start(() => ({ status: 401, json: { error: 'unauthorized' } }))
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')])
    expect(r.code).toBe(1)
    expect(usages()).toHaveLength(0)
  })

  it('vm-dump 缺必要區段視為收集失敗：exit 1 且不推快照', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => {
      const p = path.join(x, 'vm-dump.txt')
      const text = fs.readFileSync(p, 'utf8')
      // 移除 sshd 區段標記，使該區段缺漏
      fs.writeFileSync(p, text.replace('@@BEACON:00000000000000000000000000000000:sshd@@\n', ''))
    })
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('sshd')
    expect(scans()).toHaveLength(0)
  })

  it('外部檢查不完整（有 exposure 無 cert）：仍推送快照但 exit 1', async () => {
    await start(okHandler)
    const d = fixture('vm', (x) => {
      const p = path.join(x, 'external.json')
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      j.certs = []
      fs.writeFileSync(p, JSON.stringify(j))
    })
    const r = await run(['--target', 'vmsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    expect(scans()).toHaveLength(1)
    expect(r.stderr).toContain('app.example.test')
  })

  it('hosted 的 audit 失敗（無 audit.json）：推快照、updates 為「相依套件稽核失敗」、exit 1', async () => {
    await start(okHandler)
    const d = fixture('hosted', (x) => fs.rmSync(path.join(x, 'audit.json')))
    const r = await run(['--target', 'hostedsvc', '--dry-run', d])
    expect(r.code).toBe(1)
    const body = JSON.parse(scans()[0].body)
    expect(body.checks.updates).toEqual({ status: 'unknown', summary: '相依套件稽核失敗' })
  })

  describe('hosted 帶 logSources', () => {
    const runLogs = (d: string) => run(['--target', 'hostedlogs', '--dry-run', d], FAKE_TOKENS)

    it('兩個來源都讀得到：logVolume 兩筆、logins 非 na、ports 為 na，payload 通過驗證', async () => {
      await start(okHandler)
      const r = await runLogs(fixture('hosted-logs'))
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const body = JSON.parse(scans()[0].body)
      expect(body.logVolume).toHaveLength(2)
      expect(body.checks.logins.status).not.toBe('na')
      expect(body.checks.ports.status).toBe('na')
      expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
    })

    it('一個來源讀不到：該來源 error，另一個正常，exit 0，判讀為 ok 時 logins 改為 unknown「部分來源讀不到」', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => fs.rmSync(path.join(x, 'logs-auth.json')))
      const r = await runLogs(d)
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const body = JSON.parse(scans()[0].body)
      const auth = body.logVolume.find((v: { source: string }) => v.source === 'auth')
      const api = body.logVolume.find((v: { source: string }) => v.source === 'api-http')
      expect(auth.error).toBe(true)
      expect(api.error).toBeUndefined()
      expect(body.checks.logins).toEqual({ status: 'unknown', summary: '部分來源讀不到' })
      expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
    })

    it('一個來源讀不到但判讀為 warn：保留 warn 與原 summary', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => {
        fs.rmSync(path.join(x, 'logs-auth.json'))
        const p = path.join(x, 'judgment.json')
        const j = JSON.parse(fs.readFileSync(p, 'utf8'))
        j.checks.logins = { status: 'warn', summary: '被拒請求集中於少數來源' }
        fs.writeFileSync(p, JSON.stringify(j))
      })
      const r = await runLogs(d)
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const body = JSON.parse(scans()[0].body)
      expect(body.checks.logins).toEqual({ status: 'warn', summary: '被拒請求集中於少數來源' })
    })

    it('所有來源都讀得到：logins 保留判讀的 ok', async () => {
      await start(okHandler)
      const r = await runLogs(fixture('hosted-logs'))
      expect(r.code, r.stdout + r.stderr).toBe(0)
      expect(JSON.parse(scans()[0].body).checks.logins.status).toBe('ok')
    })

    it('稽核正常但兩個來源都讀不到：logins 為 unknown「來源讀不到」，updates 照常判讀', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => {
        fs.rmSync(path.join(x, 'logs-auth.json'))
        fs.rmSync(path.join(x, 'logs-api-http.json'))
      })
      const r = await runLogs(d)
      expect(r.code, r.stdout + r.stderr).toBe(0)
      const body = JSON.parse(scans()[0].body)
      expect(body.checks.logins).toEqual({ status: 'unknown', summary: '來源讀不到' })
      expect(body.checks.updates.status).not.toBe('unknown')
      expect(parseSecurityScanPayload(body, new Date()).ok).toBe(true)
    })

    it('稽核失敗且有 log：updates 為 unknown＋稽核失敗，logins 取判讀結果', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => fs.rmSync(path.join(x, 'audit.json')))
      const r = await runLogs(d)
      expect(r.code).toBe(1)
      const body = JSON.parse(scans()[0].body)
      expect(body.checks.updates).toEqual({ status: 'unknown', summary: '相依套件稽核失敗' })
      expect(body.checks.logins.status).not.toBe('unknown')
      expect(body.checks.logins.status).not.toBe('na')
    })

    it('稽核失敗且兩個來源都讀不到：updates 為 unknown＋稽核失敗，logins 為 unknown「來源讀不到」', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => {
        fs.rmSync(path.join(x, 'audit.json'))
        fs.rmSync(path.join(x, 'logs-auth.json'))
        fs.rmSync(path.join(x, 'logs-api-http.json'))
      })
      const r = await runLogs(d)
      expect(r.code).toBe(1)
      const body = JSON.parse(scans()[0].body)
      expect(body.checks.updates).toEqual({ status: 'unknown', summary: '相依套件稽核失敗' })
      expect(body.checks.logins).toEqual({ status: 'unknown', summary: '來源讀不到' })
    })

    it('判讀失敗（無 judgment.json）：logins 為 unknown 而非 na，exit 1', async () => {
      await start(okHandler)
      const d = fixture('hosted-logs', (x) => fs.rmSync(path.join(x, 'judgment.json')))
      const r = await runLogs(d)
      expect(r.code).toBe(1)
      const body = JSON.parse(scans()[0].body)
      expect(body.checks.logins.status).toBe('unknown')
      expect(body.checks.updates.status).toBe('unknown')
    })

    it('輸出不含權杖與 fixture 內的 IP', async () => {
      await start(okHandler)
      const r = await runLogs(fixture('hosted-logs'))
      const out = r.stdout + r.stderr
      for (const t of Object.values(FAKE_TOKENS)) expect(out).not.toContain(t)
      expect(out).not.toContain('203.0.113.')
    })

    it('logSources 含不支援的 type：exit 2，stderr 提到來源名稱，不推送', async () => {
      await start(okHandler)
      const r = await run(['--target', 'badsource', '--dry-run', fixture('hosted-logs')], FAKE_TOKENS)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain("'x'")
      expect(server!.requests).toHaveLength(0)
    })
  })

  it('缺 BEACON_SECRET 時 exit 2 且不推送', async () => {
    await start(okHandler)
    const r = await run(['--target', 'vmsvc', '--dry-run', fixture('vm')], { BEACON_SECRET: '' })
    expect(r.code).toBe(2)
    expect(server!.requests).toHaveLength(0)
  })
})
