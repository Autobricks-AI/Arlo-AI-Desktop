/**
 * Arlo Desktop from a terminal: no Docker, and no app to install.
 *
 *   npm install
 *   npm start
 *
 * It is the installed app without the window. The first run fetches Postgres and builds the
 * pages, later ones start in a couple of seconds, and Ctrl+C stops everything. The data is in
 * the app's own folder: see home() in setup.cjs.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { postgres } from './postgres.mjs'
import setup from './setup.cjs'

setup.notRoot()
process.chdir(path.join(import.meta.dirname, '..')) // where migrate() looks for migrations/
const DIR = path.join(setup.home(), 'data')
const log = setup.openLog(DIR)

// However this ends, the database is stopped properly. SIGHUP is the terminal being closed.
process.on('exit', () => setup.stopDatabase(DIR))
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit())

/** Build the pages if they never were, or if the code is newer, as it is after a `git pull`. */
function pages() {
  const changed = (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0
  const code = ['package-lock.json', 'vite.config.ts', ...readdirSync('src', { recursive: true }).map((f) => path.join('src', f))]
  if (changed('dist/server/server.js') > Math.max(...code.map(changed))) return
  console.log('Building the pages, which takes a moment.')
  execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--logLevel', 'error'], {
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' },
  })
}

try {
  await setup.hold(DIR)
  await postgres()
  pages()

  const settings = setup.settings(DIR)
  const [port, dbPort] = await setup.freePorts(Number(settings.values.PORT) || 9005)
  await setup.startDatabase(DIR, dbPort, settings.values, log)

  // In this process: one thing to stop, and nothing left behind if it is killed but Postgres,
  // which the next start deals with.
  Object.assign(process.env, setup.serverEnv(DIR, settings, port, dbPort))
  await import('../server/prod.mjs')

  const origin = `http://127.0.0.1:${port}`
  while (!(await fetch(origin, { redirect: 'manual' }).then((r) => r.status < 500, () => false))) await setup.sleep(250)
  console.log(`\nArlo is ready at ${origin}\nSettings and data: ${DIR}\nCtrl+C stops it.\n`)
  // Started by `npm run background`, which is waiting to hear that it is up, and where.
  if (process.env.NOTIFY_SOCKET) spawnSync('systemd-notify', ['--ready', `--status=${origin}`])
  if (process.stdout.isTTY) {
    const [open, ...args] = { win32: ['cmd', '/c', 'start'], darwin: ['open'] }[process.platform] ?? ['xdg-open']
    spawn(open, [...args, origin], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
  }
} catch (e) {
  console.error(`\nArlo could not start: ${e.message}\nThe log is ${path.join(DIR, 'arlo.log')}`)
  process.exit(1)
}
