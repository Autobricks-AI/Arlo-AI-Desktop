/**
 * What Docker Compose does for the container install, for a laptop that has no Docker: the
 * secrets, the Postgres server, the two roles, and the environment the app is started with.
 * The installed app (main.cjs) and `npm start` (start.mjs) are both built on it.
 *
 * Everything it keeps is in one folder, `dir`, which is the folder to back up:
 *
 *   settings.txt   this install's .env, secrets included
 *   pgdata         the database
 *   media          uploads and sent files, moved out of the database by the app
 *   whatsapp       the linked numbers' session keys
 *   ocr            language data for reading scans: English from the app, the rest downloaded once
 *   stop-on-close  there if closing the window should stop Arlo: see main.cjs
 *   arlo.log       the app and the server
 *   postgres.log   Postgres
 */
const { spawn, spawnSync } = require('node:child_process')
const { createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { parseEnv } = require('node:util')
const { Client } = require('pg')

const WINDOWS = process.platform === 'win32'
const APP = path.join(__dirname, '..')
/** A short name for a folder, for the places that cannot take its path. */
const id = (folder) => createHash('sha256').update(folder).digest('hex').slice(0, 16)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Hex, so it drops into a URL or an SQL literal without escaping. */
const secret = () => randomBytes(24).toString('hex')

/**
 * Where that folder goes. The app and `npm start` share it, so moving from one to the other
 * takes nothing with it.
 *
 * Local rather than Roaming on Windows: a roaming profile can be a network share, which is no
 * place for a database. Elsewhere it is what Electron would choose. ARLO_DATA_DIR is for tests,
 * and for keeping the data somewhere else.
 */
function home() {
  if (process.env.ARLO_DATA_DIR) return path.resolve(process.env.ARLO_DATA_DIR)
  const base = WINDOWS
    ? process.env.LOCALAPPDATA
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'Arlo Desktop')
}

/** Postgres will not run as root, which is who a new server signs you in as, and says so only in its log. */
function notRoot() {
  if (process.getuid?.() !== 0) return
  console.error(`
Arlo has a database of its own, which will not run as root. Make an account for Arlo and
start it from there:

  adduser arlo
  su - arlo

Or use Docker, which is fine as root: docker compose up -d
`)
  process.exit(1)
}

/** Open the log. One that has grown is set aside, and so is Postgres's own. */
function openLog(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const logs = ['arlo.log', 'postgres.log'].map((name) => path.join(dir, name))
  for (const file of logs) {
    // A leftover Postgres still has its log open, and that one can wait for the next launch.
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > 5_000_000) try { fs.renameSync(file, `${file}.old`) } catch {}
  }
  return fs.openSync(logs[0], 'a')
}

/** What keeps a second Arlo off this data folder. Held for as long as this process lives. */
let held = null

/**
 * Claim the data folder, or say that another Arlo has it.
 *
 * Without this a second copy would take the first one's Postgres for a leftover and stop it,
 * underneath an Arlo that is answering customers. A pipe or a socket and not a file with a pid
 * in it, because the system lets go of it however the process ends. /tmp by name, because
 * os.tmpdir() is not the same for a terminal and an app.
 */
async function hold(dir) {
  const name = WINDOWS ? `\\\\.\\pipe\\arlo-${id(fs.realpathSync.native(dir))}` : `/tmp/arlo-${id(fs.realpathSync.native(dir))}.sock`
  const listen = () =>
    new Promise((resolve, reject) => {
      const server = net.createServer((socket) => socket.destroy()).once('error', reject)
      server.listen(name, () => resolve(server))
    })
  const answers = () =>
    new Promise((resolve) => net.connect(name, () => resolve(true)).on('error', () => resolve(false)))
  held = await listen().catch(async (e) => {
    if (e.code !== 'EADDRINUSE') throw e
    if (WINDOWS || (await answers())) throw new Error('Arlo is already running on this computer, as the app or in another terminal. Use that one, or quit it first.')
    // Unlike a pipe, a socket leaves a file behind when its process is killed.
    fs.rmSync(name, { force: true })
    return listen()
  })
}

/**
 * Read this install's settings, writing them first if there are none.
 *
 * The file is .env.example with the four secrets filled in, which is exactly what
 * scripts/setup.sh makes for Docker, so there is one list of settings to document. Named
 * .txt because this one is opened by double-clicking it.
 */
function settings(dir) {
  const file = path.join(dir, 'settings.txt')
  if (!fs.existsSync(file)) {
    // New secrets for an old database would lock it, and would read every stored connector
    // token as absent. Losing this file has to be said out loud, not papered over.
    if (fs.existsSync(path.join(dir, 'pgdata')))
      throw new Error(`${file} is missing. It holds the passwords to the database beside it: put it back, or restore the folder from a backup.`)

    const text = fs
      .readFileSync(path.join(APP, '.env.example'), 'utf8')
      .replaceAll('CHANGE-ME-SUPER', secret())
      .replaceAll('CHANGE-ME-OWNER', secret())
      .replaceAll('CHANGE-ME-APP', secret())
      .replace(/^SECRET_KEY=$/m, `SECRET_KEY=${secret()}`)
    const note =
      '# Settings for Arlo Desktop, as the app or with npm start. Restart Arlo after changing anything.\n' +
      '# It works out the database addresses, HOST, WEB_WORKERS and the folders by itself and\n' +
      '# ignores those lines. Do not change the passwords or SECRET_KEY.\n#\n'
    fs.writeFileSync(file, note + text, { mode: 0o600 })
  }
  // Notepad can put a byte order mark in front, which would become part of the first name.
  return { file, values: parseEnv(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) }
}

/**
 * One port for the app and one for Postgres.
 *
 * The app's is asked for by number, because agents and browser bookmarks remember it,
 * and the next few are tried before settling for whatever is free: the Docker
 * install may well be running on the first. Both are held open together, since the OS will
 * hand out the same "free" port twice if the first has been closed again.
 */
async function freePorts(wanted) {
  const listen = (port) =>
    new Promise((resolve, reject) => {
      const server = net.createServer().once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve(server))
    })
  let web
  for (const port of [wanted, wanted + 1, wanted + 2, wanted + 3, 0]) {
    web = await listen(port).catch(() => null)
    if (web) break
  }
  const held = [web, await listen(0)]
  const ports = held.map((s) => s.address().port)
  await Promise.all(held.map((s) => new Promise((r) => s.close(r))))
  return ports
}

// ---------------------------------------------------------------- postgres

/**
 * The same folder, by a name Postgres can read.
 *
 * On Windows it takes paths in the machine's legacy code page, so one installed for somebody
 * called 王伟 fails in initdb with `invalid byte sequence`, and both the program and its data
 * are in that person's home folder. A junction is a second name for a folder, and needs no
 * administrator. ProgramData is where everybody may create one and only its owner may
 * replace it, so one that leads anywhere else was put there by another account: refuse it.
 */
function plain(folder) {
  if (!WINDOWS || /^[ -~]+$/.test(folder)) return folder
  const link = path.join(process.env.ProgramData, `arlo-${id(folder)}`)
  if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(folder, link, 'junction')
  if (fs.realpathSync.native(link) !== fs.realpathSync.native(folder)) throw new Error(`${link} does not lead to ${folder}. Delete it and start Arlo again.`)
  return link
}

// Inside the app, or where postgres.mjs puts it in a checkout.
const tool = (name) => path.join(plain(process.resourcesPath ?? path.join(__dirname, 'build')), 'pgsql', 'bin', WINDOWS ? `${name}.exe` : name)

/** The tool that is running now, so that quitting halfway through a first run can stop it. */
let running = null

/** Run one of the Postgres tools. What it says goes to `out`: the log, or 'ignore'. */
function run(name, args, out) {
  return new Promise((resolve, reject) => {
    running = spawn(tool(name), args, { stdio: ['ignore', out, out], windowsHide: true })
    running.on('error', reject)
    running.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${name} failed (${code})`))))
  })
}

/** Connect, waiting for a server that is still coming up, which after a power cut takes a while. */
async function connect(config) {
  const deadline = Date.now() + 120_000
  for (;;) {
    const client = new Client({ host: '127.0.0.1', user: 'postgres', ssl: false, ...config })
    client.on('error', () => {})
    try {
      await client.connect()
      return client
    } catch (e) {
      await client.end().catch(() => {})
      // 28P01 is a wrong password, which waiting does not fix.
      if (e.code === '28P01' || Date.now() > deadline) throw new Error(`The database did not start: ${e.message}. The reason is in postgres.log, in the data folder.`)
      await sleep(200)
    }
  }
}

async function startDatabase(dir, port, values, out) {
  const data = path.join(plain(dir), 'pgdata')
  const password = values.POSTGRES_SUPERUSER_PASSWORD

  if (!fs.existsSync(data)) {
    /*
     * Into a second folder and renamed when it is whole. initdb writes PG_VERSION before it
     * has finished, so a first launch that was interrupted would otherwise leave something
     * that looks like a database and can neither be started nor created again.
     */
    const fresh = `${data}.new`
    const pwfile = path.join(plain(dir), 'pw.tmp')
    fs.rmSync(fresh, { recursive: true, force: true })
    fs.writeFileSync(pwfile, password, { mode: 0o600 })
    try {
      // The builtin C.UTF-8 rather than this machine's language: sorting is then the same on
      // every laptop, and lower() still knows letters outside English.
      await run(
        'initdb',
        ['-D', fresh, '-U', 'postgres', '--auth=scram-sha-256', `--pwfile=${pwfile}`, '--encoding=UTF8', '--locale=C', '--locale-provider=builtin', '--builtin-locale=C.UTF-8'],
        out,
      )
    } finally {
      fs.rmSync(pwfile, { force: true })
    }
    fs.renameSync(fresh, data)
  }

  clearLeftover(data)

  /*
   * UTC because initdb took the timezone from this machine, and every other Arlo runs on a
   * Postgres container, which is UTC: calendar entries and reminders are date arithmetic, and
   * would be out by a day here and nowhere else. Passed on every start rather than written to
   * postgresql.conf, so a later version can change them.
   *
   * With a log of its own and nothing of ours, because on Windows that is what gives it a
   * console of its own too. Sharing the one `npm start` runs in, it would be killed along with
   * the window when somebody closes that.
   */
  const options = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c timezone=UTC -c log_timezone=UTC`
  await run('pg_ctl', ['-D', data, '-l', path.join(plain(dir), 'postgres.log'), '-W', '-o', options, 'start'], 'ignore')

  /*
   * Every launch and not only the first: each statement says "if not exists", so a first run
   * that was cut short is finished by the next one, with nothing having to remember how far
   * it got. This is what setup/docker-init.sh does in the container.
   */
  const server = await connect({ port, password, database: 'postgres' })
  const { rowCount } = await server.query(`select 1 from pg_database where datname = 'arlo'`)
  if (!rowCount) await server.query('create database arlo')
  await server.end()

  const db = await connect({ port, password, database: 'arlo' })
  await db.query(
    fs
      .readFileSync(path.join(APP, 'setup', '00-roles.sql'), 'utf8')
      .replaceAll('CHANGE-ME-OWNER', values.ARLO_OWNER_PASSWORD)
      .replaceAll('CHANGE-ME-APP', values.ARLO_APP_PASSWORD),
  )
  await db.end()
}

/**
 * Deal with a Postgres the last run never stopped: Arlo was killed, or the power went.
 *
 * On a Mac the pid in the file may since have gone to another program, and pg_ctl would send
 * it the stop signal without looking, so ps is asked what it is first. By the program's name
 * and not its folder, because ps garbles any letter that is not English, and a Postgres taken
 * for a stranger here would have its lock file deleted while it was running. Windows signals
 * go through a pipe that only a Postgres opens.
 */
function clearLeftover(data) {
  const file = path.join(data, 'postmaster.pid')
  if (!fs.existsSync(file)) return
  if (!WINDOWS) {
    const pid = fs.readFileSync(file, 'utf8').split('\n')[0].trim()
    // -ww, because a Mac prints the whole path and cuts it at 79 characters when there is no
    // terminal, which loses the name for an app opened from anywhere but Applications.
    const { stdout } = spawnSync('ps', ['-ww', '-o', 'comm=', '-p', pid], { encoding: 'utf8' })
    if (!/postgres$/.test(stdout.trim())) return fs.rmSync(file)
  }
  stopDatabase(path.dirname(data))
}

/**
 * Stop Postgres and wait for it to finish writing.
 *
 * Synchronous, because it is called while the app is quitting and, at shutdown, while the
 * computer is: a promise there is one nobody waits for. Only ever our own: a copy that was
 * turned away by hold() comes through here too, on its way out.
 */
function stopDatabase(dir) {
  if (!held) return
  running?.kill()
  if (!fs.existsSync(path.join(dir, 'pgdata', 'postmaster.pid'))) return
  spawnSync(tool('pg_ctl'), ['-D', path.join(plain(dir), 'pgdata'), '-m', 'fast', '-t', '30', 'stop'], { stdio: 'ignore', windowsHide: true })
}

// ---------------------------------------------------------------- the server's environment

/**
 * The settings file over this process's environment, and what only the app can know over
 * both. The database addresses are always ours: a developer's shell that exports DATABASE_URL
 * must never be what an installed app migrates.
 */
function serverEnv(dir, { file, values }, port, dbPort) {
  const db = (role, password) => `postgresql://${role}:${password}@127.0.0.1:${dbPort}/arlo`
  // Anything but this machine's own address is one somebody set up, and is kept.
  const mine = !values.PUBLIC_URL || /^https?:\/\/(127\.0\.0\.1|localhost)\b/.test(values.PUBLIC_URL)
  const folder = (name) => {
    // Made here, as the Dockerfile does: Tesseract cannot save into one that is missing, says
    // nothing, and downloads its language data again for every scan.
    fs.mkdirSync(path.join(dir, name), { recursive: true })
    return path.join(dir, name)
  }
  // Where Tesseract looks before it downloads. It unpacks a compressed one by itself. Only the
  // installed app brings it: `npm start` has no resourcesPath.
  const english = path.join(folder('ocr'), 'eng.traineddata')
  if (process.resourcesPath && !fs.existsSync(english)) fs.copyFileSync(path.join(process.resourcesPath, 'eng.traineddata'), english)
  return {
    ...process.env,
    ...values,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    WEB_WORKERS: '0',
    PUBLIC_URL: mine ? `http://127.0.0.1:${port}` : values.PUBLIC_URL,
    // A laptop has no address Telegram could call, so fetch instead. As in docker-compose.yml.
    TELEGRAM_POLLING: values.TELEGRAM_POLLING || '1',
    DATABASE_URL: db('arlo_app', values.ARLO_APP_PASSWORD),
    DATABASE_URL_OWNER: db('arlo_owner', values.ARLO_OWNER_PASSWORD),
    DATABASE_SCHEMA: 'arlo',
    DATABASE_CA_CERT: '',
    ENV_FILE: file,
    MEDIA_DIR: folder('media'),
    WA_AUTH_DIR: folder('whatsapp'),
    OCR_CACHE_DIR: folder('ocr'),
  }
}

module.exports = { home, notRoot, openLog, hold, settings, freePorts, startDatabase, stopDatabase, serverEnv, sleep }
