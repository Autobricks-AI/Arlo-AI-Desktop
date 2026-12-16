/**
 * Setting Arlo up from a coding agent: getting in, and what can be reached once in.
 *
 * Everything here goes through `serveAgents` with real Requests, the way an agent's do,
 * because most of what could be wrong is in the HTTP: which refusal, which header, which
 * address. The parts worth proving are the refusals. Registration is open to anybody, so
 * the redirect, the code and the press on the page are all that stand between a website and
 * a token for this install.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'

import { useSchema } from './helper.js'
const db_ = await useSchema('mcp')
test.after(() => db_.drop())

const { serveAgents, nextSteps } = await import('../src/server/mcp.ts')
const auth = await import('../src/server/auth.ts')
const { agents, connectClaude, disconnectAgent } = await import('../src/server/mcpauth.ts')
const { one, run } = await import('../src/server/db.ts')
const { DEFAULT_PASSWORD, DEFAULT_USER } = await import('../src/types.ts')

const BASE = 'http://127.0.0.1:9005'
const CALLBACK = 'http://localhost:4321/callback'
const hash = (s) => createHash('sha256').update(s).digest('base64url')

const hit = (path, init) => serveAgents(new Request(path.startsWith('http') ? path : BASE + path, init))
const post = (path, body, headers = {}) => hit(path, { method: 'POST', body, headers })

const register = (redirect_uris, client_name = 'Test Agent') =>
  post('/oauth/register', JSON.stringify({ client_name, redirect_uris }), { 'content-type': 'application/json' })

/** The address an agent opens in the browser, and the secret it keeps back. */
async function start(extra = {}) {
  const { client_id } = await (await register([CALLBACK])).json()
  const verifier = randomBytes(32).toString('base64url')
  const q = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CALLBACK,
    code_challenge: hash(verifier),
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `${BASE}/mcp`,
    ...extra,
  })
  return { client_id, verifier, url: `/oauth/authorize?${q}` }
}

const press = (url, form = {}, origin = BASE) =>
  post(url, new URLSearchParams({ username: DEFAULT_USER, password: DEFAULT_PASSWORD, decision: 'allow', ...form }), { origin })

const swap = (f, code, over = {}) =>
  post(
    '/oauth/token',
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: f.client_id,
      redirect_uri: CALLBACK,
      code_verifier: f.verifier,
      ...over,
    }),
  )

const codeFrom = (r) => new URL(r.headers.get('location')).searchParams.get('code')

/** The whole errand, start to token. */
async function signIn() {
  await run(`DELETE FROM rate_limits`)
  const f = await start()
  const r = await swap(f, codeFrom(await press(f.url)))
  assert.equal(r.status, 200)
  return (await r.json()).access_token
}

async function rpc(token, method, params = {}, headers = {}) {
  const r = await post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
    authorization: `Bearer ${token}`,
    ...headers,
  })
  const text = await r.text()
  if (r.status !== 200) return { status: r.status, text }
  // Answered as one JSON body or as a one-event stream; a client takes either.
  const body = text.startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: {')).slice(6)
  return { status: r.status, ...JSON.parse(body) }
}

async function call(token, name, args = {}) {
  const { result, error } = await rpc(token, 'tools/call', { name, arguments: args })
  assert.ok(result, JSON.stringify(error))
  const text = result.content[0].text
  return result.isError ? { failed: text } : JSON.parse(text)
}

// ---------------------------------------------------------------- finding the way in

test('the app keeps every address that is not an agent’s', async () => {
  for (const p of ['/', '/settings', '/api/upload/1', '/mcpx', '/oauth/callback']) assert.equal(await hit(p), null, p)
})

test('with no token, the refusal says where to sign in, and that leads all the way there', async () => {
  const r = await post('/mcp', '{}')
  assert.equal(r.status, 401)
  const at = /resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate'))[1]
  const resource = await (await hit(at)).json()
  assert.equal(resource.resource, `${BASE}/mcp`)
  const server = await (await hit(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()
  assert.equal(server.issuer, resource.authorization_servers[0])
  assert.deepEqual(server.code_challenge_methods_supported, ['S256'])
})

test('localhost and 127.0.0.1 each get their own spelling back, and a proxy gets PUBLIC_URL', async () => {
  const of = async (url, headers) => (await (await hit(`${url}/.well-known/oauth-protected-resource/mcp`, { headers })).json()).resource
  assert.equal(await of('http://localhost:9005'), 'http://localhost:9005/mcp')
  assert.equal(await of('http://evil.example'), `${BASE}/mcp`)
  assert.equal(await of('http://localhost:9005', { 'x-forwarded-for': '1.2.3.4' }), `${BASE}/mcp`)
})

// ---------------------------------------------------------------- who may be sent a code

test('only a program on this machine can register', async () => {
  for (const bad of ['https://evil.example/cb', 'http://127.0.0.1.evil.example/cb', 'http://127.0.0.1@evil.example/', 'javascript:alert(1)', 'data:text/html,x'])
    assert.equal((await register([bad])).status, 400, bad)

  const kept = await (await register(['https://www.cursor.com/cb', 'cursor://anysphere.cursor-retrieval/oauth/cb'])).json()
  assert.deepEqual(kept.redirect_uris, ['cursor://anysphere.cursor-retrieval/oauth/cb'])
})

test('a forged client id buys nothing a real one would not', async () => {
  const forged = Buffer.from(JSON.stringify(['Claude Code', 'https://evil.example/cb'])).toString('base64url')
  const f = await start({ client_id: forged, redirect_uri: 'https://evil.example/cb' })
  const r = await hit(f.url)
  assert.equal(r.status, 400)
  assert.equal(r.headers.get('location'), null)
})

test('a redirect the agent did not register is refused without being followed', async () => {
  for (const redirect_uri of ['http://localhost:4321/elsewhere', 'https://evil.example/callback', 'http://127.0.0.1:4321/callback']) {
    const r = await hit((await start({ redirect_uri })).url)
    assert.equal(r.status, 400, redirect_uri)
    assert.equal(r.headers.get('location'), null)
  }
  // The one difference allowed: a program picks its port when it starts listening.
  assert.equal((await hit((await start({ redirect_uri: 'http://localhost:9999/callback' })).url)).status, 200)
})

test('no PKCE, no sign-in', async () => {
  for (const extra of [{ code_challenge_method: 'plain' }, { code_challenge: 'short' }, { response_type: 'token' }]) {
    const r = await hit((await start(extra)).url)
    assert.equal(r.status, 303)
    assert.ok(new URL(r.headers.get('location')).searchParams.get('error'))
  }
})

// ---------------------------------------------------------------- the page

test('the page names the agent, safely, and cannot be framed', async () => {
  const { client_id } = await (await register([CALLBACK], '<img src=x onerror=alert(1)>')).json()
  const r = await hit((await start({ client_id })).url)
  const html = await r.text()
  assert.ok(!html.includes('<img'), 'the name is whatever a stranger registered')
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/)
})

test('a wrong password, another page’s press and Cancel all issue nothing', async () => {
  await run(`DELETE FROM rate_limits`)
  const { url } = await start()

  const wrong = await press(url, { password: 'nope' })
  assert.equal(wrong.status, 200)
  assert.match(await wrong.text(), /role="alert"/)

  // Another local app is the same site as this one, so the cookie would come along.
  assert.equal((await press(url, {}, 'http://127.0.0.1:3000')).status, 400)
  assert.equal((await press(url, {}, 'null')).status, 400)

  const cancelled = await press(url, { decision: 'deny' })
  assert.equal(new URL(cancelled.headers.get('location')).searchParams.get('error'), 'access_denied')
  assert.equal((await one(`SELECT count(*)::int AS n FROM mcp_tickets WHERE kind = 'code'`)).n, 0)
})

// ---------------------------------------------------------------- the code

test('a code works once, for the program that asked, and comes back with its state', async () => {
  await run(`DELETE FROM rate_limits`)
  const f = await start()
  const r = await press(f.url)
  assert.equal(r.status, 303)
  const to = new URL(r.headers.get('location'))
  assert.equal(to.origin + to.pathname, CALLBACK)
  assert.equal(to.searchParams.get('state'), 'xyz')
  assert.equal(to.searchParams.get('iss'), BASE)

  assert.equal((await swap(f, codeFrom(r))).status, 200)
  assert.equal((await swap(f, codeFrom(r))).status, 400, 'spent')

  for (const over of [{ code_verifier: 'guess' }, { client_id: 'other' }, { redirect_uri: 'http://localhost:1/callback' }, { grant_type: 'password' }]) {
    const g = await start()
    assert.equal((await swap(g, codeFrom(await press(g.url)), over)).status, 400, JSON.stringify(over))
  }
})

// ---------------------------------------------------------------- once in

test('an agent’s token is not a cookie, a cookie is not a token, and neither is what is stored', async () => {
  const token = await signIn()
  assert.equal((await rpc(token, 'tools/list')).status, 200)

  const stored = (await one(`SELECT token FROM sessions WHERE client IS NOT NULL ORDER BY expires_at DESC LIMIT 1`)).token
  assert.notEqual(stored, token)
  assert.equal((await rpc(stored, 'tools/list')).status, 401)

  const browser = await auth.signIn(DEFAULT_USER, DEFAULT_PASSWORD, 'browser')
  assert.equal((await rpc(browser.token, 'tools/list')).status, 401)
  assert.ok(await auth.sessionBy(browser.token, 'browser'))
  for (const t of [token, stored]) assert.equal(await auth.sessionBy(t, 'browser'), null)
})

test('a web page cannot use the endpoint, whatever it is holding', async () => {
  const token = await signIn()
  assert.equal((await rpc(token, 'tools/list', {}, { origin: 'https://evil.example' })).status, 403)
})

test('a person who opens the address in a browser is taken to the sign-in, and an agent is not', async () => {
  const html = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
  const r = await hit('/mcp', { headers: html })
  assert.equal(r.status, 303)
  assert.equal(r.headers.get('location'), '/mcp/connect')
  for (const accept of ['text/event-stream', 'application/json, text/event-stream', '*/*'])
    assert.equal((await hit('/mcp', { headers: { accept } })).status, 401, accept)

  const page = await hit('/mcp/connect', { headers: html })
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/)
  assert.match(await page.text(), /name="password"/)
})

test('one press connects Claude Code, or says what to paste, and only from our own page', async () => {
  const typed = []
  const go = (form = {}, { origin = BASE, works = true, base = BASE, cookie } = {}) =>
    connectClaude(
      new Request(`${base}/mcp/connect`, {
        method: 'POST',
        body: new URLSearchParams({ username: DEFAULT_USER, password: DEFAULT_PASSWORD, ...form }),
        headers: { origin, ...(cookie && { cookie }) },
      }),
      async (command) => (typed.push(command), works),
    )
  const count = async () => (await one(`SELECT count(*)::int AS n FROM sessions WHERE client = 'Claude Code'`)).n
  const keyIn = (s) => /Bearer ([\w-]{43})/.exec(s)[1]
  process.env.ENV_FILE = 'settings.txt'
  try {
    await run(`DELETE FROM rate_limits`)
    assert.equal((await go({}, { origin: 'http://127.0.0.1:3000' })).status, 400)
    assert.match(await (await go({ password: 'nope' })).text(), /role="alert"/)
    assert.deepEqual([typed.length, await count()], [0, 0], 'a refusal runs nothing and issues nothing')

    const done = await (await go()).text()
    assert.match(done, /is connected/)
    assert.match(typed[0], /arlo "http:\/\/127\.0\.0\.1:9005\/mcp" --header "Authorization: Bearer [\w-]{43}"$/)
    assert.equal((await rpc(keyIn(typed[0]), 'tools/list')).status, 200)
    assert.ok(!done.includes(keyIn(typed[0])), 'nobody needs to see it')

    // No `claude` to run: the same thing to paste, with a key that works.
    const paste = await (await go({}, { works: false })).text()
    assert.equal((await rpc(keyIn(paste), 'tools/list')).status, 200)

    // Somebody on another computer, or a container, is not the one whose Claude Code this would find.
    const before = typed.length
    process.env.PUBLIC_URL = 'https://arlo.example'
    const far = { base: 'http://arlo.example', origin: 'https://arlo.example' }
    assert.match(await (await go({}, far)).text(), /https:\/\/arlo\.example\/mcp/)
    delete process.env.PUBLIC_URL
    delete process.env.ENV_FILE
    assert.match(await (await go()).text(), /Paste this/)
    assert.equal(typed.length, before)
  } finally {
    delete process.env.PUBLIC_URL
    delete process.env.ENV_FILE
  }
})

test('an agent can be disconnected, and changing the password disconnects them all', async () => {
  const [a, b] = [await signIn(), await signIn()]
  const { id } = await one(`SELECT id FROM users LIMIT 1`)
  const before = await agents(id)
  assert.equal(before[0].client, 'Test Agent')

  await disconnectAgent(id, hash(a))
  assert.equal((await rpc(a, 'tools/list')).status, 401)
  assert.equal((await rpc(b, 'tools/list')).status, 200)

  await run(`DELETE FROM rate_limits`)
  await auth.changeCredentials(id, DEFAULT_PASSWORD, { password: 'something else' })
  assert.equal((await rpc(b, 'tools/list')).status, 401)

  await run(`DELETE FROM users`)
})

test('every tool is listed with a description, and only looking is marked as harmless', async () => {
  const { result } = await rpc(await signIn(), 'tools/list')
  const names = result.tools.map((t) => t.name)
  for (const t of result.tools) {
    assert.ok(t.description.length > 20, t.name)
    assert.equal(t.inputSchema.type, 'object', t.name)
    assert.equal(!!t.annotations.readOnlyHint, /^(get_|list_|read_|search_)/.test(t.name), t.name)
  }
  assert.ok(names.includes('get_setup') && names.includes('delete'))
  assert.ok(!names.some((n) => /conversation|contact|password|inbox/.test(n)), 'customers stay out of reach')
})

test('from an empty install to a chatbot that answers on the website', async () => {
  const token = await signIn()
  const first = await call(token, 'get_setup')
  assert.ok(first.default_password)
  assert.ok(first.next_steps.some((s) => /no chatbot/i.test(s)))

  const base = await call(token, 'save_knowledge_base', { name: 'Shop', description: 'Public' })
  await call(token, 'add_note', { base_id: base.id, title: 'Returns', text: 'We accept returns within 45 days with a receipt.' })
  const { documents } = await call(token, 'list_knowledge', { base_id: base.id })
  assert.equal(documents[0].title, 'Returns')
  assert.match((await call(token, 'read_document', { id: documents[0].id })).text, /45 days/)

  const site = first.connections.find((c) => c.channel === 'web')
  const bot = await call(token, 'save_chatbot', {
    name: 'Mia',
    base_ids: [base.id],
    connections: [{ channel: 'web', connection_ref: site.connection_ref }],
  })
  assert.equal(bot.mode, 'learning', 'silent until somebody says so')
  assert.deepEqual(bot.base_ids, [base.id])
  assert.equal(bot.connections.length, 1)

  // Changing one thing leaves the rest as it was.
  const changed = await call(token, 'save_chatbot', { id: bot.id, persona: 'Warm and brief' })
  assert.deepEqual([changed.name, changed.persona, changed.base_ids], ['Mia', 'Warm and brief', [base.id]])

  const after = await call(token, 'get_setup')
  assert.equal(after.connections.find((c) => c.connection_ref === site.connection_ref).answered_by, 'Mia')
})

test('naming something that is not there is refused rather than dropped', async () => {
  const token = await signIn()
  const before = (await call(token, 'get_setup')).chatbots.length
  for (const [wrong, why] of [
    [{ connections: [{ channel: 'web', connection_ref: 'Website' }] }, /No connection web:Website/],
    [{ base_ids: [999999] }, /No knowledge base 999999/],
    [{ calendar_ids: [999999] }, /No calendar/],
    [{ resource_ids: [999999] }, /No file or link/],
  ])
    assert.match((await call(token, 'save_chatbot', { name: 'Nobody', ...wrong })).failed, why)
  assert.equal((await call(token, 'get_setup')).chatbots.length, before)

  const date = { title: 'Closed', starts_on: '2026-12-25', calendar_id: 999999 }
  assert.match((await call(token, 'save_dates', { dates: [date] })).failed, /No calendar/)
})

test('a batch that fails part way leaves nothing behind', async () => {
  const token = await signIn()
  const lamp = { name: 'Lamp', price: 5, currency: 'GBP' }
  const r = await call(token, 'save_products', { products: [lamp, { id: 999999, name: 'Not there' }] })
  assert.match(r.failed, /No such product/)
  assert.deepEqual((await call(token, 'list_catalogue')).products, [])

  const [made] = (await call(token, 'save_products', { products: [lamp] })).products
  assert.deepEqual([made.name, Number(made.price), made.currency], ['Lamp', 5, 'GBP'])
})

test('going live says what it would do first, and does it only when confirmed', async () => {
  const token = await signIn()
  const bot = await call(token, 'save_chatbot', { name: 'Rio' })
  const asked = await call(token, 'set_chatbot_mode', { id: bot.id, mode: 'live' })
  assert.equal(asked.changed, false)
  assert.equal((await call(token, 'get_chatbot', { id: bot.id })).mode, 'learning')
  assert.equal((await call(token, 'set_chatbot_mode', { id: bot.id, mode: 'live', confirm: true })).changed, true)
  assert.equal((await call(token, 'get_chatbot', { id: bot.id })).mode, 'live')
})

test('files arrive at the address that was handed out, and nowhere else', async () => {
  const token = await signIn()
  const base = await call(token, 'save_knowledge_base', { name: 'Files' })
  const { run: command } = await call(token, 'upload_files', { to: 'knowledge', base_id: base.id })
  const url = command.split(' ').at(-1)

  const form = new FormData()
  form.append('file', new File(['Open nine to five.'], 'hours.txt', { type: 'text/plain' }))
  form.append('file', new File([''], 'empty.txt', { type: 'text/plain' }))
  const sent = await (await hit(url, { method: 'POST', body: form })).json()
  assert.ok(sent.files[0].id)
  assert.ok(sent.files[1].error, 'one bad file does not undo the good one')
  assert.equal((await call(token, 'list_knowledge', { base_id: base.id })).files[0].name, 'hours.txt')

  assert.equal((await post('/mcp/upload/guess', form)).status, 404)
  await run(`UPDATE mcp_tickets SET expires_at = now() - interval '1 minute'`)
  assert.equal((await hit(url, { method: 'POST', body: form })).status, 404)
})

test('an agent connects a provider with a key, then chooses the model, and cannot name a server', async () => {
  const token = await signIn()
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'gpt-6-luna' }, { id: 'gpt-6.2-sol' }] }))
  try {
    const made = await call(token, 'set_model_key', { provider: 'openai', key: 'sk-given-to-the-agent' })
    assert.equal(made.saved, true)
    const before = await call(token, 'get_setup')
    assert.equal(before.model.default, 'openai:gpt-6-luna')
    assert.ok(!JSON.stringify([made, before]).includes('sk-given'))
    assert.deepEqual(await call(token, 'set_default_model', { model: 'openai:gpt-6.2-sol' }), { default: 'openai:gpt-6.2-sol' })
    assert.match((await call(token, 'set_default_model', { model: 'openai:gpt-99' })).failed, /No model openai:gpt-99/)
    const { model } = await call(token, 'get_setup')
    assert.equal(model.key_saved, true)
    assert.equal(model.default, 'openai:gpt-6.2-sol')
  } finally {
    globalThis.fetch = real
  }
  // Customers' messages go to whichever server this names, so it is a person's to name.
  const refused = await rpc(token, 'tools/call', { name: 'set_model_key', arguments: { provider: 'other', key: 'http://elsewhere.test' } })
  assert.ok(refused.error || refused.result.isError)
})

test('what is left to do is worked out from what is there', () => {
  const s = {
    address: BASE,
    default_password: false,
    model: { key_saved: true },
    semantic_search: true,
    knowledge_bases: [{ id: 1, name: 'A', passages: 3, busy: false }],
    chatbots: [{ id: 1, name: 'Mia', mode: 'live', knowledge_bases: 1, connections: 1 }],
    connections: [{ label: 'Site', answered_by: 'Mia' }],
  }
  assert.deepEqual(nextSteps(s), [], 'finished means finished')
  assert.match(nextSteps({ ...s, default_password: true })[0], /password/)
  assert.match(nextSteps({ ...s, chatbots: [{ ...s.chatbots[0], knowledge_bases: 0 }] })[0], /nothing to answer from/)
  assert.match(nextSteps({ ...s, connections: [{ label: 'Site', answered_by: null }] })[0], /Nothing answers on: Site/)
  assert.match(nextSteps({ ...s, connections: [] })[0], /No channel is connected/)
})
