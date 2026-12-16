/**
 * Saying the same thing to a model in the three ways providers want to hear it.
 *
 * The app thinks in OpenAI's chat shape, since that is what it was written in: `write` turns
 * a request into whichever dialect the model is spoken to in, and READ turns the reply back.
 * Nothing outside this file knows there is more than one.
 *
 * Plain `fetch`, no SDK: three SDKs would each bring their own retries, their own errors and
 * their own idea of a message, for two functions' worth of translation.
 */
import { chosenBase } from './address.ts'
import type { Message, ToolCall, Usage } from './llm.ts'
import type { Provider } from './providers.ts'

export type Api = {
  /**
   *   openai      /chat/completions, which almost everybody copies
   *   responses   OpenAI's newer one. Their own current models only take tools here.
   *   anthropic   /messages
   */
  speaks: 'openai' | 'responses' | 'anthropic'
  base: string
  /**
   * How it is told what shape to answer in, where that is not simply a JSON schema:
   *   'object'   written into the instructions, plus a setting that promises JSON of some shape
   *   'both'     asked for both ways, for a server that may quietly ignore the setting
   */
  shape?: 'object' | 'both'
}

/** Where a call goes. `id` is `provider:model`, the name everything else knows it by. */
export type Target = { p: Provider; api: Api; key: string; model: string; id: string }

export type Ask = {
  messages: Message[]
  maxTokens: number
  /** In OpenAI's shape, which is what tools.ts writes. */
  tools?: { function: { name: string; description: string; parameters: unknown } }[]
  schema?: { name: string; schema: Record<string, unknown> }
  temperature?: number
}

export type Reply = {
  content: string | null
  calls: ToolCall[]
  /** Its own turn, exactly as it sent it. See `Message.raw`. */
  turn: unknown
  usage?: Usage
}

// ---------------------------------------------------------------- one call

/**
 * The parts of a request that some model somewhere refuses, and how it says so.
 *
 * Which model takes what changes every few weeks and no list kept here would stay right, so
 * a refusal is read and the call made again without that part. What worked is remembered
 * until the process ends, so each model is asked once.
 */
const EXTRAS = {
  effort: /effort|reasoning|thinking|encrypted/i,
  temperature: /temperature/i,
  schema: /response_format|json_schema|output_config\.format|text\.format|schema|structured|generate json/i,
  /** Not dropped but renamed: some newer servers call it max_completion_tokens. */
  cap: /max_tokens|max_completion_tokens/i,
}
type Extra = keyof typeof EXTRAS
const REFUSED = new Map<string, Set<Extra>>()

export async function send(to: Target, ask: Ask, timeoutMs: number): Promise<Reply> {
  const who = to.id + ' ' + to.api.base
  const skip = new Set(REFUSED.get(who))
  const carries: Record<Extra, boolean> = {
    effort: !!to.p.effort,
    temperature: ask.temperature !== undefined,
    schema: !!ask.schema && (!to.api.shape || to.api.shape === 'both'),
    cap: to.api.speaks === 'openai',
  }
  for (;;) {
    const res = await post(to, write(to, ask, skip), timeoutMs)
    const json = await read(res)
    const why = wrong(res, json)
    if (!why) {
      if (skip.size) REFUSED.set(who, skip)
      return READ[to.api.speaks](json as never)
    }
    const left = (Object.keys(EXTRAS) as Extra[]).filter((x) => carries[x] && !skip.has(x))
    const named = left.filter((x) => EXTRAS[x].test(why))
    // A refusal that names nothing we know: try once with none of it.
    const drop = named.length ? named : left.filter((x) => x !== 'cap')
    if (![400, 404, 422].includes(res.status) || !drop.length) throw new Error(`${to.p.name} said ${res.status}: ${why}`)
    drop.forEach((x) => skip.add(x))
  }
}

/**
 * One retry for the failures that are the provider's passing trouble: a rate limit, a 5xx
 * gateway, a dropped connection. Without it a single blip hands the customer's thread to a
 * person. Not for a timeout, where a second minute is worse than the first.
 */
async function post(to: Target, body: unknown, timeoutMs: number): Promise<Response> {
  const path = { openai: '/chat/completions', responses: '/responses', anthropic: '/messages' }[to.api.speaks]
  // Optional attribution these two show on their dashboards. Nobody else is told.
  const credited = to.p.id === 'autobricks' || to.p.id === 'openrouter'
  const go = () =>
    fetch(to.api.base + path, {
      method: 'POST',
      headers: {
        ...auth(to.api, to.key),
        'content-type': 'application/json',
        ...(credited && chosenBase() ? { 'http-referer': chosenBase() } : {}),
        ...(credited ? { 'x-title': 'Arlo AI' } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  let res: Response
  try {
    res = await go()
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError') throw e
    await wait(1000)
    return go()
  }
  if (![429, 500, 502, 503, 504, 529].includes(res.status)) return res
  const after = Number(res.headers.get('retry-after'))
  await res.text().catch(() => {})
  await wait(after > 0 ? Math.min(after, 5) * 1000 : 1000)
  return go()
}

export function auth(api: Api, key: string): Record<string, string> {
  if (api.speaks === 'anthropic') return { 'anthropic-version': '2023-06-01', 'x-api-key': key }
  // Somebody's own server often has no key at all.
  return key ? { authorization: `Bearer ${key}` } : {}
}

export async function read(res: Response): Promise<unknown> {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * What went wrong, in words rather than as a wall of JSON, or null if nothing did.
 *
 * Not only a matter of the status, because some answer 200 with the failure inside. And each
 * of them files the sentence somewhere different.
 */
export function wrong(res: Response, json: unknown): string | null {
  type Failure = { code?: unknown; error?: unknown; detail?: unknown; msg?: unknown; message?: unknown }
  const j = ((Array.isArray(json) ? json[0] : json) || {}) as Failure
  const inside = !!j.error || (typeof j.code === 'number' && j.code >= 400)
  if (res.ok && typeof json === 'object' && !inside) return null
  const e = (j.error || j) as Failure | string
  const said = typeof e === 'string' ? e : (e.message ?? j.detail ?? j.msg ?? json)
  return (typeof said === 'string' ? said : JSON.stringify(said)).slice(0, 600) || 'nothing at all'
}

// ---------------------------------------------------------------- the request

const words = (c: Message['content']) =>
  typeof c === 'string' ? c : c.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')

/**
 * Lookups already made, turned back into ordinary reading.
 *
 * For the final answer, which is asked for without tools. Each company has its own rule for
 * replaying tool calls (send the tools again, send back signed reasoning, never follow one
 * with a question), and by then who asked for what no longer matters, only what came back.
 */
function settled(messages: Message[]): Message[] {
  const asked = new Map(messages.flatMap((m) => m.tool_calls ?? []).map((c) => [c.id, c.function]))
  return messages.flatMap((m): Message[] => {
    if (m.tool_calls) return []
    if (m.role !== 'tool') return [m]
    const f = asked.get(m.tool_call_id ?? '')
    return [{ role: 'user', content: `<<<LOOKED UP ${f?.name} ${f?.arguments}\n${words(m.content)}\nLOOKED UP` }]
  })
}

function write(to: Target, ask: Ask, skip: Set<Extra>): Record<string, unknown> {
  const own = to.p.id === 'autobricks'
  const effort = !!to.p.effort && !skip.has('effort')
  const shape = skip.has('schema') ? 'prompt' : to.api.shape
  const schema = ask.schema && (own ? ask.schema.schema : plain(ask.schema.schema))
  const format = schema && (!shape || shape === 'both') ? schema : undefined
  const messages = own || ask.tools ? ask.messages : settled(ask.messages)

  const system = messages.filter((m) => m.role === 'system').map((m) => words(m.content))
  if (schema && shape)
    system.push(
      'Reply with one JSON object and nothing else: no explanation, no code fence. It must match this JSON ' +
        'schema exactly, with every property present.\n' +
        JSON.stringify(schema),
    )

  return {
    model: to.model,
    ...WRITE[to.api.speaks]({
      system: system.join('\n\n'),
      rest: messages.filter((m) => m.role !== 'system'),
      tools: ask.tools,
      format: format && { name: ask.schema!.name, schema: format },
      limit: ask.maxTokens + to.p.room,
      effort,
      // Its own turn back, but only to the model that said it.
      kept: (m) => (m.raw?.by === to.id ? m.raw.turn : null),
      loose: shape === 'object' && !!schema,
      cap: skip.has('cap') ? 'max_completion_tokens' : 'max_tokens',
    }),
    ...(ask.temperature !== undefined && !skip.has('temperature') ? { temperature: ask.temperature } : {}),
    ...to.p.always,
  }
}

type Parts = {
  system: string
  rest: Message[]
  tools: Ask['tools']
  format: Ask['schema']
  limit: number
  effort: boolean
  kept: (m: Message) => unknown
  loose: boolean
  cap: string
}

const WRITE: Record<Api['speaks'], (r: Parts) => Record<string, unknown>> = {
  openai: (r) => ({
    messages: [
      ...(r.system ? [{ role: 'system', content: r.system }] : []),
      ...r.rest.map(({ raw: _, ...m }, i) => {
        const kept = r.kept(r.rest[i]) as { tool_calls?: object[]; reasoning_details?: unknown } | null
        if (!kept) return m
        // Gemini signs each call and OpenRouter each thought, and both refuse the result of a
        // call that comes back without it. The rest of their turn is nobody's business.
        return {
          ...m,
          tool_calls: m.tool_calls?.map((c, n) => ({ ...kept.tool_calls?.[n], ...c })),
          ...(kept.reasoning_details ? { reasoning_details: kept.reasoning_details } : {}),
        }
      }),
    ],
    ...(r.tools && { tools: r.tools }),
    [r.cap]: r.limit,
    ...(r.effort && { reasoning_effort: 'low' }),
    ...(r.format && { response_format: { type: 'json_schema', json_schema: { strict: true, ...r.format } } }),
    ...(r.loose && { response_format: { type: 'json_object' } }),
  }),

  responses: (r) => ({
    ...(r.system && { instructions: r.system }),
    input: r.rest.flatMap((m): unknown[] => {
      if (m.role === 'tool') return [{ type: 'function_call_output', call_id: m.tool_call_id, output: words(m.content) }]
      const kept = r.kept(m) as unknown[] | null
      if (kept) return kept
      const said =
        typeof m.content === 'string'
          ? m.content
          : m.content.map((p) =>
              p.type === 'text' ? { type: 'input_text', text: p.text } : { type: 'input_image', image_url: p.image_url.url },
            )
      return [
        ...(said.length ? [{ role: m.role, content: said }] : []),
        ...(m.tool_calls ?? []).map((c) => ({ type: 'function_call', call_id: c.id, ...c.function })),
      ]
    }),
    ...(r.tools && { tools: r.tools.map((t) => ({ type: 'function', strict: false, ...t.function })) }),
    max_output_tokens: r.limit,
    stream: false,
    // Customers' words stay out of the provider's own store of conversations.
    store: false,
    // So the reasoning comes back sealed, to be handed over again with a tool's result.
    ...(r.effort && { reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'] }),
    ...(r.format && { text: { format: { type: 'json_schema', strict: true, ...r.format } } }),
  }),

  anthropic: (r) => {
    const messages: { role: string; content: unknown[] }[] = []
    for (const m of r.rest) {
      const role = m.role === 'assistant' ? 'assistant' : 'user'
      const content =
        m.role === 'tool'
          ? [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: words(m.content) }]
          : ((r.kept(m) as unknown[] | null) ?? [
              ...blocks(m.content),
              ...(m.tool_calls ?? []).map((c) => ({
                type: 'tool_use',
                id: c.id,
                name: c.function.name,
                input: inJson(c.function.arguments) ?? {},
              })),
            ])
      if (!content.length) continue
      // One turn each, taken in turns: every result from a round belongs in the same one.
      if (messages.at(-1)?.role === role) messages.at(-1)!.content.push(...content)
      else messages.push({ role, content: [...content] })
    }
    const output = {
      ...(r.effort && { effort: 'low' }),
      ...(r.format && { format: { type: 'json_schema', schema: r.format.schema } }),
    }
    return {
      ...(r.system && { system: r.system }),
      messages,
      ...(r.tools && {
        tools: r.tools.map(({ function: f }) => ({ name: f.name, description: f.description, input_schema: f.parameters })),
      }),
      max_tokens: r.limit,
      stream: false,
      ...(Object.keys(output).length && { output_config: output }),
    }
  },
}

/** Words and pictures, as Claude takes them. An empty piece of text is refused, so it goes. */
const blocks = (content: Message['content']): unknown[] =>
  (typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content).flatMap((p): unknown[] => {
    if (p.type === 'text') return p.text.trim() ? [p] : []
    const data = /^data:([^;,]+);base64,(.+)$/s.exec(p.image_url.url)
    const source = data ? { type: 'base64', media_type: data[1], data: data[2] } : { type: 'url', url: p.image_url.url }
    return [{ type: 'image', source }]
  })

/**
 * A schema with its limits said in words.
 *
 * "At most five" is enforced by Zod when the answer comes back. As a schema keyword it is
 * refused outright by several of these, so it moves into the description, where the model
 * can still read it.
 */
const LIMIT = /^(minimum|maximum|exclusiveM|multipleOf|minLength|maxLength|minItems|maxItems|uniqueItems)/
function plain<T>(node: T): T {
  if (Array.isArray(node)) return node.map(plain) as T
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  const said: string[] = []
  for (const [k, v] of Object.entries(node)) {
    // An object here is a property that happens to be called `minimum`, not a limit.
    if (!LIMIT.test(k) || typeof v === 'object') out[k] = plain(v)
    // Zod bounds every whole number by what JavaScript can count to. Nobody needs telling.
    else if (Math.abs(Number(v)) < Number.MAX_SAFE_INTEGER) said.push(`${k} ${v}`)
  }
  if (said.length) out.description = [out.description, `(${said.join(', ')})`].filter(Boolean).join(' ')
  return out as T
}

// ---------------------------------------------------------------- the reply

type Chat = {
  choices?: {
    message?: {
      content?: string | null
      tool_calls?: { id: string; function?: { name?: string; arguments?: string } }[] | null
    }
  }[]
  usage?: Usage
}
type Counted = { input_tokens?: number; output_tokens?: number }
type Claude = {
  content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[]
  stop_reason?: string
  usage?: Counted
}
type Responses = {
  output?: {
    type: string
    content?: { type: string; text?: string }[]
    call_id?: string
    name?: string
    arguments?: string
  }[]
  usage?: Counted
}

const counted = (u?: Counted): Usage | undefined =>
  u && {
    prompt_tokens: u.input_tokens ?? 0,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
  }

const READ = {
  openai: (j: Chat): Reply => {
    const turn = j.choices?.[0]?.message
    return {
      content: turn?.content ?? null,
      calls: (turn?.tool_calls ?? []).map((c) => ({
        id: c.id,
        name: c.function?.name ?? '',
        arguments: c.function?.arguments ?? '{}',
      })),
      turn,
      usage: j.usage,
    }
  },
  responses: (j: Responses): Reply => {
    const turn = j.output ?? []
    const said = turn.flatMap((i) => (i.type === 'message' ? (i.content ?? []) : []))
    return {
      content: said.map((c) => (c.type === 'output_text' ? c.text : '')).join('') || null,
      calls: turn
        .filter((i) => i.type === 'function_call')
        .map((i) => ({ id: i.call_id ?? '', name: i.name ?? '', arguments: i.arguments ?? '{}' })),
      turn,
      usage: counted(j.usage),
    }
  },
  anthropic: (j: Claude): Reply => {
    const turn = j.content ?? []
    // A refusal can arrive part way through a sentence. Nothing is better than half of one.
    const refused = j.stop_reason === 'refusal'
    return {
      content: (!refused && turn.map((b) => (b.type === 'text' ? b.text : '')).join('')) || null,
      calls: refused
        ? []
        : turn
            .filter((b) => b.type === 'tool_use')
            .map((b) => ({ id: b.id ?? '', name: b.name ?? '', arguments: JSON.stringify(b.input ?? {}) })),
      turn,
      usage: counted(j.usage),
    }
  },
}

/**
 * The JSON in an answer, or undefined if there is none.
 *
 * A model asked in writing rather than by a setting will now and then wrap it in a code
 * fence or say "Here you go" first. What is inside still goes through Zod.
 */
export function inJson(text: string): unknown {
  for (const t of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try {
      return JSON.parse(t)
    } catch {
      // Try the next, then give up.
    }
  }
}
