import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/docs-refresh.sh')
const DAY = 86_400_000

// 假 claude 的劇本（沿用 ai-fix 測試的 Plan 格式；Task 2、3 會擴充使用）
interface Plan {
  writes?: Record<string, string>
  deletes?: string[]
  stdout?: unknown
  exitCode?: number
  sleepMs?: number
}

// 假 claude：劇本與記錄目錄寫死在檔內（agent env 會被隔離，不能靠 env 傳）
const fakeClaudeSource = (planPath: string, recDir: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'))
const rec = ${JSON.stringify(recDir)}
let stdin = ''
process.stdin.on('data', (c) => (stdin += c))
process.stdin.on('end', () => {
  fs.appendFileSync(path.join(rec, 'calls.log'), 'x\\n')
  fs.writeFileSync(path.join(rec, 'argv.json'), JSON.stringify(process.argv.slice(2)))
  fs.writeFileSync(path.join(rec, 'stdin.txt'), stdin)
  for (const [p, c] of Object.entries(plan.writes || {})) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c) }
  for (const p of plan.deletes || []) fs.rmSync(p)
  const finish = () => {
    const out = plan.stdout
    process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out))
    process.exit(plan.exitCode || 0)
  }
  if (plan.sleepMs) setTimeout(finish, plan.sleepMs)
  else finish()
})
`

// 假 gh：記錄每次呼叫；`pr list` 回 gh-open-prs.json（預設 []），有 gh-fail-list 旗標檔時失敗
const fakeGhSource = (recDir: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const rec = ${JSON.stringify(recDir)}
const a = process.argv.slice(2)
fs.appendFileSync(path.join(rec, 'gh.log'), JSON.stringify(a) + '\\n')
const has = (f) => fs.existsSync(path.join(rec, f))
if (a[0] === 'pr' && a[1] === 'list') {
  if (has('gh-fail-list')) { process.stderr.write('boom\\n'); process.exit(1) }
  process.stdout.write(has('gh-open-prs.json') ? fs.readFileSync(path.join(rec, 'gh-open-prs.json'), 'utf8') : '[]')
} else if (a[0] === 'pr' && a[1] === 'create') {
  process.stdout.write('https://github.com/o/r/pull/9\\n')
}
`

describe('docs-refresh.sh', () => {
  let dir: string
  let repo: string
  let origin: string
  let rec: string
  let bin: string
  let server: FakeServer | undefined

  const sh = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })

  /** 建立含 bare remote 的暫存 git repo（預設分支 main），回傳 repo 路徑；date 為 commit 日期（預設現在）。 */
  const makeRepo = (files: Record<string, string>, date?: string): string => {
    repo = path.join(dir, 'repo')
    origin = path.join(dir, 'origin.git')
    fs.mkdirSync(repo)
    sh(dir, 'init', '--bare', '-b', 'main', origin)
    sh(repo, 'init', '-b', 'main')
    sh(repo, 'config', 'user.email', 't@example.com')
    sh(repo, 'config', 'user.name', 'tester')
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(repo, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, content)
    }
    sh(repo, 'add', '--all')
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      },
    })
    sh(repo, 'remote', 'add', 'origin', origin)
    sh(repo, 'push', '-q', 'origin', 'main')
    return repo
  }

  const setPlan = (p: Plan) => fs.writeFileSync(path.join(rec, 'plan.json'), JSON.stringify(p))
  const readRec = (f: string) => (fs.existsSync(path.join(rec, f)) ? fs.readFileSync(path.join(rec, f), 'utf8') : '')

  const baseEnv = (extra: Record<string, string | undefined> = {}): Record<string, string> => {
    const env: Record<string, string | undefined> = {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      BASE_BRANCH: 'main',
      RUN_URL: 'https://github.com/o/r/actions/runs/1',
      GH_TOKEN: 'ghs_SECRET',
      ANTHROPIC_FEDERATION_RULE_ID: 'fr_1',
      ANTHROPIC_ORGANIZATION_ID: 'org_1',
      ANTHROPIC_SERVICE_ACCOUNT_ID: 'sa_1',
      ACTIONS_ID_TOKEN_REQUEST_URL: `${server!.url}/oidc?x=1`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'REQ_TOKEN',
      ...extra,
    }
    // undefined 或空字串 → 不傳該變數（模擬缺漏）
    return Object.fromEntries(Object.entries(env).filter(([, v]) => v)) as Record<string, string>
  }

  /** 以假 gh／假 claude 在 repo 根目錄執行腳本；mode 為 undefined 即不給參數。 */
  const run = async (mode?: string, env: Record<string, string | undefined> = {}, plan?: Plan) => {
    if (plan) setPlan(plan)
    const r = await runBash(SCRIPT, mode === undefined ? [] : [mode], baseEnv(env), repo)
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      status: r.code,
      calls: readRec('calls.log').split('\n').filter(Boolean).length,
      argv: readRec('argv.json') ? (JSON.parse(readRec('argv.json')) as string[]) : [],
      stdin: readRec('stdin.txt'),
      ghCalls: readRec('gh.log')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]),
    }
  }

  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString()

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docsrefresh-'))
    rec = path.join(dir, 'rec')
    bin = path.join(dir, 'bin')
    fs.mkdirSync(rec)
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'claude'), fakeClaudeSource(path.join(rec, 'plan.json'), rec), { mode: 0o755 })
    fs.writeFileSync(path.join(bin, 'gh'), fakeGhSource(rec), { mode: 0o755 })
    setPlan({ stdout: {} })
    server = await startServer(() => ({ json: { value: 'JWT_FAKE' } }))
    makeRepo({ 'README.md': '# demo\n', 'src/a.ts': 'export const a = 1\n' })
  })
  afterEach(async () => {
    await server?.close()
    server = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('參數與必要 env', () => {
    it('缺模式參數 → exit 2', async () => {
      const r = await run(undefined)
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('模式不是 incremental/full → exit 2', async () => {
      const r = await run('weekly')
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('缺 BASE_BRANCH → exit 2', async () => {
      const r = await run('incremental', { BASE_BRANCH: '' })
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('非 LOCAL_AUTH 且缺 ANTHROPIC_FEDERATION_RULE_ID → exit 2', async () => {
      const r = await run('incremental', { ANTHROPIC_FEDERATION_RULE_ID: '' })
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('DOCS_REFRESH_LOCAL_AUTH=1 時不需 WIF 變數，也不發 OIDC 請求', async () => {
      const r = await run('incremental', {
        DOCS_REFRESH_LOCAL_AUTH: '1',
        ANTHROPIC_FEDERATION_RULE_ID: '',
        ANTHROPIC_ORGANIZATION_ID: '',
        ANTHROPIC_SERVICE_ACCOUNT_ID: '',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
        // URL 仍指向假 server：即使有設，LOCAL_AUTH 也不該去請求
      })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=') // 通過驗證、走到 agent 佔位處
      expect(server!.requests).toHaveLength(0)
    })
  })

  describe('前置檢查', () => {
    it('工作樹不乾淨 → STATUS=failed，不呼叫模型', async () => {
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.calls).toBe(0)
      expect(fs.existsSync(path.join(repo, 'untracked.txt'))).toBe(true)
    })

    it('HEAD 不在 BASE_BRANCH → STATUS=failed', async () => {
      sh(repo, 'switch', '-q', '-c', 'feature')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.calls).toBe(0)
    })
  })

  describe('去重', () => {
    it('分支已有 open PR → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), JSON.stringify([{ number: 5 }]))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
      expect(r.ghCalls[0]).toEqual(
        expect.arrayContaining(['pr', 'list', '--head', 'beacon/docs-refresh', '--state', 'open', '--json', 'number']),
      )
    })

    it('GITHUB_REPOSITORY 有設 → gh pr list 帶 --repo', async () => {
      const r = await run('incremental', { GITHUB_REPOSITORY: 'o/r' })
      expect(r.ghCalls[0]).toEqual(expect.arrayContaining(['--repo', 'o/r']))
    })

    it('gh pr list 失敗 → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-fail-list'), '1')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })

    it('gh pr list 輸出無法解析 → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), 'not json')
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })
  })

  describe('增量視窗', () => {
    it('incremental 且視窗內無 commit → STATUS=skipped，不呼叫模型', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })

    it('視窗內有 commit → 不跳過（走到 agent 佔位處）', async () => {
      const r = await run('incremental')
      expect(r.stdout).not.toContain('STATUS=skipped')
    })

    it('DOCS_REFRESH_WINDOW_DAYS 可調：30 天前的 commit 在 40 天視窗內', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('incremental', { DOCS_REFRESH_WINDOW_DAYS: '40' })
      expect(r.stdout).not.toContain('STATUS=skipped')
    })

    // Task 2 啟用：Task 1 的 agent 呼叫處仍是佔位，full 模式尚不會呼叫模型
    it.todo('full 模式不看視窗，照常呼叫模型')

    it('full 模式不看視窗：30 天前的 commit 也不因視窗而跳過', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('full')
      expect(r.stdout).not.toContain('STATUS=skipped')
    })
  })

  describe('終態輸出', () => {
    it('STATUS／COST_USD／SUMMARY 三行結尾，exit 0', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), JSON.stringify([{ number: 5 }]))
      const r = await run('full')
      const lines = r.stdout.trimEnd().split('\n')
      expect(lines.slice(-3).map((l) => l.split('=')[0])).toEqual(['STATUS', 'COST_USD', 'SUMMARY'])
      expect(lines[lines.length - 2]).toBe('COST_USD=')
      expect(r.status).toBe(0)
    })
  })
})
