import type { CheckStatus, Evaluation, ExposureFact, Finding } from './types.ts'

// 防嵌入是唯一列為 medium 的標頭：登入後頁面的一鍵操作可被 clickjacking。
// 其餘標頭缺了還需要別的條件才出得了事，一律 low。
const FRAME_NAME = 'X-Frame-Options 或 CSP frame-ancestors'
const OPTIONAL: Array<[keyof ExposureFact['headers'], string]> = [
  ['hsts', 'Strict-Transport-Security'],
  ['contentTypeOptions', 'X-Content-Type-Options'],
  ['csp', 'Content-Security-Policy'],
  ['referrerPolicy', 'Referrer-Policy'],
]

export function evaluateExposure(facts: ExposureFact[]): Evaluation {
  if (facts.length === 0) return { check: { status: 'unknown', summary: '未檢查' }, findings: [] }

  const findings: Finding[] = []
  const add = (key: string, severity: Finding['severity'], title: string, recommendation: string) =>
    findings.push({ check: 'exposure', key, severity, title, recommendation })

  for (const f of facts) {
    for (const p of f.sensitivePaths) {
      if (p.exposed) add(`path:${f.domain}|${p.path}`, 'high', `${f.domain}${p.path} 可被公開存取`, '立即封鎖該路徑，並輪替其中可能外洩的金鑰')
    }
    // 首頁不是 HTML（純 JSON API 等）沒有畫面可被嵌入，不檢查；html 未帶（舊快照）視為 HTML
    if (f.html !== false && !f.headers.frameProtection) {
      add(`header:${f.domain}|frameProtection`, 'medium', `${f.domain} 缺少 ${FRAME_NAME} 標頭`, `在 ${f.domain} 補上 ${FRAME_NAME} 標頭`)
    }
    if (f.legacyTls === true) add(`legacy-tls:${f.domain}`, 'medium', `${f.domain} 仍接受 TLS 1.0／1.1`, `在 ${f.domain} 停用 TLS 1.0／1.1，僅保留 TLS 1.2 以上`)
    for (const [key, name] of OPTIONAL) {
      if (!f.headers[key]) add(`header:${f.domain}|${key}`, 'low', `${f.domain} 缺少 ${name} 標頭`, `建議在 ${f.domain} 補上 ${name} 標頭`)
    }
  }

  const high = findings.filter((f) => f.severity === 'high').length
  const medium = findings.filter((f) => f.severity === 'medium').length
  let status: CheckStatus = 'ok'
  let summary = '正常'
  if (high > 0) { status = 'bad'; summary = `${high} 個敏感路徑暴露` }
  else if (medium > 0) { status = 'warn'; summary = `缺 ${medium} 項防護` }
  return { check: { status, summary }, findings }
}
