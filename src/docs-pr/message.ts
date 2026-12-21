import type { DiscordReplyMessage } from '@/notify/message'

/**
 * 文件更新 PR 的審核請求：tag 全部負責人（allowed_mentions 僅放行這些 id）。
 * 內容只有服務名稱（已登記）與通過白名單的網址，沒有任何來自 agent 的文字。
 */
export function buildDocsPrMessage(params: {
  serviceName: string
  prUrl: string
  runUrl: string | null
  ownerDiscordIds: string[]
}): DiscordReplyMessage {
  const owners = params.ownerDiscordIds
  const lines = [`📚 文件更新 PR 待審核 — ${params.serviceName}`, params.prUrl]
  if (params.runUrl !== null) lines.push(`CI run：${params.runUrl}`)
  const body = lines.join('\n')
  return {
    username: 'th-beacon',
    content: owners.length > 0 ? `${owners.map((id) => `<@${id}>`).join(' ')} ${body}` : body,
    allowed_mentions: owners.length > 0 ? { parse: [], users: [...owners] } : { parse: [] },
  }
}
