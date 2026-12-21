import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AI_TASK } from '@/core/ai-task'

const ROOT = path.resolve(__dirname, '../..')

function cronOf(file: string): string[] {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8')
  const out: string[] = []
  for (const m of text.matchAll(/^\s*-\s*cron:\s*'([^']+)'/gm)) out.push(m[1])
  return out
}

describe('AI_TASK', () => {
  it('五種來源的任務類型與執行頻率', () => {
    expect(AI_TASK).toEqual({
      server_triage: { label: '伺服器判級', frequency: '收到錯誤時' },
      ci_diagnosis: { label: 'CI 診斷', frequency: 'E2E 失敗時' },
      ci_pr: { label: 'AI 修復 PR', frequency: 'E2E 失敗時' },
      ci_security: { label: '資安判讀', frequency: '每日' },
      ci_docs: { label: '更新文件', frequency: '每週' },
    })
  })

  it('security-scan 排程恰一條且為每日', () => {
    const c = cronOf('security-scan.yml')
    expect(c).toHaveLength(1)
    const f = c[0].split(/\s+/)
    expect(f).toHaveLength(5)
    expect([f[2], f[3], f[4]]).toEqual(['*', '*', '*'])
  })

  it('docs-refresh 排程恰一條且為每週（day-of-week 為單一數字）', () => {
    const c = cronOf('docs-refresh.yml')
    expect(c).toHaveLength(1)
    const f = c[0].split(/\s+/)
    expect(f).toHaveLength(5)
    expect([f[2], f[3]]).toEqual(['*', '*'])
    expect(f[4]).toMatch(/^\d$/)
  })
})
