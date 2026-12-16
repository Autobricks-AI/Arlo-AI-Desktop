/**
 * The address Arlo is reached at, for everything that hands one out: links in replies, the
 * website chat tag, Telegram's webhook, mailbox sign-in and coding agents.
 *
 * Set in Settings, or as PUBLIC_URL in the settings file, and Settings wins. Never worked out
 * from a request: a link is sent to somebody on WhatsApp, and behind a proxy the host this
 * process sees is a loopback port they could not open.
 *
 * Kept in memory because it is read in the middle of writing a reply, where nothing waits.
 */
import { one } from './db.ts'

let saved = ''

/** What somebody chose, or blank when nobody has. */
export const chosenBase = () => (saved || process.env.PUBLIC_URL || '').replace(/\/+$/, '')

export const publicBase = () => chosenBase() || 'http://127.0.0.1:9005'

/** Where it is on this computer, whatever the outside calls it. A proxy or tunnel points here. */
export const localBase = () => `http://127.0.0.1:${process.env.PORT || 9005}`

/** What is saved in Settings, blank for nothing. */
export async function readAddress() {
  const row = await one<{ public_url: string }>(
    `SELECT public_url FROM workspaces WHERE public_url IS NOT NULL ORDER BY id LIMIT 1`,
  )
  return (saved = row?.public_url ?? '')
}

/**
 * Read it now, and again every ten seconds.
 *
 * Again, because under Docker the process that saved it is not the one that answers Telegram
 * and WhatsApp. Ten seconds late is nothing for something changed once.
 */
export async function followAddress() {
  await readAddress()
  setInterval(() => void readAddress().catch(() => {}), 10_000).unref()
}
