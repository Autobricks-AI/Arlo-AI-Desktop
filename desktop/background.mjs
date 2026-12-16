/**
 * `npm start` without the terminal, for a Linux server:
 *
 *   npm run background          start now, again after a crash, and with the computer
 *   npm run background -- off   stop, and undo that
 *
 * A systemd service of the person's own, so it needs no administrator. Run again after a
 * `git pull`, it restarts Arlo on the new code.
 *
 * Only Linux, because Windows and a Mac have the app, which does the same from its window.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { postgres } from './postgres.mjs'
import setup from './setup.cjs'

const FILE = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', 'arlo.service')

const stop = (why) => {
  console.error(`\n${why}`)
  process.exit(1)
}
if (process.platform !== 'linux')
  stop('This one is for Linux. On Windows and a Mac, use the Arlo Desktop app: Settings there can start it with the computer, and it uses the same data.')
setup.notRoot()

const { uid, username } = os.userInfo()
// Missing after `su`, and from a script. It is where the person's own systemd listens.
const env = { XDG_RUNTIME_DIR: `/run/user/${uid}`, ...process.env }
const run = (program, ...args) => spawnSync(program, args, { env, encoding: 'utf8' })
const systemctl = (...args) => run('systemctl', '--user', ...args)

if (process.argv.includes('off')) {
  systemctl('disable', '--now', 'arlo')
  rmSync(FILE, { force: true })
  systemctl('daemon-reload')
  console.log('Arlo is stopped, and no longer starts with the computer. Your data is where it was.')
  process.exit()
}

// Otherwise systemd ends everything of somebody's when they sign out, and starts it when they sign in.
// Not asked for twice: where an administrator had to allow it, asking again is refused again.
if (run('loginctl', '--version').error) stop('This needs systemd, which this computer does not have. Docker does the same job: docker compose up -d')
if (!existsSync(`/var/lib/systemd/linger/${username}`) && run('loginctl', 'enable-linger').status !== 0)
  stop(`This computer wants an administrator for that. Run this once, then try again:\n\n  sudo loginctl enable-linger ${username}`)
for (let i = 0; i < 50 && !existsSync(`${env.XDG_RUNTIME_DIR}/systemd/private`); i++) await setup.sleep(100)

// Here and not in the service, so that a missing compiler is said where somebody is looking.
await postgres()

// systemd reads % as its own in every value, and $ as well in a command.
const plain = (s) => s.replaceAll('%', '%%')
const quoted = (s) => `"${plain(s).replace(/[\\"]/g, '\\$&')}"`
mkdirSync(path.dirname(FILE), { recursive: true })
writeFileSync(
  FILE,
  `[Unit]
Description=Arlo Desktop

[Service]
# Up when start.mjs says so, however long a first start takes.
Type=notify
NotifyAccess=all
TimeoutStartSec=infinity
WorkingDirectory=${plain(path.join(import.meta.dirname, '..'))}
ExecStart=${quoted(process.execPath).replaceAll('$', '$$$$')} desktop/start.mjs
Environment=${quoted(`ARLO_DATA_DIR=${setup.home()}`)}
Restart=always
RestartSec=10
# Only Arlo is told to stop. It stops its database itself, in the right order.
KillMode=mixed

[Install]
WantedBy=default.target
`,
)

console.log('Starting Arlo. The first time takes a minute.')
systemctl('daemon-reload')
systemctl('enable', 'arlo')
const started = systemctl('restart', 'arlo')
if (started.status !== 0)
  stop(`Arlo could not start: ${started.stderr.trim()}\n\n${run('journalctl', '--user', '-u', 'arlo', '-n', '15', '-o', 'cat').stdout}`)

console.log(`
Arlo is running at ${systemctl('show', 'arlo', '-p', 'StatusText', '--value').stdout.trim()}
It stays up when you sign out, and starts with the computer.

What it says:  journalctl --user -u arlo -f
Stop it:       npm run background -- off
`)
