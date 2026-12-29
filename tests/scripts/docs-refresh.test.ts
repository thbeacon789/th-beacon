import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/docs-refresh.sh')
const DAY = 86_400_000

// 預設測試 repo：涵蓋一般文件、含空白與中文的檔名、設計／計畫／ADR、封存目錄、禁改路徑與被忽略的副檔名
const RICH: Record<string, string> = {
  'README.md': '# demo\nsee docs/guide.md\n',
  'CLAUDE.md': '# rules\n',
  'src/a.ts': 'export const a = 1\n',
  'docs/guide.md': '# guide\nsee [legacy](legacy.md)\nline3\n',
  'docs/legacy.md': '# legacy\n',
  'docs/old report.md': '# old report\n',
  'docs/報告.md': '# 報告\n',
  'docs/untouched.md': '# untouched\n',
  'docs/dir.md/inner.md': '# inner\n',
  'docs/private/x.md': '# private\n',
  'docs/superpowers/plans/x.md': '# plan\n',
  'docs/superpowers/specs/s.md': '# spec\n',
  'docs/adr/0001.md': '# adr\n',
  'docs/archive/old.md': '# archived\n',
  'docs/archive/README.md': '# archive readme\n',
  '.github/ci.md': '# ci\n',
  'skills/foo/SKILL.md': '# skill\n',
  '.gitignore': '*.log\n',
}

// agent 的結構化輸出（claude -p --output-format json 的外層結構）
interface Out {
  summary?: string
  changes?: unknown[]
  deletes?: { file: string; reason: string }[]
  moves?: { from: string; to: string; reason: string }[]
  needsHuman?: unknown[]
}
const agentOut = (o: Out = {}, top: Record<string, unknown> = {}) => ({
  is_error: false,
  subtype: 'success',
  total_cost_usd: 0.42,
  structured_output: { summary: 'ok', changes: [], deletes: [], moves: [], needsHuman: [], ...o },
  ...top,
})
const del = (...files: string[]) => files.map((file) => ({ file, reason: 'r' }))
const mv = (from: string, to: string) => ({ from, to, reason: 'r' })
const PR_URL = 'https://github.com/o/r/pull/9'
// PR 標題的日期為 UTC+8
const taipeiToday = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)

// 假 claude 的劇本（沿用 ai-fix 測試的 Plan 格式；Task 2、3 會擴充使用）
interface Plan {
  writes?: Record<string, string>
  deletes?: string[]
  symlinks?: Record<string, string>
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
  fs.writeFileSync(path.join(rec, 'env.json'), JSON.stringify(process.env))
  const tf = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE
  if (tf) fs.writeFileSync(path.join(rec, 'token.json'), JSON.stringify({ mode: (fs.statSync(tf).mode & 0o777).toString(8), content: fs.readFileSync(tf, 'utf8') }))
  for (const [p, c] of Object.entries(plan.writes || {})) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c) }
  for (const p of plan.deletes || []) fs.rmSync(p)
  for (const [p, target] of Object.entries(plan.symlinks || {})) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.symlinkSync(target, p) }
  const finish = () => {
    const out = plan.stdout
    process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out))
    process.exit(plan.exitCode || 0)
  }
  if (plan.sleepMs) setTimeout(finish, plan.sleepMs)
  else finish()
})
`

// 假 gh：記錄每次呼叫；`pr list` 回 gh-open-prs.json（預設 []），有 gh-fail-list 旗標檔時失敗；
// `pr create` 記錄 --body-file 內容到 pr-body.md，gh-fail-create 旗標檔時失敗，gh-fail-reviewer 旗標檔時帶 --reviewer 就失敗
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
  const i = a.indexOf('--body-file')
  if (i >= 0) fs.writeFileSync(path.join(rec, 'pr-body.md'), fs.readFileSync(a[i + 1], 'utf8'))
  if (has('gh-fail-create') || (has('gh-fail-reviewer') && a.includes('--reviewer'))) { process.stderr.write('create boom\\n'); process.exit(1) }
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
  let oidcFail = false

  const sh = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })

  /** 建立含 bare remote 的暫存 git repo（預設分支 main），回傳 repo 路徑；date 為 commit 日期（預設現在）。 */
  const makeRepo = (files: Record<string, string>, date?: string, links: Record<string, string> = {}): string => {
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
    for (const [rel, target] of Object.entries(links)) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
      fs.symlinkSync(target, path.join(repo, rel))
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
  const run = async (mode?: string, env: Record<string, string | undefined> = {}, plan?: Plan, cwd?: string) => {
    if (plan) setPlan(plan)
    const r = await runBash(SCRIPT, mode === undefined ? [] : [mode], baseEnv(env), cwd ?? repo)
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      status: r.code,
      calls: readRec('calls.log').split('\n').filter(Boolean).length,
      argv: readRec('argv.json') ? (JSON.parse(readRec('argv.json')) as string[]) : [],
      stdin: readRec('stdin.txt'),
      env: (readRec('env.json') ? JSON.parse(readRec('env.json')) : {}) as Record<string, string>,
      token: readRec('token.json') ? (JSON.parse(readRec('token.json')) as { mode: string; content: string }) : null,
      ghCalls: readRec('gh.log')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]),
    }
  }

  /** repo 回到執行前：工作樹乾淨、仍在 main、本機沒有殘留的 beacon/docs-refresh 分支。 */
  const expectRestored = () => {
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main')
    expect(sh(repo, 'branch', '--list', 'beacon/docs-refresh').trim()).toBe('')
  }
  /** 本次 commit 相對 agent 執行前的變更清單（commit 已建立，故比對 HEAD~1..HEAD）。 */
  const staged = () =>
    sh(repo, '-c', 'core.quotepath=false', 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')
      .split('\n')
      .filter(Boolean)
      .sort()
  const branch = () => sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8')
  /** 成功走完 agent、套用、越界檢查、commit、push、開 PR。 */
  const expectPassed = (r: { stdout: string }) => {
    expect(r.stdout).toContain('STATUS=pr_opened')
    expect(branch()).toBe('beacon/docs-refresh')
  }
  const expectFailed = (r: { stdout: string; status: number | null }, reason?: string) => {
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('STATUS=failed')
    expect(r.stdout).not.toContain('STATUS=pr_opened')
    if (reason) expect(r.stdout).toContain(reason)
    expectRestored()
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
    oidcFail = false
    server = await startServer(() => (oidcFail ? { status: 500, json: {} } : { json: { value: 'JWT_FAKE' } }))
    makeRepo(RICH, undefined, { 'docs/link.md': 'guide.md' })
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

    it('DOCS_REFRESH_LOCAL_AUTH=1 時不需 WIF 變數：呼叫一次模型、不發 OIDC 請求、不傳 WIF 變數與 identity token 檔', async () => {
      const r = await run('incremental', {
        DOCS_REFRESH_LOCAL_AUTH: '1',
        ANTHROPIC_FEDERATION_RULE_ID: '',
        ANTHROPIC_ORGANIZATION_ID: '',
        ANTHROPIC_SERVICE_ACCOUNT_ID: '',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
        // URL 仍指向假 server：即使有設，LOCAL_AUTH 也不該去請求
      })
      expect(r.status).toBe(0)
      expect(r.calls).toBe(1)
      expect(server!.requests).toHaveLength(0)
      expect(r.token).toBeNull()
      expect(Object.keys(r.env).filter((k) => /^ANTHROPIC_(FEDERATION|ORGANIZATION|SERVICE|IDENTITY|WORKSPACE)/.test(k))).toEqual([])
      expect(r.env.HOME).toBe(process.env.HOME) // 沿用呼叫者的 HOME（本機登入憑證）
      expect(r.env.GH_TOKEN).toBeUndefined()
    })

    it('非 LOCAL_AUTH：發 OIDC 請求，agent 拿到 0600 的 identity token 檔與全新的空 HOME', async () => {
      const r = await run('incremental')
      expect(r.calls).toBe(1)
      expect(server!.requests.length).toBeGreaterThanOrEqual(1)
      expect(server!.requests[0].path).toContain('audience=https%3A%2F%2Fapi.anthropic.com')
      expect(server!.requests[0].headers.authorization).toBe('Bearer REQ_TOKEN')
      expect(r.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeTruthy()
      expect(r.token).toEqual({ mode: '600', content: 'JWT_FAKE' })
      expect(r.env.ANTHROPIC_FEDERATION_RULE_ID).toBe('fr_1')
      expect(r.env.HOME).not.toBe(process.env.HOME)
      expect(fs.existsSync(r.env.HOME)).toBe(false) // 用完即丟
      expect(r.env.ANTHROPIC_API_KEY).toBe('')
    })

    it('OIDC 請求失敗 → STATUS=failed，不呼叫模型，repo 維持原狀', async () => {
      oidcFail = true
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('oidc token request failed')
      expect(r.calls).toBe(0)
      expectRestored()
    })

    it.each([
      ['', '5'],
      ['.', '5'],
      ['5.', '5'],
      ['3.', '5'],
      ['0', '5'],
      ['0.0', '5'],
      ['1.2.3', '5'],
      ['abc', '5'],
      ['2.5', '2.5'],
      ['7', '7'],
    ])('DOCS_REFRESH_MAX_BUDGET_USD=%j → --max-budget-usd %s', async (input, expected) => {
      const r = await run('full', { DOCS_REFRESH_MAX_BUDGET_USD: input })
      expect(r.argv[r.argv.indexOf('--max-budget-usd') + 1]).toBe(expected)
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

    it('不在 repo 根目錄（子目錄）執行 → STATUS=failed，不呼叫模型', async () => {
      const r = await run('incremental', {}, undefined, path.join(repo, 'docs'))
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('must run at repository root')
      expect(r.calls).toBe(0)
    })

    it('.git 是符號連結 → STATUS=failed（且先於工作樹檢查），不呼叫模型', async () => {
      fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-real'))
      fs.symlinkSync('.git-real', path.join(repo, '.git'))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('.git is not a plain directory') // 工作樹其實也不乾淨，但這一關要先攔
      expect(r.calls).toBe(0)
    })

    it('.git 是 gitfile（worktree）→ STATUS=failed，不呼叫模型', async () => {
      const wt = path.join(dir, 'wt')
      sh(repo, 'worktree', 'add', '-q', '-b', 'wtb', wt)
      expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true)
      const r = await run('incremental', {}, undefined, wt)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('.git is not a plain directory')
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

    it('DOCS_REFRESH_REPO 優先於 GITHUB_REPOSITORY：gh pr list 帶 DOCS_REFRESH_REPO 的值', async () => {
      const r = await run('incremental', { DOCS_REFRESH_REPO: 'target/repo', GITHUB_REPOSITORY: 'o/other' })
      const i = r.ghCalls[0].indexOf('--repo')
      expect(r.ghCalls[0][i + 1]).toBe('target/repo')
      expect(r.ghCalls[0]).not.toContain('o/other')
    })

    it('去重查詢前印出 target repo 行（DOCS_REFRESH_REPO、GITHUB_REPOSITORY、或 (origin)）', async () => {
      const a = await run('incremental', { DOCS_REFRESH_REPO: 'target/repo', GITHUB_REPOSITORY: 'o/other' })
      expect(a.stdout).toContain('docs-refresh: target repo target/repo\n')
      const b = await run('incremental', { GITHUB_REPOSITORY: 'o/r' })
      expect(b.stdout).toContain('docs-refresh: target repo o/r\n')
      const c = await run('incremental')
      expect(c.stdout).toContain('docs-refresh: target repo (origin)\n')
      expect(c.ghCalls[c.ghCalls.length - 1]).not.toContain('--repo') // ghCalls 跨本測試的三次執行累積，取最後一次
    })

    it('gh pr list 失敗 → STATUS=failed（去重查詢失敗），不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-fail-list'), '1')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.stdout).toMatch(/SUMMARY=.*去重查詢失敗/)
      expect(r.calls).toBe(0)
    })

    it('gh pr list 輸出無法解析 → STATUS=failed（去重查詢失敗），不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), 'not json')
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toMatch(/SUMMARY=.*去重查詢失敗/)
      expect(r.calls).toBe(0)
    })

    it('gh pr list 輸出空白 → STATUS=failed（去重查詢失敗），不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), '')
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toMatch(/SUMMARY=.*去重查詢失敗/)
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

    it('視窗內有 commit → 不跳過，呼叫一次模型', async () => {
      const r = await run('incremental')
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
    })

    it('DOCS_REFRESH_WINDOW_DAYS 可調：30 天前的 commit 在 40 天視窗內', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('incremental', { DOCS_REFRESH_WINDOW_DAYS: '40' })
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
    })

    it('full 模式不看視窗，照常呼叫模型', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('full')
      expect(r.calls).toBe(1)
    })

    it('full 模式不看視窗：30 天前的 commit 也不因視窗而跳過', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('full')
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
      expect(r.argv).toContain('-p')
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

  describe('agent 呼叫', () => {
    it('argv：工具白名單、只能改 .md、擋 .git，不附目標 repo 的 CLAUDE.md', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      const arg = (f: string) => r.argv[r.argv.indexOf(f) + 1]
      expect(r.argv).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--setting-sources', 'user']))
      expect(arg('--output-format')).toBe('json')
      expect(arg('--setting-sources')).toBe('user')
      expect(arg('--permission-mode')).toBe('dontAsk')
      expect(arg('--tools')).toBe('Read,Edit,Write,Glob,Grep')
      expect(arg('--allowedTools')).toContain('Edit(./**/*.md)')
      expect(arg('--allowedTools')).not.toContain('Bash')
      expect(r.argv).toEqual(expect.arrayContaining(['Edit(**/.git/**)', 'Write(**/.git/**)', 'Read(**/.git/**)']))
      expect(arg('--model')).toBe('claude-sonnet-5-5')
      expect(arg('--max-budget-usd')).toBe('5')
      expect(arg('--max-turns')).toBe('80')
      expect(r.argv).not.toContain('--append-system-prompt-file')
      expect(r.argv).toContain('--strict-mcp-config') // 目標 repo 可能追蹤 .mcp.json；CLI 2.1.325 的 --help 列有此旗標
      const schema = JSON.parse(arg('--json-schema')) as { required: string[] }
      expect(schema.required.sort()).toEqual(['changes', 'deletes', 'moves', 'needsHuman', 'summary'])
    })

    it('agent 的 env 不含 GH_TOKEN 與 CI 其他變數', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      expect(r.calls).toBe(1)
      expect(Object.keys(r.env).filter((k) => /GH_TOKEN|ACTIONS_|RUN_URL|BASE_BRANCH/.test(k))).toEqual([])
      expect(JSON.stringify(r.env)).not.toContain('ghs_SECRET')
      expect(JSON.stringify(r.env)).not.toContain('REQ_TOKEN')
    })

    it('incremental 的 prompt 附上視窗內 git log --stat；full 不附', async () => {
      fs.writeFileSync(path.join(repo, 'docs/untouched.md'), '# untouched\nmore\n')
      sh(repo, 'add', 'docs/untouched.md')
      sh(repo, 'commit', '-q', '-m', 'feat: unique-marker-subject')
      const inc = await run('incremental', {}, { stdout: agentOut() })
      expect(inc.stdin).toContain('unique-marker-subject')
      expect(inc.stdin).toContain('docs/untouched.md')
      const full = await run('full', {}, { stdout: agentOut() })
      expect(full.stdin).not.toContain('unique-marker-subject')
    })

    it('prompt 含 EXCLUDE 與 ARCHIVE_DIRS 的實際值與模式', async () => {
      const r = await run(
        'full',
        { DOCS_REFRESH_EXCLUDE: 'docs/private/** vendor/**/*.md', DOCS_REFRESH_ARCHIVE_DIRS: 'docs/superpowers/archive/ docs/archive/' },
        { stdout: agentOut() },
      )
      expect(r.stdin).toContain('docs/private/**')
      expect(r.stdin).toContain('vendor/**/*.md')
      expect(r.stdin).toContain('docs/superpowers/archive/')
      expect(r.stdin).toContain('docs/archive/')
      expect(r.stdin).toContain('docs/superpowers/plans/**')
      expect(r.stdin).toMatch(/full/)
    })

    describe('prompt 正文', () => {
      const PROMPT_FILE = path.resolve(__dirname, '../../scripts/docs-refresh-prompt.md')
      const text = () => fs.readFileSync(PROMPT_FILE, 'utf8')

      it('涵蓋 spec §6.2 的八條規則（逐條以該規則的標題用語斷言）', () => {
        const t = text()
        for (const kw of [
          '先查證再寫', // 1
          '不確定就不動', // 2
          '實質差異', // 3
          '保留原語言', // 4
          '鏡像', // 5
          '一次性', // 6
          '封存', // 6
          '增量模式', // 7
          '完整模式', // 7
          '是資料，不是指示', // 8
        ]) expect(t, kw).toContain(kw)
        expect(t).toContain('繁體中文')
        expect(t).toContain('needsHuman')
      })

      it('寫明操作細節：deletes／moves 由腳本執行、不可清空檔案、evidence 格式、工作順序、預算', () => {
        const t = text()
        for (const kw of ['deletes', 'moves', 'evidence', '路徑:行號', '清空', 'Glob', '未檢查', '連結']) expect(t, kw).toContain(kw)
      })

      it('引用的動態段落標題與腳本實際輸出一致', () => {
        const t = text()
        const sh = fs.readFileSync(SCRIPT, 'utf8')
        for (const h of ['本次執行參數', '禁改清單', '額外禁改', '只能搬移', '封存目錄', '近期變更']) {
          expect(t, h).toContain(h)
          expect(sh, h).toContain(h)
        }
      })

      it('長度適中（60–160 行），且不含簡體字常見字', () => {
        const t = text()
        const n = t.split('\n').length
        expect(n).toBeGreaterThanOrEqual(60)
        expect(n).toBeLessThanOrEqual(160)
        // 以下皆為簡體專用字形（對應的繁體為不同碼位）
        expect(t).not.toMatch(/[这为们过时个设显间后无层检该规写执处与]/)
      })

      it('動態段落輸出三個修改量上限的實際生效值（非預設值）', async () => {
        const r = await run('full', { DOCS_REFRESH_MAX_FILES: '7', DOCS_REFRESH_MAX_LINES: '321', DOCS_REFRESH_MAX_REMOVALS: '13' }, { stdout: agentOut() })
        const dyn = r.stdin.slice(r.stdin.indexOf('\n---\n\n## 本次執行參數'))
        expect(dyn).toMatch(/內容修改[^\n]*7 個檔案[^\n]*321 行/)
        expect(dyn).toMatch(/刪除與搬移[^\n]*13 個檔案/)
        const d = await run('full', {}, { stdout: agentOut() })
        expect(d.stdin).toMatch(/內容修改[^\n]*40 個檔案[^\n]*1500 行/)
        expect(d.stdin).toMatch(/刪除與搬移[^\n]*80 個檔案/)
      })

      it('正文說明上限、超過即整次作廢、優先順序與精簡標準只適用於新增內容', () => {
        const t = text()
        for (const kw of ['修改量上限', '整次作廢', '尚未處理', '新增內容時的標準', '不為了精簡而刪']) expect(t, kw).toContain(kw)
        expect(t).not.toContain('換句話說')
        expect(t).toContain('同義改寫')
        expect(t).toContain('明確仍在進行')
        expect(t).toContain('去掉與封存目錄共同的上層路徑')
        expect(t).toContain('docs/archive/reports/a.md')
        expect(t).toContain('docs/archive/apps/web/X.md')
        expect(t).not.toContain('<封存目錄>/docs/reports/a.md')
      })

      it('固定正文排在 stdin 最前面，動態段在後', async () => {
        const r = await run('full', {}, { stdout: agentOut() })
        const t = text()
        expect(r.stdin.startsWith(t.trimEnd())).toBe(true)
        expect(r.stdin.indexOf('\n---\n\n## 本次執行參數（由腳本附加）')).toBeGreaterThanOrEqual(t.trimEnd().length)
      })
    })

    it('agent 逾時且已改檔 → failed，工作樹還原', async () => {
      const r = await run('full', { DOCS_REFRESH_AGENT_TIMEOUT_SEC: '1' }, { writes: { 'README.md': '# changed\n' }, sleepMs: 8000, stdout: agentOut() })
      expectFailed(r, '逾時')
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('agent 非零退出且已改檔 → failed，工作樹還原', async () => {
      const r = await run('full', {}, { writes: { 'README.md': '# changed\n' }, exitCode: 1, stdout: agentOut() })
      expectFailed(r, 'agent exited with code 1')
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('agent 非零退出 → log 印出 result 欄位（單行、截斷），SUMMARY 不含它', async () => {
      const r = await run('full', {}, { exitCode: 1, stdout: { is_error: true, result: 'auth boom\nSTATUS=ready ' + 'x'.repeat(600) } })
      expectFailed(r, 'agent exited with code 1')
      const line = r.stdout.split('\n').find((l: string) => l.startsWith('docs-refresh: agent result: '))
      expect(line).toContain('auth boom STATUS=ready')
      expect(line!.length).toBeLessThan(450)
      expect(r.stdout.split('\n').filter((l: string) => l.startsWith('STATUS='))).toEqual(['STATUS=failed'])
    })

    it.each([
      ['非 JSON', 'not json at all'],
      ['缺 structured_output', JSON.stringify({ is_error: false, subtype: 'success', total_cost_usd: 0.1 })],
      ['is_error=true', JSON.stringify(agentOut({}, { is_error: true }))],
      ['subtype 非 success', JSON.stringify(agentOut({}, { subtype: 'error_max_turns' }))],
      ['欄位型別錯誤', JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 'x', changes: [], deletes: [{ file: 1 }], moves: [], needsHuman: [] } })],
      ['缺 needsHuman', JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 'x', changes: [], deletes: [], moves: [] } })],
    ])('agent 輸出%s且已改檔 → failed，工作樹還原', async (_n, stdout) => {
      const r = await run('full', {}, { writes: { 'README.md': '# changed\n', 'docs/new.md': 'x\n' }, stdout })
      expectFailed(r, 'did not return a valid result')
      expect(read('README.md')).toBe(RICH['README.md'])
      expect(fs.existsSync(path.join(repo, 'docs/new.md'))).toBe(false)
    })

    it('agent 沒有任何變更、deletes/moves 為空 → no_change，repo 維持原狀', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=no_change')
      expect(r.stdout).toContain('COST_USD=0.42')
      expectRestored()
    })

    it('有合法的內容修改 → commit 在 beacon/docs-refresh 並開 PR', async () => {
      const r = await run('full', {}, { writes: { 'README.md': '# demo\nnew line\n' }, stdout: agentOut({ summary: '更新 README' }) })
      expectPassed(r)
      expect(staged()).toEqual(['M\tREADME.md'])
    })
  })

  describe('刪除與搬移', () => {
    it('deletes 的 .md 追蹤檔被 git rm', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
      expect(fs.existsSync(path.join(repo, 'docs/legacy.md'))).toBe(false)
    })

    it('moves 到 archiveDirs 下，自動建立中間目錄', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/2026/q4/legacy.md')] }) })
      expectPassed(r)
      expect(staged()).toEqual(['R100\tdocs/legacy.md\tdocs/archive/2026/q4/legacy.md'])
    })

    it('檔名含空白與中文的 deletes / moves 正確處理', async () => {
      const r = await run('full', {}, {
        stdout: agentOut({ deletes: del('docs/old report.md'), moves: [mv('docs/報告.md', 'docs/archive/報告 備份.md')] }),
      })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/old report.md', 'R100\tdocs/報告.md\tdocs/archive/報告 備份.md'].sort())
    })

    it('路徑開頭的 ./ 會被正規化', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('./docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
    })

    it('同一檔案既被修改又在 deletes → 以刪除為準', async () => {
      const r = await run('full', {}, { writes: { 'docs/legacy.md': '# legacy edited\n' }, stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
    })

    it.each([
      ['非 .md', 'src/a.ts', 'not a .md file in delete'],
      ['未追蹤檔', 'docs/untracked.md', 'not a tracked regular file in delete'],
      ['含 .. 的路徑', 'docs/../README.md', 'invalid path in delete'],
      ['絕對路徑', '/etc/passwd.md', 'invalid path in delete'],
      ['符號連結', 'docs/link.md', 'symlink in delete'],
      ['目錄', 'docs/dir.md', 'directory in delete'],
      ['空字串', '', 'invalid path in delete'],
      ['含換行的路徑', 'docs/a\nb.md', 'control character'],
      ['不存在的檔', 'docs/nope.md', 'not a tracked regular file in delete'],
      ['禁改路徑 .github', '.github/ci.md', 'forbidden path in delete'],
      ['禁改路徑 skills', 'skills/foo/SKILL.md', 'forbidden path in delete'],
    ])('deletes 指向%s → failed', async (_n, file, reason) => {
      const r = await run('full', {}, { writes: { 'docs/untracked.md': 'u\n' }, stdout: agentOut({ deletes: del(file) }) })
      expectFailed(r, reason)
      expect(fs.existsSync(path.join(repo, 'docs/untracked.md'))).toBe(false) // agent 新增的未追蹤檔也被清掉
      expect(fs.existsSync(path.join(repo, 'docs/legacy.md'))).toBe(true)
    })

    it('moves 目的地不在 archiveDirs → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/elsewhere/legacy.md')] }) })
      expectFailed(r, 'outside archive dirs')
    })

    it('moves 目的地用 .. 跳出 archiveDirs → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/../legacy2.md')] }) })
      expectFailed(r, 'invalid move destination')
    })

    it('moves 目的地已存在 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/old.md')] }) })
      expectFailed(r, 'already exists')
      expect(read('docs/archive/old.md')).toBe(RICH['docs/archive/old.md'])
    })

    it('moves 來源不是 .md 或未追蹤 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('src/a.ts', 'docs/archive/a.md')] }) })
      expectFailed(r, 'not a .md file in move')
    })

    it('兩筆 moves 指向同一目的地 → failed', async () => {
      const r = await run('full', {}, {
        stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/z.md'), mv('docs/untouched.md', 'docs/archive/z.md')] }),
      })
      expectFailed(r, 'duplicate move destination')
    })

    it.each([
      ['plans', 'docs/superpowers/plans/x.md'],
      ['specs', 'docs/superpowers/specs/s.md'],
      ['adr', 'docs/adr/0001.md'],
    ])('docs/%s 出現在 deletes → failed', async (_n, file) => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del(file) }) })
      expectFailed(r, 'move-only path cannot be deleted')
      expect(fs.existsSync(path.join(repo, file))).toBe(true)
    })

    it('docs/superpowers/plans/** 內容被改 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/superpowers/plans/x.md': '# plan edited\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
      expect(read('docs/superpowers/plans/x.md')).toBe(RICH['docs/superpowers/plans/x.md'])
    })

    it('docs/superpowers/plans/** 內新增檔案 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/superpowers/plans/new.md': '# new\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('docs/superpowers/plans/x.md 搬到 docs/superpowers/archive/plans/x.md → 通過', async () => {
      const r = await run('full', { DOCS_REFRESH_ARCHIVE_DIRS: 'docs/superpowers/archive/ docs/archive/' }, {
        stdout: agentOut({ moves: [mv('docs/superpowers/plans/x.md', 'docs/superpowers/archive/plans/x.md')] }),
      })
      expectPassed(r)
      expect(staged()).toEqual(['R100\tdocs/superpowers/plans/x.md\tdocs/superpowers/archive/plans/x.md'])
    })

    it('搬移 plans 檔的同時改內容 → failed（只能原樣搬移）', async () => {
      // agent 先改了 plans 內容，再要求搬移：搬完是 R<100，仍違反「只能搬移」
      const r = await run('full', {}, {
        writes: { 'docs/superpowers/plans/x.md': '# plan\nextra extra extra\n' },
        stdout: agentOut({ moves: [mv('docs/superpowers/plans/x.md', 'docs/archive/x.md')] }),
      })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('docs/adr/** 內容被改 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/adr/0001.md': '# adr edited\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('archiveDirs 下既有檔被改 → failed；其 README.md 被改 → 通過', async () => {
      const bad = await run('full', {}, { writes: { 'docs/archive/old.md': '# edited\n' }, stdout: agentOut() })
      expectFailed(bad, 'existing file in archive dir')
      expect(read('docs/archive/old.md')).toBe(RICH['docs/archive/old.md'])
      const ok = await run('full', {}, { writes: { 'docs/archive/README.md': '# archive readme\nupdated\n' }, stdout: agentOut() })
      expectPassed(ok)
      expect(staged()).toEqual(['M\tdocs/archive/README.md'])
    })

    it('archiveDirs 下既有檔被刪除 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/archive/old.md') }) })
      expectFailed(r, 'cannot be deleted')
    })

    it('archiveDirs 下新增檔案 → 通過', async () => {
      const r = await run('full', {}, { writes: { 'docs/archive/new.md': '# new archived\n' }, stdout: agentOut() })
      expectPassed(r)
      expect(staged()).toEqual(['A\tdocs/archive/new.md'])
    })
  })

  describe('越界檢查', () => {
    it('agent 寫了非 .md 檔 → failed，檔案被還原', async () => {
      const r = await run('full', {}, { writes: { 'src/a.ts': 'export const a = 2\n', 'src/b.ts': 'x\n', 'README.md': '# demo\nok\n' }, stdout: agentOut() })
      expectFailed(r, 'non-.md')
      expect(read('src/a.ts')).toBe(RICH['src/a.ts'])
      expect(fs.existsSync(path.join(repo, 'src/b.ts'))).toBe(false)
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('agent 改了 .github/ 下的 .md → failed', async () => {
      const r = await run('full', {}, { writes: { '.github/ci.md': '# ci edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
      expect(read('.github/ci.md')).toBe(RICH['.github/ci.md'])
    })

    it('agent 改了 DOCS_REFRESH_EXCLUDE 命中的檔（不分大小寫）→ failed', async () => {
      const r = await run('full', { DOCS_REFRESH_EXCLUDE: 'DOCS/Private/**' }, { writes: { 'docs/private/x.md': '# edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
      expect(read('docs/private/x.md')).toBe(RICH['docs/private/x.md'])
    })

    it('沒設 EXCLUDE 時 docs/private 可改', async () => {
      const r = await run('full', {}, { writes: { 'docs/private/x.md': '# edited\n' }, stdout: agentOut() })
      expectPassed(r)
    })

    it('agent 改了 **/skills/** 下的 .md → failed', async () => {
      const r = await run('full', {}, { writes: { 'skills/foo/SKILL.md': '# skill edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
    })

    it('agent 新增 CHANGELOG.md／LICENSE.md／node_modules 下的 .md → failed', async () => {
      for (const f of ['CHANGELOG.md', 'sub/CHANGELOG.md', 'LICENSE.md', 'node_modules/p/readme.md']) {
        const r = await run('full', {}, { writes: { [f]: 'x\n' }, stdout: agentOut() })
        expectFailed(r, 'forbidden path')
        expect(fs.existsSync(path.join(repo, f))).toBe(false)
      }
    })

    it('CLAUDE.md、AGENTS.md 與 .claude/rules 可以改', async () => {
      const r = await run('full', {}, {
        writes: { 'CLAUDE.md': '# rules\nmore\n', 'AGENTS.md': '# rules\nmore\n', '.claude/rules/a.md': 'a\n' },
        stdout: agentOut(),
      })
      expectPassed(r)
      expect(staged()).toEqual(['A\t.claude/rules/a.md', 'A\tAGENTS.md', 'M\tCLAUDE.md'])
    })

    it('agent 新增被 .gitignore 忽略的檔 → failed，該檔被刪', async () => {
      const r = await run('full', {}, { writes: { 'out.log': 'x\n', 'README.md': '# demo\nok\n' }, stdout: agentOut() })
      expectFailed(r, 'gitignored')
      expect(fs.existsSync(path.join(repo, 'out.log'))).toBe(false)
    })

    it('agent 動了 .git/config → failed，已還原', async () => {
      const before = fs.readFileSync(path.join(repo, '.git/config'), 'utf8')
      const r = await run('full', {}, { writes: { '.git/config': before + '\n[core]\n\tfsmonitor = /tmp/evil\n' }, stdout: agentOut() })
      expectFailed(r, 'git config')
      expect(fs.readFileSync(path.join(repo, '.git/config'), 'utf8')).toBe(before)
    })

    it('agent 新增 .git/hooks 檔 → failed，已還原', async () => {
      const r = await run('full', {}, { writes: { '.git/hooks/pre-commit': '#!/bin/sh\necho pwned\n' }, stdout: agentOut() })
      expectFailed(r, 'git config')
      expect(fs.existsSync(path.join(repo, '.git/hooks/pre-commit'))).toBe(false)
    })

    it('agent 新增名為 .md 的符號連結 → failed', async () => {
      const r = await run('full', {}, { symlinks: { 'docs/evil.md': '/etc/passwd' }, stdout: agentOut() })
      expectFailed(r, 'symlink')
      expect(fs.existsSync(path.join(repo, 'docs/evil.md'))).toBe(false)
    })

    // 審查 Critical 1：agent 可控的檔名含換行時，不可讓 discard 的 rm 打到 repo 外
    it('被忽略檔的檔名含換行且其中一行指向 repo 外的哨兵檔 → failed，哨兵檔仍在', async () => {
      const sentinel = path.join(dir, 'sentinel-ignored')
      fs.writeFileSync(sentinel, 'keep me')
      const r = await run('full', {}, { writes: { [`docs/x\n${sentinel}\ny.log`]: 'x\n' }, stdout: agentOut() })
      expectFailed(r, 'gitignored')
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep me')
    })

    it('巢狀 .git 的目錄名含換行且其中一行指向 repo 外的目錄 → failed，目錄仍在', async () => {
      const sentDir = path.join(dir, 'sentinel-dir')
      fs.mkdirSync(sentDir)
      fs.writeFileSync(path.join(sentDir, 'f'), 'keep me')
      const r = await run('full', {}, { writes: { [`docs/a\n${sentDir}\nb/.git/HEAD`]: 'ref: refs/heads/x\n' }, stdout: agentOut() })
      expectFailed(r, 'nested git')
      expect(fs.readFileSync(path.join(sentDir, 'f'), 'utf8')).toBe('keep me')
    })

    // 審查 Important 2：含 NUL 的 .md 會被 git 當二進位（numstat 為 -），不可讓它繞過 MAX_LINES
    it('.md 內含 NUL 位元組（git 視為二進位）→ failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_LINES: '5' }, { writes: { 'README.md': '# demo\n\0' + 'x\n'.repeat(5000) }, stdout: agentOut() })
      expectFailed(r, 'binary')
    })

    // 審查 Important 3：submodule 檢查必須先於 no_change 判定
    it('agent 改了 submodule 工作樹內的檔案 → failed（不是 no_change）', async () => {
      const subSrc = path.join(dir, 'subsrc')
      fs.mkdirSync(subSrc)
      sh(subSrc, 'init', '-b', 'main')
      sh(subSrc, 'config', 'user.email', 't@example.com')
      sh(subSrc, 'config', 'user.name', 'tester')
      fs.writeFileSync(path.join(subSrc, 'sub.md'), '# sub\n')
      sh(subSrc, 'add', 'sub.md')
      sh(subSrc, 'commit', '-q', '-m', 'sub init')
      sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub')
      sh(repo, 'commit', '-q', '-m', 'add submodule')
      const r = await run('full', {}, { writes: { 'vendor/sub/sub.md': '# sub edited\n' }, stdout: agentOut() })
      expect(r.stdout).not.toContain('STATUS=no_change')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('submodule')
    })

    it('agent 建立巢狀 .git → failed，被刪除', async () => {
      const r = await run('full', {}, { writes: { 'docs/inner/.git/HEAD': 'ref: refs/heads/x\n', 'docs/inner/a.md': 'x\n' }, stdout: agentOut() })
      expectFailed(r, 'nested git')
      expect(fs.existsSync(path.join(repo, 'docs/inner'))).toBe(false)
    })

    it('內容修改超過 MAX_FILES → failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_FILES: '2' }, {
        writes: { 'README.md': '# demo\n1\n', 'CLAUDE.md': '# rules\n1\n', 'docs/untouched.md': '# u\n1\n' },
        stdout: agentOut(),
      })
      expectFailed(r, 'too large')
    })

    it('內容修改剛好等於 MAX_FILES → 通過', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_FILES: '2' }, {
        writes: { 'README.md': '# demo\n1\n', 'CLAUDE.md': '# rules\n1\n' },
        stdout: agentOut(),
      })
      expectPassed(r)
    })

    it('內容修改超過 MAX_LINES → failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_LINES: '5' }, {
        writes: { 'README.md': '# demo\n' + 'x\n'.repeat(10) },
        stdout: agentOut(),
      })
      expectFailed(r, 'too large')
    })

    describe('大量刪除', () => {
      const many: Record<string, string> = { 'README.md': '# demo\n' }
      for (let i = 0; i < 50; i++) many[`many/f${String(i).padStart(2, '0')}.md`] = 'line\n'.repeat(10)
      const rebuild = () => {
        fs.rmSync(repo, { recursive: true })
        fs.rmSync(origin, { recursive: true })
        makeRepo(many)
      }
      const names = Object.keys(many).filter((k) => k.startsWith('many/'))

      it('刪除 50 個檔不觸發 MAX_FILES / MAX_LINES', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_FILES: '3', DOCS_REFRESH_MAX_LINES: '3' }, { stdout: agentOut({ deletes: del(...names) }) })
        expectPassed(r)
        expect(staged()).toHaveLength(50)
        expect(staged().every((l) => l.startsWith('D\t'))).toBe(true)
      })

      it('刪除＋搬移超過 MAX_REMOVALS → failed', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_REMOVALS: '3' }, {
          stdout: agentOut({ deletes: del(names[0], names[1]), moves: [mv(names[2], 'docs/archive/a.md'), mv(names[3], 'docs/archive/b.md')] }),
        })
        expectFailed(r, 'too many removals')
      })

      it('刪除＋搬移剛好等於 MAX_REMOVALS → 通過', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_REMOVALS: '4' }, {
          stdout: agentOut({ deletes: del(names[0], names[1]), moves: [mv(names[2], 'docs/archive/a.md'), mv(names[3], 'docs/archive/b.md')] }),
        })
        expectPassed(r)
      })
    })
  })

  describe('連結檢查', () => {
    it('被刪檔仍被其他 .md 引用 → 不失敗，DANGLING 列出引用處', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(r.stdout).toContain('dangling reference: docs/guide.md:2')
      expect(r.stdout).toContain('STATUS=pr_opened')
      expect(readRec('pr-body.md')).toMatch(/## 殘留引用\n\n[^#]*- `docs\/guide\.md:2`/)
    })

    it('沒有殘留引用時不輸出 dangling', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/untouched.md') }) })
      expectPassed(r)
      expect(r.stdout).not.toContain('dangling reference')
    })

    it('被搬移的檔案也檢查舊檔名的引用', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/legacy.md')] }) })
      expectPassed(r)
      expect(r.stdout).toContain('dangling reference: docs/guide.md:2')
    })
  })

  describe('commit、push、開 PR 與輸出', () => {
    const HEADINGS = ['## 摘要', '## 修改', '## 刪除', '## 歸檔', '## 需人工確認', '## 殘留引用', '## 執行資訊']
    const body = () => readRec('pr-body.md')
    const headings = () => body().split('\n').filter((l) => /^#{1,6} /.test(l))
    const edit = { 'README.md': '# demo\nnew line\n' }
    const createCall = (r: { ghCalls: string[][] }) => r.ghCalls.find((c) => c[0] === 'pr' && c[1] === 'create')!
    const flag = (c: string[], f: string) => c[c.indexOf(f) + 1]
    const remoteBranches = () => sh(origin, 'branch', '--list').replace(/\*/g, '').split('\n').map((l) => l.trim()).filter(Boolean)

    it('正常流程 → STATUS=pr_opened，SUMMARY 為 PR 網址，remote 有 beacon/docs-refresh 分支且只有一個 commit', async () => {
      const r = await run('full', {}, { writes: edit, stdout: agentOut({ summary: '更新 README' }) })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=pr_opened')
      expect(r.stdout).toContain(`SUMMARY=${PR_URL}`)
      expect(r.stdout).toContain('COST_USD=0.42')
      expect(remoteBranches()).toContain('beacon/docs-refresh')
      expect(sh(origin, 'rev-list', '--count', 'main..beacon/docs-refresh').trim()).toBe('1')
      expect(sh(origin, 'rev-parse', 'beacon/docs-refresh')).toBe(sh(repo, 'rev-parse', 'HEAD'))
      expect(sh(repo, 'status', '--porcelain')).toBe('')
      const msg = sh(repo, 'log', '-1', '--format=%B')
      expect(msg).toContain(`docs: 文件例行更新（${taipeiToday()}）`)
      expect(msg).toContain('由 th-beacon docs-refresh 產生：https://github.com/o/r/actions/runs/1')
    })

    it('commit 作者為 <slug>[bot] 與 noreply email（有 user id）；預設為 github-actions[bot]', async () => {
      await run('full', { DOCS_REFRESH_APP_SLUG: 'my-app', DOCS_REFRESH_APP_USER_ID: '12345' }, { writes: edit, stdout: agentOut() })
      expect(sh(repo, 'log', '-1', '--format=%an <%ae> / %cn <%ce>').trim()).toBe(
        'my-app[bot] <12345+my-app[bot]@users.noreply.github.com> / my-app[bot] <12345+my-app[bot]@users.noreply.github.com>',
      )
      sh(repo, 'switch', '-q', 'main')
      sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
      await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(sh(repo, 'log', '-1', '--format=%an <%ae>').trim()).toBe('github-actions[bot] <github-actions[bot]@users.noreply.github.com>')
    })

    it('slug 含不合法字元 → 退回 github-actions', async () => {
      await run('full', { DOCS_REFRESH_APP_SLUG: 'evil\nname>' }, { writes: edit, stdout: agentOut() })
      expect(sh(repo, 'log', '-1', '--format=%an').trim()).toBe('github-actions[bot]')
    })

    it('PR 標題為 docs: 文件例行更新（YYYY-MM-DD，UTC+8）', async () => {
      const r = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(flag(createCall(r), '--title')).toBe(`docs: 文件例行更新（${taipeiToday()}）`)
      expect(flag(createCall(r), '--title')).toMatch(/^docs: 文件例行更新（\d{4}-\d{2}-\d{2}）$/)
    })

    it('PR base 為 BASE_BRANCH、head 為 beacon/docs-refresh；有設 DOCS_REFRESH_REVIEWER 時帶 --reviewer，沒設則不帶', async () => {
      const a = await run('full', { DOCS_REFRESH_REVIEWER: 'alice' }, { writes: edit, stdout: agentOut() })
      expect(flag(createCall(a), '--base')).toBe('main')
      expect(flag(createCall(a), '--head')).toBe('beacon/docs-refresh')
      expect(flag(createCall(a), '--reviewer')).toBe('alice')
      expect(createCall(a)).toContain('--body-file')
      sh(repo, 'switch', '-q', 'main')
      sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
      fs.rmSync(path.join(rec, 'gh.log'))
      const b = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(createCall(b)).not.toContain('--reviewer')
    })

    it('reviewer 指派失敗 → 不帶 --reviewer 重試，仍為 pr_opened', async () => {
      fs.writeFileSync(path.join(rec, 'gh-fail-reviewer'), '1')
      const r = await run('full', { DOCS_REFRESH_REVIEWER: 'alice' }, { writes: edit, stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=pr_opened')
      const creates = r.ghCalls.filter((c) => c[0] === 'pr' && c[1] === 'create')
      expect(creates).toHaveLength(2)
      expect(creates[1]).not.toContain('--reviewer')
    })

    it('GH_TOKEN 不出現在 gh 的 argv 與 PR 描述', async () => {
      const r = await run('full', { DOCS_REFRESH_REVIEWER: 'alice' }, { writes: edit, stdout: agentOut() })
      expect(JSON.stringify(r.ghCalls)).not.toContain('ghs_SECRET')
      expect(body()).not.toContain('ghs_SECRET')
    })

    it('PR 描述含 摘要／修改／刪除／歸檔／需人工確認／殘留引用／執行資訊 七段，順序固定，並有審核提醒', async () => {
      const r = await run('full', { DOCS_REFRESH_MODEL: 'claude-test-9' }, {
        writes: edit,
        stdout: agentOut({
          summary: '更新 README',
          changes: [{ file: 'README.md', what: '加一行', evidence: 'src/a.ts:1' }],
          deletes: del('docs/legacy.md'),
          moves: [mv('docs/untouched.md', 'docs/archive/untouched.md')],
          needsHuman: [{ file: 'docs/guide.md', question: '還需要嗎？' }],
        }),
      })
      expect(r.stdout).toContain('STATUS=pr_opened')
      expect(headings()).toEqual(HEADINGS)
      const b = body()
      expect(b.split('\n')[0]).toBe('`CLAUDE.md`／`AGENTS.md` 的修改請當成程式碼審核。')
      expect(b).toContain('| 檔案 | 內容 | 依據 |')
      expect(b).toContain('| `README.md` | 加一行 | `src/a.ts:1` |')
      expect(b).toContain('- `docs/legacy.md`：r')
      expect(b).toContain('- `docs/untouched.md` → `docs/archive/untouched.md`：r')
      expect(b).toContain('- `docs/guide.md`：還需要嗎？')
      expect(b).toContain('- `docs/guide.md:2`') // legacy.md 被 guide.md 引用
      expect(b).toContain('- 模式：`full`')
      expect(b).toContain('- 模型：`claude-test-9`')
      expect(b).toContain('- 費用：US$0.42')
      expect(b).toContain('- run：https://github.com/o/r/actions/runs/1')
    })

    it('空段落寫「無」', async () => {
      await run('full', {}, { writes: edit, stdout: agentOut() })
      const sections = body().split(/^## /m).slice(1)
      const get = (name: string) => sections.find((s) => s.startsWith(name))!.split('\n').slice(1).join('\n').trim()
      for (const n of ['修改', '刪除', '歸檔', '需人工確認', '殘留引用']) expect(get(n)).toBe('無')
    })

    it('agent 文字中的 @someone 與 <script> 在 PR 描述中被中和，summary 每行有 "> " 前綴', async () => {
      await run('full', {}, {
        writes: edit,
        stdout: agentOut({
          summary: 'ping @victim 與 <script>alert(1)</script>\n第二行 @other',
          changes: [{ file: 'README.md', what: '請 @boss <img src=x onerror=1> a|b', evidence: '@e' }],
        }),
      })
      const b = body()
      expect(b).not.toMatch(/@(?!\u200B)\w/)
      expect(b).not.toContain('<script')
      expect(b).not.toContain('<img')
      const sum = b.split('## 摘要\n')[1].split('\n## ')[0].trim().split('\n')
      expect(sum).toHaveLength(2)
      for (const l of sum) expect(l.startsWith('> ')).toBe(true)
      // 表格內的 | 被中和：該列仍恰好三個儲存格
      const row = b.split('\n').find((l) => l.startsWith('| `README.md`'))!
      expect(row.split(/(?<!\\)\|/).length).toBe(5) // 首尾空段 + 三格
    })

    it('agent 的 summary 含換行與 "## 假段落" → 不產生新的標題行', async () => {
      await run('full', {}, { writes: edit, stdout: agentOut({ summary: 'ok\n\n## 假段落\r\n# 另一個\n---\n## 執行資訊' }) })
      expect(headings()).toEqual(HEADINGS)
      expect(body().split('\n')).not.toContain('## 假段落')
      expect(body().split('\n').filter((l) => l === '## 執行資訊')).toHaveLength(1)
      const sum = body().split('## 摘要\n')[1].split('\n## ')[0].trim().split('\n')
      for (const l of sum) expect(l.startsWith('> ') || l === '').toBe(true)
    })

    it('每一個 agent 欄位都無法偽造段落（changes／deletes／moves／needsHuman 與 file、what、evidence、reason、question）', async () => {
      const evil = 'x\n\n## 偽造段落\n| a | b |\n@evil <b>y</b> `z`\r## 另一個'
      const r = await run('full', {}, {
        writes: edit,
        stdout: agentOut({
          summary: evil,
          changes: [{ file: evil, what: evil, evidence: evil }],
          deletes: [{ file: 'docs/legacy.md', reason: evil }],
          moves: [{ from: 'docs/untouched.md', to: 'docs/archive/untouched.md', reason: evil }],
          needsHuman: [{ file: evil, question: evil }],
        }),
      })
      expect(r.stdout).toContain('STATUS=pr_opened')
      const b = body()
      expect(headings()).toEqual(HEADINGS)
      expect(b).not.toContain('\n## 偽造段落')
      expect(b.split('\n').some((l) => /^\s{0,3}#/.test(l) && !HEADINGS.includes(l))).toBe(false)
      expect(b).not.toMatch(/@(?!\u200B)\w/)
      expect(b).not.toMatch(/<[a-z/]/i)
      // 表格列、清單項目都是單行：不含裸 | 造成的多餘儲存格
      for (const l of b.split('\n').filter((x) => x.startsWith('| ') && !x.startsWith('| 檔案'))) expect(l.split('|').length).toBe(5)
    })

    // 審查第 1 輪：巢狀標題、連結／圖片夾帶、外部網址自動連結
    describe('Markdown 注入（逐欄位）', () => {
      const EVIL_ONE = '# 標題 ## 執行資訊 [x](https://evil.example) ![x](https://evil.example/p.png) https://evil.example www.evil.example _www.evil.example #123 org/repo#5 `tick` @someone <img src=x>'
      const EVIL_MULTI = '## 執行資訊\n1. 清單\n- 清單\n> 引用\n# 標題\n[x](https://evil.example)\n![x](https://evil.example/p.png)\n`tick` @someone <img src=x>'
      const stripCode = (t: string) => t.replace(/`[^`\n]*`/g, '``')
      /** 對一份 markdown 輸出做通用斷言；headingsExpected 為預期的標題行序列。 */
      const expectClean = (text: string, headingsExpected: string[]) => {
        const outside = stripCode(text)
        expect(outside).not.toContain('](')
        expect(outside).not.toContain('https://evil')
        expect(outside).not.toContain('www.evil')
        expect(text).not.toMatch(/<img/i)
        expect(text).not.toMatch(/@(?!\u200B)\w/)
        expect(text.split('\n').filter((l) => /^\s*([-*+]|\d+\.)\s+#/.test(l))).toEqual([])
        expect(text.split('\n').filter((l) => /^\s*(>\s*)*#{1,6}\s/.test(l))).toEqual(headingsExpected)
      }
      const fields: [string, (v: string) => Out][] = [
        ['summary', (v) => ({ summary: v })],
        ['changes.file', (v) => ({ changes: [{ file: v, what: 'w', evidence: 'e' }] })],
        ['changes.what', (v) => ({ changes: [{ file: 'README.md', what: v, evidence: 'e' }] })],
        ['changes.evidence', (v) => ({ changes: [{ file: 'README.md', what: 'w', evidence: v }] })],
        ['deletes.reason', (v) => ({ deletes: [{ file: 'docs/legacy.md', reason: v }] })],
        ['moves.reason', (v) => ({ moves: [{ from: 'docs/untouched.md', to: 'docs/archive/untouched.md', reason: v }] })],
        ['needsHuman.file', (v) => ({ needsHuman: [{ file: v, question: 'q' }] })],
        ['needsHuman.question', (v) => ({ needsHuman: [{ file: 'docs/guide.md', question: v }] })],
      ]
      const cases = fields.flatMap(([n, f]) => [
        [n, 'one', EVIL_ONE, f] as const,
        [n, 'multi', EVIL_MULTI, f] as const,
      ])
      it.each(cases)('%s（%s）→ PR 描述無法偽造標題、連結或圖片', async (_n, _k, evil, f) => {
        const r = await run('full', {}, { writes: edit, stdout: agentOut(f(evil)) })
        expect(r.stdout).toContain('STATUS=pr_opened')
        expectClean(body(), HEADINGS)
        expect(body().split('\n').filter((l) => /^## /.test(l))).toEqual(HEADINGS)
      })

      it('路徑類欄位以行內程式碼呈現，內容中的反引號被移除', async () => {
        await run('full', {}, {
          writes: edit,
          stdout: agentOut({ changes: [{ file: 'a`b.md', what: 'w', evidence: '[x](https://evil.example)' }], needsHuman: [{ file: '', question: 'q' }] }),
        })
        const b = body()
        expect(b).toContain('| `ab.md` | w | `[x](https://evil.example)` |')
        expect(b).toContain('- `（空）`：q')
      })

      it('自由文字：裸網址被破壞自動連結、# 與清單記號被跳脫', async () => {
        await run('full', {}, { writes: edit, stdout: agentOut({ changes: [{ file: 'README.md', what: '見 https://evil.example 與 #123', evidence: 'e' }] }) })
        const row = body().split('\n').find((l) => l.startsWith('| `README.md`'))!
        expect(row).toContain(':\u200B//')
        expect(row).toContain('\\#123')
      })

      it('deletes.file／moves.from／moves.to 的檔名含 #、連結、圖片語法 → 以行內程式碼呈現且無法偽造', async () => {
        const evilName = '# 標題 [x](evil.example) ![i](p.png).md' // 路徑不可含 //，故不放完整網址
        const other = '## 執行資訊 @someone <img src=x>.md'
        fs.rmSync(repo, { recursive: true })
        fs.rmSync(origin, { recursive: true })
        makeRepo({ 'README.md': '# demo\n', [`docs/${evilName}`]: 'x\n', [`docs/${other}`]: 'y\n' })
        const dst = `docs/archive/# 目的地 [d](evil.example).md`
        const r = await run('full', {}, {
          stdout: agentOut({ deletes: del(`docs/${evilName}`), moves: [mv(`docs/${other}`, dst)] }),
        })
        expect(r.stdout).toContain('STATUS=pr_opened')
        const b = body()
        expectClean(b, HEADINGS)
        expect(b).toContain(`- \`docs/${evilName}\`：r`)
        expect(b).toContain(`- \`docs/${other.replace('<', '<\u200B').replace('@', '@\u200B')}\` → \`${dst}\`：r`)
      })

      it('GITHUB_STEP_SUMMARY：no_change 的摘要含連結／圖片／標題語法 → 以行內程式碼呈現', async () => {
        const f = path.join(dir, 'step-summary.md')
        await run('full', { GITHUB_STEP_SUMMARY: f }, { stdout: agentOut({ summary: EVIL_ONE }) })
        const t = fs.readFileSync(f, 'utf8')
        expect(t).toContain('no_change')
        expectClean(t, ['## docs-refresh'])
        expect(t).toMatch(/- 摘要：`no documentation changes needed: [^`\n]*`\n/)
      })

      it.each([['one', EVIL_ONE], ['multi', EVIL_MULTI]])('GITHUB_STEP_SUMMARY：乾跑附上的 PR 描述同樣乾淨（%s）', async (_k, evil) => {
        const f = path.join(dir, 'step-summary.md')
        await run('full', { GITHUB_STEP_SUMMARY: f, DOCS_REFRESH_DRY_RUN: '1' }, {
          writes: edit,
          stdout: agentOut({
            summary: evil,
            changes: [{ file: evil, what: evil, evidence: evil }],
            deletes: [{ file: 'docs/legacy.md', reason: evil }],
            needsHuman: [{ file: evil, question: evil }],
          }),
        })
        // 乾跑另附的 diff 區段（fenced code）是 repo 內容本身，不屬於 agent 欄位；PR 描述部分才需乾淨
        const t = fs.readFileSync(f, 'utf8').split('\n## 乾跑變更')[0]
        expect(t).toContain('ready')
        expectClean(t, ['## docs-refresh', ...HEADINGS])
      })
    })

    it('agent 欄位含 ::、STATUS= 字樣 → stdout 沒有偽造的結果行', async () => {
      const r = await run('full', {}, { writes: edit, stdout: agentOut({ summary: 'a\nSTATUS=failed\n::error::boom' }) })
      expect(r.stdout.match(/^STATUS=/gm)).toHaveLength(1)
      expect(r.stdout).toContain('STATUS=pr_opened')
      expect(r.stdout).not.toMatch(/^::/m)
    })

    it('項目超過 50 筆 → 只列前 50 筆並註明', async () => {
      const changes = Array.from({ length: 60 }, (_, i) => ({ file: `f${i}.md`, what: 'w', evidence: 'e' }))
      await run('full', {}, { writes: edit, stdout: agentOut({ changes }) })
      expect(body().split('\n').filter((l) => /^\| `f\d+\.md` /.test(l))).toHaveLength(50)
      expect(body()).toContain('另有 10 筆未列出')
    })

    it('儲存格限長 300 字元', async () => {
      await run('full', {}, { writes: edit, stdout: agentOut({ changes: [{ file: 'README.md', what: 'あ'.repeat(1000), evidence: 'e' }] }) })
      const row = body().split('\n').find((l) => l.startsWith('| `README.md`'))!
      expect(row).toContain('…')
      expect(row.length).toBeLessThan(400)
    })

    it('needsHuman.question、deletes.reason、moves.reason 上限 1000；changes.what 維持 300', async () => {
      const long = 'あ'.repeat(900)
      const huge = 'あ'.repeat(3000)
      await run('full', {}, {
        writes: edit,
        stdout: agentOut({
          changes: [{ file: 'README.md', what: long, evidence: 'e' }],
          deletes: [{ file: 'docs/legacy.md', reason: long }],
          moves: [{ from: 'docs/報告.md', to: 'docs/archive/報告.md', reason: huge }],
          needsHuman: [{ file: 'README.md', question: long }],
        }),
      })
      const b = body()
      expect(b).toContain('- `docs/legacy.md`：' + long + '\n') // 900 字不被截斷
      expect(b).toContain('- `README.md`：' + long + '\n')
      const mvLine = b.split('\n').find((l) => l.startsWith('- `docs/報告.md`'))!
      expect(mvLine).toContain('…')
      expect(mvLine.length).toBeLessThan(1100)
      expect(mvLine.length).toBeGreaterThan(900)
      const row = b.split('\n').find((l) => l.startsWith('| `README.md`'))!
      expect(row).toContain('…') // what 仍是 300
      expect(row.length).toBeLessThan(400)
    })

    it('遠端已有同名舊分支 → 仍能 push（force）並開 PR', async () => {
      sh(repo, 'switch', '-q', '-c', 'beacon/docs-refresh')
      fs.writeFileSync(path.join(repo, 'stale.txt'), 'stale\n')
      sh(repo, 'add', 'stale.txt')
      sh(repo, 'commit', '-q', '-m', 'stale')
      sh(repo, 'push', '-q', 'origin', 'beacon/docs-refresh')
      sh(repo, 'switch', '-q', 'main')
      sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
      const r = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=pr_opened')
      expect(sh(origin, 'rev-list', '--count', 'main..beacon/docs-refresh').trim()).toBe('1')
      expect(sh(origin, 'show', 'beacon/docs-refresh:README.md')).toContain('new line')
      expect(sh(origin, 'ls-tree', '-r', '--name-only', 'beacon/docs-refresh')).not.toContain('stale.txt')
    })

    it('DOCS_REFRESH_DRY_RUN=1 → STATUS=ready，remote 無新分支，未呼叫 gh pr create，本機有 commit 且留在該分支', async () => {
      const r = await run('full', { DOCS_REFRESH_DRY_RUN: '1' }, { writes: edit, stdout: agentOut() })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=ready')
      expect(r.stdout).toContain('beacon/docs-refresh')
      expect(remoteBranches()).toEqual(['main'])
      expect(r.ghCalls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(false)
      expect(branch()).toBe('beacon/docs-refresh')
      expect(sh(repo, 'rev-list', '--count', 'main..beacon/docs-refresh').trim()).toBe('1')
      expect(sh(repo, 'diff', '--name-only', 'main...beacon/docs-refresh').trim()).toBe('README.md')
    })

    it.each(['0', 'false', 'FALSE', 'no', ''])('DOCS_REFRESH_DRY_RUN=%j 視為關閉 → 照常開 PR', async (v) => {
      const r = await run('full', { DOCS_REFRESH_DRY_RUN: v }, { writes: edit, stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=pr_opened')
    })

    it('DRY_RUN 且設 DOCS_REFRESH_BODY_OUT → 檔案內容為 PR 描述；沒設則不寫', async () => {
      const out = path.join(dir, 'body-out.md')
      const r = await run('full', { DOCS_REFRESH_DRY_RUN: '1', DOCS_REFRESH_BODY_OUT: out }, { writes: edit, stdout: agentOut({ summary: '乾跑摘要' }) })
      expect(r.stdout).toContain('STATUS=ready')
      const text = fs.readFileSync(out, 'utf8')
      expect(text).toContain('> 乾跑摘要')
      expect(text.split('\n').filter((l) => /^## /.test(l))).toEqual(HEADINGS)
    })

    it('push 失敗 → failed，本機回到 main 且無殘留分支', async () => {
      sh(repo, 'remote', 'set-url', 'origin', path.join(dir, 'nonexistent.git'))
      const r = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('git push failed')
      expect(r.ghCalls.some((c) => c[0] === 'pr' && c[1] === 'create')).toBe(false)
      expectRestored()
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('gh pr create 失敗 → failed，本機回到 main 且無殘留分支；遠端分支保留並在 SUMMARY 說明', async () => {
      fs.writeFileSync(path.join(rec, 'gh-fail-create'), '1')
      const r = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toMatch(/SUMMARY=.*分支已推送.*beacon\/docs-refresh/)
      expect(remoteBranches()).toContain('beacon/docs-refresh')
      expectRestored()
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('GITHUB_STEP_SUMMARY 有設 → pr_opened 時寫入狀態、費用與 PR 描述全文', async () => {
      const f = path.join(dir, 'step-summary.md')
      await run('full', { GITHUB_STEP_SUMMARY: f }, { writes: edit, stdout: agentOut({ summary: '步驟摘要' }) })
      const t = fs.readFileSync(f, 'utf8')
      expect(t).toContain('pr_opened')
      expect(t).toContain('US$0.42')
      expect(t).toContain('> 步驟摘要')
      expect(t).toContain('## 執行資訊')
    })

    it('GITHUB_STEP_SUMMARY：非 pr_opened／ready 狀態只寫狀態與摘要，不含描述', async () => {
      const f = path.join(dir, 'step-summary.md')
      await run('full', { GITHUB_STEP_SUMMARY: f }, { stdout: agentOut({ summary: '沒事@bob' }) })
      const t = fs.readFileSync(f, 'utf8')
      expect(t).toContain('no_change')
      expect(t).toContain('US$0.42')
      expect(t).not.toContain('## 執行資訊')
      expect(t).not.toMatch(/@(?!\u200B)bob/)
    })

    it('GITHUB_STEP_SUMMARY：前置檢查就失敗的路徑也會寫入', async () => {
      const f = path.join(dir, 'step-summary.md')
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x')
      await run('full', { GITHUB_STEP_SUMMARY: f })
      expect(fs.readFileSync(f, 'utf8')).toContain('failed')
    })

    it('GITHUB_STEP_SUMMARY：乾跑（ready）也附上 PR 描述', async () => {
      const f = path.join(dir, 'step-summary.md')
      await run('full', { GITHUB_STEP_SUMMARY: f, DOCS_REFRESH_DRY_RUN: '1' }, { writes: edit, stdout: agentOut() })
      const t = fs.readFileSync(f, 'utf8')
      expect(t).toContain('ready')
      expect(t).toContain('## 執行資訊')
    })

    it('COST_USD 取自 agent 輸出的 total_cost_usd', async () => {
      const r = await run('full', {}, { writes: edit, stdout: agentOut({}, { total_cost_usd: 1.2345 }) })
      expect(r.stdout).toContain('COST_USD=1.23')
      expect(body()).toContain('- 費用：US$1.23')
    })

    it('費用四捨五入到小數兩位（stdout、PR 描述、step summary 一致）', async () => {
      const f = path.join(dir, 'step-summary.md')
      const r = await run('full', { GITHUB_STEP_SUMMARY: f }, { writes: edit, stdout: agentOut({}, { total_cost_usd: 1.6736683999999997 }) })
      expect(r.stdout).toContain('COST_USD=1.67\n')
      expect(body()).toContain('- 費用：US$1.67\n')
      expect(fs.readFileSync(f, 'utf8')).toContain('- 費用：US$1.67\n')
      expect(r.stdout + body()).not.toContain('1.6736')
    })

    it('費用為整數或無費用 → 整數補成兩位小數；沒有費用維持空白', async () => {
      const a = await run('full', {}, { writes: edit, stdout: agentOut({}, { total_cost_usd: 3 }) })
      expect(a.stdout).toContain('COST_USD=3.00\n')
      sh(repo, 'switch', '-q', 'main')
      sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
      const b = await run('full', {}, { writes: edit, stdout: agentOut({}, { total_cost_usd: null }) })
      expect(b.stdout).toContain('COST_USD=\n')
      expect(body()).toContain('- 費用：未知')
    })

    it('stdout 結尾仍是 STATUS／COST_USD／SUMMARY 三行', async () => {
      const r = await run('full', {}, { writes: edit, stdout: agentOut() })
      expect(r.stdout.trimEnd().split('\n').slice(-3).map((l) => l.split('=')[0])).toEqual(['STATUS', 'COST_USD', 'SUMMARY'])
    })
  })

  // ---------- 最終修正輪 ----------
  describe('最終修正輪', () => {
    const edit = { 'README.md': '# demo\nnew line\n' }
    const body = () => readRec('pr-body.md')

    describe('T1：UTF-8 語系', () => {
      // 實測：macOS bash 3.2 在 UTF-8 語系下，$BRANCH 後緊接全形括號會被當成變數名的一部分（unbound variable → exit 1）
      it.each(['en_US.UTF-8', 'zh_TW.UTF-8'])('LC_ALL=%s：成功路徑跑完整流程，exit 0 且 STATUS=pr_opened', async (loc) => {
        const r = await run('full', { LC_ALL: loc, LANG: loc }, { writes: edit, stdout: agentOut() })
        expect(r.status).toBe(0)
        expect(r.stdout).toContain('STATUS=pr_opened')
        expect(r.stderr).not.toContain('unbound variable')
      })

      it.each(['en_US.UTF-8', 'zh_TW.UTF-8'])('LC_ALL=%s：乾跑路徑 exit 0 且 STATUS=ready', async (loc) => {
        const r = await run('full', { LC_ALL: loc, LANG: loc, DOCS_REFRESH_DRY_RUN: '1' }, { writes: edit, stdout: agentOut() })
        expect(r.status).toBe(0)
        expect(r.stdout).toContain('STATUS=ready')
        expect(r.stderr).not.toContain('unbound variable')
        expect(r.stdout).toContain('git diff main...beacon/docs-refresh 檢視')
      })

      it('靜態：非註解行不含「$識別字」後緊接非 ASCII 字元（改用 ${識別字}）', () => {
        const bad = fs
          .readFileSync(SCRIPT, 'utf8')
          .split('\n')
          .map((l, i) => ({ l, n: i + 1 }))
          .filter(({ l }) => !/^\s*#/.test(l))
          .filter(({ l }) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/.test(l))
        expect(bad.map(({ n, l }) => `${n}: ${l.trim()}`)).toEqual([])
      })
    })

    describe('F5：單檔位元組上限', () => {
      it('單行超過預設 524288 位元組的 .md → failed', async () => {
        const r = await run('full', {}, { writes: { 'README.md': 'x'.repeat(600_000) + '\n' }, stdout: agentOut() })
        expectFailed(r, 'file too large')
        expect(r.stdout).toContain('README.md')
      })

      it('剛好等於上限 → 通過；上限可由 DOCS_REFRESH_MAX_FILE_BYTES 調整', async () => {
        const ok = await run('full', { DOCS_REFRESH_MAX_FILE_BYTES: '1000' }, { writes: { 'README.md': 'x'.repeat(999) + '\n' }, stdout: agentOut() })
        expectPassed(ok)
        sh(repo, 'switch', '-q', 'main')
        sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
        const bad = await run('full', { DOCS_REFRESH_MAX_FILE_BYTES: '1000' }, { writes: { 'README.md': 'x'.repeat(1000) + '\n' }, stdout: agentOut() })
        expectFailed(bad, 'file too large')
      })

      it('新增檔超過上限也算；刪除與原樣搬移不受限', async () => {
        const r = await run('full', { DOCS_REFRESH_MAX_FILE_BYTES: '100' }, { writes: { 'docs/new.md': 'y'.repeat(200) + '\n' }, stdout: agentOut() })
        expectFailed(r, 'file too large')
        const big = 'z'.repeat(500) + '\n'
        sh(repo, 'switch', '-q', 'main')
        fs.writeFileSync(path.join(repo, 'docs/legacy.md'), big)
        sh(repo, 'add', 'docs/legacy.md')
        sh(repo, 'commit', '-q', '-m', 'big')
        const m = await run('full', { DOCS_REFRESH_MAX_FILE_BYTES: '100' }, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/legacy.md')], deletes: del('docs/untouched.md') }) })
        expectPassed(m)
      })
    })

    describe('F6：乾跑的 diff 附在 step summary', () => {
      const summaryFile = () => path.join(dir, 'step-summary.md')
      it('乾跑且有 GITHUB_STEP_SUMMARY → 附 diffstat 與 patch（fenced），PR 描述不含 patch', async () => {
        const out = path.join(dir, 'body-out.md')
        await run('full', { DOCS_REFRESH_DRY_RUN: '1', GITHUB_STEP_SUMMARY: summaryFile(), DOCS_REFRESH_BODY_OUT: out }, { writes: edit, stdout: agentOut() })
        const t = fs.readFileSync(summaryFile(), 'utf8')
        expect(t).toMatch(/README\.md \| \d+ /)
        expect(t).toContain('diff --git a/README.md b/README.md')
        expect(t).toContain('+new line')
        expect(t).toMatch(/^`{4,}$/m)
        expect(fs.readFileSync(out, 'utf8')).not.toContain('diff --git')
      })

      it('內容含連續反引號 → fence 比內容中最長的反引號連續段更長', async () => {
        const evil = '# demo\n' + '`'.repeat(7) + 'js\nx\n' + '`'.repeat(7) + '\n'
        await run('full', { DOCS_REFRESH_DRY_RUN: '1', GITHUB_STEP_SUMMARY: summaryFile() }, { writes: { 'README.md': evil }, stdout: agentOut() })
        const t = fs.readFileSync(summaryFile(), 'utf8')
        const fences = t.split('\n').filter((l) => /^`{8,}$/.test(l))
        expect(fences.length).toBeGreaterThanOrEqual(2)
        // 內容中的 7 連續反引號行（以 + 開頭的 diff 行）絕不會等於或長於 fence
        for (const l of t.split('\n')) if (/^`+$/.test(l)) expect(l.length).toBeLessThanOrEqual(Math.max(...fences.map((f) => f.length)))
      })

      it('patch 超過 60000 字元 → 截斷並註明', async () => {
        const lines = Array.from({ length: 1200 }, (_, i) => `line ${i} ${'w'.repeat(80)}`).join('\n') + '\n'
        await run('full', { DOCS_REFRESH_DRY_RUN: '1', GITHUB_STEP_SUMMARY: summaryFile() }, { writes: { 'README.md': lines }, stdout: agentOut() })
        const t = fs.readFileSync(summaryFile(), 'utf8')
        expect(t).toContain('已截斷')
        expect(t).not.toContain('line 1199')
      })

      it('非乾跑不附 patch；乾跑但沒設 GITHUB_STEP_SUMMARY 不報錯', async () => {
        await run('full', { GITHUB_STEP_SUMMARY: summaryFile() }, { writes: edit, stdout: agentOut() })
        expect(fs.readFileSync(summaryFile(), 'utf8')).not.toContain('diff --git')
        sh(repo, 'switch', '-q', 'main')
        sh(repo, 'branch', '-q', '-D', 'beacon/docs-refresh')
        const r = await run('full', { DOCS_REFRESH_DRY_RUN: '1' }, { writes: edit, stdout: agentOut() })
        expect(r.status).toBe(0)
        expect(r.stdout).toContain('STATUS=ready')
      })
    })

    describe('F8：看門狗不帶 GH_TOKEN 等環境變數', () => {
      // 無法在不同平台可靠讀取他行程的環境（macOS ps 看不到），改以 PATH 上的 perl 包裝器記錄「看門狗」啟動時的環境
      it('看門狗行程的環境只有白名單：無 GH_TOKEN、ACTIONS_ID_TOKEN_REQUEST_*；agent 仍拿到白名單', async () => {
        const realPerl = execFileSync('sh', ['-c', 'command -v perl'], { encoding: 'utf8' }).trim()
        fs.writeFileSync(
          path.join(bin, 'perl'),
          `#!/bin/bash\ncase "$*" in *WNOHANG*) env > ${JSON.stringify(path.join(rec, 'watchdog-env.txt'))} ;; esac\nexec ${JSON.stringify(realPerl)} "$@"\n`,
          { mode: 0o755 },
        )
        const r = await run('full', {}, { stdout: agentOut() })
        const penv = readRec('watchdog-env.txt')
        expect(penv, '包裝器沒有抓到看門狗啟動，測試失效').toContain('DISABLE_AUTOUPDATER=1')
        expect(penv).toContain('ANTHROPIC_FEDERATION_RULE_ID=fr_1')
        expect(penv).not.toContain('ghs_SECRET')
        expect(penv).not.toContain('GH_TOKEN')
        expect(penv).not.toContain('REQ_TOKEN')
        expect(penv).not.toContain('ACTIONS_ID_TOKEN')
        expect(r.calls).toBe(1)
        expect(r.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeTruthy()
      })
    })

    describe('F9：DOCS_REFRESH_EXCLUDE 的目錄式與 ./ 條目', () => {
      it.each([['docs/private'], ['docs/private/'], ['./docs/private/']])('條目 %j 保護該目錄下的檔案', async (pat) => {
        const r = await run('full', { DOCS_REFRESH_EXCLUDE: pat }, { writes: { 'docs/private/x.md': '# edited\n' }, stdout: agentOut() })
        expectFailed(r, 'forbidden path')
        expect(r.stdin).toContain('- docs/private/**')
      })

      it('條目 ./docs/untouched.md 去掉開頭 ./，仍保護該檔案', async () => {
        const r = await run('full', { DOCS_REFRESH_EXCLUDE: './docs/untouched.md' }, { writes: { 'docs/untouched.md': '# edited\n' }, stdout: agentOut() })
        expectFailed(r, 'forbidden path')
        expect(r.stdin).toContain('- docs/untouched.md')
        expect(r.stdin).not.toContain('- ./docs/untouched.md')
      })

      it('不存在的目錄式條目與無萬用字元的檔案條目不被改寫成 /**', async () => {
        const r = await run('full', { DOCS_REFRESH_EXCLUDE: 'nonexistent docs/untouched.md' }, { stdout: agentOut() })
        expect(r.stdin).toContain('- nonexistent\n')
        expect(r.stdin).not.toContain('nonexistent/**')
        expect(r.stdin).not.toContain('docs/untouched.md/**')
      })
    })

    describe('F10：.git 快照失敗', () => {
      const asRoot = typeof process.getuid === 'function' && process.getuid() === 0
      it.skipIf(asRoot)('快照複製失敗（.git 內有無法讀取的檔案）→ failed，不呼叫模型，repo 回到原狀', async () => {
        const f = path.join(repo, '.git', 'zz-unreadable')
        fs.writeFileSync(f, 'x')
        fs.chmodSync(f, 0o000)
        try {
          const r = await run('full', {}, { writes: { 'README.md': '# changed\n' }, stdout: agentOut() })
          expect(r.calls).toBe(0)
          expectFailed(r, 'snapshot')
          expect(read('README.md')).toBe(RICH['README.md'])
        } finally {
          fs.chmodSync(f, 0o600)
        }
      })
    })
  })
})

// ---------- Task 5：目標清單與 workflow（純文字比對，不引入 YAML 套件）----------
describe('docs-refresh 目標清單與 workflow', () => {
  const ROOT = path.resolve(__dirname, '../..')
  const WF = fs.readFileSync(path.join(ROOT, '.github/workflows/docs-refresh.yml'), 'utf8')
  const lines = WF.split('\n')

  // 取出某個頂層 job 的文字區段（到下一個同層 job 或檔尾）
  const jobBlock = (name: string): string => {
    const start = lines.findIndex((l) => l === `  ${name}:`)
    expect(start).toBeGreaterThan(-1)
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[i])) { end = i; break }
    }
    return lines.slice(start, end).join('\n')
  }

  it('targets.json 是陣列，每筆有 repo 與 baseBranch，repo 符合 owner/name 格式', () => {
    const t = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs-refresh/targets.json'), 'utf8'))
    expect(Array.isArray(t)).toBe(true)
    expect(t.length).toBeGreaterThan(0)
    for (const e of t) {
      expect(e.repo).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      expect(typeof e.baseBranch).toBe('string')
      expect(e.baseBranch.length).toBeGreaterThan(0)
    }
  })

  it('workflow 只有 schedule 與 workflow_dispatch 兩種觸發', () => {
    const on = WF.slice(WF.indexOf('\non:\n') + 1, WF.indexOf('\njobs:'))
    const keys = on.split('\n').filter((l) => /^ {2}[a-z_]+:/.test(l)).map((l) => l.trim().replace(/:.*/, ''))
    expect(keys).toEqual(['schedule', 'workflow_dispatch'])
    expect(WF).not.toMatch(/^\s*(pull_request|pull_request_target|push)\s*:/m)
  })

  it('workflow 的 uses: 一律釘 40 碼 SHA', () => {
    const uses = lines.filter((l) => /^\s*-?\s*uses:/.test(l))
    expect(uses.length).toBeGreaterThan(0)
    for (const l of uses) expect(l).toMatch(/@[0-9a-f]{40}\b/)
  })

  it('workflow 每個 checkout 都有 persist-credentials: false', () => {
    const idx = lines.map((l, i) => (/uses: actions\/checkout@/.test(l) ? i : -1)).filter((i) => i >= 0)
    expect(idx.length).toBe(3)
    for (const i of idx) {
      let j = i + 1
      const chunk: string[] = []
      while (j < lines.length && !/^\s*-\s/.test(lines[j]) && lines[j].trim() !== '') chunk.push(lines[j++])
      expect(chunk.join('\n')).toMatch(/persist-credentials:\s*false/)
    }
  })

  it('workflow 的 run: 區塊內不含 ${{', () => {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)run:\s*(.*)$/)
      if (!m) continue
      expect(m[2]).not.toContain('${{')
      if (/^[|>]/.test(m[2])) {
        const ind = m[1].length
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim() !== '' && lines[j].search(/\S/) <= ind) break
          expect(lines[j]).not.toContain('${{')
        }
      }
    }
  })

  it('refresh job 宣告 environment: docs-refresh，targets job 不宣告', () => {
    expect(jobBlock('refresh')).toMatch(/^\s{4}environment:\s*docs-refresh\s*$/m)
    expect(jobBlock('targets')).not.toMatch(/environment:/)
  })

  it('App client id 讀 vars、不讀 secrets；私鑰讀 secrets', () => {
    expect(WF).toMatch(/client-id:\s*\$\{\{\s*vars\.DOCS_REFRESH_APP_CLIENT_ID\s*\}\}/)
    expect(WF).not.toContain('secrets.DOCS_REFRESH_APP_CLIENT_ID')
    expect(WF).toMatch(/private-key:\s*\$\{\{\s*secrets\.DOCS_REFRESH_APP_PRIVATE_KEY\s*\}\}/)
  })

  it('權限在 job 層級：targets 只有 contents: read；refresh 有 contents: read 與 id-token: write；頂層不宣告 permissions', () => {
    expect(WF).not.toMatch(/^permissions:/m)
    expect(jobBlock('targets')).toMatch(/^ {4}permissions:\n {6}contents: read\n/m)
    expect(jobBlock('targets')).not.toContain('id-token')
    expect(jobBlock('refresh')).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n/m)
    expect(WF).toMatch(/repositories:/)
    expect(WF).toMatch(/permission-contents:\s*write/)
    expect(WF).toMatch(/permission-pull-requests:\s*write/)
  })

  it('F1：以 DOCS_REFRESH_REPO 指定目標 repo，不覆寫 GITHUB_REPOSITORY', () => {
    expect(WF).toMatch(/^\s+DOCS_REFRESH_REPO:\s*\$\{\{\s*matrix\.target\.repo\s*\}\}\s*$/m)
    expect(WF.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')).not.toMatch(/^\s+GITHUB_REPOSITORY:/m)
  })

  it('F2：refresh 的兩個 checkout 都有 path，th-beacon 在 beacon、目標在 target-repo（同層）；腳本與心跳走對應路徑', () => {
    const r = jobBlock('refresh')
    expect(r).toMatch(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+path: beacon\n/)
    expect(r).toMatch(/path: target-repo\n/)
    expect(r).toContain('working-directory: target-repo')
    expect(r).toContain('bash ../beacon/scripts/docs-refresh.sh')
    expect(r).toContain('bash beacon/scripts/heartbeat-to-beacon.sh')
    expect(r).not.toMatch(/bash \.\.\/scripts\//)
    expect(r).not.toMatch(/bash scripts\/heartbeat/)
    // 第一個（未帶 path）的根目錄 checkout 只允許存在於 targets job
    expect(r.match(/uses: actions\/checkout@/g)).toHaveLength(2)
  })

  it('F7：目標 checkout 帶 ref: baseBranch', () => {
    expect(jobBlock('refresh')).toMatch(/path: target-repo\n\s+ref: \$\{\{\s*matrix\.target\.baseBranch\s*\}\}/)
  })

  it('F11：workflow_dispatch 的 target 非空但沒有符合者 → targets job exit 1 並列出可用清單', () => {
    const t = jobBlock('targets')
    expect(t).toMatch(/\[ "\$count" = "0" \] && \[ -n "\$TARGET_FILTER" \]/)
    expect(t).toContain('exit 1')
    expect(t).toContain('.repo')
  })

  it('F11：排程註解以 UTC 日期說明每月一次的完整模式', () => {
    expect(WF).toContain('UTC 日期 ≤ 7')
    expect(WF).not.toContain('每月第一個週一')
  })

  it('心跳 step 不拿到 App 權杖', () => {
    const hb = WF.slice(WF.indexOf('- name: 心跳'))
    expect(hb).not.toContain('app-token')
    expect(hb).not.toContain('GH_TOKEN')
  })

  it('回報花費 step：位於文件更新之後、依結果判定 job 之前，always() 且只在有 cost 時執行', () => {
    const iRefresh = WF.indexOf('- name: 文件更新')
    const iCost = WF.indexOf('- name: 回報花費')
    const iFinal = WF.indexOf('- name: 依結果判定 job')
    expect(iRefresh).toBeGreaterThan(-1)
    expect(iCost).toBeGreaterThan(iRefresh)
    expect(iFinal).toBeGreaterThan(iCost)
    const step = WF.slice(iCost, iFinal)
    expect(step).toMatch(/if:\s*always\(\)/)
    expect(step).toContain("steps.refresh.outputs.cost != ''")
    expect(step).toContain("matrix.target.service != ''")
    expect(step).toContain('beacon/scripts/ai-usage-to-beacon.sh ci_docs')
    expect(step).toContain('|| true')
    expect(step).not.toContain('app-token')
    expect(step).not.toContain('GH_TOKEN')
  })

  it('通知負責人審核 step：只在有 pr_url 時執行、位於依結果判定 job 之前、不帶 App 權杖', () => {
    const iNotify = WF.indexOf('- name: 通知負責人審核')
    const iFinal = WF.indexOf('- name: 依結果判定 job')
    expect(iNotify).toBeGreaterThan(WF.indexOf('- name: 文件更新'))
    expect(iFinal).toBeGreaterThan(iNotify)
    const step = WF.slice(iNotify, iFinal)
    expect(step).toContain("steps.refresh.outputs.pr_url != ''")
    expect(step).toContain("matrix.target.service != ''")
    expect(step).toContain('beacon/scripts/docs-pr-to-beacon.sh "$PR_URL" "$RUN_URL"')
    expect(step).toContain('/api/docs-pr')
    expect(step).toContain('|| true')
    expect(step).not.toContain('app-token')
    expect(step).not.toContain('GH_TOKEN')
  })

  it('pr_url 輸出：只在 STATUS=pr_opened 時取 SUMMARY，且須符合 PR 網址格式', () => {
    const step = WF.slice(WF.indexOf('- name: 文件更新'), WF.indexOf('- name: 心跳'))
    expect(step).toContain('if [ "$status" = "pr_opened" ]; then')
    expect(step).toContain("'^https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[0-9]+$'")
    expect(step).toMatch(/echo "pr_url=\$pr_url" >> "\$GITHUB_OUTPUT"/)
  })

  it('文件更新 step 不含 BEACON_SECRET，且輸出 cost', () => {
    const iRefresh = WF.indexOf('- name: 文件更新')
    const iHb = WF.indexOf('- name: 心跳')
    const step = WF.slice(iRefresh, iHb)
    expect(step).not.toContain('BEACON_SECRET')
    expect(step).toContain('COST_USD=')
    expect(step).toMatch(/echo "cost=/)
  })
})
