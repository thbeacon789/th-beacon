import { verifyIngestSignature } from '@/ingest/hmac'
import type { IngestRequest, IngestResponse } from '@/ingest/handle-ingest'
import { buildDocsPrMessage } from '@/docs-pr/message'
import { parseDocsPrPayload } from '@/docs-pr/payload'
import type { DiscordBot } from '@/notify/discord-bot'
import type { SendResult } from '@/notify/discord'
import type { DiscordReplyMessage } from '@/notify/message'
import type { Store } from '@/store/contracts'

const UNAUTHORIZED: IngestResponse = { status: 401, body: { error: 'unauthorized' } }

export interface DocsPrDeps {
  /** 有值 = 由 Bot 發到告警頻道；null = 走 webhook */
  bot: DiscordBot | null
  sender: (webhookUrl: string, message: DiscordReplyMessage) => Promise<SendResult>
  fallbackWebhookUrl: string | null
}

/**
 * CI 回報「文件更新 PR 已開」：在告警頻道發一則訊息並 tag 該服務的負責人，請他們審核。
 * 不寫資料庫、不進 issue 管線、不寫 notifications 表；發送失敗仍回 201（notified=false）。
 */
export async function handleDocsPr(
  store: Store,
  deps: DocsPrDeps,
  request: IngestRequest,
  now: Date,
): Promise<IngestResponse> {
  if (request.serviceName === null || request.timestamp === null || request.signature === null) {
    return UNAUTHORIZED
  }

  const auth = await store.getServiceByName(request.serviceName)
  if (auth === null || auth.webhookSecret === null) return UNAUTHORIZED

  const verdict = verifyIngestSignature({
    secret: auth.webhookSecret,
    rawBody: request.rawBody,
    timestamp: request.timestamp,
    signature: request.signature,
    now,
  })
  if (!verdict.ok) return UNAUTHORIZED

  let json: unknown
  try {
    json = JSON.parse(request.rawBody)
  } catch {
    return { status: 400, body: { error: 'invalid JSON' } }
  }

  const parsed = parseDocsPrPayload(json)
  if (!parsed.ok) return { status: 422, body: { error: 'invalid payload', details: parsed.errors } }

  const message = buildDocsPrMessage({
    serviceName: auth.service.name,
    prUrl: parsed.value.prUrl,
    runUrl: parsed.value.runUrl,
    ownerDiscordIds: auth.service.ownerDiscordIds,
  })

  let notified = false
  try {
    if (deps.bot !== null) {
      notified = (await deps.bot.post(message)).ok
    } else {
      const webhookUrl = auth.service.discordWebhookUrl ?? deps.fallbackWebhookUrl
      if (webhookUrl !== null) notified = (await deps.sender(webhookUrl, message)).ok
    }
  } catch (error) {
    console.error('handleDocsPr: notify failed', error)
  }

  return { status: 201, body: { notified } }
}
