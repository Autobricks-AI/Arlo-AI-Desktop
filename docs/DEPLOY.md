# Operating it

The README gets Arlo running on your own machine, where `docker compose up -d` and a
loopback port are the whole story. This file is for the case where that is not enough: Arlo
is on a VPS, a home server or a NAS, and somebody other than you can reach it.

Nothing here replaces the install. It is the same Arlo: substitute your own hostname. In order:
install it, change the password, keep it running, put a proxy in front, tell it its address.

---

## First, the thing that is not optional

**Read [the sign-in section of the README](../README.md).** There is one account and one
password in this build, no roles and no multi-user anything, and the default password is
published. Putting this on a network means changing it, and then putting something in front
of it that asks who you are.

`docker-compose.yml` publishes both ports to `127.0.0.1` for exactly this reason. Docker's
port publishing bypasses the host firewall, so changing `127.0.0.1:9005:9005` to `9005:9005`
genuinely exposes the app (with no certificate and no proxy), to everything that can route
to the machine.

## Keeping it running

| Installed with | Runs in the background, and starts with the computer |
|---|---|
| **Docker** | Already. Docker itself has to start too: `sudo systemctl enable docker`, which most installs have done |
| **npm on Linux** | `npm run background`, from an account that is not root. Run it again after an update |
| **The app, Windows or Mac** | **Settings → Keep Arlo running → Open when I sign in to this computer** |

The app starts when somebody signs in, not before. A Windows server that restarts itself for
updates sits at the sign-in screen, so turn on automatic sign-in there
([Autologon](https://learn.microsoft.com/sysinternals/downloads/autologon), from Microsoft).
A computer that goes to sleep stops answering until it wakes.

## The reverse proxy

Terminate TLS at the proxy and forward to `127.0.0.1:9005`. `server/prod.mjs` passes
`trustProxy` to srvx, so it reads `x-forwarded-proto` and marks its session cookie `Secure`
correctly, but only if the proxy actually sends it. Whatever you use needs to pass `Host`
and `X-Forwarded-Proto` through. A minimal Caddy config is the whole of it:

```
arlo.example.com {
    reverse_proxy 127.0.0.1:9005
}
```

No domain, or a computer behind a home router? A tunnel does the same job, such as
`cloudflared` or Tailscale Funnel, pointed at `http://127.0.0.1:9005`.

**This is also where authentication goes.** Basic auth at the proxy, an identity-aware
proxy, or a tailnet: any of them is more than the app provides on its own.

## The address

Put the address a browser will actually type in **Settings → Address**. It applies everywhere
at once, with no restart: links in replies, the chat tag, mailbox sign-in, coding agents and
Telegram webhooks. Arlo then tries it, and says whether it got back to itself.

It will not take one while the password is still `arlo`. Afterwards, copy the chat tag to your
website again, and add `https://arlo.example.com/api/oauth/gmail` (or `/outlook`) to the redirect
addresses of your own Google or Microsoft app.

`PUBLIC_URL` in `.env` does the same, and counts for as long as the box in Settings is blank.
A public address is also what lets Telegram use a webhook instead of polling; see
`TELEGRAM_POLLING` in `.env.example`.

## Coding agents

The MCP server is on the same port, at `/mcp`, so it comes with the proxy and needs two
things from it. The address above has to be right, because an agent refuses to sign in to a server
that gives a different address from the one it was told. And the agent signs in with an
`Authorization: Bearer` header, which basic auth at the proxy would overwrite: use a tailnet
instead, or leave basic auth off `/mcp`, `/oauth/register`, `/oauth/token` and
`/.well-known/oauth-*`. Arlo checks a token or a password itself on everything those reach.

## The database connection

Compose puts Postgres on the same private network as the app and nothing else can reach it,
so the connection between them is plaintext and that is fine.

Pointing `DATABASE_URL` at a Postgres somewhere else is a different situation, and
`DATABASE_CA_CERT` is what makes that connection verify: give it the path to the server's CA
certificate, or the PEM itself. Without it the driver refuses to guess and runs unverified,
which is only defensible on loopback.

## Checking it

```bash
docker compose exec app npm run preflight
```

Reports what is configured and what is not: the database roles, whether the app role can
bypass row-level security (it must not), TLS on the database connection, and whether the
port is private. It is read-only.

Then, by hand: open it, sign in, upload a document, and ask a chatbot about it in the
Playground. The tests are all server-side and say nothing about whether the thing works in a
browser.

## Upgrading

```bash
git pull
docker compose up -d --build
```

Migrations are applied once each and never edited, and `server/prod.mjs` applies them at
boot before it forks a single worker, so there is no window where a request is served
against a schema that has not caught up.

## Backups

Everything is in Postgres except two directories, and only one of them matters:

- `.wa-auth/`: WhatsApp session keys. Losing these means scanning the QR code again.
- the OCR language cache: rebuilt automatically, not worth backing up.

So a `pg_dump` plus `.wa-auth/` is the whole backup.

```bash
docker compose exec db pg_dump -U arlo_owner arlo | gzip > arlo-$(date +%F).sql.gz
docker run --rm -v arlo-ai_arlo-wa:/wa -v "$PWD:/out" alpine \
  tar czf /out/arlo-wa-$(date +%F).tar.gz -C /wa .
```

Keep `.env` somewhere safe too. It holds `SECRET_KEY`, and every connector token in the
database is encrypted with it: a dump restored without it reads as a workspace whose
mailboxes and bots have all quietly forgotten their credentials.
