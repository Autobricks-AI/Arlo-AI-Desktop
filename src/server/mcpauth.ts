/**
 * Signing a coding agent in.
 *
 * Claude Code, Codex and the rest reach Arlo over MCP (see mcp.ts), and MCP says how a
 * client gets in: OAuth, with a browser. The agent is refused, reads where to go from the
 * refusal, opens a page here, somebody signs in with the password they already have and
 * presses Allow, and the agent is handed a token. Nobody copies a key out of anything.
 *
 * Arlo is both halves of that, the thing being protected and the thing that signs you in,
 * because the alternative is an identity provider and this build promises not to need one.
 * Nothing in here leaves the machine.
 *
 * It can be started from this end too, by opening the address in a browser: see connectClaude.
 *
 * The other direction, where Arlo is the client asking Google for a mailbox, is oauth.ts.
 *
 * ---------------------------------------------------------------- who can be let in
 *
 * Registration is open, because the spec has the agent register itself before anybody has
 * signed in. So a registration proves nothing, and what matters is checked when it is used:
 *
 *   the redirect   a code is only ever sent to a program on the same machine as the browser.
 *                  A website cannot register itself and have one delivered.
 *   PKCE           the code is useless to anything but the program that started the flow.
 *   the person     nothing is issued until somebody signed in presses Allow, on a page that
 *                  cannot be framed and only accepts a press that came from itself.
 *
 * ponytail: no refresh tokens. An agent signs in for as long as a browser does, thirty days,
 * then asks again. Add rotation if somebody minds doing it monthly.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { publicBase } from './address.ts'
import { checkPassword, sessionBy, sessionFrom, usingDefaultPassword } from './auth.ts'
import type { Session } from './auth.ts'
import { all, one, run } from './db.ts'
import { callerIp } from './throttle.ts'
import { DEFAULT_PASSWORD, DEFAULT_USER } from '../types.ts'

const DAYS = 30

/** What is stored is the hash, so a copy of the database is not a copy of anybody's access. */
const sha = (s: string) => createHash('sha256').update(s).digest('base64url')
const secret = () => randomBytes(32).toString('base64url')

// ---------------------------------------------------------------- addresses

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * The address *this* caller reached us on.
 *
 * Usually the one in Settings. The exception is an agent on the same machine, which may have typed
 * `localhost` where that says `127.0.0.1`: a client checks that the server it was sent
 * to sign in to is the one it asked for, and refuses when the two spellings differ.
 *
 * Only for a direct connection. A proxy that does not pass Host through makes every request
 * look like it was addressed to loopback, and those get the one in Settings.
 */
export const baseOf = (request: Request) => (isLocal(request) ? new URL(request.url).origin : publicBase())

function isLocal(request: Request) {
  const proxied = request.headers.has('x-forwarded-for') || request.headers.has('x-forwarded-host')
  return LOOPBACK.has(new URL(request.url).hostname) && !proxied
}

/** Where the MCP endpoint is, and so the name a token is issued for. */
export const resourceOf = (request: Request) => `${baseOf(request)}/mcp`

/**
 * Did a browser send this from one of our own pages?
 *
 * Every other page on this machine is the same *site* as Arlo, because a port is not part of
 * one, so SameSite cookies do not keep another local app's page from posting here. Origin
 * does. It is also what stops a website that has pointed its own name at 127.0.0.1.
 */
export const fromHere = (request: Request) => request.headers.get('origin') === new URL(baseOf(request)).origin

// ---------------------------------------------------------------- tickets

type Who = { userId: number; workspaceId: number }
type Ticket<T> = Who & { data: T }

/** Hand out a short-lived secret that stands for something. */
export async function issueTicket(kind: 'code' | 'upload', who: Who, data: object, minutes: number) {
  await run(`DELETE FROM mcp_tickets WHERE expires_at < now()`)
  const s = secret()
  await run(
    `INSERT INTO mcp_tickets (hash, kind, user_id, workspace_id, data, expires_at)
     VALUES (?,?,?,?,?::jsonb, now() + make_interval(mins => ?))`,
    sha(s),
    kind,
    who.userId,
    who.workspaceId,
    JSON.stringify(data),
    minutes,
  )
  return s
}

const COLUMNS = `user_id AS "userId", workspace_id AS "workspaceId", data`

/** What a ticket stands for, leaving it usable. One upload address takes a folder of files. */
export const readTicket = <T>(kind: 'upload', s: string) =>
  one<Ticket<T>>(
    `SELECT ${COLUMNS} FROM mcp_tickets WHERE hash = ? AND kind = ? AND expires_at > now()`,
    sha(s),
    kind,
  )

/** The same, once. One statement, so two requests racing the same code produce one winner. */
const spendTicket = <T>(kind: 'code', s: string) =>
  one<Ticket<T>>(
    `DELETE FROM mcp_tickets WHERE hash = ? AND kind = ? AND expires_at > now() RETURNING ${COLUMNS}`,
    sha(s),
    kind,
  )

// ---------------------------------------------------------------- signed-in agents

/** Who a request's bearer token belongs to, or null. */
export async function agentSession(request: Request): Promise<Session | null> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
  return bearer ? sessionBy(sha(bearer), 'agent') : null
}

/** The agents that can get in. `id` is the stored hash, which opens nothing by itself. */
export const agents = (userId: number) =>
  all<{ id: string; client: string; expires_at: string }>(
    `SELECT token AS id, client, expires_at FROM sessions
      WHERE user_id = ? AND client IS NOT NULL AND expires_at > now() ORDER BY expires_at DESC`,
    userId,
  )

/** Let one in, and hand back the only copy of what it gets in with. */
async function admit(who: Who, name: string) {
  const access = secret()
  await run(
    `INSERT INTO sessions (token, user_id, workspace_id, client, expires_at)
     VALUES (?,?,?,?, now() + make_interval(days => ?))`,
    sha(access),
    who.userId,
    who.workspaceId,
    name,
    DAYS,
  )
  return access
}

export const disconnectAgent = (userId: number, id: string) =>
  run(`DELETE FROM sessions WHERE user_id = ? AND token = ? AND client IS NOT NULL`, userId, id)

// ---------------------------------------------------------------- what an agent is told

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

export const protectedResource = (request: Request) =>
  json({
    resource: resourceOf(request),
    resource_name: 'Arlo Desktop',
    authorization_servers: [baseOf(request)],
    bearer_methods_supported: ['header'],
  })

export function authorizationServer(request: Request) {
  const base = baseOf(request)
  return json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
  })
}

/** The refusal that starts it all: it names the document that says where to sign in. */
export const unauthorised = (request: Request) =>
  new Response(JSON.stringify({ error: 'Sign in to Arlo first.' }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer resource_metadata="${baseOf(request)}/.well-known/oauth-protected-resource/mcp"`,
    },
  })

// ---------------------------------------------------------------- registration

type Client = { name: string; redirects: string[] }

/** Editors that receive the code through their own address rather than a local port. */
const EDITORS = new Set(['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:'])

const isLoopback = (u: URL) => u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')

function allowedRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 300) return false
  try {
    const u = new URL(uri)
    return !u.hash && !u.username && (isLoopback(u) || EDITORS.has(u.protocol))
  } catch {
    return false
  }
}

/** The same address, except that a program listening locally picks its port when it starts. */
function sameRedirect(asked: string, registered: string) {
  if (asked === registered) return true
  const a = new URL(asked)
  const b = new URL(registered)
  return (
    isLoopback(a) && isLoopback(b) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
  )
}

/**
 * The client id *is* the registration, written out, so there is no table of them.
 *
 * Anybody may register, so a table would be rows any passer-by can create, and it would prove
 * no more than this does. It is not signed for the same reason: forging one gets you exactly
 * what asking for one would have. `readClient` applies the rules every time one is presented.
 */
const writeClient = (c: Client) => Buffer.from(JSON.stringify([c.name, ...c.redirects])).toString('base64url')

function readClient(id: string | null): Client | null {
  if (!id || id.length > 8000) return null
  try {
    const [name, ...redirects] = JSON.parse(Buffer.from(id, 'base64url').toString()) as unknown[]
    if (typeof name !== 'string' || !redirects.length || !redirects.every(allowedRedirect)) return null
    return { name: name.slice(0, 80), redirects }
  } catch {
    return null
  }
}

/**
 * ponytail: dynamic registration, which the 2026-07-28 spec deprecates in favour of the agent
 * publishing a document that we would fetch. That needs a network, and this has to work
 * without one. Every client still falls back to this; add the other when one stops.
 */
export async function register(request: Request) {
  const body = (await request.json().catch(() => null)) as { client_name?: unknown; redirect_uris?: unknown } | null
  // The unusable ones are dropped rather than refused: an editor registers its website's
  // address beside its local one, and the reply says which were kept.
  const redirects = (Array.isArray(body?.redirect_uris) ? body.redirect_uris : []).filter(allowedRedirect).slice(0, 10)
  if (!redirects.length)
    return json(
      {
        error: 'invalid_redirect_uri',
        error_description: 'Arlo only signs in programs on this machine: use an http://127.0.0.1 or http://localhost redirect.',
      },
      400,
    )

  const name = (typeof body?.client_name === 'string' && body.client_name.trim().slice(0, 80)) || 'A coding agent'
  return json(
    {
      client_id: writeClient({ name, redirects }),
      client_name: name,
      redirect_uris: redirects,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    201,
  )
}

// ---------------------------------------------------------------- the page

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * Plain HTML rather than a route in the app, so it needs no script at all and can say so.
 *
 * `form-action` names the agent's own address because the press is answered with a redirect
 * to it, and browsers hold that redirect to the same rule as the form.
 */
const page = (title: string, body: string, status = 200, redirect?: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${esc(title)} · Arlo Desktop</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#fafafa;color:#171717;font:15px/1.5 system-ui,sans-serif}
main{width:100%;max-width:400px;background:#fff;border:1px solid #ebebeb;border-radius:10px;padding:24px}
h1{font-size:22px;line-height:1.25;margin:0 0 8px}p{margin:0 0 14px}.note{color:#636363;font-size:14px}.err{color:#a3261b}
label{display:block;font-size:14px;margin:12px 0 4px}input{width:100%;padding:9px 11px;font:inherit;border:1px solid #d4d4d4;border-radius:6px}
textarea{width:100%;height:170px;padding:9px 11px;font:13px/1.5 ui-monospace,monospace;border:1px solid #d4d4d4;border-radius:6px;resize:vertical}a{color:#2f6b5f}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;padding:10px;font:inherit;border:1px solid #171717;border-radius:6px;background:#171717;color:#fff;cursor:pointer}
button.ghost{background:none;color:#171717;border-color:#d4d4d4}:focus-visible{outline:2px solid #2f6b5f;outline-offset:2px}b{overflow-wrap:anywhere}
</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': [
          "default-src 'none'",
          "style-src 'unsafe-inline'",
          `form-action 'self'${redirect ? ` ${EDITORS.has(new URL(redirect).protocol) ? new URL(redirect).protocol : new URL(redirect).origin}` : ''}`,
          "frame-ancestors 'none'",
          "base-uri 'none'",
        ].join('; '),
      },
    },
  )

const stop = (why: string) =>
  page('Cannot sign in', `<h1>Cannot sign this in</h1><p>${esc(why)}</p><p class="note">Nothing was changed. Go back to your coding agent and start again.</p>`, 400)

const MAY = `<p>It will be able to change your chatbots, knowledge bases, channels and price list, and switch a chatbot live. It cannot read your customers' conversations or change your password.</p>`

const alert = (wrong: string) => (wrong ? `<p class="err" role="alert">${esc(wrong)}</p>` : '')

/** What to fill in, for somebody this browser does not already know. */
const signInFields = async (typed: string) =>
  `<label for="username">Username</label><input id="username" name="username" autocomplete="username" required autofocus value="${esc(typed)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>${
    (await usingDefaultPassword())
      ? `<p class="note" style="margin-top:12px">First run: sign in with <b>${DEFAULT_USER}</b> / <b>${DEFAULT_PASSWORD}</b>, then change both in Settings.</p>`
      : ''
  }`

type CodeData = { client: string; name: string; redirect: string; challenge: string }

/**
 * The page somebody lands on, and the press that comes back from it.
 *
 * The form posts to its own address, query and all, so the request is checked from scratch
 * both times rather than trusted the second time because it was fine the first.
 */
export async function authorize(request: Request) {
  const q = new URL(request.url).searchParams
  const clientId = q.get('client_id')
  const client = readClient(clientId)
  const redirect = q.get('redirect_uri') ?? ''

  // These two first, and never by redirecting: until both check out, there is no address it
  // would be safe to send anybody to.
  if (!client) return stop('This sign-in link is not one Arlo recognises.')
  if (!allowedRedirect(redirect) || !client.redirects.some((r) => sameRedirect(redirect, r)))
    return stop('This sign-in would be sent somewhere the program did not register.')

  const back = (answer: Record<string, string>) => {
    const to = new URL(redirect)
    const state = q.get('state')
    for (const [k, v] of Object.entries({ ...answer, ...(state ? { state } : {}), iss: baseOf(request) }))
      to.searchParams.set(k, v)
    return new Response(null, { status: 303, headers: { location: to.href, 'cache-control': 'no-store' } })
  }

  const challenge = q.get('code_challenge') ?? ''
  if (q.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' })
  if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge))
    return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' })
  if (q.has('resource') && q.get('resource') !== resourceOf(request)) return back({ error: 'invalid_target' })

  let who: Who | null = await sessionFrom(request)
  let wrong = ''
  let typed = ''

  if (request.method === 'POST') {
    if (!fromHere(request)) return stop('That did not come from this page.')
    const form = new URLSearchParams(await request.text())
    if (form.get('decision') !== 'allow') return back({ error: 'access_denied' })

    typed = form.get('username') ?? ''
    if (!who)
      try {
        who = await checkPassword(typed, form.get('password') ?? '', callerIp(request))
      } catch (e) {
        wrong = e instanceof Error ? e.message : String(e)
      }

    if (who) {
      const data: CodeData = { client: clientId!, name: client.name, redirect, challenge }
      return back({ code: await issueTicket('code', who, data, 5) })
    }
  }

  return page(
    `Connect ${client.name}`,
    `<h1>Let ${esc(client.name)} set up Arlo?</h1>
${MAY}
<p class="note">Only allow this if you just started it yourself. You can disconnect it in Settings.</p>
${alert(wrong)}
<form method="post">${who ? '' : await signInFields(typed)}<div class="row"><button name="decision" value="allow">${who ? 'Allow' : 'Sign in and allow'}</button><button class="ghost" name="decision" value="deny" formnovalidate>Cancel</button></div></form>`,
    200,
    redirect,
  )
}

// ---------------------------------------------------------------- started from this end

/**
 * Run a command as its owner would by typing it, and say whether it worked.
 *
 * Through their own shell, read in full, because an app opened from the Dock or the Start menu
 * has not got the PATH a terminal has, and that PATH is where `claude` is. Detached, because an
 * interactive shell otherwise takes the terminal away from an Arlo started with `npm start`.
 * One that is waiting for somebody is ended: an interactive shell ignores anything gentler.
 */
const typeOut = (command: string) =>
  new Promise<boolean>((done) => {
    const windows = process.platform === 'win32'
    const child = spawn(windows ? command : userInfo().shell || '/bin/sh', windows ? [] : ['-lic', command], {
      shell: windows,
      detached: !windows,
      windowsHide: true,
      cwd: homedir(),
      // Where Claude Code's own installer puts it, which on Windows it leaves out of the PATH.
      env: { ...process.env, PATH: [join(homedir(), '.local', 'bin'), process.env.PATH].join(delimiter) },
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 30_000,
      killSignal: 'SIGKILL',
    })
    child.on('error', () => done(false))
    child.on('exit', (code) => done(code === 0))
  })

/**
 * The MCP address, opened in a browser: sign in, press once, and Claude Code is connected.
 *
 * The other way round, adding the address and then signing in, is two steps in two programs,
 * and the second is behind a command nobody guesses. Here the person is already in front of
 * us, so the token is issued first and Claude Code is given the address and the token together.
 *
 * Arlo gives it them itself when it is running on the same computer as the browser and outside
 * a container, which is what ENV_FILE means. Anywhere else, or with no `claude` to run, the page
 * shows what to paste. Nothing typed by anybody is in that command: it is our own address and
 * a token we just made.
 */
export async function connectClaude(request: Request, type = typeOut) {
  const url = resourceOf(request)
  const here = !!process.env.ENV_FILE && isLocal(request)
  let who: Who | null = await sessionFrom(request)
  let wrong = ''
  let typed = ''

  if (request.method === 'POST') {
    if (!fromHere(request)) return stop('That did not come from this page.')
    const form = new URLSearchParams(await request.text())
    typed = form.get('username') ?? ''
    if (!who)
      try {
        who = await checkPassword(typed, form.get('password') ?? '', callerIp(request))
      } catch (e) {
        wrong = e instanceof Error ? e.message : String(e)
      }

    if (who) {
      // Taken out first, because adding a name that is already there is refused.
      const commands = [
        'claude mcp remove arlo --scope user',
        `claude mcp add --transport http --scope user arlo "${url}" --header "Authorization: Bearer ${await admit(who, 'Claude Code')}"`,
      ]
      const done = here && (await type(commands.join(process.platform === 'win32' ? ' & ' : '; ')))
      const next = `<p>Open a new Claude Code session, or press <b>Reload servers</b> in the Claude app's Code tab. Then ask it to <b>set up Arlo for my business</b>.</p>
<p class="note">It stays signed in for ${DAYS} days. To renew it, open this page again. To disconnect it, go to Settings, Coding agents.</p>
<p><a href="/settings?tab=agents">Back to Arlo</a></p>`
      return done
        ? page('Connected', `<h1>Claude Code is connected</h1>${next}`)
        : page(
            'One more step',
            `<h1>Paste this into a terminal</h1>
<p>${here ? 'Arlo could not find Claude Code on this computer. If it is installed, this connects it:' : 'On the computer that has Claude Code:'}</p>
<p><textarea readonly autofocus aria-label="Commands to paste" spellcheck="false">${esc(commands.join('\n'))}</textarea></p>
<p class="note">It has a key to your Arlo in it, so do not share it. The first line may say there is nothing to remove, which is fine.</p>
${next}`,
          )
    }
  }

  return page(
    'Connect Claude Code',
    `<h1>Connect Claude Code to Arlo</h1>
${MAY}
${alert(wrong)}
<form method="post">${who ? '' : await signInFields(typed)}<div class="row"><button>${who ? 'Connect' : 'Sign in and connect'}</button></div></form>
<p class="note" style="margin:20px 0 0">Using Codex, Cursor or another agent? Add <b>${esc(url)}</b> to it as an MCP server, and it will open a page like this one.</p>`,
  )
}

// ---------------------------------------------------------------- the code, for a token

export async function token(request: Request) {
  const form = new URLSearchParams(await request.text())
  if (form.get('grant_type') !== 'authorization_code') return json({ error: 'unsupported_grant_type' }, 400)

  const found = await spendTicket<CodeData>('code', form.get('code') ?? '')
  /*
   * One answer for every way this can be wrong, and the code is already spent by the time any
   * of them is known: somebody holding a stolen code gets one guess, not a conversation.
   */
  if (
    !found ||
    found.data.client !== form.get('client_id') ||
    (form.has('redirect_uri') && form.get('redirect_uri') !== found.data.redirect) ||
    sha(form.get('code_verifier') ?? '') !== found.data.challenge
  )
    return json({ error: 'invalid_grant', error_description: 'That sign-in has expired. Start it again.' }, 400)
  if (form.has('resource') && form.get('resource') !== resourceOf(request)) return json({ error: 'invalid_target' }, 400)

  const access = await admit(found, found.data.name)
  return json({ access_token: access, token_type: 'Bearer', expires_in: DAYS * 86400 })
}
