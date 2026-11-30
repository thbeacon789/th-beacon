import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MAX_DEP_IDS, MAX_DEP_PACKAGES, parseOsvImageScan } from '../../../../src/core/security/collect/osv.ts'

const fixture = (n: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'))

/** 合成輸入：每個 package 一個 group，severity 由 max_severity 或 GHSA 標籤決定 */
function synth(
  pkgs: Array<{ name: string; groups: Array<{ ids: string[]; max?: string; ghsa?: string }> }>,
): unknown {
  return {
    results: [
      {
        packages: pkgs.map((p) => ({
          package: { name: p.name, version: '1.0.0', ecosystem: 'npm' },
          vulnerabilities: p.groups.flatMap((g) =>
            g.ids.map((id) => ({ id, database_specific: g.ghsa ? { severity: g.ghsa } : {} })),
          ),
          groups: p.groups.map((g) => ({ ids: g.ids, max_severity: g.max ?? '' })),
        })),
      },
    ],
  }
}

describe('parseOsvImageScan', () => {
  it('caddy', () => {
    const r = parseOsvImageScan(fixture('osv-caddy.json'))
    expect(r.counts).toEqual({ critical: 1, high: 5, moderate: 5, low: 0, unscored: 3 })
    expect(r.packages).toHaveLength(8)
    expect(r.packages[0]).toMatchObject({ name: 'zlib', ecosystem: 'Alpine:v3.24', severity: 'critical' })
    expect(r.packages.find((p) => p.name === 'github.com/klauspost/compress')?.severity).toBe('unscored')
  })

  it('python（pip 多路徑只算一筆）', () => {
    const r = parseOsvImageScan(fixture('osv-python.json'))
    expect(r.counts).toEqual({ critical: 0, high: 5, moderate: 12, low: 2, unscored: 0 })
    expect(r.packages).toHaveLength(5)
    expect(r.packages.filter((p) => p.name === 'pip')).toHaveLength(1)
    expect(r.packages.find((p) => p.name === 'pip' && p.version === '24.0')?.severity).toBe('moderate')
    expect(r.packages.find((p) => p.name === 'wheel' && p.version === '0.45.1')?.severity).toBe('high')
    expect(r.packages.find((p) => p.name === 'util-linux')?.severity).toBe('high')
  })

  it('empty', () => {
    expect(parseOsvImageScan(fixture('osv-empty.json'))).toEqual({
      counts: { critical: 0, high: 0, moderate: 0, low: 0, unscored: 0 },
      packages: [],
    })
  })

  it('排序：嚴重度再 name 升冪', () => {
    const r = parseOsvImageScan(
      synth([
        { name: 'b', groups: [{ ids: ['x1'], max: '5.0' }] },
        { name: 'z', groups: [{ ids: ['x2'], max: '9.8' }] },
        { name: 'a', groups: [{ ids: ['x3'], max: '5.0' }] },
        { name: 'c', groups: [{ ids: ['x4'] }] },
        { name: 'm', groups: [{ ids: ['x5'], max: '9.1' }] },
      ]),
    )
    expect(r.packages.map((p) => p.name)).toEqual(['m', 'z', 'a', 'b', 'c'])
  })

  it('截斷：packages 20 筆，counts 照實', () => {
    const r = parseOsvImageScan(
      synth(Array.from({ length: 25 }, (_, i) => ({ name: `p${i}`, groups: [{ ids: [`g${i}`], ghsa: 'HIGH' }] }))),
    )
    expect(MAX_DEP_PACKAGES).toBe(20)
    expect(r.packages).toHaveLength(20)
    expect(r.counts.high).toBe(25)
  })

  it('ids：取各 group 第一個、去重、最多 5', () => {
    const r = parseOsvImageScan(
      synth([
        {
          name: 'p',
          groups: [
            { ids: ['A', 'A2'], max: '5' },
            { ids: ['A', 'A3'], max: '5.1' },
            ...['B', 'C', 'D', 'E', 'F', 'G'].map((id) => ({ ids: [id], max: '5' })),
          ],
        },
      ]),
    )
    expect(MAX_DEP_IDS).toBe(5)
    expect(r.packages[0].ids).toEqual(['A', 'B', 'C', 'D', 'E'])
  })

  it('GHSA 標籤優先於 CVSS，取組內最高', () => {
    const r = parseOsvImageScan(
      synth([{ name: 'p', groups: [{ ids: ['g'], max: '9.9', ghsa: 'LOW' }] }]),
    )
    expect(r.packages[0].severity).toBe('low')
    const j = synth([{ name: 'p', groups: [{ ids: ['g1', 'g2'], max: '1.0' }] }]) as any
    j.results[0].packages[0].vulnerabilities[0].database_specific = { severity: 'MODERATE' }
    j.results[0].packages[0].vulnerabilities[1].database_specific = { severity: 'CRITICAL' }
    expect(parseOsvImageScan(j).packages[0].severity).toBe('critical')
  })

  it.each([null, {}, { results: {} }, { results: [{ packages: [{ package: {} }] }] }])('結構不符 throw %#', (bad) => {
    expect(() => parseOsvImageScan(bad)).toThrow()
  })

  it.each([
    ['9.0', 'critical'],
    ['7.0', 'high'],
    ['4.0', 'moderate'],
    ['0.1', 'low'],
    ['', 'unscored'],
    ['0', 'unscored'],
    ['abc', 'unscored'],
  ])('CVSS %s → %s', (max, sev) => {
    const r = parseOsvImageScan(synth([{ name: 'p', groups: [{ ids: ['g'], max }] }]))
    expect(r.packages[0].severity).toBe(sev)
  })

  it('淨化：空字串欄位的 package 仍計入 counts 但不列入 packages；過長欄位截斷到 300', () => {
    const long = 'x'.repeat(400)
    const mk = (name: string, version: string, ecosystem: string, id: string) => ({
      package: { name, version, ecosystem },
      vulnerabilities: [{ id, database_specific: { severity: 'HIGH' } }],
      groups: [{ ids: [id], max_severity: '' }],
    })
    const r = parseOsvImageScan({
      results: [{ packages: [mk('', '1', 'npm', 'A-1'), mk('p', '', 'npm', 'A-2'), mk('q', '1', '', 'A-3'), mk('  ', '1', 'npm', 'A-4'), mk('r', '1', 'npm', '  '), mk(long, long, long, long)] }],
    })
    expect(r.counts.high).toBe(6)
    // 'r' 的 id 為空白：package 照列，但 ids 不含空字串（payload 驗證會拒絕空 id）
    expect(r.packages.map((x) => x.name.slice(0, 1))).toEqual(['r', 'x'])
    expect(r.packages[0].ids).toEqual([])
    const p = r.packages[1]
    expect([p.name.length, p.version.length, p.ecosystem.length, p.ids[0].length]).toEqual([300, 300, 300, 300])
  })
})

/** 合成單一套件、多個漏洞，每個漏洞給定 affected 範圍 */
function synthFix(
  pkg: { name: string; version: string; ecosystem: string },
  vulns: Array<{ id: string; affected: Array<{ ecosystem?: string; name?: string; fixed: string[] }> }>,
): unknown {
  return {
    results: [{
      packages: [{
        package: pkg,
        vulnerabilities: vulns.map((v) => ({
          id: v.id,
          database_specific: { severity: 'HIGH' },
          affected: v.affected.map((a) => ({
            package: { ecosystem: a.ecosystem ?? pkg.ecosystem, name: a.name ?? pkg.name },
            ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, ...a.fixed.map((f) => ({ fixed: f }))] }],
          })),
        })),
        groups: vulns.map((v) => ({ ids: [v.id], max_severity: '7.5' })),
      }],
    }],
  }
}

describe('parseOsvImageScan 修正版本', () => {
  it('多條版本線取「高於目前版本的最小值」', () => {
    const r = parseOsvImageScan(synthFix({ name: 'form-data', version: '4.0.3', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: ['2.5.4'] }, { fixed: ['3.0.4'] }, { fixed: ['4.0.4'] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: '4.0.4', fixPartial: false })
  })

  it('同套件多個漏洞取各自修正版本的最大值', () => {
    const r = parseOsvImageScan(synthFix({ name: 'form-data', version: '4.0.3', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: ['4.0.4'] }] },
      { id: 'GHSA-b', affected: [{ fixed: ['4.0.6'] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: '4.0.6', fixPartial: false })
  })

  it('數字段以數值比較（4.0.10 > 4.0.9）', () => {
    const r = parseOsvImageScan(synthFix({ name: 'x', version: '4.0.8', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: ['4.0.9'] }] },
      { id: 'GHSA-b', affected: [{ fixed: ['4.0.10'] }] },
    ]))
    expect(r.packages[0].fixed).toBe('4.0.10')
  })

  it('Alpine 修訂號（3.5.9-r0 → 3.5.9-r1）', () => {
    const r = parseOsvImageScan(synthFix({ name: 'openssl', version: '3.5.9-r0', ecosystem: 'Alpine:v3.24' }, [
      { id: 'ALPINE-CVE-1', affected: [
        { ecosystem: 'Alpine:v3.22', fixed: ['9.9.9-r0'] },
        { ecosystem: 'Alpine:v3.24', fixed: ['3.5.9-r1'] },
      ] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: '3.5.9-r1', fixPartial: false })
  })

  it('只採用生態系與名稱相符的 affected', () => {
    const r = parseOsvImageScan(synthFix({ name: 'x', version: '1.0.0', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ name: 'other', fixed: ['1.0.1'] }, { ecosystem: 'PyPI', fixed: ['1.0.2'] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: null, fixPartial: false })
  })

  it('只採用目前版本落在其 introduced 之後的範圍', () => {
    const r = parseOsvImageScan({
      results: [{ packages: [{
        package: { name: 'x', version: '2.5.0', ecosystem: 'npm' },
        vulnerabilities: [{ id: 'GHSA-a', database_specific: { severity: 'HIGH' }, affected: [{
          package: { ecosystem: 'npm', name: 'x' },
          ranges: [
            { type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '3.0.0' }] },
            { type: 'SEMVER', events: [{ introduced: '2.6.0' }, { fixed: '2.6.3' }] },
          ],
        }] }],
        groups: [{ ids: ['GHSA-a'], max_severity: '7.5' }],
      }] }],
    })
    expect(r.packages[0].fixed).toBe('3.0.0')
  })

  it('部分漏洞沒有修正版本 → 給已知最大值並標 fixPartial', () => {
    const r = parseOsvImageScan(synthFix({ name: 'x', version: '1.0.0', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: ['1.2.0'] }] },
      { id: 'GHSA-b', affected: [{ fixed: [] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: '1.2.0', fixPartial: true })
  })

  it('全部沒有修正版本 → fixed 為 null', () => {
    const r = parseOsvImageScan(synthFix({ name: 'x', version: '1.0.0', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: [] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: null, fixPartial: false })
  })

  it('不高於目前版本的修正版本不採用', () => {
    const r = parseOsvImageScan(synthFix({ name: 'x', version: '2.0.0', ecosystem: 'npm' }, [
      { id: 'GHSA-a', affected: [{ fixed: ['1.5.0', '2.0.0'] }] },
    ]))
    expect(r.packages[0]).toMatchObject({ fixed: null })
  })

  it('真實輸出（前端映像檔節錄）：多版本線、多漏洞、Alpine 修訂號', () => {
    const r = parseOsvImageScan(fixture('osv-frontend-fixed.json'))
    const by = (n: string) => r.packages.find((p) => p.name === n)!
    // nanoid 3.3.11：三個漏洞在 3.x 線分別修於 3.3.12／3.3.16／3.3.18（另有 5.x 線不採用）
    expect(by('nanoid')).toMatchObject({ fixed: '3.3.18', fixPartial: false })
    // postcss 8.5.6：修於 8.5.10／8.5.12／8.5.18／8.5.23
    expect(by('postcss')).toMatchObject({ fixed: '8.5.23', fixPartial: false })
    expect(by('openssl')).toMatchObject({ fixed: '3.5.9-r1', fixPartial: false })
  })
})
