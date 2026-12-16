/**
 * What a webhook route answers when its handler threw.
 *
 * The routes used to answer 200 to everything, on the reasoning that a provider retries any
 * non-2xx and a message we can never process would then loop forever. That is right for a
 * message that is the problem, and wrong for a database that is briefly unreachable: the
 * inbound message had not been filed yet, the 200 told the provider it was taken, and it was
 * never seen again.
 *
 * So the two are told apart. A transient failure -- no connection to be had, the server going
 * away, a deadlock -- is 503 with a `Retry-After`, and the provider's own retry queue holds the
 * message until we are back. Anything else is the message's fault, would fail the same way
 * every time, and keeps the old 200 so it cannot loop.
 */

const TRANSIENT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'])

/**
 * Would trying again later plausibly work?
 *
 * By Postgres error class where there is one: 08 connection exception, 40 rollback
 * (serialization failure, deadlock), 53 insufficient resources (too many connections), 57P
 * operator intervention (shutdown, restart). `pg` raises the pool's own timeout as a plain
 * Error with no code, so that one is matched by its wording.
 */
export function isTransient(e: unknown): boolean {
  const err = e as { code?: string; message?: string; cause?: unknown } | null
  if (!err) return false
  const code = err.code ?? ''
  if (/^(08|40|53|57P)/.test(code) || TRANSIENT_CODES.has(code)) return true
  if (/timeout exceeded when trying to connect|Connection terminated|too many clients|remaining connection slots/i.test(err.message ?? ''))
    return true
  return err.cause ? isTransient(err.cause) : false
}

/** The response for a handler that threw. `tag` is the log prefix, e.g. `telegram`. */
export function failed(tag: string, e: unknown): Response {
  const why = e instanceof Error ? e.message : String(e)
  if (isTransient(e)) {
    console.error(`[${tag}] webhook failed, asking for a retry:`, why)
    return Response.json({ ok: false, error: 'try again' }, { status: 503, headers: { 'retry-after': '30' } })
  }
  console.error(`[${tag}] webhook failed:`, why)
  return Response.json({ ok: true, error: 'handler failed' })
}
