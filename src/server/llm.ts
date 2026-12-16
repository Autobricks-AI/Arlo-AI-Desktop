/**
 * The model call.
 *
 * What the rest of the app asks for, whoever answers it. Which provider that is comes from
 * providers.ts, and how to say it to them from dialects.ts. Nothing here knows either.
 *
 * With no key saved, every call returns null. Nothing here throws to signal "no model",
 * because having no model is a supported state: the agent declines to answer rather than
 * inventing one. A key that *is* set and fails does throw — that is a real problem with a
 * real key, and swallowing it would silently degrade every answer with nobody noticing.
 *
 * **Embeddings do not come through here.** `embed.ts` has its own endpoint and key, so it is
 * the one call configured per install rather than per workspace. That is the one call this
 * file's promise does not cover, and it is written down in embed.ts too.
 */
import type { ZodType } from 'zod'
import * as z from 'zod'
import { all, asSystem, one, outside, run } from './db.ts'
import { inJson, send } from './dialects.ts'
import type { Ask, Reply } from './dialects.ts'
import { resolve } from './providers.ts'

export { catalogue } from './providers.ts'

/** Is there a provider linked and switched on for this workspace right now. */
export const available = async (workspaceId: number) => !!(await resolve(workspaceId))

/**
 * What a call was for, so the bill can be read rather than guessed at.
 *
 * Free text rather than a union, on purpose: a new caller should be able to log without
 * touching this file, and an unfamiliar value is still better than the null it replaces.
 * The ones in use are `answer`, `tool_round`, `chat`, `learned`, `generalised`, `catalogue`
 * and `identity`.
 *
 * `conversationId` is what makes an answer addable up. Answering one message is several
 * calls — the tool rounds and then the answer — so the useful unit of cost is a thread.
 */
export type Spend = { purpose: string; conversationId?: number | null }

/**
 * What the provider says a call used, and what it charged for it.
 *
 * `cost` is the model's own cost in USD, passed through from upstream. `credits_used` is what
 * was actually debited, and it is a different number -- the provider applies its own margin and
 * bills whole credits with a per-request minimum, so a short call costs the minimum however
 * little of it was used. Only the provider knows those terms, which is why this takes the
 * figure rather than working it out from a rate kept here.
 *
 * Both are kept because the gap between them is real and worth seeing. Both are optional: a
 * provider that reports neither leaves those columns null, and the page says the charge was
 * not recorded rather than showing a zero somebody would add up.
 */
export type Usage = {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  cost?: number
  credits_used?: number
}

/**
 * One row per call. Never lets a logging failure fail the answer it is logging — the call
 * already succeeded by the time this runs, and losing a usage row is a worse trade than
 * losing an answer over it.
 */
async function recordUsage(
  workspaceId: number,
  provider: string,
  usage?: Usage,
  about?: Spend,
  model?: string,
) {
  if (!usage) return
  await asSystem(() =>
    run(
      `INSERT INTO llm_usage (workspace_id, provider, prompt_tokens, completion_tokens, total_tokens, purpose, conversation_id, model, cost_usd, credits)
       VALUES (?,?,?,?,?,?, (SELECT id FROM conversations WHERE id = ?), ?,?,?)`,
      workspaceId,
      provider,
      usage.prompt_tokens ?? 0,
      usage.completion_tokens ?? 0,
      usage.total_tokens ?? 0,
      about?.purpose ?? null,
      /*
       * `||`, not `??`. The column is a foreign key, so a caller with no real conversation --
       * the playground, which answers against a synthetic id of 0 -- would fail the insert, and
       * the catch below would swallow it. A call that costs tokens and records nothing is the
       * one outcome this function exists to prevent.
       *
       * Looked up rather than trusted, for the same reason: this runs outside the caller's
       * transaction, where a thread that is not committed yet does not exist.
       */
      about?.conversationId || null,
      model ?? null,
      /*
       * Null rather than 0 where the provider says nothing. Zero is a call that cost nothing;
       * null is a call we were never told the cost of, and the page has to tell those apart
       * rather than count an unknown as free.
       */
      usage.cost ?? null,
      usage.credits_used ?? null,
    ),
  ).catch((e) => console.error('[llm] could not record usage:', e instanceof Error ? e.message : e))
}

export type ToolCall = { id: string; name: string; arguments: string }

/**
 * One piece of a message that is not only words.
 *
 * OpenAI's shape, which dialects.ts turns into anybody else's: a `content` array instead of a
 * string, with each part declaring what it is. Only the two kinds anything sends today —
 * there is no reason to model audio or video until something produces one.
 *
 * An image is a `data:` URL rather than a link, because the only images we have are bytes
 * somebody just pasted: they are not public, and a URL the provider cannot fetch is worse
 * than no image at all.
 */
export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

export type Message = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  /**
   * Words, or words and pictures.
   *
   * A plain string for all but one caller, which is why it stays the simple case.
   *
   * Whether the model can *read* a picture is the model's business and nothing here knows it.
   * A text-only model answers an image with a provider error, which the caller shows.
   */
  content: string | Part[]
  /** Set on an assistant turn that asked for tools; echoed back so the model sees its own. */
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  /** Set on a tool turn: which call this is the result of. */
  tool_call_id?: string
  /**
   * That same assistant turn as the model sent it, and which model that was.
   *
   * Several of them sign their reasoning and refuse a tool's result unless the turn that
   * asked for it comes back untouched. Only ever handed to the model named in `by`.
   */
  raw?: { by: string; turn: unknown }
}

/**
 * OpenAI's strict JSON-schema mode is stricter than "valid JSON Schema": every object
 * must forbid extra properties and must list every one of its properties as required.
 * Zod emits neither for a schema with optional fields, so they are forced here.
 *
 * A field the model genuinely may omit is therefore modelled as nullable rather than
 * optional — `.nullable()` in the schema, not `.optional()`.
 */
function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify)
  if (!node || typeof node !== 'object') return node

  const out = node as Record<string, unknown>
  for (const [k, v] of Object.entries(out)) if (k !== 'required') out[k] = strictify(v)

  if (out.type === 'object' && out.properties && typeof out.properties === 'object') {
    out.additionalProperties = false
    out.required = Object.keys(out.properties as Record<string, unknown>)
  }
  return out
}

/**
 * The one place that actually calls out. `chat`/`structured`/`withTools` all funnel through
 * here, so provider resolution and usage logging only ever happen in one place.
 */
async function request(
  workspaceId: number,
  ask: Ask,
  timeoutMs: number,
  model: string | null | undefined,
  about: Spend,
): Promise<(Reply & { by: string }) | null> {
  // An answer to a customer waits on this for up to a minute. The connection goes back first
  // (what was filed so far is committed, which is the point), or ten such waits use them all up.
  if (about.conversationId) await outside(async () => {})
  const to = await resolve(workspaceId, model)
  if (!to) return null
  // A server of your own is often a laptop with no graphics card, where a good answer takes
  // minutes. Nobody is billed for the wait, and giving up sends the customer to a person.
  const ms = to.p.id === 'other' ? timeoutMs * 4 : timeoutMs
  const reply = await send(to, ask, ms).catch((e) => {
    if (!['TimeoutError', 'AbortError'].includes((e as Error)?.name)) throw e
    throw new Error(`${to.p.name} took longer than ${ms / 1000} seconds to answer. Try again, or pick a faster model.`)
  })
  // Resolved, not requested: a bot that names nothing runs on the default, and the usage
  // tables should say which model actually answered rather than which one was asked for.
  await recordUsage(workspaceId, to.p.id, reply.usage, about, to.id)
  return { ...reply, by: to.id }
}

/** Free-text completion. Null when no model is configured for this workspace. */
export const chat = async (
  workspaceId: number,
  messages: Message[],
  { maxTokens = 1024, timeoutMs = 60_000, model = null as string | null, purpose = 'chat', conversationId = null as number | null } = {},
) => (await request(workspaceId, { messages, maxTokens }, timeoutMs, model, { purpose, conversationId }))?.content ?? null

/**
 * One turn that may ask for tools.
 *
 * Returns either the calls the model wants made, or the text it produced instead, and `raw`,
 * which goes on the assistant turn that is pushed back. Kept as
 * a single turn rather than a loop with the running inside it: what a tool does, and how
 * many times it may be asked for, is the caller's decision, not this file's.
 */
export async function withTools(
  workspaceId: number,
  messages: Message[],
  tools: NonNullable<Ask['tools']>,
  { maxTokens = 1024, timeoutMs = 60_000, model = null as string | null, purpose = 'tool_round', conversationId = null as number | null } = {},
): Promise<{ calls: ToolCall[]; content: string | null; raw: Message['raw'] } | null> {
  const r = await request(workspaceId, { messages, tools, maxTokens }, timeoutMs, model, { purpose, conversationId })
  return r && { calls: r.calls, content: r.content, raw: { by: r.by, turn: r.turn } }
}

/**
 * A completion the model is required to shape like `schema`.
 *
 * The schema is enforced twice on purpose: where a provider can be held to one, it generates
 * conforming JSON, and parsing it back through Zod is what makes that a *guarantee* here
 * rather than a promise made in another company's service. A provider that ignores the
 * schema, or a model that returns prose, fails at the parse and returns null rather than
 * handing a half-shaped object to a caller that will index into it.
 */
export async function structured<T>(
  workspaceId: number,
  schema: ZodType<T>,
  messages: Message[],
  {
    name = 'result',
    maxTokens = 2048,
    timeoutMs = 90_000,
    model = null as string | null,
    purpose = '',
    conversationId = null as number | null,
    /*
     * Only where a caller wants one. Left out, the provider's own default applies, which is
     * what every caller before this one was measured against. A yes/no check wants 0: it is a
     * judgement that should come out the same way twice, not a sentence that should vary.
     */
    temperature = undefined as number | undefined,
  } = {},
): Promise<T | null> {
  const json = z.toJSONSchema(schema, { io: 'output' }) as Record<string, unknown>
  delete json.$schema

  const reply = await request(
    workspaceId,
    { messages, maxTokens, temperature, schema: { name, schema: strictify(json) as Record<string, unknown> } },
    timeoutMs,
    model,
    { purpose: purpose || name, conversationId },
  )
  const content = reply?.content
  if (!content) return null

  /*
   * Null for prose or a truncated body, like any other bad response, rather than an exception.
   * In the agent path the caller is a webhook handler, where a throw is a retry storm rather
   * than an error message.
   */
  const body = inJson(content)
  if (body === undefined) {
    console.error('[llm] response was not JSON:', content.trim().slice(0, 200))
    return null
  }

  let parsed = schema.safeParse(body)
  // Most providers are only told how long a list may be, not held to it. One item too many is
  // no reason to throw the rest away, so a long list is cut to length and read again.
  const long = (parsed.error?.issues ?? []).filter((i) => i.code === 'too_big' && i.origin === 'array')
  for (const i of long) {
    const list = i.path.reduce<unknown>((at, k) => (at as Record<PropertyKey, unknown>)?.[k], body)
    if (Array.isArray(list)) list.length = Number((i as { maximum: number | bigint }).maximum)
  }
  if (long.length) parsed = schema.safeParse(body)
  if (!parsed.success) {
    console.error('[llm] response did not match the schema:', parsed.error.message.slice(0, 300))
    return null
  }
  return parsed.data
}

/**
 * The two money columns every report below carries.
 *
 * Null when no row in the group had a figure recorded -- `sum()` over nothing is null -- which
 * the page shows as not recorded rather than as a zero.
 *
 * Cast so they arrive as numbers. `pg` returns unconstrained `numeric` as a *string*, to keep
 * a precision JavaScript cannot hold, and a string that looks like a number is the kind of
 * thing that quietly adds up as concatenation. The precision matters in the column, not in a
 * total being rounded to cents for display.
 */
type Money = { cost_usd: number | null; credits: number | null }

/** Total tokens spent so far, per provider, and when each was last used. The whole report. */
export const usage = (workspaceId: number) =>
  // `prompt` is the input share of `tokens`, which is most of it: this app reads far more
  // than it writes.
  all<{ provider: string; tokens: number; prompt: number; last_at: string } & Money>(
    `SELECT provider, sum(total_tokens)::int AS tokens, sum(prompt_tokens)::int AS prompt,
            sum(cost_usd)::float8 AS cost_usd, sum(credits)::int AS credits,
            max(created_at) AS last_at
       FROM llm_usage WHERE workspace_id = ? GROUP BY provider ORDER BY last_at DESC`,
    workspaceId,
  )

/**
 * Where the tokens went, which the per-provider total cannot say.
 *
 * A provider total answers "how much" and nothing else — the question it always prompts is
 * "why so much?", and the only honest answer used to be a guess from timestamps. So: what
 * each kind of call cost, how many there were, and what one costs on average.
 *
 * `calls` beside `tokens` is the point. Nine calls at four thousand each and one runaway
 * call at thirty-six thousand are the same total and completely different problems, and the
 * average is what tells them apart at a glance.
 *
 * Rows written before this column existed group under 'unrecorded' rather than being hidden:
 * a total that silently omits them is worse than one that admits what it cannot attribute.
 */
/**
 * Which models ran, and what each was doing.
 *
 * `purposes` is the part worth having beside the total: the same model is cheap answering a
 * question and expensive reading a hundred conversations for training, and a bare list of
 * models cannot tell those apart. Aggregated in SQL rather than fetched per model — one
 * query, however many models a workspace has tried.
 */
export const byModel = (workspaceId: number, sinceDays = 30) =>
  all<{ model: string; calls: number; tokens: number; prompt: number; purposes: string } & Money>(
    `SELECT COALESCE(model, 'unrecorded')        AS model,
            count(*)::int                        AS calls,
            sum(total_tokens)::int               AS tokens,
            sum(prompt_tokens)::int              AS prompt,
            sum(cost_usd)::float8                AS cost_usd,
            sum(credits)::int                    AS credits,
            string_agg(DISTINCT COALESCE(purpose, 'other'), ', ' ORDER BY COALESCE(purpose, 'other')) AS purposes
       FROM llm_usage
      WHERE workspace_id = ? AND created_at > now() - make_interval(days => ?)
      GROUP BY 1 ORDER BY tokens DESC`,
    workspaceId,
    sinceDays,
  )

/**
 * What each chatbot spent.
 *
 * Attributed through the conversation rather than stored on the row: `llm_usage` already
 * carries `conversation_id`, and `conversations.bot_id` already says whose thread it is, so
 * a column here would be a third copy of a fact the database can join for.
 *
 * The trade, stated because it is real: reassigning a connection to another bot moves that
 * thread's past spend with it. `agent.ts` deliberately records the bot that *answered* on
 * the conversation for exactly this reason, so the attribution follows that decision rather
 * than contradicting it — but a workspace that reshuffles its bots will see history move.
 *
 * Calls with no conversation — working out what the company does, reading a knowledge base —
 * belong to no bot and are left out rather than spread across them. The page says so, so a
 * share that does not total the workspace's bill is explained rather than puzzling.
 */
export const byBot = (workspaceId: number, sinceDays = 30) =>
  all<{ bot_id: number | null; name: string | null; calls: number; tokens: number; prompt: number } & Money>(
    `SELECT c.bot_id, b.name, count(*)::int AS calls,
            sum(u.total_tokens)::int  AS tokens,
            sum(u.prompt_tokens)::int AS prompt,
            sum(u.cost_usd)::float8   AS cost_usd,
            sum(u.credits)::int       AS credits
       FROM llm_usage u
       JOIN conversations c ON c.id = u.conversation_id
       LEFT JOIN bots b     ON b.id = c.bot_id
      WHERE u.workspace_id = ? AND u.created_at > now() - make_interval(days => ?)
      GROUP BY c.bot_id, b.name ORDER BY tokens DESC`,
    workspaceId,
    sinceDays,
  )

export const spend = (workspaceId: number, sinceDays = 30) =>
  all<{ purpose: string; calls: number; tokens: number; prompt: number; per_call: number } & Money>(
    `SELECT COALESCE(purpose, 'unrecorded') AS purpose,
            count(*)::int                   AS calls,
            sum(total_tokens)::int          AS tokens,
            sum(prompt_tokens)::int         AS prompt,
            sum(cost_usd)::float8           AS cost_usd,
            sum(credits)::int               AS credits,
            round(avg(total_tokens))::int   AS per_call
       FROM llm_usage
      WHERE workspace_id = ? AND created_at > now() - make_interval(days => ?)
      GROUP BY 1 ORDER BY tokens DESC`,
    workspaceId,
    sinceDays,
  )
