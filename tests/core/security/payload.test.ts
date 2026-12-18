import { describe, it, expect } from 'vitest'
import { parseSecurityScanPayload } from '@/core/security/payload'

const now = new Date('2026-11-18T22:10:00.000Z')

function validVm(): Record<string, unknown> {
  return {
    scannedAt: '2026-11-18T22:00:00.000Z',
    kind: 'vm',
    checks: {
      ports: { status: 'ok', summary: '僅開放 22、443' },
      updates: { status: 'warn', summary: '3 個待更新套件' },
      logins: { status: 'na', summary: '' },
      deps: { status: 'na', summary: '' },
    },
    deps: [],
    findings: [
      { check: 'updates', key: 'security', severity: 'medium', title: 'openssl 待更新', recommendation: '執行 apt upgrade' },
    ],
    certs: [{ domain: 'example.com', notAfter: '2027-01-01T00:00:00.000Z' }],
    exposure: [
      {
        domain: 'example.com',
        sensitivePaths: [{ path: '/.env', exposed: false }],
        headers: { hsts: true, contentTypeOptions: true, frameProtection: true, csp: false, referrerPolicy: true },
        legacyTls: false,
      },
    ],
    logVolume: [
      { source: 'nginx', hourly: [{ hour: '2026-11-18T21:00:00.000Z', count: 120 }] },
      { source: 'auth', error: true },
    ],
    inventory: {
      users: ['alice'],
      admins: ['alice'],
      sshKeys: [{ user: 'alice', fingerprint: 'SHA256:abc' }],
      scheduled: [{ location: '/etc/crontab', schedule: '0 * * * *', executable: '/usr/bin/backup', hash: 'deadbeef' }],
      listeners: [{ proto: 'tcp', port: 22, process: 'sshd' }],
      services: ['nginx'],
    },
  }
}

function bad(mutate: (p: Record<string, any>) => void) {
  const p = validVm()
  mutate(p)
  return parseSecurityScanPayload(p, now)
}

describe('parseSecurityScanPayload', () => {
  it('接受完整的 vm payload', () => {
    expect(parseSecurityScanPayload(validVm(), now)).toEqual({ ok: true, value: validVm() })
  })

  it('findings 帶合法 key 時保留且無 keyFallback', () => {
    const r = parseSecurityScanPayload(validVm(), now)
    expect(r.ok && r.value.findings[0]).toEqual(expect.objectContaining({ key: 'security' }))
    expect(r.ok && 'keyFallback' in r.value.findings[0]).toBe(false)
  })

  it('findings 缺 key 或 key 不合法時不回 422，退回 _fallback', () => {
    for (const k of [undefined, 'kernel']) {
      const p = validVm()
      ;(p.findings as any[])[0].key = k
      const r = parseSecurityScanPayload(p, now)
      expect(r.ok).toBe(true)
      expect(r.ok && r.value.findings[0]).toMatchObject({ key: '_fallback', keyFallback: true })
    }
  })

  it('deps 發現的 key 接受 image-missing:<repository>', () => {
    const p = validVm()
    ;(p.findings as any[])[0] = { ...(p.findings as any[])[0], check: 'deps', key: 'image-missing:reg.io/p/app' }
    const r = parseSecurityScanPayload(p, now)
    expect(r.ok && r.value.findings[0]).toMatchObject({ key: 'image-missing:reg.io/p/app' })
    expect(r.ok && r.value.findings[0].keyFallback).not.toBe(true)
  })
  it('exposure html：布林保留、缺省無此欄、非布林 422', () => {
    const withHtml = (v: unknown) => {
      const p = validVm()
      ;(p.exposure as any[])[0].html = v
      return parseSecurityScanPayload(p, now)
    }
    const ok = withHtml(false)
    expect(ok.ok && ok.value.exposure[0].html).toBe(false)
    const none = parseSecurityScanPayload(validVm(), now)
    expect(none.ok && 'html' in none.value.exposure[0]).toBe(false)
    expect(withHtml('yes').ok).toBe(false)
  })
  it('exposure probeErrors：合法保留、缺省無此欄、負數或非整數 422', () => {
    const withPe = (v: unknown) => {
      const p = validVm()
      ;(p.exposure as any[])[0].probeErrors = v
      return parseSecurityScanPayload(p, now)
    }
    const ok = withPe(2)
    expect(ok.ok && ok.value.exposure[0].probeErrors).toBe(2)
    const none = parseSecurityScanPayload(validVm(), now)
    expect(none.ok && 'probeErrors' in none.value.exposure[0]).toBe(false)
    expect(withPe(-1).ok).toBe(false)
    expect(withPe(1.5).ok).toBe(false)
  })

  it('接受省略 logVolume 與 inventory 的 hosted payload', () => {
    const p = validVm()
    p.kind = 'hosted'
    p.checks = {
      ports: { status: 'na', summary: '' },
      updates: { status: 'ok', summary: '無待更新' },
      logins: { status: 'na', summary: '' },
    }
    delete p.logVolume
    delete p.inventory
    delete p.deps
    delete (p.checks as Record<string, unknown>).deps
    expect(parseSecurityScanPayload(p, now).ok).toBe(true)
  })

  it('接受帶 logVolume 且 logins 為 warn 的 hosted payload', () => {
    const p = validVm()
    p.kind = 'hosted'
    p.checks = {
      ports: { status: 'na', summary: '' },
      updates: { status: 'ok', summary: '無待更新' },
      logins: { status: 'warn', summary: '有失敗登入' },
    }
    p.logVolume = [{ source: 'auth', hourly: [{ hour: '2026-11-18T08:00:00.000Z', count: 3 }] }]
    delete p.inventory
    delete p.deps
    expect(parseSecurityScanPayload(p, now).ok).toBe(true)
  })

  it('拒絕非物件', () => {
    expect(parseSecurityScanPayload([], now)).toEqual({ ok: false, errors: ['payload 必須是 JSON 物件'] })
    expect(parseSecurityScanPayload(null, now)).toEqual({ ok: false, errors: ['payload 必須是 JSON 物件'] })
  })

  it('拒絕未來時間的 scannedAt', () => {
    expect(bad((p) => { p.scannedAt = '2026-11-18T22:30:00.000Z' }).ok).toBe(false)
  })

  it('scannedAt 不得早於現在超過 2 小時（恰 2 小時可）', () => {
    expect(bad((p) => { p.scannedAt = '2026-11-18T20:10:00.000Z' }).ok).toBe(true)
    const r = bad((p) => { p.scannedAt = '2026-11-18T20:09:59.000Z' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join()).toContain('2 小時')
  })

  it('日期須為帶時區的 ISO 8601：scannedAt／notAfter／hour 都拒絕寬鬆字串', () => {
    for (const v of ['1', '2026', '2026-11-18', '2026-11-18T22:00:00', 'Nov 18 2026 22:00 UTC', ' 2026-11-18T22:00:00Z']) {
      expect(bad((p) => { p.scannedAt = v }).ok, `scannedAt=${v}`).toBe(false)
      expect(bad((p) => { p.certs[0].notAfter = v }).ok, `notAfter=${v}`).toBe(false)
      expect(bad((p) => { p.logVolume[0].hourly[0].hour = v }).ok, `hour=${v}`).toBe(false)
    }
    expect(bad((p) => { p.scannedAt = '2026-11-18T22:00:00Z' }).ok).toBe(true)
    expect(bad((p) => { p.scannedAt = '2026-11-18T22:00:00+08:00' }).ok).toBe(false) // 14:00Z，已超過 2 小時
    expect(bad((p) => { p.scannedAt = '2026-11-19T06:00:00+08:00' }).ok).toBe(true) // 22:00Z
    expect(bad((p) => { p.certs[0].notAfter = '2027-01-01T00:00:00+08:00' }).ok).toBe(true)
  })

  it('接受 10 分鐘內的時鐘偏差', () => {
    expect(bad((p) => { p.scannedAt = '2026-11-18T22:15:00.000Z' }).ok).toBe(true)
  })

  it('拒絕無法解析的 scannedAt', () => {
    expect(bad((p) => { p.scannedAt = 'nope' }).ok).toBe(false)
  })

  it('憑證的 trusted／error 選填欄位：接受合法值，拒絕型別錯誤', () => {
    const r = bad((p) => { p.certs = [{ domain: 'a.com', notAfter: '2027-01-01T00:00:00.000Z', trusted: false, error: ' DEPTH_ZERO_SELF_SIGNED_CERT ' }] })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.certs[0]).toEqual({ domain: 'a.com', notAfter: '2027-01-01T00:00:00.000Z', trusted: false, error: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    expect(bad((p) => { p.certs[0].trusted = 'yes' }).ok).toBe(false)
    expect(bad((p) => { p.certs[0].error = 5 }).ok).toBe(false)
    expect(bad((p) => { p.certs[0].error = 'x'.repeat(121) }).ok).toBe(false)
    expect(bad((p) => { p.certs[0].trusted = true }).ok).toBe(true)
  })

  it('拒絕超過 30 筆 findings', () => {
    const f = { check: 'ports', severity: 'low', title: 't', recommendation: '' }
    expect(bad((p) => { p.findings = Array.from({ length: 31 }, () => f) }).ok).toBe(false)
    expect(bad((p) => { p.findings = Array.from({ length: 30 }, () => f) }).ok).toBe(true)
  })

  it('拒絕超長 title', () => {
    expect(bad((p) => { p.findings[0].title = 'x'.repeat(121) }).ok).toBe(false)
  })

  it('拒絕 title 不是字串', () => {
    expect(bad((p) => { p.findings[0].title = { toString: () => 'x' } }).ok).toBe(false)
  })

  it('拒絕空 title', () => {
    expect(bad((p) => { p.findings[0].title = '  ' }).ok).toBe(false)
  })

  it('拒絕 findings.check 為 beacon 自算的項目', () => {
    expect(bad((p) => { p.findings[0].check = 'exposure' }).ok).toBe(false)
  })

  it('拒絕缺少任一 checks 鍵', () => {
    expect(bad((p) => { delete p.checks.logins }).ok).toBe(false)
  })

  it('拒絕非法 check status 與過長 summary', () => {
    expect(bad((p) => { p.checks.ports.status = 'great' }).ok).toBe(false)
    expect(bad((p) => { p.checks.ports.summary = 'x'.repeat(81) }).ok).toBe(false)
  })

  it('非 na／unknown 的 check 須有非空 summary', () => {
    expect(bad((p) => { p.checks.ports.summary = '' }).ok).toBe(false)
    expect(bad((p) => { p.checks.ports = { status: 'unknown', summary: '' } }).ok).toBe(true)
  })

  it('拒絕錯誤的 kind', () => {
    expect(bad((p) => { p.kind = 'cloud' }).ok).toBe(false)
  })

  it('拒絕壞的 certs', () => {
    expect(bad((p) => { p.certs = [{ domain: '', notAfter: '2027-01-01T00:00:00Z' }] }).ok).toBe(false)
    expect(bad((p) => { p.certs = [{ domain: 'a.com', notAfter: 'x' }] }).ok).toBe(false)
  })

  it('拒絕壞的 exposure', () => {
    expect(bad((p) => { delete p.exposure[0].headers.csp }).ok).toBe(false)
    expect(bad((p) => { p.exposure[0].sensitivePaths[0].path = 'env' }).ok).toBe(false)
  })

  it('接受 legacyTls 為 null', () => {
    expect(bad((p) => { p.exposure[0].legacyTls = null }).ok).toBe(true)
  })

  it('拒絕 legacyTls 為字串', () => {
    expect(bad((p) => { p.exposure[0].legacyTls = 'yes' }).ok).toBe(false)
  })

  it('拒絕同時有 error 與 hourly 的 log 來源', () => {
    expect(bad((p) => { p.logVolume[0].error = true }).ok).toBe(false)
  })

  it('拒絕 log 來源 error 與 hourly 皆無', () => {
    expect(bad((p) => { p.logVolume = [{ source: 'x' }] }).ok).toBe(false)
  })

  it('拒絕負數或非整數的 count', () => {
    expect(bad((p) => { p.logVolume[0].hourly[0].count = -1 }).ok).toBe(false)
    expect(bad((p) => { p.logVolume[0].hourly[0].count = 1.5 }).ok).toBe(false)
  })

  it('拒絕壞的 inventory', () => {
    expect(bad((p) => { p.inventory.users = 'alice' }).ok).toBe(false)
    expect(bad((p) => { delete p.inventory.services }).ok).toBe(false)
    expect(bad((p) => { p.inventory.listeners[0].port = 0 }).ok).toBe(false)
    expect(bad((p) => { p.inventory.listeners[0].port = 70000 }).ok).toBe(false)
    expect(bad((p) => { p.inventory.listeners[0].proto = 'icmp' }).ok).toBe(false)
  })

  it('inventory.containers：缺省與合法值通過，型別錯誤與超過上限被拒', () => {
    expect(parseSecurityScanPayload(validVm(), now).ok).toBe(true)
    const ok = (cs: unknown) => bad((p) => { p.inventory.containers = cs }).ok
    expect(ok([{ name: 'a', image: 'repo/a', ports: ['0.0.0.0:80->80/tcp'] }])).toBe(true)
    expect(ok([])).toBe(true)
    expect(ok('x')).toBe(false)
    expect(ok([{ name: '', image: 'i', ports: [] }])).toBe(false)
    expect(ok([{ name: 'a', image: 1, ports: [] }])).toBe(false)
    expect(ok([{ name: 'a', image: 'i', ports: 'x' }])).toBe(false)
    expect(ok([{ name: 'a'.repeat(301), image: 'i', ports: [] }])).toBe(false)
    expect(ok([{ name: 'a', image: 'i', ports: Array.from({ length: 51 }, (_, i) => `p${i}->1`) }])).toBe(false)
    expect(ok(Array.from({ length: 201 }, (_, i) => ({ name: `c${i}`, image: 'i', ports: [] })))).toBe(false)
  })

  it('忽略未知的頂層鍵', () => {
    const p = { ...validVm(), evil: 1 }
    const r = parseSecurityScanPayload(p, now)
    expect(r.ok).toBe(true)
    if (r.ok) expect('evil' in r.value).toBe(false)
  })

  it('字串欄位 trim 後存入', () => {
    const r = bad((p) => { p.findings[0].title = '  hi  ' })
    expect(r.ok && r.value.findings[0].title).toBe('hi')
  })

  it('一次回報多個錯誤', () => {
    const r = bad((p) => { p.kind = 'x'; p.scannedAt = 'bad' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(2)
  })
})

describe('parseSecurityScanPayload deps', () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const counts = { critical: 1, high: 0, moderate: 2, low: 0, unscored: 0 }
  const pkg = { name: 'lodash', version: '4.17.20', ecosystem: 'npm', severity: 'critical', ids: ['GHSA-xxxx'] }
  const img = (over: Record<string, unknown> = {}) => ({ image: 'registry.test/app', digest, containers: ['app'], counts, packages: [pkg], ...over })
  const withDeps = (deps: unknown) => ({ ...validVm(), deps })
  const errs = (input: unknown): string[] => {
    const r = parseSecurityScanPayload(input, now)
    return r.ok ? [] : r.errors
  }

  it('packages 的 fixed／fixPartial：合法值保留，未帶時不補欄位（舊快照）', () => {
    const pkgs = [
      { ...pkg, fixed: '4.17.21', fixPartial: false },
      { ...pkg, name: 'b', fixed: null, fixPartial: false },
      { ...pkg, name: 'c', fixed: '2.0.0', fixPartial: true },
      { ...pkg, name: 'd' },
    ]
    const r = parseSecurityScanPayload(withDeps([img({ packages: pkgs })]), now)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const out = r.value.deps![0].packages!
    expect(out[0]).toMatchObject({ fixed: '4.17.21', fixPartial: false })
    expect(out[1]).toMatchObject({ fixed: null, fixPartial: false })
    expect(out[2]).toMatchObject({ fixed: '2.0.0', fixPartial: true })
    expect('fixed' in out[3]).toBe(false)
    expect('fixPartial' in out[3]).toBe(false)
  })
  it('packages 的 fixed 不合規格被拒（型別、空字串、超長）', () => {
    expect(errs(withDeps([img({ packages: [{ ...pkg, fixed: 1 }] })])).join()).toContain('fixed')
    expect(errs(withDeps([img({ packages: [{ ...pkg, fixed: '' }] })])).join()).toContain('fixed')
    expect(errs(withDeps([img({ packages: [{ ...pkg, fixed: 'x'.repeat(301) }] })])).join()).toContain('fixed')
    expect(errs(withDeps([img({ packages: [{ ...pkg, fixPartial: 'yes' }] })])).join()).toContain('fixPartial')
  })

  it('vm 缺 checks.deps 被拒', () => {
    const p = validVm()
    delete (p.checks as Record<string, unknown>).deps
    expect(errs(p).join()).toContain('checks.deps')
  })
  it('vm 缺 deps 被拒', () => {
    const p = validVm()
    delete p.deps
    expect(errs(p).join()).toContain('deps')
  })
  it('hosted 帶 checks.deps 被拒', () => {
    const p = { ...validVm(), kind: 'hosted', deps: undefined } as Record<string, unknown>
    delete p.inventory
    delete p.logVolume
    expect(errs(p).join()).toContain('checks.deps')
  })
  it('hosted 帶 deps 被拒', () => {
    const p = { ...validVm(), kind: 'hosted' } as Record<string, unknown>
    delete p.inventory
    delete p.logVolume
    delete (p.checks as Record<string, unknown>).deps
    expect(errs(p).join()).toContain('deps 只有 vm')
  })
  it('hosted 的 finding 帶 check: deps 被拒', () => {
    const p = { ...validVm(), kind: 'hosted' } as Record<string, unknown>
    delete p.inventory
    delete p.logVolume
    delete p.deps
    delete (p.checks as Record<string, unknown>).deps
    p.findings = [{ check: 'deps', key: 'image:a/b', severity: 'high', title: 't', recommendation: 'r' }]
    expect(errs(p).join()).toContain('findings[0].check')
  })
  it('映像檔名稱可含底線', () => {
    const p = validVm()
    p.deps = [{ image: 'my_org/my_app', digest: null, containers: ['app'], error: '無 registry digest' }]
    expect(parseSecurityScanPayload(p, now).ok).toBe(true)
  })
  it('hosted 不帶 deps 通過', () => {
    const p = { ...validVm(), kind: 'hosted' } as Record<string, unknown>
    delete p.inventory
    delete p.logVolume
    delete p.deps
    delete (p.checks as Record<string, unknown>).deps
    expect(parseSecurityScanPayload(p, now).ok).toBe(true)
  })
  it('合法 deps 通過並保留內容', () => {
    const r = parseSecurityScanPayload(withDeps([img(), { image: 'registry.test/b', digest: null, containers: ['b'], error: '拉取失敗' }]), now)
    expect(r.ok && r.value.deps).toEqual([img(), { image: 'registry.test/b', digest: null, containers: ['b'], error: '拉取失敗' }])
    expect(r.ok && r.value.checks.deps).toEqual({ status: 'na', summary: '' })
  })
  it("findings check 允許 'deps'、'cert' 仍拒絕", () => {
    const f = (check: string, key: string) => ({ ...validVm(), findings: [{ check, key, severity: 'high', title: 't', recommendation: 'r' }] })
    const ok = parseSecurityScanPayload(f('deps', 'image:registry.test/app'), now)
    expect(ok.ok && ok.value.findings[0]).toMatchObject({ check: 'deps', key: 'image:registry.test/app' })
    expect(ok.ok && 'keyFallback' in ok.value.findings[0]).toBe(false)
    expect(errs(f('cert', 'x')).join()).toContain('findings[0].check')
  })
  it.each([['缺 image: 前綴', 'registry.test/app'], ['含空白', 'image:a b'], ['空 key', ''], ['超長', 'image:' + 'a'.repeat(315)], ['非字串', 5]])(
    'deps finding key %s 退回 fallback',
    (_n, key) => {
      const r = parseSecurityScanPayload({ ...validVm(), findings: [{ check: 'deps', key, severity: 'high', title: 't', recommendation: 'r' }] }, now)
      expect(r.ok && r.value.findings[0]).toMatchObject({ key: '_fallback', keyFallback: true })
    },
  )
  it('映像檔最多 50 個', () => {
    expect(parseSecurityScanPayload(withDeps(Array.from({ length: 50 }, () => img())), now).ok).toBe(true)
    expect(errs(withDeps(Array.from({ length: 51 }, () => img()))).join()).toContain('50')
  })
  it('packages ≤ 20、containers ≤ 50、ids ≤ 5', () => {
    expect(errs(withDeps([img({ packages: Array.from({ length: 21 }, () => pkg) })])).join()).toContain('packages')
    expect(errs(withDeps([img({ containers: Array.from({ length: 51 }, (_, i) => `c${i}`) })])).join()).toContain('containers')
    expect(errs(withDeps([img({ packages: [{ ...pkg, ids: ['1', '2', '3', '4', '5', '6'] }] })])).join()).toContain('ids')
    expect(parseSecurityScanPayload(withDeps([img({ packages: Array.from({ length: 20 }, () => ({ ...pkg, ids: ['1', '2', '3', '4', '5'] })) })]), now).ok).toBe(true)
  })
  it('字串欄位 ≤ 300 字', () => {
    expect(errs(withDeps([img({ image: 'a'.repeat(301) })])).join()).toContain('image')
    expect(errs(withDeps([img({ containers: ['a'.repeat(301)] })])).join()).toContain('containers')
    expect(errs(withDeps([img({ packages: [{ ...pkg, name: 'a'.repeat(301) }] })])).join()).toContain('name')
    expect(errs(withDeps([img({ packages: [{ ...pkg, ids: ['a'.repeat(301)] }] })])).join()).toContain('ids')
    expect(errs(withDeps([{ image: 'x', digest: null, containers: [], error: 'a'.repeat(301) }])).join()).toContain('error')
  })
  it('image 與 containers 字元白名單', () => {
    for (const image of ['a b', 'a\nb', 'registry.test/app@sha256:' + 'a'.repeat(64), '-app']) {
      expect(errs(withDeps([img({ image })])).join(), image).toContain('image')
    }
    for (const c of ['a b', 'a/b', '-a']) {
      expect(errs(withDeps([img({ containers: [c] })])).join(), c).toContain('containers')
    }
    expect(errs(withDeps([img({ image: 'asia-east1-docker.pkg.dev/p/r/app:1.2_x', containers: ['app_1.web-2'] })]))).toEqual([])
  })
  it('digest 格式', () => {
    expect(errs(withDeps([img({ digest: 'sha256:abc' })])).join()).toContain('digest')
    expect(errs(withDeps([img({ digest: 'sha256:' + 'A'.repeat(64) })])).join()).toContain('digest')
    expect(errs(withDeps([img({ digest: undefined })])).join()).toContain('digest')
  })
  it('counts 五欄皆須為非負整數', () => {
    expect(errs(withDeps([img({ counts: { ...counts, high: -1 } })])).join()).toContain('counts.high')
    expect(errs(withDeps([img({ counts: { ...counts, low: 1.5 } })])).join()).toContain('counts.low')
    const { unscored: _u, ...missing } = counts
    expect(errs(withDeps([img({ counts: missing })])).join()).toContain('counts.unscored')
  })
  it('severity 須為合法值', () => {
    expect(errs(withDeps([img({ packages: [{ ...pkg, severity: 'severe' }] })])).join()).toContain('severity')
  })
  it('有 error 不可同時帶 counts／packages', () => {
    expect(errs(withDeps([img({ error: '失敗' })])).join()).toContain('error')
    expect(errs(withDeps([{ image: 'x', digest: null, containers: [], error: '失敗', counts }])).join()).toContain('error')
    expect(errs(withDeps([{ image: 'x', digest: null, containers: [], error: '失敗', packages: [] }])).join()).toContain('error')
  })
  it('50 個映像檔各 20 筆套件（長度取實務上限）的 payload 小於 512 KB 且通過驗證', () => {
    // 各欄位都填滿 300 字的理論最大值會超過 512 KB，那種情況由路由的 body 上限擋下（見報告）；
    // 這裡驗證實務上限（套件名 80、版本 40、ecosystem 20、id 各 40、5 個 id）仍放得下
    const big = (c: string, n: number) => c.repeat(n)
    const fullPkg = { name: big('n', 80), version: big('v', 40), ecosystem: big('e', 20), severity: 'critical', ids: Array.from({ length: 5 }, () => big('i', 40)) }
    const full = { image: big('m', 150), digest, containers: Array.from({ length: 5 }, () => big('c', 40)), counts, packages: Array.from({ length: 20 }, () => fullPkg) }
    const payload = withDeps(Array.from({ length: 50 }, () => full))
    expect(JSON.stringify(payload).length).toBeLessThan(512 * 1024)
    expect(errs(payload)).toEqual([])
  })
})
