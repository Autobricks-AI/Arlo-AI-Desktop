import { useEffect, useState } from 'react'
import { CopyButton } from '../components/CopyButton'
import { Pager } from '../components/Pager'
import { createFileRoute, useRouter } from '@tanstack/react-router'
import { createServerFn, useServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { chosenBase, localBase, readAddress } from '../server/address'
import { changeCredentials, currentToken, requireSession, usingDefaultPassword } from '../server/auth'
import { byBot as llmByBot, byModel as llmByModel, spend as llmSpend, usage as llmUsage } from '../server/llm'
import { changeAddress, checkAddress, howItRuns } from '../server/hosting'
import type { Runs } from '../server/hosting'
import { agents, disconnectAgent, resourceOf } from '../server/mcpauth'
import { cards, catalogue, connect, forget, setDefault, toggle } from '../server/providers'
import type { Card as ProviderCard, Catalogue } from '../server/providers'
import { pageOf } from '../types'

const load = createServerFn({ method: 'GET' })
  .validator((tab?: string) => tab)
  .handler(async ({ data: tab }) => {
    const s = await requireSession()
    return {
      username: s.email,
      isDefault: await usingDefaultPassword(),
      providers: await cards(s.workspaceId),
      // Asks every linked provider for its list, so only where the list is shown.
      offered: tab === 'provider' ? await catalogue(s.workspaceId) : null,
      usage: await llmUsage(s.workspaceId),
      spend: await llmSpend(s.workspaceId),
      models: await llmByModel(s.workspaceId),
      bots: await llmByBot(s.workspaceId),
      agents: await agents(s.userId),
      mcpUrl: resourceOf(getRequest()),
      // Read again, because the process that saved it may not be this one.
      address: { saved: await readAddress(), base: chosenBase(), local: localBase() },
      // Not being able to ask is no reason for the whole page to fail.
      runs: await howItRuns().catch(() => null),
    }
  })

/**
 * Change the username, the password, or both.
 *
 * The account comes from the session and the current password is checked in `auth.ts`,
 * never here — a server function is reachable by POST without this page's loader ever
 * having run, so "they had a session" is not the same as "they know the password".
 */
const saveCredentials = createServerFn({ method: 'POST' })
  .validator((d: { current: string; username?: string; password?: string }) => d)
  .handler(async ({ data }) => {
    const s = await requireSession()
    await changeCredentials(s.userId, data.current, { username: data.username, password: data.password }, currentToken())
  })

const connectProvider = createServerFn({ method: 'POST' })
  .validator((d: { id: string; key: string; url: string }) => d)
  .handler(async ({ data }) => connect((await requireSession()).workspaceId, data.id, data))

const toggleProvider = createServerFn({ method: 'POST' })
  .validator((d: { id: string; on: boolean }) => d)
  .handler(async ({ data }) => {
    await toggle((await requireSession()).workspaceId, data.id, data.on)
  })

const forgetProvider = createServerFn({ method: 'POST' })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }) => forget((await requireSession()).workspaceId, data.id))

const chooseDefault = createServerFn({ method: 'POST' })
  .validator((d: { model: string }) => d)
  .handler(async ({ data }) => setDefault((await requireSession()).workspaceId, data.model))

const saveAddress = createServerFn({ method: 'POST' })
  .validator((url: string) => url)
  .handler(async ({ data }) => changeAddress((await requireSession()).workspaceId, data))

const testAddress = createServerFn({ method: 'POST' }).handler(async () => {
  await requireSession()
  return checkAddress()
})

const changeRuns = createServerFn({ method: 'POST' })
  .validator((d: { login?: boolean; background?: boolean }) => d)
  .handler(async ({ data }) => {
    await requireSession()
    return howItRuns(data)
  })

const disconnect = createServerFn({ method: 'POST' })
  .validator((id: string) => id)
  .handler(async ({ data }) => {
    const s = await requireSession()
    await disconnectAgent(s.userId, data)
  })

const TABS = [
  ['general', 'General'],
  ['provider', 'Model providers'],
  ['agents', 'Coding agents'],
] as const

export const Route = createFileRoute('/settings')({
  // Optional, so the default tab is the absent param — a bare /settings, not /settings?tab=general.
  validateSearch: (s: Record<string, unknown>): { tab?: string } =>
    TABS.some(([id]) => id === s.tab) ? { tab: s.tab as string } : {},
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  loader: ({ deps }) => load({ data: deps.tab }),
  component: Settings,
})

function Settings() {
  const { username, isDefault, providers, offered, usage, spend, models, bots, agents, mcpUrl, address, runs } = Route.useLoaderData()
  const { tab = 'general' } = Route.useSearch()
  const router = useRouter()

  /*
   * All four, unconditionally — hooks cannot live inside the `tab === 'provider'` branch the
   * tables render in. Cheap: each is a slice and a number.
   */
  const pProvider = usePage(usage)
  const pSpend = usePage(spend)
  const pModels = usePage(models)
  const pBots = usePage(bots)

  return (
    <>
      <h1>Settings</h1>
      <p className="lede">What this workspace is called, what can write into it, and what answers for it.</p>

      <div className="tabs" role="tablist">
        {TABS.map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? 'tab on' : 'tab'}
            // General is the default, so it is the absent one — a bare /settings is it.
            onClick={() => router.navigate({ to: '/settings', search: id === 'general' ? {} : { tab: id } })}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'general' && (
        <>
          <Credentials username={username} isDefault={isDefault} />
          {/* Started again whenever what is saved changes, so the box never shows the old one. */}
          <Address key={address.saved} {...address} />
          {runs && <KeepRunning runs={runs} />}
        </>
      )}

      {tab === 'agents' && <Agents agents={agents} url={mcpUrl} />}

      {tab === 'provider' && (
        <>
          <p className="note" style={{ maxWidth: '62ch', marginTop: 20 }}>
            Whose models write the answers. Switch on as many as you like and paste a key for each. Every answer,
            lookup and extraction goes to the provider it runs on and bills to your account there.
          </p>
          {offered && <Providers cards={providers} offered={offered} />}

          {/*
            Four questions, side by side rather than a single column down the left.

            They are read against each other — "answering cost the most" only means something
            beside "and it ran on the expensive model" — so stacking them put the comparison a
            scroll apart on a screen with room for both. `grid two` is auto-fit at 360px, so
            this is two columns on a laptop and one on a phone without a second layout.
          */}
          <h2 style={{ marginTop: 28 }}>Usage</h2>
          {usage.length ? (
            <div className="grid two">
              <section>
                <h3 style={{ marginTop: 0 }}>By provider</h3>
                <p className="note" style={{ marginTop: 0 }}>Everything, since the beginning.</p>
                <table className="card">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Tokens</th>
                      <th>Credits</th>
                      <th>Last used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pProvider.shown.map((u) => (
                      <tr key={u.provider}>
                        <td>{providers.find((p) => p.id === u.provider)?.name ?? u.provider}</td>
                        <td>{u.tokens.toLocaleString()}</td>
                        <td><Credits r={u} /></td>
                        <td className="note">{new Date(u.last_at).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <Pager {...pProvider} />
              </section>

              {/*
                What the provider total cannot say. A total answers "how much" and immediately
                raises "why so much?", and until this existed the only way to answer that was
                to read timestamps beside prompt sizes and guess. `calls` beside the total is
                the part that matters: nine ordinary calls and one runaway call look identical
                as a sum and are entirely different problems.
              */}
              {spend.length > 0 && (
                <section>
                  <h3 style={{ marginTop: 0 }}>Where it went</h3>
                  <p className="note" style={{ marginTop: 0 }}>Answering one message is several calls.</p>
                  <table className="card">
                    <thead>
                      <tr>
                        <th>What for</th>
                        <th>Calls</th>
                        <th>Tokens</th>
                        <th>Credits</th>
                        <th>Each</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pSpend.shown.map((s) => (
                        <tr key={s.purpose}>
                          <td>{PURPOSES[s.purpose] ?? s.purpose}</td>
                          <td>{s.calls.toLocaleString()}</td>
                          <td>{s.tokens.toLocaleString()}</td>
                          <td><Credits r={s} /></td>
                          {/* Per call, divided out of the figure beside it rather than summed
                              separately, so the two cells cannot disagree. Where the charge is
                              a per-request minimum this average is what reveals it: a row of
                              short calls averages almost exactly one credit each. */}
                          <td className="note">
                            {s.per_call.toLocaleString()}
                            {s.credits != null &&
                              ` · ${Math.round((s.credits / Math.max(1, s.calls)) * 100) / 100} cr`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Pager {...pSpend} />
                </section>
              )}

              {/*
                Which model, and what it was doing. The two belong together: the same model is
                cheap answering a question and expensive reading a hundred threads for
                training, so a list of models with no purposes against them invites the wrong
                conclusion about which one to change.
              */}
              {models.length > 0 && (
                <section>
                  <h3 style={{ marginTop: 0 }}>Models</h3>
                  <p className="note" style={{ marginTop: 0 }}>What ran, and what it was doing.</p>
                  <table className="card">
                    <thead>
                      <tr>
                        <th>Model</th>
                        <th>Calls</th>
                        <th>Tokens</th>
                        <th>Credits</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pModels.shown.map((m) => (
                        <tr key={m.model}>
                          <td>
                            {/* Autobricks's prefix is on every one of its rows and the part
                                nobody is reading. The others say whose they are. */}
                            {m.model.replace(/^autobricksai\//, '')}
                            <br />
                            <span className="note">
                              {m.purposes
                                .split(', ')
                                .map((p) => PURPOSES[p] ?? p)
                                .join(' · ')}
                            </span>
                          </td>
                          <td>{m.calls.toLocaleString()}</td>
                          <td>{m.tokens.toLocaleString()}</td>
                          <td><Credits r={m} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <Pager {...pModels} />
                </section>
              )}

              {/*
                Per chatbot, as a share as well as a total.

                The share is the useful half: "forty thousand tokens" means nothing without
                knowing whether that is most of the bill or a rounding error beside another
                bot. Worked out against the sum of the bots rather than the workspace total,
                because the rows that belong to no bot are not shown — a percentage that did
                not add to a hundred would read as a bug.
              */}
              {bots.length > 0 && (
                <section>
                  <h3 style={{ marginTop: 0 }}>By chatbot</h3>
                  <p className="note" style={{ marginTop: 0 }}>
                    Answering and training. Work with no conversation behind it — reading a knowledge base,
                    working out what the company does — belongs to no bot and is left out.
                  </p>
                  <table className="card">
                    <thead>
                      <tr>
                        <th>Chatbot</th>
                        <th>Share</th>
                        <th>Tokens</th>
                        <th>Credits</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pBots.shown.map((b) => {
                        const total = bots.reduce((n, x) => n + x.tokens, 0)
                        const share = total ? Math.round((b.tokens / total) * 100) : 0
                        return (
                          <tr key={b.bot_id ?? 'none'}>
                            <td>{b.name ?? 'No chatbot assigned'}</td>
                            <td>
                              {/* The bar is the comparison; the number is for the one row
                                  somebody actually wants to read out. */}
                              <span className="sharebar" aria-hidden="true">
                                <span style={{ width: Math.max(2, share) + '%' }} />
                              </span>
                              <span className="note"> {share}%</span>
                            </td>
                            <td>{b.tokens.toLocaleString()}</td>
                            <td><Credits r={b} /></td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                  <Pager {...pBots} />
                </section>
              )}
            </div>
          ) : (
            <p className="note">Nothing recorded yet — this fills in the first time a bot answers.</p>
          )}

        </>
      )}
    </>
  )
}

/**
 * What the provider charged, in its own unit.
 *
 * Credits rather than converted money, because credits are the exact figure: the provider
 * bills whole credits per request with a minimum of one, and the conversion to dollars was a
 * fixed rate that moves -- so the money column was the only approximate thing on a page whose
 * point is reconciling against the account.
 *
 * Null is a call made before Autobricks reported its charge, or one to a provider that never
 * does, and says so rather than showing a zero somebody would add up.
 */
const Credits = ({ r }: { r: { credits: number | null } }) =>
  r.credits == null ? <span className="note">not reported</span> : <>{r.credits.toLocaleString()} cr</>

/**
 * What each kind of call is, in words somebody paying for it would use.
 *
 * Anything unrecognised falls through to its raw name rather than being hidden or relabelled
 * — a new caller should show up here the day it is written, not the day somebody remembers
 * to add it to this list.
 */
const PURPOSES: Record<string, string> = {
  answer: 'Answering a customer',
  tool_round: 'Looking something up mid-answer',
  file_check: 'Checking a file belongs with the answer',
  contact: 'Reading a conversation for what the customer said about themselves',
  identity: 'Working out what the company does',
  catchup: 'Summarising a conversation',
  chat: 'Other',
  unrecorded: 'Before this was recorded',
}

/**
 * The one account's username and password.
 *
 * Both optional and both in one form, because they are one errand: somebody who has just
 * been told the shipped credential is public is going to change both, and two forms with
 * two "current password" boxes would be asking the same question twice.
 *
 * Nothing is pre-filled but the username. A password box that arrives holding something is
 * a password box a browser filled in, and saving that by accident is how somebody locks
 * themselves out of their own machine.
 */
function Credentials({ username, isDefault }: { username: string; isDefault: boolean }) {
  const router = useRouter()
  const saveFn = useServerFn(saveCredentials)
  const [current, setCurrent] = useState('')
  const [name, setName] = useState(username)
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [saved, setSaved] = useState(false)

  const changingName = name.trim().toLowerCase() !== username.toLowerCase()
  const nothingToDo = !changingName && !next
  const mismatch = !!next && next !== again

  const save = async () => {
    if (nothingToDo || mismatch) return
    setBusy(true)
    setErr('')
    setSaved(false)
    try {
      await saveFn({
        data: { current, username: changingName ? name.trim() : undefined, password: next || undefined },
      })
      setCurrent('')
      setNext('')
      setAgain('')
      setSaved(true)
      await router.invalidate()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card" style={{ maxWidth: 520, marginTop: 20 }}>
      <h2 style={{ marginTop: 0, fontSize: 17 }}>Sign-in</h2>
      <p className="note" style={{ marginTop: 4 }}>
        {isDefault
          ? 'Still the password this build ships with, which is published in its own README. Change it.'
          : 'Changing the password signs out every other browser and coding agent using this account.'}
      </p>

      <label htmlFor="cur">Current password</label>
      <input id="cur" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />

      <label htmlFor="user" style={{ marginTop: 14, display: 'block' }}>
        Username
      </label>
      <input id="user" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} />

      <label htmlFor="new" style={{ marginTop: 14, display: 'block' }}>
        New password
      </label>
      <input
        id="new"
        type="password"
        autoComplete="new-password"
        placeholder="Leave blank to keep it"
        value={next}
        onChange={(e) => setNext(e.target.value)}
      />

      {!!next && (
        <>
          <label htmlFor="again" style={{ marginTop: 14, display: 'block' }}>
            New password again
          </label>
          <input id="again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </>
      )}

      {mismatch && (
        <p className="err" style={{ marginTop: 12 }} role="alert">
          Those two do not match.
        </p>
      )}
      {err && (
        <p className="err" style={{ marginTop: 12 }} role="alert">
          {err}
        </p>
      )}

      <div className="row" style={{ marginTop: 14 }}>
        <button className="primary" disabled={busy || !current || nothingToDo || mismatch} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
        {saved && <span className="pill ok">Saved</span>}
      </div>
    </div>
  )
}

/**
 * Where the outside reaches Arlo, for somebody who has put it on a server.
 *
 * Saving it does not make it true: a domain, and a proxy or tunnel, have to lead here. So it is
 * tried as soon as there is one, and what is still missing is said beside the box.
 */
function Address({ saved, base, local }: { saved: string; base: string; local: string }) {
  const router = useRouter()
  const saveFn = useServerFn(saveAddress)
  const testFn = useServerFn(testAddress)
  const [url, setUrl] = useState(saved)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  // Null while it is being tried, blank when it works, otherwise what is wrong.
  const [wrong, setWrong] = useState<string | null>(null)
  const outside = !!base && !/^https?:\/\/(127\.0\.0\.1|localhost)\b/.test(base)

  const test = () => {
    setWrong(null)
    testFn().then(setWrong, () => setWrong('Arlo could not check it.'))
  }
  useEffect(() => {
    if (outside) test()
  }, [base])

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr('')
    try {
      await saveFn({ data: url })
      await router.invalidate()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card" style={{ maxWidth: 520, marginTop: 20 }}>
      <h2 style={{ marginTop: 0, fontSize: 17 }}>Address</h2>
      <p className="note" style={{ marginTop: 4 }}>
        If Arlo is on a server, the address people open it at. Links in replies, the website chat tag, mailbox sign-in
        and coding agents all use it. Leave it blank on your own computer.
      </p>

      <form onSubmit={save}>
        <label htmlFor="address">Public address</label>
        <div className="row">
          <input
            id="address"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={base || 'https://arlo.example.com'}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button className="primary" disabled={busy || url.trim() === saved}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
      {err && (
        <p className="err" style={{ marginBottom: 0 }} role="alert">
          {err}
        </p>
      )}

      {outside && (
        <div role="status">
          <p className={wrong ? 'err' : 'note'} style={{ marginBottom: 0 }}>
            {wrong === null ? (
              `Trying ${base}…`
            ) : wrong ? (
              <>
                {wrong}{' '}
                <button type="button" className="ghost small" onClick={test}>
                  Try again
                </button>
              </>
            ) : (
              `Arlo answers at ${base}.`
            )}
          </p>
          {wrong && (
            <p className="note" style={{ marginBottom: 0 }}>
              On the computer Arlo runs on, a reverse proxy or a tunnel has to pass that address on to <code>{local}</code>.{' '}
              <a href="https://github.com/Autobricks-AI/Arlo-AI-Desktop/blob/main/docs/DEPLOY.md" target="_blank" rel="noreferrer">
                How to set one up ›
              </a>
            </p>
          )}
          {base.startsWith('http:') && (
            <p className="note" style={{ marginBottom: 0 }}>
              Without https:// your password crosses the internet unprotected, and a website with https:// cannot show
              the chat.
            </p>
          )}
          <p className="note" style={{ marginBottom: 0 }}>
            After a change, copy the chat tag to your website again. If you connect Gmail or Outlook, your own app there
            needs the new address too, with <code>/api/oauth/gmail</code> or <code>/api/oauth/outlook</code> after it.
          </p>
        </div>
      )}
    </div>
  )
}

/** Starting with the computer, and carrying on with no window. Each way of running has its own. */
function KeepRunning({ runs }: { runs: Runs }) {
  const router = useRouter()
  const changeFn = useServerFn(changeRuns)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const change = async (set: { login?: boolean; background?: boolean }) => {
    setBusy(true)
    setErr('')
    try {
      const now = await changeFn({ data: set })
      if (set.login && now?.kind === 'app' && !now.login)
        setErr('Your computer has not allowed it yet. On a Mac: System Settings, General, Login Items.')
      await router.invalidate()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const command = (text: string) => (
    <div className="row" style={{ marginTop: 10 }}>
      <input readOnly aria-label="Command" value={text} style={{ flex: 1, minWidth: 0 }} onFocus={(e) => e.currentTarget.select()} />
      <CopyButton text={text} />
    </div>
  )

  return (
    <div className="card" style={{ maxWidth: 520, marginTop: 20 }}>
      <h2 style={{ marginTop: 0, fontSize: 17 }}>Keep Arlo running</h2>
      <p className="note" style={{ marginTop: 4 }}>
        It answers customers only while it is running and this computer is on and awake.
      </p>

      {runs.kind === 'app' && (
        <>
          <label className="switch">
            <input
              type="checkbox"
              role="switch"
              className="toggle"
              checked={runs.login}
              disabled={busy}
              onChange={(e) => change({ login: e.target.checked })}
            />
            <span>
              <strong>Open when I sign in to this computer</strong>
              <span className="note">It starts in the background, without opening its window.</span>
            </span>
          </label>
          <label className="switch" style={{ marginTop: 14 }}>
            <input
              type="checkbox"
              role="switch"
              className="toggle"
              checked={runs.background}
              disabled={busy}
              onChange={(e) => change({ background: e.target.checked })}
            />
            <span>
              <strong>Keep running when I close the window</strong>
              <span className="note">Until you choose Quit. Switched off, closing the window stops Arlo.</span>
            </span>
          </label>
        </>
      )}

      {runs.kind === 'npm' &&
        (runs.service ? (
          <>
            <p style={{ margin: 0 }}>It runs in the background and starts with the computer. To stop both:</p>
            {command('npm run background -- off')}
          </>
        ) : runs.linux ? (
          <>
            <p style={{ margin: 0 }}>
              Now it stops when its terminal closes. To run it in the background and start it with the computer, stop it
              and run this in its folder:
            </p>
            {command('npm run background')}
          </>
        ) : (
          <p style={{ margin: 0 }}>
            Now it stops when its terminal closes. The Arlo Desktop app carries on in the background and can start with
            the computer, on the same data.
          </p>
        ))}

      {runs.kind === 'docker' && (
        <>
          <p style={{ margin: 0 }}>
            Docker runs it in the background and brings it back after a restart, as long as Docker itself starts with the
            computer. Docker Desktop has that under Settings, General. On a Linux server:
          </p>
          {command('sudo systemctl enable docker')}
        </>
      )}

      {err && (
        <p className="err" style={{ marginBottom: 0 }} role="alert">
          {err}
        </p>
      )}
    </div>
  )
}

/**
 * Letting Claude Code, Codex and the like do the setting up.
 *
 * The address, which every one of them takes, and one press for Claude Code. The press is an
 * ordinary form because /mcp/connect is an ordinary page: see connectClaude in mcpauth.ts.
 */
function Agents({ agents, url }: { agents: { id: string; client: string; expires_at: string }[]; url: string }) {
  const router = useRouter()
  const drop = useServerFn(disconnect)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')

  const remove = async (id: string) => {
    setBusy(id)
    setErr('')
    try {
      await drop({ data: id })
      await router.invalidate()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="card" style={{ maxWidth: 680, marginTop: 20 }}>
      <h2 style={{ marginTop: 0, fontSize: 17 }}>Set Arlo up from your coding agent</h2>
      <p className="note" style={{ marginTop: 4 }}>
        It can fill your knowledge bases, write your chatbots, connect channels and test the answers. It cannot read your
        customers' conversations or change your password.
      </p>

      <form method="post" action="/mcp/connect">
        <button className="primary">Connect Claude Code</button>
      </form>
      <p className="note" style={{ marginTop: 18 }}>
        For Codex, Cursor and others, add this address as an MCP server and sign in when a browser opens.
      </p>

      <div className="row">
        <input readOnly aria-label="MCP server address" value={url} style={{ flex: 1 }} onFocus={(e) => e.currentTarget.select()} />
        <CopyButton text={url} />
      </div>
      {url.startsWith('http:') && (
        <p className="note" style={{ marginBottom: 0 }}>
          This works for apps on this computer. “Add custom connector” in the Claude app only accepts https:// addresses,
          so use the button above instead.
        </p>
      )}

      <h3 style={{ marginTop: 22 }}>Signed in</h3>
      {agents.length ? (
        agents.map((a) => (
          <div key={a.id} className="acctrow">
            <span className="dot on" />
            <div className="acctwho">
              <h3 style={{ marginBottom: 0 }}>{a.client}</h3>
              <p className="note" style={{ margin: 0 }}>
                Until {new Date(a.expires_at).toLocaleDateString()}
              </p>
            </div>
            <div className="acctactions">
              <button className="danger" disabled={!!busy} onClick={() => remove(a.id)}>
                {busy === a.id ? 'Disconnecting…' : 'Disconnect'}
              </button>
            </div>
          </div>
        ))
      ) : (
        <p className="note" style={{ margin: 0 }}>
          None. Changing your password disconnects every one of them.
        </p>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
    </div>
  )
}

/**
 * Every provider as a card with a switch, and above them the one thing they add up to: what
 * answers when a chatbot has not chosen for itself.
 *
 * Turning on a card that has no key yet opens the box for one, so there is a single control
 * for "I want to use this" rather than a switch that does nothing until a form is found.
 */
function Providers({ cards, offered }: { cards: ProviderCard[]; offered: Catalogue }) {
  const router = useRouter()
  const connectFn = useServerFn(connectProvider)
  const toggleFn = useServerFn(toggleProvider)
  const forgetFn = useServerFn(forgetProvider)
  const defaultFn = useServerFn(chooseDefault)
  // Which card is mid-errand, which has its key box open, and what went wrong on which.
  const [busy, setBusy] = useState('')
  const [open, setOpen] = useState('')
  const [err, setErr] = useState({ id: '', text: '' })

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id)
    setErr({ id: '', text: '' })
    try {
      await fn()
      setOpen('')
      await router.invalidate()
    } catch (e) {
      setErr({ id, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy('')
    }
  }
  const problem = (id: string) =>
    err.id === id && (
      <p className="err" style={{ margin: '12px 0 0' }} role="alert">
        {err.text}
      </p>
    )

  const on = cards.filter((c) => c.on)
  const current = cards.find((c) => c.isDefault)

  return (
    <>
      <div className="card" style={{ maxWidth: 760, marginTop: 20 }}>
        <h2 style={{ marginTop: 0, fontSize: 17 }}>Default model</h2>
        {current ? (
          <DefaultModel
            // Started again whenever what is saved changes, so the boxes never show the old one.
            key={current.model}
            on={on}
            current={current}
            offered={offered}
            busy={!!busy}
            save={(model) => act('default', () => defaultFn({ data: { model } }))}
          />
        ) : (
          <p className="note" style={{ margin: '4px 0 0' }}>
            Nothing is switched on, so every question goes to a person instead of being answered. Switch on a provider
            below and paste its key.
          </p>
        )}
        {problem('default')}
      </div>

      <div className="grid two" style={{ marginTop: 16, alignItems: 'start' }}>
        {cards.map((c) => (
          <div key={c.id} className="card">
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h3 style={{ marginTop: 0 }}>
                  {c.name}
                  {c.isDefault && <span className="flag">default</span>}
                </h3>
                <p className="note" style={{ margin: 0 }}>
                  {c.blurb}
                </p>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="toggle"
                aria-label={`Use ${c.name}`}
                checked={c.on || (!c.connected && open === c.id)}
                disabled={!!busy}
                onChange={(e) => {
                  const want = e.target.checked
                  if (c.connected) act(c.id, () => toggleFn({ data: { id: c.id, on: want } }))
                  else setOpen(want ? c.id : '')
                }}
              />
            </div>

            {open === c.id ? (
              <KeyForm
                card={c}
                busy={busy === c.id}
                cancel={() => setOpen('')}
                save={(d) => act(c.id, () => connectFn({ data: { id: c.id, ...d } }))}
              />
            ) : (
              c.connected && (
                <div className="row" style={{ marginTop: 14 }}>
                  <span className="note" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                    {c.fromEnv ? 'Using the key in your settings file' : c.keys ? 'Key saved' : c.url}
                    {!c.on && ', not in use'}
                  </span>
                  <button className="ghost small" disabled={!!busy} onClick={() => setOpen(c.id)}>
                    {c.keys ? 'Change key' : 'Change'}
                  </button>
                  {c.id !== 'autobricks' && (
                    <button
                      className="ghost small bad"
                      disabled={!!busy}
                      aria-label={`Remove ${c.name}`}
                      onClick={() => act(c.id, () => forgetFn({ data: { id: c.id } }))}
                    >
                      Remove
                    </button>
                  )}
                </div>
              )
            )}
            {problem(c.id)}
          </div>
        ))}
      </div>
    </>
  )
}

/** Which provider, then which of its models. Two boxes, because one list of all is hundreds. */
function DefaultModel({
  on,
  current,
  offered,
  busy,
  save,
}: {
  on: ProviderCard[]
  current: ProviderCard
  offered: Catalogue
  busy: boolean
  save: (model: string) => void
}) {
  const [provider, setProvider] = useState(current.id)
  const [model, setModel] = useState(current.model)
  const models = offered.models.filter((m) => m.provider === provider)

  return (
    <>
      <p className="note" style={{ margin: '4px 0 14px' }}>
        Every chatbot runs on this unless it has a model of its own, set on its page under When it answers.
      </p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <div style={{ flex: '1 1 180px' }}>
          <label htmlFor="default-provider">Provider</label>
          <select
            id="default-provider"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value)
              setModel(on.find((c) => c.id === e.target.value)?.model ?? '')
            }}
          >
            {on.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ flex: '2 1 260px' }}>
          <label htmlFor="default-model">Model</label>
          <select id="default-model" value={model} onChange={(e) => setModel(e.target.value)}>
            {/* One saved and since withdrawn stays on show, rather than the box quietly
                displaying a different one from what is running. */}
            {!models.some((m) => m.id === model) && <option value={model}>{model} (not in its list)</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.tier ? ' · ' + m.tier : ''}
              </option>
            ))}
          </select>
        </div>
        <button className="primary" disabled={busy || model === current.model} onClick={() => save(model)}>
          Save
        </button>
      </div>
    </>
  )
}

/** One box for a key. The one provider that is an address has a box for that as well. */
function KeyForm({
  card: c,
  busy,
  save,
  cancel,
}: {
  card: ProviderCard
  busy: boolean
  save: (d: { key: string; url: string }) => void
  cancel: () => void
}) {
  const [key, setKey] = useState('')
  const [url, setUrl] = useState(c.url)
  const ready = c.keys ? key.trim() : url.trim()

  return (
    <form
      style={{ marginTop: 14 }}
      onSubmit={(e) => {
        e.preventDefault()
        if (ready && !busy) save({ key, url })
      }}
    >
      {!c.keys && (
        <>
          <label htmlFor={`url-${c.id}`}>Address</label>
          <input
            id={`url-${c.id}`}
            autoFocus
            placeholder="http://localhost:11434/v1"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            style={{ marginBottom: 12 }}
          />
        </>
      )}
      <label htmlFor={`key-${c.id}`}>{c.keys ? `${c.name} API key` : 'API key, if it needs one'}</label>
      <input
        id={`key-${c.id}`}
        type="password"
        autoComplete="off"
        autoFocus={!!c.keys}
        placeholder={c.connected && c.keys ? 'Paste a new key to replace the saved one' : ''}
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
      <p className="note" style={{ margin: '8px 0 0' }}>
        {c.keys && (
          <>
            <a href={c.keys} target="_blank" rel="noreferrer">
              Get a key from {c.name} ›
            </a>{' '}
          </>
        )}
        Checked first, then saved encrypted.
        {c.id === 'autobricks' && ' A copy goes in your settings file, so it survives a rebuild.'}
      </p>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary small" disabled={busy || !ready}>
          {busy ? 'Checking…' : 'Connect'}
        </button>
        <button type="button" className="ghost small" disabled={busy} onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/**
 * A credential on screen, covered by default.
 *
 * Almost every reason to open this page is to copy the thing, not to read it — and the
 * times somebody is looking at this page are exactly the times a screen is being shared or
 * a shoulder is being looked over. So: dots, a copy button that never reveals it, and
 * showing it is a deliberate act that says so.
 */
function Secret({ value, label }: { value: string; label: string }) {
  const [shown, setShown] = useState(false)

  return (
    <div className="row secret">
      <input
        readOnly
        aria-label={label}
        // A password field, so browsers and screen readers already know what it is and
        // password managers leave it alone.
        type={shown ? 'text' : 'password'}
        value={value}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button className="ghost" onClick={() => setShown((v) => !v)}>
        {shown ? 'Hide' : 'Show'}
      </button>
      <CopyButton text={value} />
    </div>
  )
}

/**
 * A page of rows, and the state to move between them.
 *
 * A hook rather than a wrapper component because the rows belong inside a `<tbody>`, and a
 * component that owned them would have to own the whole table to put them there — four
 * near-identical tables with different columns is exactly the abstraction not worth having.
 * This owns the arithmetic; each table keeps its own markup.
 *
 * `page` is clamped on read rather than corrected in an effect: the row count can shrink
 * under a page that is already open — a filter, a reload — and a stale index would render an
 * empty table with no way back. Clamping means the last page simply becomes the last page.
 */
function usePage<T>(rows: T[], size = 5) {
  const [page, setPage] = useState(0)
  const { at, pages, from, to } = pageOf(rows.length, size, page)
  return { shown: rows.slice(from, to), at, pages, setPage }
}

