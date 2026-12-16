/**
 * Moving Arlo to an address of its own: one change in Settings, and everything that hands out a
 * link, a tag or a webhook uses it.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { useSchema } from './helper.js'
const db_ = await useSchema('hosting')
test.after(() => db_.drop())

const { chosenBase, followAddress, publicBase, readAddress } = await import('../src/server/address.ts')
const { changeAddress, checkAddress, cleanAddress, howItRuns } = await import('../src/server/hosting.ts')
const auth = await import('../src/server/auth.ts')
const telegram = await import('../src/server/channels/telegram.ts')
const { append } = await import('../src/server/channels/index.ts')
const { serveAgents } = await import('../src/server/mcp.ts')
const { one, run, withWorkspace } = await import('../src/server/db.ts')
const { DEFAULT_PASSWORD, DEFAULT_USER } = await import('../src/types.ts')

delete process.env.PUBLIC_URL
await auth.signIn(DEFAULT_USER, DEFAULT_PASSWORD, 'hosting')
const { id: ws } = await one(`SELECT id FROM workspaces LIMIT 1`)
const { id: user } = await one(`SELECT id FROM users LIMIT 1`)

/** What starts after the change has been saved, finished. */
const settled = async (check) => {
  for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 20))
  assert.ok(await check())
}
const change = async (typed) => {
  await withWorkspace({ workspaceId: ws }, () => changeAddress(ws, typed))
  const want = cleanAddress(typed)
  await settled(() => chosenBase() === want)
}

test('an address is taken the way people type one, and only an address', () => {
  assert.equal(cleanAddress(' arlo.example.com '), 'https://arlo.example.com')
  assert.equal(cleanAddress('https://Arlo.Example.com/'), 'https://arlo.example.com')
  assert.equal(cleanAddress('http://10.0.0.4:9005'), 'http://10.0.0.4:9005')
  assert.equal(cleanAddress('localhost:9005'), 'https://localhost:9005')
  assert.equal(cleanAddress('  '), '')
  for (const bad of ['https://example.com/arlo', 'https://a.example?x=1', 'https://me:pw@a.example', 'javascript://x', 'ftp://a.example', 'two words'])
    assert.throws(() => cleanAddress(bad), undefined, bad)
})

test('the published password keeps Arlo off the internet', async () => {
  await assert.rejects(changeAddress(ws, 'https://arlo.example.com'), /Change your password first/)
  assert.equal(await readAddress(), '')
  await auth.changeCredentials(user, DEFAULT_PASSWORD, { password: 'something else' })
})

test('one change reaches replies and coding agents, wins over the settings file, and can be taken back', async () => {
  process.env.PUBLIC_URL = 'https://from-the-file.example'
  try {
    assert.equal(publicBase(), 'https://from-the-file.example')
    await change('arlo.example.com')

    const sent = append('Here it is.', [{ title: 'Price list', kind: 'file', token: 'abc', size_bytes: 1 }])
    assert.match(sent, /https:\/\/arlo\.example\.com\//)
    const r = await serveAgents(new Request('http://arlo.example.com/.well-known/oauth-protected-resource/mcp'))
    assert.equal((await r.json()).resource, 'https://arlo.example.com/mcp')

    await withWorkspace({ workspaceId: ws }, () => changeAddress(ws, ''))
    await settled(() => publicBase() === 'https://from-the-file.example')
  } finally {
    delete process.env.PUBLIC_URL
  }
  assert.equal(publicBase(), 'http://127.0.0.1:9005')
})

test('an address saved by another process arrives by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  await followAddress()
  await run(`UPDATE workspaces SET public_url = 'https://elsewhere.example' WHERE id = ?`, ws)
  assert.equal(publicBase(), 'http://127.0.0.1:9005')
  t.mock.timers.tick(10_000)
  await settled(() => publicBase() === 'https://elsewhere.example')
  t.mock.timers.reset()
  await change('')
})

test('Telegram is told the new address, unless this Arlo fetches its messages', async () => {
  const real = globalThis.fetch
  const hooks = []
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/setWebhook')) hooks.push(JSON.parse(init.body).url)
    return Response.json({ ok: true, result: { username: 'a_bot', first_name: 'A' } })
  }
  try {
    const bot = await withWorkspace({ workspaceId: ws }, () => telegram.add(ws, { label: 'Shop', token: '1:A', base: 'https://old.example' }))
    await change('https://new.example')
    await settled(() => hooks.length === 2)
    assert.equal(hooks[1], `https://new.example/api/telegram/${bot.id}`)

    process.env.TELEGRAM_POLLING = '1'
    await change('https://newer.example')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(hooks.length, 2)
    await withWorkspace({ workspaceId: ws }, () => telegram.remove(ws, bot.id))
  } finally {
    delete process.env.TELEGRAM_POLLING
    globalThis.fetch = real
  }
})

test('the address is tried, and another server at it is not taken for this one', async () => {
  let answer = (q, r) => r.end('A parked domain')
  const server = http.createServer((q, r) => answer(q, r))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const at = `http://127.0.0.1:${server.address().port}`
  try {
    await change(at)
    assert.match(await checkAddress(), /not this Arlo/)
    answer = (q, r) => r.end(JSON.stringify({ resource: 'https://other.example/mcp' }))
    assert.match(await checkAddress(), /not this Arlo/)
    answer = (q, r) => ((r.statusCode = 401), r.end())
    assert.match(await checkAddress(), /asks for a password/)
    answer = (q, r) => r.end(JSON.stringify({ resource: `${at}/mcp` }))
    assert.equal(await checkAddress(), '')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
  assert.match(await checkAddress(), /Nothing answers there yet \(\w+\)/)
})

test('each way of running says how it is kept up', async () => {
  assert.equal((await howItRuns()).service, false)
  process.env.NOTIFY_SOCKET = '/run/somewhere'
  assert.equal((await howItRuns()).service, true)
  delete process.env.NOTIFY_SOCKET
})
