/**
 * Where Arlo is reached, and whether it stays up: the two things somebody sets when it moves
 * from their own laptop to a machine that is left on. Both are cards in Settings.
 */
import { existsSync } from 'node:fs'
import { publicBase, readAddress } from './address.ts'
import { usingDefaultPassword } from './auth.ts'
import * as telegram from './channels/telegram.ts'
import { afterCommit, run, withWorkspace } from './db.ts'

// ---------------------------------------------------------------- the address

const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/

/** What was typed, as the address everything else is added to. Blank is blank. */
export function cleanAddress(typed: string) {
  const text = typed.trim()
  if (!text) return ''
  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    throw new Error('That is not an address. It looks like https://arlo.example.com')
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('The address has to start with https:// or http://')
  // Arlo's pages are at the top of whatever they are on, so anything after the name is a mistake.
  if (url.pathname !== '/' || url.search || url.hash || url.username)
    throw new Error(`Only the address itself, with nothing after it: ${url.origin}`)
  return url.origin
}

/**
 * Change it everywhere at once. Nothing restarts.
 *
 * Refused while the password is the published one: an address is what makes the sign-in page
 * something a stranger can open.
 */
export async function changeAddress(workspaceId: number, typed: string) {
  const url = cleanAddress(typed)
  if (url && !LOCAL.test(url) && (await usingDefaultPassword()))
    throw new Error('Change your password first. Anyone who finds that address could sign in with the one Arlo comes with.')
  await run(`UPDATE workspaces SET public_url = ? WHERE id = ?`, url || null, workspaceId)

  afterCommit(async () => {
    await readAddress()
    // Telegram was told the old address. One that fetches its messages was never told any.
    if (telegram.alwaysPolls()) return
    const scoped = <T>(fn: () => Promise<T>) => withWorkspace({ workspaceId }, fn)
    for (const bot of await scoped(() => telegram.list(workspaceId)))
      await scoped(() => telegram.retry(workspaceId, bot.id, publicBase())).catch((e) =>
        console.error(`[telegram] ${bot.id}: could not move to ${publicBase()}:`, e instanceof Error ? e.message : e),
      )
  })
}

/**
 * Go out and come back in, and say what is wrong, or nothing when it works.
 *
 * The one page that says which address it belongs to, so a parked domain or somebody else's
 * server is not taken for this one.
 */
export async function checkAddress() {
  const base = publicBase()
  let r: Response
  try {
    r = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { signal: AbortSignal.timeout(10_000) })
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name
    return `Nothing answers there yet (${code}).`
  }
  const told = (await r.json().catch(() => null)) as { resource?: string } | null
  if (told?.resource === `${base}/mcp`) return ''
  if (r.status === 401 || r.status === 403) return 'Something in front of it asks for a password, so Arlo could not check.'
  return `Something answers there, but it is not this Arlo (${r.status}).`
}

// ---------------------------------------------------------------- staying up

export type Runs =
  | { kind: 'app'; login: boolean; background: boolean }
  | { kind: 'npm'; linux: boolean; service: boolean }
  | { kind: 'docker' }

/** The installed app's own line to its window, where starting with the computer is set. */
type Line = {
  on(event: 'message', hear: (e: { data: any }) => void): void
  off(event: 'message', hear: (e: { data: any }) => void): void
  postMessage(message: unknown): void
}
const app = (process as unknown as { parentPort?: Line }).parentPort
let asked = 0

/** How Arlo is being kept running, after changing it if asked to. Only the app can be asked. */
export async function howItRuns(set: { login?: boolean; background?: boolean } = {}): Promise<Runs | null> {
  if (app) {
    const id = ++asked
    return new Promise((done, fail) => {
      const hear = ({ data }: { data: any }) => {
        if (data?.id !== id) return
        stop()
        done({ kind: 'app', ...data.runs })
      }
      const late = setTimeout(() => (stop(), fail(new Error('Arlo did not answer. Try again.'))), 10_000)
      const stop = () => (clearTimeout(late), app.off('message', hear))
      app.on('message', hear)
      app.postMessage({ id, set })
    })
  }
  // Set by `npm start`. The socket is systemd's, so it is there when that is what started it.
  if (process.env.ENV_FILE)
    return { kind: 'npm', linux: process.platform === 'linux', service: !!process.env.NOTIFY_SOCKET }
  return existsSync('/.dockerenv') ? { kind: 'docker' } : null
}
