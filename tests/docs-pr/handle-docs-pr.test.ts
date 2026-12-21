import { describe, it, expect, beforeEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { handleDocsPr, type DocsPrDeps } from '@/docs-pr/handle-docs-pr'
import { buildDocsPrMessage } from '@/docs-pr/message'
import { parseDocsPrPayload } from '@/docs-pr/payload'
import { InMemoryStore } from '@/store/memory'
import type { ServiceRecord } from '@/store/contracts'
import type { DiscordBot } from '@/notify/discord-bot'
import type { DiscordOutgoing, DiscordReplyMessage } from '@/notify/message'

const now = new Date('2026-12-21T10:00:00.000Z')
const nowSec = String(Math.floor(now.getTime() / 1000))
const secret = 'svc-secret'
const PR = 'https://github.com/trustnel/trustnel/pull/12'
const RUN = 'https://github.com/thbeacon789/th-beacon/actions/runs/42'

const svc: ServiceRecord = {
  id: 's-1',
  name: 'trustnel-web',
  healthWindowMinutes: 15,
  healthFailureThreshold: 2,
  healthStatus: 'healthy',
  poll: null,
  discordWebhookUrl: null,
  description: null,
  ownerDiscordIds: ['555', '777'],
}

function sign(sec: string, ts: string, raw: string): string {
  return `sha256=${createHmac('sha256', sec).update(`${ts}.${raw}`).digest('hex')}`
}
function request(rawBody: string, over: Partial<{ serviceName: string | null; timestamp: string | null; signature: string | null }> = {}) {
  return { rawBody, serviceName: 'trustnel-web', timestamp: nowSec, signature: sign(secret, nowSec, rawBody), ...over }
}
const body = (o: Record<string, unknown> = {}) => JSON.stringify({ prUrl: PR, runUrl: RUN, ...o })

function fakeBot(opts: { fail?: boolean; throws?: boolean } = {}) {
  const posts: DiscordOutgoing[] = []
  const unused = async () => ({ ok: false as const, reason: 'unused' })
  const bot: DiscordBot = {
    async post(message) {
      if (opts.throws) throw new Error('boom')
      posts.push(message)
      return opts.fail ? { ok: false, reason: 'http 500' } : { ok: true, channelId: 'ch-1', messageId: 'm-1' }
    },
    postTo: unused,
    postFiles: unused,
    async startThread() {
      return { ok: true }
    },
    async edit() {
      return { ok: true }
    },
  }
  return { bot, posts }
}
function fakeSender(ok = true) {
  const sent: Array<{ url: string; message: DiscordReplyMessage }> = []
  const sender: DocsPrDeps['sender'] = async (url, message) => {
    sent.push({ url, message })
    return ok ? { ok: true } : { ok: false, reason: 'http 500' }
  }
  return { sender, sent }
}

describe('parseDocsPrPayload', () => {
  it.each([null, [], 'x', 1])('非物件 %j → 錯誤', (v) => {
    expect(parseDocsPrPayload(v).ok).toBe(false)
  })
  it.each([
    undefined,
    '',
    'http://github.com/o/r/pull/1',
    'https://github.com.evil.com/o/r/pull/1',
    'https://github.com/o/r/pull/1?x=1',
    'https://github.com/o/r/pull/1\n@everyone',
    'https://github.com/o/r/issues/1',
  ])('prUrl 為 %j → 錯誤', (prUrl) => {
    expect(parseDocsPrPayload({ prUrl }).ok).toBe(false)
  })
  it.each([
    'https://evil.example/x',
    'https://github.com.evil.com/o/r/actions/runs/1',
    'https://github.com/o/r/actions/runs/1?x=@everyone',
    'http://github.com/o/r/actions/runs/1',
    42,
  ])('runUrl 為 %j → 只丟棄該欄位', (runUrl) => {
    expect(parseDocsPrPayload({ prUrl: PR, runUrl })).toEqual({ ok: true, value: { prUrl: PR, runUrl: null } })
  })
  it('多餘欄位（如 summary）一律忽略', () => {
    expect(parseDocsPrPayload({ prUrl: PR, runUrl: RUN, summary: '@everyone' })).toEqual({
      ok: true,
      value: { prUrl: PR, runUrl: RUN },
    })
  })
})

describe('buildDocsPrMessage', () => {
  it('tag 全部負責人，allowed_mentions 只放行這些 id', () => {
    const m = buildDocsPrMessage({ serviceName: 'trustnel-web', prUrl: PR, runUrl: RUN, ownerDiscordIds: ['555', '777'] })
    expect(m.content).toBe(`<@555> <@777> 📚 文件更新 PR 待審核 — trustnel-web\n${PR}\nCI run：${RUN}`)
    expect(m.allowed_mentions).toEqual({ parse: [], users: ['555', '777'] })
  })
  it('沒有負責人 → 不 tag，仍發訊息', () => {
    const m = buildDocsPrMessage({ serviceName: 'svc', prUrl: PR, runUrl: null, ownerDiscordIds: [] })
    expect(m.content).toBe(`📚 文件更新 PR 待審核 — svc\n${PR}`)
    expect(m.allowed_mentions).toEqual({ parse: [] })
  })
})

describe('handleDocsPr', () => {
  let store: InMemoryStore
  beforeEach(() => {
    store = new InMemoryStore()
    store.seedService(svc, secret)
  })
  const deps = (over: Partial<DocsPrDeps> = {}): DocsPrDeps => ({
    bot: null,
    sender: fakeSender().sender,
    fallbackWebhookUrl: null,
    ...over,
  })

  it('未帶 headers／簽章錯誤／未知服務 → 401，不發訊息', async () => {
    const { bot, posts } = fakeBot()
    const raw = body()
    for (const over of [
      { serviceName: null },
      { timestamp: null },
      { signature: null },
      { signature: sign('wrong', nowSec, raw) },
      { serviceName: 'nope' },
    ]) {
      const r = await handleDocsPr(store, deps({ bot }), request(raw, over), now)
      expect(r.status).toBe(401)
    }
    expect(posts).toHaveLength(0)
  })

  it('時間戳過期 → 401', async () => {
    const old = String(Math.floor(now.getTime() / 1000) - 3600)
    const raw = body()
    const r = await handleDocsPr(store, deps(), request(raw, { timestamp: old, signature: sign(secret, old, raw) }), now)
    expect(r.status).toBe(401)
  })

  it('非 JSON → 400；prUrl 不合法 → 422；皆不發訊息', async () => {
    const { bot, posts } = fakeBot()
    expect((await handleDocsPr(store, deps({ bot }), request('{'), now)).status).toBe(400)
    expect((await handleDocsPr(store, deps({ bot }), request(body({ prUrl: 'https://evil.example/pull/1' })), now)).status).toBe(422)
    expect(posts).toHaveLength(0)
  })

  it('bot 模式：發到告警頻道並 tag 負責人 → 201 notified=true', async () => {
    const { bot, posts } = fakeBot()
    const { sender, sent } = fakeSender()
    const r = await handleDocsPr(store, deps({ bot, sender, fallbackWebhookUrl: 'https://discord.com/api/webhooks/x' }), request(body()), now)
    expect(r).toEqual({ status: 201, body: { notified: true } })
    expect(posts).toHaveLength(1)
    expect((posts[0] as DiscordReplyMessage).content).toContain('<@555> <@777>')
    expect((posts[0] as DiscordReplyMessage).content).toContain(PR)
    expect(posts[0].allowed_mentions).toEqual({ parse: [], users: ['555', '777'] })
    expect(sent).toHaveLength(0) // bot 模式不走 webhook
  })

  it('訊息內容不含 payload 的其他欄位', async () => {
    const { bot, posts } = fakeBot()
    await handleDocsPr(store, deps({ bot }), request(body({ summary: '@everyone 快看', title: 'x' })), now)
    expect((posts[0] as DiscordReplyMessage).content).not.toContain('everyone')
  })

  it('bot 發送失敗或丟例外 → 仍 201，notified=false', async () => {
    for (const opts of [{ fail: true }, { throws: true }]) {
      const { bot } = fakeBot(opts)
      const r = await handleDocsPr(store, deps({ bot }), request(body()), now)
      expect(r).toEqual({ status: 201, body: { notified: false } })
    }
  })

  it('webhook 模式：服務自己的 webhook 優先於全域 fallback', async () => {
    const { sender, sent } = fakeSender()
    await handleDocsPr(store, deps({ sender, fallbackWebhookUrl: 'https://discord.com/api/webhooks/global' }), request(body()), now)
    expect(sent.map((s) => s.url)).toEqual(['https://discord.com/api/webhooks/global'])

    store.seedService({ ...svc, discordWebhookUrl: 'https://discord.com/api/webhooks/own' }, secret)
    const r = await handleDocsPr(store, deps({ sender, fallbackWebhookUrl: 'https://discord.com/api/webhooks/global' }), request(body()), now)
    expect(r.body).toEqual({ notified: true })
    expect(sent[1].url).toBe('https://discord.com/api/webhooks/own')
    expect(sent[1].message.allowed_mentions).toEqual({ parse: [], users: ['555', '777'] })
  })

  it('沒有 bot 也沒有任何 webhook → 201 notified=false', async () => {
    const r = await handleDocsPr(store, deps(), request(body()), now)
    expect(r).toEqual({ status: 201, body: { notified: false } })
  })
})
