/**
 * Whose models answer, and which of them this workspace has linked.
 *
 * Autobricks is the default. The rest are here so somebody who already pays for another
 * company's models can paste that key and use it, for every chatbot or for one.
 *
 * Adding a provider is adding an entry to PROVIDERS. Nearly all of them speak one of three
 * dialects (dialects.ts), so what differs between two companies is an address and a few
 * facts about it.
 *
 * ---------------------------------------------------------------- what is saved, and where
 *
 *   the key      sealed, in `workspaces`. Autobricks's is also written to `.env`, so it
 *                outlives the database volume. The others are in the database only: a stray
 *                OPENAI_API_KEY in somebody's shell should not start spending.
 *   on or off    off keeps the key and stops using it, which is what a switch should mean.
 *   its model    what this provider runs when it is the default.
 *
 * A model is written `provider:model` everywhere outside these two files, except that
 * Autobricks's have no prefix, because every chatbot saved before there was a choice has one
 * of those.
 */
import { asSystem, one, run } from './db.ts'
import { auth, read, wrong } from './dialects.ts'
import type { Api, Target } from './dialects.ts'
import { writeEnv } from './envfile.ts'
import { openOrNull, seal } from './secrets.ts'

export type Provider = {
  id: string
  name: string
  blurb: string
  /** Where somebody gets a key. Null for the one that is an address instead. */
  keys: string | null
  api: Api
  /** Asked with the key to see if it is good, where the model list answers anybody. */
  check?: string
  /** What to start on, best first. The newest model matching the first pattern that hits. */
  prefer: RegExp[]
  /** Sent on every call. */
  always?: Record<string, unknown>
  /** Ask for little thinking. A customer is waiting, and the answer is in the passages. */
  effort?: true
  /**
   * Added to every length limit. Most of these think before they answer and count that
   * against the limit, so a limit sized for the answer alone is spent before it starts.
   */
  room: number
}

const PROVIDERS: Provider[] = [
  {
    id: 'autobricks',
    name: 'Autobricks',
    blurb: 'Models from several makers on one key. A new account can answer on the budget models.',
    keys: 'https://autobricks.ai',
    api: { speaks: 'openai', base: 'https://api.autobricksai.com/v1' },
    prefer: [],
    room: 0,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    blurb: 'GPT models, from the company that makes ChatGPT.',
    keys: 'https://platform.openai.com/api-keys',
    api: { speaks: 'responses', base: 'https://api.openai.com/v1' },
    prefer: [/^gpt-[\d.]+-luna$/, /^gpt-[\d.]+-mini$/, /^gpt-[\d.]+$/],
    effort: true,
    room: 8000,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    blurb: 'Claude models, direct from the maker.',
    keys: 'https://platform.claude.com/settings/keys',
    api: { speaks: 'anthropic', base: 'https://api.anthropic.com/v1' },
    prefer: [/^claude-opus-5-5$/, /^claude-opus/],
    effort: true,
    room: 8000,
  },
  {
    id: 'google',
    name: 'Google Gemini',
    blurb: 'Gemini models, with a key from Google AI Studio.',
    keys: 'https://aistudio.google.com/apikey',
    api: { speaks: 'openai', base: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    prefer: [/^gemini-[\d.]+-hydrogen$/, /^gemini-[\d.]+-flash$/, /^gemini/],
    effort: true,
    room: 8000,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    blurb: 'Hundreds of models from most makers on one key.',
    keys: 'https://openrouter.ai/settings/keys',
    api: { speaks: 'openai', base: 'https://openrouter.ai/api/v1' },
    check: 'https://openrouter.ai/api/v1/key',
    prefer: [/^openai\/gpt-[\d.]+-luna$/, /^openai\/gpt-[\d.]+-mini$/],
    // Without this a request can land on a host that ignores the schema, or the tools.
    always: { provider: { require_parameters: true } },
    room: 4000,
  },
  {
    id: 'groq',
    name: 'Groq',
    blurb: 'Open models, answered very fast.',
    keys: 'https://console.groq.com/keys',
    api: { speaks: 'openai', base: 'https://api.groq.com/openai/v1' },
    prefer: [/^openai\/gpt-oss-120b$/, /^openai\/gpt-oss/],
    effort: true,
    // Small, because here the limit itself counts against the tokens-per-minute allowance.
    room: 2000,
  },
  {
    id: 'mistral',
    name: 'Mistral',
    blurb: 'Mistral models, made and hosted in Europe.',
    keys: 'https://console.mistral.ai/api-keys',
    api: { speaks: 'openai', base: 'https://api.mistral.ai/v1' },
    prefer: [/^mistral-small-latest$/, /^mistral-medium-latest$/, /latest$/],
    room: 4000,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    blurb: 'DeepSeek models, direct from the maker.',
    keys: 'https://platform.deepseek.com/api_keys',
    api: { speaks: 'openai', base: 'https://api.deepseek.com/v1', shape: 'object' },
    prefer: [/flash$/],
    always: { thinking: { type: 'disabled' } },
    room: 0,
  },
  {
    id: 'xai',
    name: 'xAI',
    blurb: 'Grok models, direct from the maker.',
    keys: 'https://console.x.ai',
    api: { speaks: 'openai', base: 'https://api.x.ai/v1' },
    prefer: [/^grok-[\d.]+$/],
    effort: true,
    room: 8000,
  },
  {
    id: 'other',
    name: 'Other',
    blurb: 'Anything that copies OpenAI’s API, such as Ollama or LM Studio on your own computer.',
    keys: null,
    // The address is the person's own. `at` fills it in.
    api: { speaks: 'openai', base: '', shape: 'both' },
    prefer: [],
    room: 2000,
  },
]

/** The ones an agent may be handed a key for. Not `other`: see `set_model_key` in mcp.ts. */
export const KEYED = PROVIDERS.filter((p) => p.keys).map((p) => p.id)

const find = (id: string) => {
  const p = PROVIDERS.find((x) => x.id === id)
  if (!p) throw new Error('No provider called ' + id)
  return p
}

/** `provider:model`, the way a chatbot stores it. */
const idOf = (provider: string, model: string) => (provider === 'autobricks' ? model : `${provider}:${model}`)

/** Back again. Split only on a name we know, since a model's own name may have a colon. */
function parse(id: string): [provider: string, model: string] {
  const colon = id.indexOf(':')
  const known = colon > 0 && PROVIDERS.some((p) => p.id === id.slice(0, colon))
  return known ? [id.slice(0, colon), id.slice(colon + 1)] : ['autobricks', id]
}

// ---------------------------------------------------------------- what this workspace has

type Saved = { key?: string; on?: boolean; model?: string; url?: string }

type Linked = {
  p: Provider
  key: string
  model: string
  on: boolean
  /** Only `other` has one. */
  url: string
  /** The key is AUTOBRICKS_API_KEY from the settings file rather than one saved here. */
  fromEnv: boolean
}

/** Budget tier, so a new Autobricks account that has bought no credit still answers. */
const standard = () => process.env.AUTOBRICKS_MODEL || 'autobricksai/gpt-4.1-mini'

/**
 * Every provider with a key, and which of them answers when a chatbot names no model.
 *
 * Read per call rather than held, because Settings can change it while the process is
 * running and a cached key would keep spending on an account somebody has just moved off.
 *
 * `asSystem` because a model call can happen with no workspace scope open at all.
 */
async function linked(ws: number): Promise<{ all: Linked[]; chosen: Linked | null }> {
  const row = await asSystem(() =>
    one<{ llm_provider: string; llm_providers: Record<string, Saved>; autobricks_key_enc: string | null }>(
      `SELECT llm_provider, llm_providers, autobricks_key_enc FROM workspaces WHERE id = ?`,
      ws,
    ),
  )
  const all = PROVIDERS.flatMap((p): Linked[] => {
    const own = p.id === 'autobricks'
    const s = row?.llm_providers?.[p.id] ?? {}
    const stored = openOrNull(own ? row?.autobricks_key_enc : s.key)
    const key = stored || (own && process.env.AUTOBRICKS_API_KEY) || ''
    if (!key && !s.url) return []
    return [{ p, key, model: s.model || (own ? standard() : ''), on: s.on !== false, url: s.url ?? '', fromEnv: own && !stored }]
  })
  const on = all.filter((l) => l.on)
  // Autobricks is first in PROVIDERS, so it is what a workspace that never chose runs on.
  return { all, chosen: on.find((l) => l.p.id === row?.llm_provider) ?? on[0] ?? null }
}

const at = (api: Api, url: string): Api => (api.base ? api : { ...api, base: url })

/**
 * Who answers, on what. Null when nothing is linked, which is a supported state.
 *
 * A model whose provider has since been switched off runs on the default instead: a chatbot
 * answering on a model nobody picked for it beats one that has stopped answering.
 */
export async function resolve(ws: number, wanted?: string | null): Promise<Target | null> {
  const { all, chosen } = await linked(ws)
  const [id, model] = parse(wanted?.trim() ?? '')
  const named = model ? all.find((l) => l.on && l.p.id === id) : undefined
  const l = named ? { ...named, model } : chosen
  if (!l) return null
  return { p: l.p, key: l.key, model: l.model, id: idOf(l.p.id, l.model), api: at(l.p.api, l.url) }
}

export type Card = {
  id: string
  name: string
  blurb: string
  keys: string | null
  connected: boolean
  on: boolean
  isDefault: boolean
  fromEnv: boolean
  model: string
  url: string
}

/** Every provider there is, for Settings. Never a key. */
export async function cards(ws: number): Promise<Card[]> {
  const { all, chosen } = await linked(ws)
  return PROVIDERS.map((p) => {
    const l = all.find((x) => x.p.id === p.id)
    return {
      id: p.id,
      name: p.name,
      blurb: p.blurb,
      keys: p.keys,
      connected: !!l,
      on: !!l?.on,
      isDefault: !!l && l === chosen,
      fromEnv: !!l?.fromEnv,
      model: l ? idOf(p.id, l.model) : '',
      url: l?.url ?? '',
    }
  })
}

// ---------------------------------------------------------------- changing it

/** Merged in one statement, so two switches pressed together cannot undo each other. */
const keep = (ws: number, id: string, change: Saved) =>
  run(
    `UPDATE workspaces
        SET llm_providers = llm_providers ||
            jsonb_build_object(?::text, coalesce(llm_providers -> ?::text, '{}'::jsonb) || ?::jsonb)
      WHERE id = ?`,
    id,
    id,
    JSON.stringify(change),
    ws,
  )

/**
 * Link a provider: a key, and nothing else to fill in.
 *
 * The key is tried before it is saved. A wrong one saved quietly looks connected, and the
 * first to find out is a customer whose question went unanswered.
 *
 * The first provider linked becomes the default and stays it. Linking a second must not move
 * every chatbot onto it, and that includes Autobricks being the second.
 */
export async function connect(ws: number, id: string, given: { key?: string; url?: string }) {
  const p = find(id)
  const { all, chosen } = await linked(ws)
  const before = all.find((l) => l.p.id === id)
  let key = given.key?.trim() ?? ''
  if (/\s/.test(key)) throw new Error('That key has a space or a line break in it. Copy it again.')

  let url = ''
  let models: Listed[]
  if (p.keys) {
    if (!key) throw new Error('Paste a key')
    models = await list(p, key, url)
  } else {
    url = address(given.url ?? '')
    // Kept for the same address only: a key is never sent somewhere it was not given for.
    if (!key && before && [url, url + '/v1'].includes(before.url)) key = before.key
    // People copy the address off the app's own screen, which often stops short of /v1.
    models = await list(p, key, url).catch(async (e) => {
      const found = url.endsWith('/v1') ? null : await list(p, key, url + '/v1').catch(() => null)
      if (!found) throw e
      url += '/v1'
      return found
    })
  }

  if (id === 'autobricks') {
    await run(`UPDATE workspaces SET autobricks_key_enc = ? WHERE id = ?`, seal(key), ws)
    /*
     * The second copy, deliberately. A key that existed only inside the database volume would
     * vanish with it and take every chatbot along. The cost, said plainly: it is in plain text
     * on disk, in the file already holding the database passwords.
     */
    await writeEnv('AUTOBRICKS_API_KEY', key)
    // No model: until somebody picks one, AUTOBRICKS_MODEL decides, and editing it works.
    await keep(ws, id, { on: true })
  } else {
    const model = models.some((m) => m.id === before?.model) ? before!.model : preferred(p, models)
    await keep(ws, id, { on: true, model, url, key: key && seal(key) })
  }
  if (!chosen) await run(`UPDATE workspaces SET llm_provider = ? WHERE id = ?`, id, ws)
}

export const toggle = (ws: number, id: string, on: boolean) => keep(ws, find(id).id, { on })

/** Forget a key. Not Autobricks's, which has a second copy in the settings file. */
export async function forget(ws: number, id: string) {
  if (id === 'autobricks') throw new Error('Switch Autobricks off instead. Its key is also in your settings file.')
  await run(`UPDATE workspaces SET llm_providers = llm_providers - ?::text WHERE id = ?`, find(id).id, ws)
}

/** What runs when a chatbot names no model. Takes `provider:model`, as a chatbot stores it. */
export async function setDefault(ws: number, wanted: string) {
  const [id, model] = parse(wanted.trim())
  if (!model) throw new Error('Choose a model')
  if (!(await linked(ws)).all.some((l) => l.on && l.p.id === id))
    throw new Error(`Connect ${find(id).name} and switch it on first`)
  await keep(ws, id, { model })
  await run(`UPDATE workspaces SET llm_provider = ? WHERE id = ?`, id, ws)
}

function address(typed: string) {
  let u: URL
  try {
    u = new URL(typed.trim())
  } catch {
    throw new Error('Type the full address, for example http://localhost:11434/v1')
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('The address has to start with http:// or https://')
  return (u.origin + u.pathname).replace(/(\/chat\/completions|\/models)?\/*$/, '')
}

// ---------------------------------------------------------------- what they offer

type Listed = { id: string; label: string; tier: string | null }
type Entry = {
  id?: string
  name?: string
  display_name?: string
  tier?: string
  capabilities?: { completion_chat?: boolean }
  supported_parameters?: string[]
}

/** In these lists beside the chat models, and no use in a conversation. */
const NOT_CHAT =
  /embed|whisper|tts|audio|realtime|image|dall-e|moderation|transcri|guard|video|voice|sora|veo|lyria|-live|ocr|orpheus|robotics|computer-use|research|-search|aqa|davinci|babbage|turbo-instruct|:batch$/i

/** The models a key can reach, or an error saying why it cannot. Also how a key is checked. */
async function list(p: Provider, key: string, url: string): Promise<Listed[]> {
  const ask = async (api: Api, where: string) => {
    let res: Response
    try {
      res = await fetch(where, { headers: auth(api, key), signal: AbortSignal.timeout(10_000) })
    } catch {
      throw new Error(`Could not reach ${p.keys ? p.name : where}. Check it is running and try again.`)
    }
    const json = await read(res)
    const why = wrong(res, json)
    if (why) throw new Error(`${p.keys ? p.name : where} answered: ${why}`)
    return (json as { data?: Entry[] | null }).data ?? []
  }
  if (p.check) await ask(p.api, p.check)
  const api = at(p.api, url)
  const found = await ask(api, api.base + '/models' + (api.speaks === 'anthropic' ? '?limit=1000' : ''))
  const own = p.id === 'autobricks'
  const seen = new Map<string, Listed>()
  for (const m of found) {
    // Gemini's say models/gemini-…, and take it either way.
    const id = m.id?.replace(/^models\//, '')
    if (!id || (!own && (NOT_CHAT.test(id) || m.capabilities?.completion_chat === false))) continue
    const can = m.supported_parameters
    if (can && !(can.includes('tools') && can.includes('structured_outputs'))) continue
    if (!seen.has(id)) seen.set(id, { id, label: m.display_name || m.name || id, tier: m.tier ?? null })
  }
  // An empty list is a broken answer, not an account with no models.
  if (!seen.size) throw new Error(`${p.name} answered, but offered no models to use`)
  const models = [...seen.values()]
  // These two list theirs in an order that means something. For the rest, newest first.
  return own || p.id === 'openrouter'
    ? models
    : models.sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))
}

const preferred = (p: Provider, models: Listed[]) =>
  (p.prefer.map((want) => models.find((m) => want.test(m.id))).find(Boolean) ?? models[0]).id

export type ModelChoice = { id: string; label: string; tier: string | null; provider: string; group: string }
export type Catalogue = {
  /** The default provider's id, or 'none' when nothing is linked. */
  provider: string
  /** What a chatbot that chooses nothing actually runs on. */
  fallback: string
  models: ModelChoice[]
  /** True when every list came from its provider, false when one is a guess made offline. */
  live: boolean
}

/**
 * What to offer before Autobricks's own list has been read, so the chatbot page still offers
 * something when the API is unreachable.
 */
const SHORTLIST = ['autobricksai/gpt-4.1-mini', 'autobricksai/gpt-4.1', 'autobricksai/gpt-4o-mini']

/*
 * Read once every few minutes, not once per form render: the chatbot page rebuilds its
 * options on every save and every tab, and none of them are worth a round trip.
 *
 * Keyed by the credential. Pasting a new key is the one moment somebody is certainly looking
 * at this list, and a cache that ignored it would show them the old account's models.
 */
const CACHE = new Map<string, { at: number; v: Listed[] }>()
const CACHE_MS = 5 * 60_000

async function cached(l: Linked): Promise<Listed[]> {
  const stamp = [l.p.id, l.url, l.key].join(' ')
  const hit = CACHE.get(stamp)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v
  const v = await list(l.p, l.key, l.url)
  CACHE.set(stamp, { at: Date.now(), v })
  return v
}

/**
 * Every model this workspace can pick, from every provider that is switched on.
 *
 * Read from the accounts rather than hard-coded: a list naming a model the key cannot use is
 * not merely cosmetic, it is a chatbot that fails on every call.
 */
export async function catalogue(ws: number): Promise<Catalogue> {
  const { all, chosen } = await linked(ws)
  let live = !!chosen
  const lists = await Promise.all(
    all
      .filter((l) => l.on)
      .map(async (l) => {
        const models = await cached(l).catch((e): Listed[] => {
          // Their API being down must not make the chatbot page unopenable.
          console.error('[llm] could not read the model list:', e instanceof Error ? e.message : e)
          live = false
          return (l.p.id === 'autobricks' ? SHORTLIST : [l.model]).map((id) => ({ id, label: id, tier: null }))
        })
        return models.map((m) => ({ ...m, id: idOf(l.p.id, m.id), provider: l.p.id, group: l.p.name }))
      }),
  )
  return {
    provider: chosen?.p.id ?? 'none',
    fallback: chosen ? idOf(chosen.p.id, chosen.model) : standard(),
    models: lists.flat(),
    live,
  }
}
