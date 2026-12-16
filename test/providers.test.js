/**
 * Other companies' models: linking one, choosing between them, and saying the same thing to
 * each in its own dialect.
 *
 * Stubbed at `fetch`, like every test here that touches a model. The stub behaves the way
 * each provider's own documentation says it does, down to the refusals, so what is proven is
 * that the request is one they accept and the reply is one we can read.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as z from 'zod'

import { useSchema } from './helper.js'
const db_ = await useSchema('providers')
process.env.SECRET_KEY = 'test-secret-key-for-sealing-tokens'
process.env.AUTOBRICKS_MODEL = ''
const auth = await import('../src/server/auth.ts')
const llm = await import('../src/server/llm.ts')
const providers = await import('../src/server/providers.ts')
const { one, run } = await import('../src/server/db.ts')

const realFetch = globalThis.fetch
test.after(() => {
  globalThis.fetch = realFetch
  return db_.drop()
})

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Every request made, and a server to answer them: model lists by address, then replies in order. */
let sent = []
function serve(lists, ...replies) {
  sent = []
  globalThis.fetch = async (url, init) => {
    const at = String(url)
    const body = init.body ? JSON.parse(init.body) : null
    sent.push({ url: at, headers: init.headers, body })
    if (!body) {
      const hit = Object.entries(lists).find(([k]) => at.startsWith(k))
      if (!hit) return json({ error: { message: 'nothing here' } }, 404)
      return typeof hit[1] === 'function' ? hit[1](init.headers) : json({ data: hit[1].map((id) => ({ id })) })
    }
    const next = replies.length > 1 ? replies.shift() : replies[0]
    return typeof next === 'function' ? next(body) : next.clone()
  }
}
const calls = () => sent.filter((r) => r.body)

const LISTS = {
  'https://api.autobricksai.com/v1/models': ['autobricksai/gpt-4.1-mini', 'autobricksai/claude-opus-4.7'],
  'https://api.openai.com/v1/models': ['gpt-5.6-luna', 'gpt-6-luna', 'gpt-6-luna-2026-10-01', 'gpt-6.2-sol', 'text-embedding-3-small', 'gpt-realtime-3', 'gpt-image-3'],
  'https://api.anthropic.com/v1/models': ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'],
  'https://generativelanguage.googleapis.com/v1beta/openai/models': ['models/gemini-4-carbon', 'models/gemini-4-hydrogen', 'models/gemini-4-live', 'models/gemini-embedding-001'],
  'https://api.deepseek.com/v1/models': ['deepseek-flash', 'deepseek-v4-pro'],
  'https://api.groq.com/openai/v1/models': ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'whisper-large-v3'],
}

let n = 0
const workspace = async () => (await auth.provisionUser(`p${++n}@example.com`)).workspaceId
const linked = async (...ids) => {
  const ws = await workspace()
  for (const id of ids) {
    serve(LISTS)
    await providers.connect(ws, id, { key: `${id}-key` })
  }
  return ws
}
const card = async (ws, id) => (await providers.cards(ws)).find((c) => c.id === id)

// What each dialect says when it is simply answering.
const chat = (content, extra = {}) => json({ choices: [{ message: { role: 'assistant', content, ...extra } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
const claude = (content, extra = {}) => json({ content, stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 }, ...extra })
const responses = (output) => json({ error: null, output, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } })

const Shape = z.object({ reply: z.string(), confidence: z.number().min(0).max(1), tags: z.array(z.string()).max(5), n: z.number().int().nullable() })
const GOOD = { reply: 'hi', confidence: 0.9, tags: ['a'], n: null }
const ASK = [
  { role: 'system', content: 'You are Arlo.' },
  { role: 'user', content: 'hi' },
]
const TOOLS = [{ type: 'function', function: { name: 'search', description: 'Look it up', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }]

// ------------------------------------------------------------------ linking one

test('connecting is one key: it is tried, sealed, switched on and given a model', async () => {
  const ws = await workspace()
  serve(LISTS)
  await providers.connect(ws, 'openai', { key: '  sk-real  ' })
  assert.equal(sent[0].url, 'https://api.openai.com/v1/models')
  assert.equal(sent[0].headers.authorization, 'Bearer sk-real')

  const c = await card(ws, 'openai')
  assert.deepEqual([c.connected, c.on, c.isDefault, c.model], [true, true, true, 'openai:gpt-6-luna'], 'newest of the sensible ones, not a dated copy')

  const row = await one(`SELECT llm_providers FROM workspaces WHERE id = ?`, ws)
  assert.ok(row.llm_providers.openai.key.startsWith('enc:'))
  assert.ok(!JSON.stringify(await providers.cards(ws)).includes('sk-real'), 'and it never goes back to the page')
})

test('a key the provider refuses is not saved, and the refusal is passed on', async () => {
  // The ways they really say it: 401, 400 in a list, 400 with a bare string, 200 with a code.
  const refusals = [
    ['openai', json({ error: { message: 'Incorrect API key provided' } }, 401), /OpenAI.*Incorrect API key/],
    ['google', json([{ error: { code: 400, message: 'Please pass a valid API key' } }], 400), /Gemini.*valid API key/],
    ['xai', json({ code: 'invalid-argument', error: 'Incorrect API key' }, 400), /xAI.*Incorrect API key/],
    ['openrouter', json({ code: 401, msg: 'Unauthorized' }), /OpenRouter.*Unauthorized/],
    ['mistral', json({ detail: 'Invalid key' }, 401), /Mistral.*Invalid key/],
  ]
  const ws = await workspace()
  for (const [id, res, want] of refusals) {
    globalThis.fetch = async () => res.clone()
    await assert.rejects(providers.connect(ws, id, { key: 'wrong' }), want)
    assert.equal((await card(ws, id)).connected, false, id)
  }
  await assert.rejects(providers.connect(ws, 'openai', { key: '  ' }), /Paste a key/)
  await assert.rejects(providers.connect(ws, 'openai', { key: 'sk-a\nsk-b' }), /line break/)
})

test('OpenRouter lists its models to anybody, so its key is checked somewhere else', async () => {
  const ws = await workspace()
  serve({
    'https://openrouter.ai/api/v1/key': (h) => (h.authorization === 'Bearer good' ? json({ data: { label: 'k' } }) : json({ error: { message: 'No such key' } }, 401)),
    'https://openrouter.ai/api/v1/models': () =>
      json({ data: [
        { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', supported_parameters: ['tools', 'structured_outputs'] },
        { id: 'small/prose-only', name: 'Prose', supported_parameters: ['temperature'] },
      ] }),
  })
  await assert.rejects(providers.connect(ws, 'openrouter', { key: 'bad' }), /No such key/)
  await providers.connect(ws, 'openrouter', { key: 'good' })
  const { models } = await llm.catalogue(ws)
  assert.deepEqual(models.map((m) => [m.id, m.label]), [['openrouter:openai/gpt-6-luna', 'GPT-6 Luna']], 'one that cannot use tools or a schema cannot run a chatbot')
})

test('somebody’s own server takes an address, with or without the /v1, and no key', async () => {
  const ws = await workspace()
  serve({ 'http://localhost:11434/v1/models': ['nomic-embed-text', 'llama3.1:8b-instruct-q4'] }, chat('hi'))
  await providers.connect(ws, 'other', { url: 'http://localhost:11434/' })
  const c = await card(ws, 'other')
  assert.deepEqual([c.url, c.model], ['http://localhost:11434/v1', 'other:llama3.1:8b-instruct-q4'])

  assert.equal(await llm.chat(ws, ASK), 'hi')
  assert.equal(calls()[0].url, 'http://localhost:11434/v1/chat/completions')
  assert.equal(calls()[0].headers.authorization, undefined)
  assert.equal(calls()[0].body.model, 'llama3.1:8b-instruct-q4', 'a colon in a model’s own name is its own')

  await assert.rejects(providers.connect(ws, 'other', { url: 'localhost' }), /full address/)
  await assert.rejects(providers.connect(ws, 'other', { url: 'file:///etc/passwd' }), /http/)
})

test('a key given for one address is never sent to another', async () => {
  const ws = await workspace()
  serve({ 'http://one.test/v1/models': ['m'], 'http://two.test/v1/models': ['m'] })
  await providers.connect(ws, 'other', { url: 'http://one.test/v1', key: 'secret' })
  await providers.connect(ws, 'other', { url: 'http://one.test/v1' })
  assert.equal(sent.at(-1).headers.authorization, 'Bearer secret', 'same place, so it is kept')
  await providers.connect(ws, 'other', { url: 'http://two.test/v1' })
  assert.equal(sent.at(-1).headers.authorization, undefined)
})

// ------------------------------------------------------------------ which one answers

test('Autobricks stays the default when another is connected, until somebody says otherwise', async () => {
  const ws = await linked('autobricks', 'openai')
  assert.equal((await card(ws, 'autobricks')).isDefault, true)
  assert.equal((await llm.catalogue(ws)).fallback, 'autobricksai/gpt-4.1-mini')

  await providers.setDefault(ws, 'openai:gpt-6.2-sol')
  serve(LISTS, responses([{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }]))
  assert.equal(await llm.chat(ws, ASK), 'hi')
  assert.equal(calls()[0].body.model, 'gpt-6.2-sol')

  const spent = await one(`SELECT provider, model, total_tokens FROM llm_usage WHERE workspace_id = ?`, ws)
  assert.deepEqual({ ...spent }, { provider: 'openai', model: 'openai:gpt-6.2-sol', total_tokens: 5 })
})

test('the first one connected stays the default, even when Autobricks is the second', async () => {
  const ws = await linked('openai', 'autobricks')
  assert.equal((await card(ws, 'openai')).isDefault, true, 'a new key must not move every chatbot onto it')
})

test('a chatbot’s own model runs on its own provider, whatever the default is', async () => {
  const ws = await linked('autobricks', 'openai')
  serve(LISTS, chat('a'))
  await llm.chat(ws, ASK, { model: 'autobricksai/claude-opus-4.7' })
  assert.match(calls()[0].url, /autobricksai\.com/)

  serve(LISTS, responses([]))
  await llm.chat(ws, ASK, { model: 'openai:gpt-6.2-sol' })
  assert.match(calls()[0].url, /api\.openai\.com/)
})

test('switching one off keeps its key, and whatever ran on it moves to the default', async () => {
  const ws = await linked('autobricks', 'openai')
  await providers.toggle(ws, 'openai', false)
  const c = await card(ws, 'openai')
  assert.deepEqual([c.connected, c.on], [true, false])
  assert.ok(!(await llm.catalogue(ws)).models.some((m) => m.provider === 'openai'))
  await assert.rejects(providers.setDefault(ws, 'openai:gpt-6-luna'), /switch it on/)

  serve(LISTS, chat('a'))
  await llm.chat(ws, ASK, { model: 'openai:gpt-6-luna' })
  assert.equal(calls()[0].body.model, 'autobricksai/gpt-4.1-mini')

  // And the default itself going off hands over to whatever is left, then to nothing.
  await providers.toggle(ws, 'openai', true)
  await providers.toggle(ws, 'autobricks', false)
  assert.equal((await card(ws, 'openai')).isDefault, true)
  await providers.toggle(ws, 'openai', false)
  assert.equal(await llm.available(ws), false)
  assert.equal(await llm.chat(ws, ASK), null)
})

test('two switches pressed together both stick', async () => {
  const ws = await linked('autobricks', 'openai', 'anthropic')
  await Promise.all([providers.toggle(ws, 'openai', false), providers.toggle(ws, 'anthropic', false)])
  assert.deepEqual([(await card(ws, 'openai')).on, (await card(ws, 'anthropic')).on], [false, false])
})

test('removing one forgets the key', async () => {
  const ws = await linked('autobricks', 'openai')
  await providers.forget(ws, 'openai')
  assert.equal((await card(ws, 'openai')).connected, false)
  assert.ok(!JSON.stringify(await one(`SELECT llm_providers FROM workspaces WHERE id = ?`, ws)).includes('enc:'))
  await assert.rejects(providers.forget(ws, 'autobricks'), /settings file/)
})

test('the picker has every provider’s chat models, and one being down costs only its own', async () => {
  const ws = await linked('autobricks', 'openai', 'google')
  serve(LISTS)
  const all = await llm.catalogue(ws)
  assert.equal(all.live, true)
  assert.deepEqual(all.models.filter((m) => m.group === 'OpenAI').map((m) => m.id), ['openai:gpt-6.2-sol', 'openai:gpt-6-luna-2026-10-01', 'openai:gpt-6-luna', 'openai:gpt-5.6-luna'])
  assert.deepEqual(all.models.filter((m) => m.group === 'Google Gemini').map((m) => m.id), ['google:gemini-4-hydrogen', 'google:gemini-4-carbon'])

  const other = await linked('autobricks')
  await run(`UPDATE workspaces SET llm_providers = llm_providers || '{"mistral":{"key":"plain","on":true,"model":"mistral-small-latest"}}' WHERE id = ?`, other)
  serve(LISTS)
  const some = await llm.catalogue(other)
  assert.equal(some.live, false)
  assert.deepEqual(some.models.map((m) => m.id), ['autobricksai/gpt-4.1-mini', 'autobricksai/claude-opus-4.7', 'mistral:mistral-small-latest'])
})

// ------------------------------------------------------------------ the three dialects

test('OpenAI: a shaped answer on the Responses API', async () => {
  const ws = await linked('openai')
  serve(LISTS, responses([{ type: 'reasoning', encrypted_content: 'x' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(GOOD) }] }]))
  assert.deepEqual(await llm.structured(ws, Shape, [...ASK, { role: 'user', content: [{ type: 'text', text: 'and this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] }], { name: 'answer', maxTokens: 1024 }), GOOD)

  const { url, body } = calls()[0]
  assert.equal(url, 'https://api.openai.com/v1/responses')
  assert.equal(body.instructions, 'You are Arlo.')
  assert.deepEqual(body.input[1].content, [{ type: 'input_text', text: 'and this' }, { type: 'input_image', image_url: 'data:image/png;base64,QUJD' }])
  assert.equal(body.store, false, 'customers’ words are not left in their store')
  assert.equal(body.text.format.type, 'json_schema')
  assert.equal(body.text.format.strict, true)
  assert.ok(body.max_output_tokens > 4000, 'thinking counts against the limit, so there is room for it')
})

test('OpenAI: a lookup is answered with the reasoning that asked for it, untouched', async () => {
  const ws = await linked('openai')
  const turn = [{ type: 'reasoning', id: 'r1', encrypted_content: 'sealed' }, { type: 'function_call', id: 'f1', call_id: 'c1', name: 'search', arguments: '{"q":"refunds"}' }]
  serve(LISTS, responses(turn))
  const r = await llm.withTools(ws, ASK, TOOLS)
  assert.deepEqual(r.calls, [{ id: 'c1', name: 'search', arguments: '{"q":"refunds"}' }])
  assert.equal(calls()[0].body.tools[0].name, 'search')

  await llm.withTools(ws, after(r), TOOLS)
  assert.deepEqual(calls()[1].body.input.slice(1), [...turn, { type: 'function_call_output', call_id: 'c1', output: 'Five days.' }])
})

/** The conversation as agent.ts leaves it once a lookup has come back. */
const after = (r) => [
  ...ASK,
  { role: 'assistant', content: r.content ?? '', tool_calls: r.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })), raw: r.raw },
  { role: 'tool', tool_call_id: r.calls[0].id, content: 'Five days.' },
]

test('Claude: a shaped answer on the Messages API', async () => {
  const ws = await linked('anthropic')
  assert.equal((await card(ws, 'anthropic')).model, 'anthropic:claude-opus-5-5')
  serve(LISTS, claude([{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: JSON.stringify(GOOD) }]))
  assert.deepEqual(await llm.structured(ws, Shape, [...ASK, { role: 'assistant', content: '' }, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] }], { temperature: undefined }), GOOD)

  const { url, headers, body } = calls()[0]
  assert.equal(url, 'https://api.anthropic.com/v1/messages')
  assert.equal(headers['x-api-key'], 'anthropic-key')
  assert.equal(headers.authorization, undefined)
  assert.ok(headers['anthropic-version'])
  assert.equal(body.system, 'You are Arlo.')
  assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }] }], 'an empty turn is refused, so it is left out')

  const schema = body.output_config.format.schema
  assert.equal(schema.additionalProperties, false)
  assert.ok(!/"(minimum|maximum|maxItems)"/.test(JSON.stringify(schema)), 'limits are refused as keywords')
  assert.match(schema.properties.tags.description, /maxItems 5/, 'and said in words instead')
})

test('Claude: results go back together, behind the turn that asked', async () => {
  const ws = await linked('anthropic')
  const turn = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 't1', name: 'search', input: { q: 'a' } }, { type: 'tool_use', id: 't2', name: 'search', input: { q: 'b' } }]
  serve(LISTS, claude(turn, { stop_reason: 'tool_use' }))
  const r = await llm.withTools(ws, ASK, TOOLS)
  assert.deepEqual(r.calls.map((c) => c.arguments), ['{"q":"a"}', '{"q":"b"}'])

  await llm.withTools(ws, [...after(r), { role: 'tool', tool_call_id: 't2', content: 'Six.' }], TOOLS)
  const { messages, tools } = calls()[1].body
  assert.deepEqual(messages[1], { role: 'assistant', content: turn })
  assert.deepEqual(messages[2].content.map((b) => [b.type, b.tool_use_id]), [['tool_result', 't1'], ['tool_result', 't2']])
  assert.equal(tools[0].input_schema.type, 'object')
})

test('Claude declining is no answer, not half of one', async () => {
  const ws = await linked('anthropic')
  serve(LISTS, claude([{ type: 'text', text: 'Well, first you' }], { stop_reason: 'refusal' }))
  assert.equal(await llm.chat(ws, ASK), null)
})

test('Gemini: the signature on a call goes back with its result', async () => {
  const ws = await linked('google')
  const signed = { id: 'g1', type: 'function', function: { name: 'search', arguments: '{}' }, extra_content: { google: { thought_signature: 'sig' } } }
  serve(LISTS, chat(null, { tool_calls: [signed] }))
  const r = await llm.withTools(ws, ASK, TOOLS)
  await llm.withTools(ws, after(r), TOOLS)
  const { url, body } = calls()[1]
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.deepEqual(body.messages[2], { role: 'assistant', content: '', tool_calls: [signed] })
  assert.ok(!JSON.stringify(body).includes('"raw"'), 'our own bookkeeping stays here')
})

test('a turn is only ever replayed to the model that said it', async () => {
  const ws = await linked('openai', 'anthropic')
  serve(LISTS, responses([{ type: 'reasoning', encrypted_content: 'sealed' }, { type: 'function_call', call_id: 'c1', name: 'search', arguments: '{"q":"x"}' }]))
  const r = await llm.withTools(ws, ASK, TOOLS)
  serve(LISTS, claude([{ type: 'text', text: 'ok' }]))
  await llm.withTools(ws, after(r), TOOLS, { model: 'anthropic:claude-opus-5-5' })
  assert.deepEqual(calls()[0].body.messages[1].content, [{ type: 'tool_use', id: 'c1', name: 'search', input: { q: 'x' } }])
})

test('the final answer reads what was looked up, with no tool calls left in it', async () => {
  for (const [id, reply] of [['anthropic', claude([{ type: 'text', text: JSON.stringify(GOOD) }])], ['google', chat(JSON.stringify(GOOD))], ['openai', responses([{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(GOOD) }] }])]]) {
    const ws = await linked(id)
    serve(LISTS, reply)
    const r = { content: '', calls: [{ id: 'c1', name: 'search', arguments: '{"q":"refunds"}' }] }
    assert.deepEqual(await llm.structured(ws, Shape, after(r)), GOOD, id)
    const body = JSON.stringify(calls()[0].body)
    assert.ok(body.includes('Five days.') && body.includes('LOOKED UP search'), id)
    assert.ok(!/tool_use|tool_result|tool_call|function_call/.test(body), id)
  }
})

test('DeepSeek: JSON mode with the shape in writing, and no thinking', async () => {
  const ws = await linked('deepseek')
  serve(LISTS, chat(JSON.stringify(GOOD)))
  assert.deepEqual(await llm.structured(ws, Shape, ASK), GOOD)
  const { body } = calls()[0]
  assert.deepEqual(body.response_format, { type: 'json_object' })
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.match(body.messages[0].content, /JSON/)
})

// ------------------------------------------------------------------ when they say no

test('a setting a model refuses is dropped, and remembered', async () => {
  const ws = await linked('openai')
  const picky = (body) =>
    body.reasoning ? json({ error: { message: "Unsupported parameter: 'reasoning.effort' is not supported with this model." } }, 400)
    : body.temperature !== undefined ? json({ error: { message: "Unsupported parameter: 'temperature'" } }, 400)
    : responses([{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(GOOD) }] }])
  serve(LISTS, picky)
  assert.deepEqual(await llm.structured(ws, Shape, ASK, { temperature: 0 }), GOOD)
  assert.equal(calls().length, 3)
  assert.ok(calls()[2].body.text.format, 'the schema was never the problem, so it stays')

  assert.deepEqual(await llm.structured(ws, Shape, ASK, { temperature: 0 }), GOOD)
  assert.equal(calls().length, 4, 'asked once, not every time')
})

test('a model that cannot be held to a schema is asked in writing', async () => {
  const ws = await linked('groq')
  assert.equal((await card(ws, 'groq')).model, 'groq:openai/gpt-oss-120b')
  serve(LISTS, (body) => (body.response_format ? json({ error: { message: 'This model does not support response format `json_schema`' } }, 400) : chat('Sure! ' + JSON.stringify(GOOD))))
  assert.deepEqual(await llm.structured(ws, Shape, ASK), GOOD)
  assert.equal(calls().length, 2)
  assert.match(calls()[1].body.messages[0].content, /JSON schema/)
})

test('a real refusal is reported once it has been tried plainly, not forever', async () => {
  const ws = await linked('google')
  serve(LISTS, json([{ error: { code: 400, message: 'Please pass a valid API key' } }], 400))
  await assert.rejects(llm.structured(ws, Shape, ASK), /Google Gemini said 400: Please pass a valid API key/)
  assert.equal(calls().length, 2)

  serve(LISTS, json({ error: { message: 'You have no credit' } }, 402))
  await assert.rejects(llm.chat(ws, ASK), /402: You have no credit/)
  assert.equal(calls().length, 1)
})

test('a passing failure is tried once more, and a lasting one is not tried forever', async () => {
  const ws = await linked('autobricks')
  serve(LISTS, json({ error: { message: 'slow down' } }, 429, { 'retry-after': '0' }), chat('hi'))
  assert.equal(await llm.chat(ws, ASK), 'hi')
  assert.equal(calls().length, 2)

  serve(LISTS, new Response('upstream is down', { status: 502 }))
  await assert.rejects(llm.chat(ws, ASK), /Autobricks said 502: upstream is down/)
  assert.equal(calls().length, 2)
})

test('a list longer than was asked for is cut to length, and anything else wrong is still refused', async () => {
  const ws = await linked('autobricks')
  serve(LISTS, chat(JSON.stringify({ ...GOOD, tags: ['1', '2', '3', '4', '5', '6', '7'] })))
  assert.deepEqual((await llm.structured(ws, Shape, ASK)).tags, ['1', '2', '3', '4', '5'])
  serve(LISTS, chat(JSON.stringify({ ...GOOD, confidence: 95, tags: ['1', '2', '3', '4', '5', '6'] })))
  assert.equal(await llm.structured(ws, Shape, ASK), null)
})

test('a model that never answers says so in words, and one on your own computer gets longer', async () => {
  const ws = await linked('openai')
  serve({ 'http://own.test/v1/models': ['tiny'] })
  await providers.connect(ws, 'other', { url: 'http://own.test/v1' })
  globalThis.fetch = (_url, init) =>
    new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))
  const ask = (model) => llm.chat(ws, ASK, { model, timeoutMs: 20 })
  await assert.rejects(ask('openai:gpt-6-luna'), /OpenAI took longer than 0\.02 seconds/)
  await assert.rejects(ask('other:tiny'), /took longer than 0\.08 seconds/)
})
