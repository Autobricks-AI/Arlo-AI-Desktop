/**
 * Does the built app work? Starts it, uses it, quits it, starts it again, kills it, and starts
 * it once more. Then whether a second copy on the same data leaves the first alone.
 *
 *   npm run smoke --prefix desktop                  # what `build -- --dir` or `build` left
 *   npm run smoke --prefix desktop -- <executable>  # an installed copy
 *   npm run smoke --prefix desktop -- start         # `npm start` instead of the app
 *
 * On a data folder of its own, so it never touches a real install's. There is a space and
 * letters no single Windows code page has in the path, because people's home folders do.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const WINDOWS = process.platform === 'win32'
const START = process.argv[2] === 'start'
const OUT = path.join(import.meta.dirname, 'build', 'out')
const APP =
  (START ? process.execPath : process.argv[2]) ??
  (WINDOWS
    ? path.join(OUT, 'win-unpacked', 'Arlo Desktop.exe')
    : path.join(OUT, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'Arlo Desktop.app', 'Contents', 'MacOS', 'Arlo Desktop'))

const home = mkdtempSync(path.join(tmpdir(), 'arlo smoke éก王-'))
const log = START ? path.join(home, 'terminal.log') : path.join(home, 'data', 'arlo.log')
const pidfile = path.join(home, 'data', 'pgdata', 'postmaster.pid')
const said = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')

/** A developer's shell, at its worst: none of this may reach an installed app. */
const env = { ...process.env, ARLO_DATA_DIR: home, DATABASE_URL: 'postgresql://wrong@127.0.0.1:1/wrong', DATABASE_URL_OWNER: 'postgresql://wrong@127.0.0.1:1/wrong' }
delete env.ELECTRON_RUN_AS_NODE

let app = null
async function launch() {
  const before = said().length
  const started = Date.now()
  app = START
    ? spawn(APP, [path.join(import.meta.dirname, 'start.mjs')], { env, stdio: ['ignore', openSync(log, 'a'), openSync(log, 'a')] })
    : spawn(APP, ['--hidden'], { env, stdio: 'ignore' })
  const gone = new Promise((resolve) => app.on('exit', resolve))
  for (;;) {
    const at = said().slice(before).match(/ready at (http:\S+)/)?.[1]
    if (at) return { at, gone, seconds: ((Date.now() - started) / 1000).toFixed(1) }
    assert.doesNotMatch(said().slice(before), /failed: /, 'the app could not start')
    assert.equal(app.exitCode, null, 'the app stopped before it was ready')
    assert.ok(Date.now() - started < 180_000, 'the app was not ready after three minutes')
    await sleep(200)
  }
}

async function quit(gone) {
  if (START) app.kill('SIGINT')
  else execFileSync(APP, ['--quit'], { env, timeout: 60_000 })
  await gone
  // Node has no way to press Ctrl+C on Windows: that kill is the abrupt kind.
  if (START && WINDOWS) return
  assert.ok(!existsSync(pidfile), 'Postgres was left running')
}

try {
  const first = await launch()
  console.log(`first launch   ready in ${first.seconds}s at ${first.at}`)

  const page = await fetch(`${first.at}/login`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Arlo/)
  assert.equal((await fetch(`${first.at}/mcp`, { method: 'POST' })).status, 401, 'the MCP server answers, and asks who you are')

  const settings = readFileSync(path.join(home, 'data', 'settings.txt'), 'utf8')
  assert.doesNotMatch(settings, /CHANGE-ME|^SECRET_KEY=$/m, 'every secret is filled in')
  await quit(first.gone)

  const second = await launch()
  console.log(`second launch  ready in ${second.seconds}s at ${second.at}`)
  assert.equal(readFileSync(path.join(home, 'data', 'settings.txt'), 'utf8'), settings, 'the secrets are never made twice')

  // Ended the way people end something that looks stuck, which leaves Postgres behind.
  app.kill('SIGKILL')
  await second.gone
  const third = await launch()
  console.log(`after a kill   ready in ${third.seconds}s at ${third.at}`)

  const postgres = readFileSync(pidfile, 'utf8')
  const copy = spawnSync(process.execPath, [path.join(import.meta.dirname, 'start.mjs')], { env, encoding: 'utf8', timeout: 60_000 })
  assert.match(copy.stderr, /already running/)
  assert.equal(readFileSync(pidfile, 'utf8'), postgres, 'a second copy must not touch the database of the first')
  assert.equal((await fetch(`${third.at}/login`)).status, 200)
  console.log('second copy    turned away')

  await quit(third.gone)
  if (START && WINDOWS) process.kill(Number(postgres.split('\n')[0]))
  console.log(START ? 'npm start works' : 'the app works')
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
} catch (e) {
  // Left where it is, to be looked at.
  console.error(`${said().slice(-6000)}\n\nThe test's data is in ${home}`)
  app?.kill()
  throw e
}
