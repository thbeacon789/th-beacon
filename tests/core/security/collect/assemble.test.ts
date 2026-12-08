import { describe, it, expect } from 'vitest'
import { applyChangesIgnore, assemblePayload, unknownJudgment, type Judgment, type TargetConfig } from '@/core/security/collect/assemble'
import { parseVmDump } from '@/core/security/collect/vm-dump'
import { parseSecurityScanPayload } from '@/core/security/payload'
import { evaluateDeps } from '@/core/security/deps'
import type { ImageDeps, Inventory, LogSourceVolume } from '@/core/security/types'
import { readFileSync } from 'node:fs'

const NONCE = '0123456789abcdef0123456789abcdef'
const vm = parseVmDump(readFileSync(new URL('./fixtures/vm-dump.txt', import.meta.url), 'utf8'), NONCE)
const now = new Date('2026-11-18T22:10:00.000Z')

const judgment: Judgment = {
  checks: {
    ports: { status: 'ok', summary: '僅開放 80、443' },
    updates: { status: 'warn', summary: '5 個待更新' },
    logins: { status: 'ok', summary: '無異常' },
  },
  findings: [{ check: 'updates', key: 'security', severity: 'medium', title: 'openssl 待更新', recommendation: 'apt upgrade' }],
}
const images: ImageDeps[] = [{
  image: 'registry.test/app', digest: 'sha256:' + 'a'.repeat(64), containers: ['app'],
  counts: { critical: 1, high: 0, moderate: 0, low: 0, unscored: 0 },
  packages: [{ name: 'lodash', version: '4.17.20', ecosystem: 'npm', severity: 'critical', ids: ['GHSA-x'] }],
}]
const depsArg = { evaluation: evaluateDeps({ images }), images }
const base = { service: 's', secretEnv: 'X', domains: ['example.com'] }
const certs = [{ domain: 'example.com', notAfter: '2027-01-01T00:00:00.000Z' }]
const exposure = [{
  domain: 'example.com',
  sensitivePaths: [{ path: '/.env', exposed: false }],
  headers: { hsts: true, contentTypeOptions: true, frameProtection: true, csp: true, referrerPolicy: true },
  legacyTls: false,
}]

describe('applyChangesIgnore', () => {
  const inv: Inventory = {
    users: ['alice', 'bot'], admins: ['alice', 'bot'],
    sshKeys: [{ user: 'bot', fingerprint: 'a' }, { user: 'alice', fingerprint: 'b' }],
    scheduled: [], listeners: [], services: [],
  }
  it('剔除忽略帳號及其金鑰', () => {
    const r = applyChangesIgnore(inv, { users: ['bot'] })
    expect(r.users).toEqual(['alice'])
    expect(r.admins).toEqual(['alice'])
    expect(r.sshKeys).toEqual([{ user: 'alice', fingerprint: 'b' }])
  })
  it('未設定時原樣回傳內容', () => {
    expect(applyChangesIgnore(inv, undefined)).toEqual(inv)
    expect(applyChangesIgnore(inv, {})).toEqual(inv)
  })
})

describe('assemblePayload logSources', () => {
  it('設定的 log 來源在 vm.logVolume 缺席時補成 error', () => {
    const target: TargetConfig = {
      ...base, kind: 'vm',
      logSources: [{ name: 'ghost', type: 'journal', unit: 'ghost.service' }, ...vm.logVolume.map((v) => ({ name: v.source, type: 'journal' as const, unit: 'x' }))],
    }
    const p = assemblePayload({ scannedAt: now.toISOString(), target, judgment, certs, exposure, vm })
    expect(p.logVolume).toContainEqual({ source: 'ghost', error: true })
    expect(p.logVolume!.filter((v) => v.source === 'ghost')).toHaveLength(1)
    for (const v of vm.logVolume) expect(p.logVolume!.filter((x) => x.source === v.source)).toHaveLength(1)
  })
})

describe('unknownJudgment', () => {
  it('vm 三項皆 unknown', () => {
    const j = unknownJudgment('vm')
    expect(Object.values(j.checks).map((c) => c.status)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(j.findings).toEqual([])
  })
  it('hosted 的 ports 與 logins 為 na、updates 為 unknown', () => {
    const j = unknownJudgment('hosted')
    expect(j.checks.ports.status).toBe('na')
    expect(j.checks.logins.status).toBe('na')
    expect(j.checks.updates.status).toBe('unknown')
  })
  it('hosted 帶 loginFacts 時 logins 為 unknown，ports 仍為 na', () => {
    const j = unknownJudgment('hosted', { loginFacts: true })
    expect(j.checks.logins).toEqual({ status: 'unknown', summary: '判讀失敗，無法評估' })
    expect(j.checks.ports.status).toBe('na')
    expect(unknownJudgment('hosted').checks.logins.status).toBe('na')
    expect(unknownJudgment('hosted').checks.ports.status).toBe('na')
  })
})

describe('assemblePayload', () => {
  it('vm 的輸出能通過 parseSecurityScanPayload，且套用 changesIgnore、不帶 anomalousHours', () => {
    const target: TargetConfig = { ...base, kind: 'vm', changesIgnore: { users: ['alice'] } }
    const withAnomaly = { ...vm, logVolume: vm.logVolume.map((l) => ({ ...l, anomalousHours: ['2026-11-18T20:00:00Z'] })) }
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment, certs, exposure, vm: withAnomaly, deps: depsArg })
    const r = parseSecurityScanPayload(JSON.parse(JSON.stringify(p)), now)
    expect(r.ok).toBe(true)
    expect(p.kind).toBe('vm')
    expect(p.inventory?.users).toEqual(['deploy'])
    expect(p.inventory?.sshKeys).toEqual([{ user: 'deploy', fingerprint: 'SHA256:aaa' }])
    expect(p.logVolume).toHaveLength(2)
    expect(JSON.stringify(p.logVolume)).not.toContain('anomalousHours')
  })

  it('hosted 的輸出能通過 parseSecurityScanPayload，且省略 logVolume 與 inventory', () => {
    const target: TargetConfig = { ...base, kind: 'hosted' }
    const j = unknownJudgment('hosted')
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment: j, certs, exposure, vm })
    expect('logVolume' in p).toBe(false)
    expect('inventory' in p).toBe(false)
    expect(parseSecurityScanPayload(JSON.parse(JSON.stringify(p)), now).ok).toBe(true)
  })
})

describe('assemblePayload hosted logVolume', () => {
  const railway = { name: 'api', type: 'railway-http' as const, projectId: 'p', environmentId: 'e', serviceId: 's' }
  const auth = { name: 'auth', type: 'supabase-auth' as const, projectRef: 'ref' }
  const run = (target: TargetConfig, hostedLogVolume?: LogSourceVolume[]) =>
    assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment: unknownJudgment('hosted'), certs, exposure, hostedLogVolume })

  it('有設定來源但沒給 hostedLogVolume：每個來源補成 error', () => {
    const p = run({ ...base, kind: 'hosted', logSources: [railway, auth] })
    expect(p.logVolume).toEqual([{ source: 'api', error: true }, { source: 'auth', error: true }])
  })
  it('只給一個來源：缺的補 error，anomalousHours 被剝除，且通過驗證且無 inventory/deps', () => {
    const given: LogSourceVolume = { source: 'api', hourly: [{ hour: '2026-11-18T20:00:00.000Z', count: 5 }], anomalousHours: ['2026-11-18T20:00:00.000Z'] }
    const p = run({ ...base, kind: 'hosted', logSources: [railway, auth] }, [given])
    expect(p.logVolume).toEqual([
      { source: 'api', hourly: [{ hour: '2026-11-18T20:00:00.000Z', count: 5 }] },
      { source: 'auth', error: true },
    ])
    expect('inventory' in p).toBe(false)
    expect('deps' in p).toBe(false)
    expect(parseSecurityScanPayload(JSON.parse(JSON.stringify(p)), now).ok).toBe(true)
  })
  it('沒有 logSources（含空陣列）：省略 logVolume，即使有給 hostedLogVolume', () => {
    const given: LogSourceVolume[] = [{ source: 'api', hourly: [] }]
    expect('logVolume' in run({ ...base, kind: 'hosted' }, given)).toBe(false)
    expect('logVolume' in run({ ...base, kind: 'hosted', logSources: [] }, given)).toBe(false)
  })
  it('hosted 帶 logins warn 與 logVolume 通過驗證', () => {
    const j = unknownJudgment('hosted', { loginFacts: true })
    j.checks.logins = { status: 'warn', summary: '有失敗登入' }
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target: { ...base, kind: 'hosted', logSources: [auth] }, judgment: j, certs, exposure, hostedLogVolume: [{ source: 'auth', hourly: [] }] })
    expect(parseSecurityScanPayload(JSON.parse(JSON.stringify(p)), now).ok).toBe(true)
  })
})

describe('assemblePayload deps', () => {
  it('vm 帶 deps：寫入 checks.deps、payload.deps 與 deps findings，且通過驗證', () => {
    const target: TargetConfig = { ...base, kind: 'vm' }
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment, certs, exposure, vm, deps: depsArg })
    expect(p.checks.deps).toEqual(depsArg.evaluation.check)
    expect(p.checks.deps?.status).toBe('bad')
    expect(p.deps).toEqual(images)
    expect(depsArg.evaluation.findings.length).toBeGreaterThan(0)
    for (const f of depsArg.evaluation.findings) expect(p.findings).toContainEqual(f)
    expect(p.findings).toContainEqual(judgment.findings[0])
    expect(parseSecurityScanPayload(JSON.parse(JSON.stringify(p)), now).ok).toBe(true)
  })
  it('合計超過 MAX_FINDINGS 時截判讀 findings、保留 deps findings，且通過驗證', () => {
    const target: TargetConfig = { ...base, kind: 'vm' }
    const many: Judgment = {
      ...judgment,
      findings: Array.from({ length: 30 }, (_, i) => ({ check: 'updates' as const, key: `security:pkg${i}`, severity: 'low' as const, title: `t${i}`, recommendation: 'r' })),
    }
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment: many, certs, exposure, vm, deps: depsArg })
    expect(p.findings).toHaveLength(30)
    for (const f of depsArg.evaluation.findings) expect(p.findings).toContainEqual(f)
    expect(parseSecurityScanPayload(p, now).ok).toBe(true)
  })

  it('hosted 傳了 deps 也不寫入', () => {
    const target: TargetConfig = { ...base, kind: 'hosted' }
    const p = assemblePayload({ scannedAt: '2026-11-18T22:00:00.000Z', target, judgment: unknownJudgment('hosted'), certs, exposure, vm, deps: depsArg })
    expect('deps' in p).toBe(false)
    expect('deps' in p.checks).toBe(false)
    expect(p.findings).toEqual([])
  })
})
