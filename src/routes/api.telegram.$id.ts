import { createFileRoute } from '@tanstack/react-router'
import { handle } from '../server/channels/telegram'
import { failed } from '../server/webhook'

/**
 * One bot's webhook.
 *
 * Answers 200 to a message we could not process, and 503 to a failure that is ours and
 * temporary. Telegram retries anything that is not a 2xx, so a 500 on a message that can never
 * be processed is a delivery loop that delays every message behind it, and a 200 on one we
 * could not file *yet* loses it for good. webhook.ts tells the two apart.
 *
 * What actually went wrong is in the response body and the logs, where a person can read
 * it, rather than in a status code only Telegram will see.
 */
export const Route = createFileRoute('/api/telegram/$id')({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        let update: unknown
        try {
          update = await request.json()
        } catch {
          return Response.json({ ok: true, ignored: 'not JSON' })
        }

        try {
          const result = await handle(params.id, request.headers.get('x-telegram-bot-api-secret-token'), update)

          if (result.status === 'deferred')
            return new Response(JSON.stringify({ ok: false, ...result }), {
              status: 429,
              headers: {
                'content-type': 'application/json',
                // From the limiter, not a constant: a hardcoded number either retries into the
                // same refusal or waits far longer than the window has left.
                'retry-after': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
              },
            })

          return Response.json({ ok: true, ...result })
        } catch (e) {
          return failed('telegram', e)
        }
      },
    },
  },
})
