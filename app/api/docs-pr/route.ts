import { handleDocsPr } from '@/docs-pr/handle-docs-pr'
import type { DiscordMessage } from '@/notify/message'
import { createServerStore, createServerNotifyDeps } from '@/store/server'

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text()
  const deps = createServerNotifyDeps({ budget: null })
  const result = await handleDocsPr(
    createServerStore(),
    {
      bot: deps.bot ?? null,
      // sendDiscordWebhook 只做 JSON.stringify；型別宣告為含 embeds 的告警訊息，純文字訊息同樣可送
      sender: (url, message) => deps.sender(url, message as unknown as DiscordMessage),
      fallbackWebhookUrl: deps.fallbackWebhookUrl,
    },
    {
      rawBody,
      serviceName: request.headers.get('x-beacon-service'),
      timestamp: request.headers.get('x-beacon-timestamp'),
      signature: request.headers.get('x-beacon-signature'),
    },
    new Date(),
  )
  return Response.json(result.body, { status: result.status })
}
