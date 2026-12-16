/**
 * Arlo Desktop as an installed app: the same server the container runs, with a Postgres of
 * its own beside it and a window pointed at it.
 *
 * The order is fixed. Postgres has to answer before the server starts, because loading the
 * server is what runs the migrations, and the window waits for the server, because on a first
 * launch those take a moment.
 *
 * Closing the window does not stop Arlo. A chatbot that went quiet whenever somebody tidied
 * their desktop would be no use, so it stays in the tray (or the Dock) until Quit. Somebody who
 * wants it to stop can say so in Settings.
 */
const { BrowserWindow, Menu, Tray, app, dialog, nativeImage, session, shell, utilityProcess } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const setup = require('./setup.cjs')

const MAC = process.platform === 'darwin'
const ICON = path.join(__dirname, 'icon.png')

app.setPath('userData', setup.home())
app.setAppUserModelId('ai.autobricks.arlo-desktop')

const DIR = path.join(app.getPath('userData'), 'data')
const LOG = path.join(DIR, 'arlo.log')
// There when closing the window should stop Arlo, which is not how it comes.
const STOPS = path.join(DIR, 'stop-on-close')
// Windows matches a login item by its arguments as well as its path.
const LOGIN = { args: ['--hidden'] }

let win = null
let tray = null
let server = null
let origin = null // http://127.0.0.1:<port>, once there is one
let ready = false
let quitting = false
let told = false // that closing the window does not stop it
let logFile = null

function log(text) {
  if (logFile) fs.writeSync(logFile, `${new Date().toISOString()} ${String(text).trimEnd()}\n`)
}

// ---------------------------------------------------------------- the window

function show() {
  if (!win) {
    win = new BrowserWindow({ width: 1280, height: 860, minWidth: 720, minHeight: 500, title: 'Arlo Desktop', icon: ICON })
    win.on('close', (event) => {
      if (quitting || MAC || !runs().background) return
      event.preventDefault()
      win.hide()
      if (told) return
      told = true
      tray.displayBalloon({ title: 'Arlo is still running', content: 'It keeps answering customers. To stop it, right-click this icon and choose Quit.', icon: ICON })
    })
    win.on('closed', () => {
      win = null
      if (!runs().background) app.quit()
    })
    // Windows is signing out or shutting down, and does not go through before-quit.
    win.on('session-end', stop)
    if (ready) win.loadURL(origin)
    else win.loadFile(path.join(__dirname, 'splash.html'))
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

const ours = (url) => URL.canParse(url) && new URL(url).origin === origin

/** Everybody else's pages open in the browser: this window has no address bar and no way back. */
function openOutside(url) {
  if (/^(https?|mailto|tel):/i.test(url)) shell.openExternal(url)
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (ours(url)) return { action: 'allow', overrideBrowserWindowOptions: { icon: ICON, autoHideMenuBar: true, show: false } }
    openOutside(url)
    return { action: 'deny' }
  })
  // Shown once it has a page in it. A link to a file that is saved rather than opened never
  // gets one, and would leave an empty window behind: see will-download below.
  contents.on('did-create-window', (popup) => popup.webContents.once('did-navigate', () => popup.show()))
  contents.on('will-navigate', (event) => {
    if (ours(event.url)) return
    event.preventDefault()
    openOutside(event.url)
  })
  // Nothing in Arlo asks for a camera, a location or a notification. Copy buttons do ask.
  contents.session.setPermissionRequestHandler((_contents, permission, answer) =>
    answer(permission === 'clipboard-sanitized-write'),
  )
})

// ---------------------------------------------------------------- staying up

/** Whether it starts with the computer and outlives its window, after changing either if asked. */
function runs(set = {}) {
  if (typeof set.login === 'boolean') app.setLoginItemSettings({ ...LOGIN, openAtLogin: set.login })
  if (set.background === true) fs.rmSync(STOPS, { force: true })
  if (set.background === false) fs.writeFileSync(STOPS, '')
  // Read back, because a Mac may keep a login item waiting for its owner to allow it.
  const now = { login: app.getLoginItemSettings(LOGIN).openAtLogin, background: !fs.existsSync(STOPS) }
  const item = Menu.getApplicationMenu()?.getMenuItemById('login')
  if (item) item.checked = now.login
  return now
}

// ---------------------------------------------------------------- menus

function menus() {
  const atLogin = {
    id: 'login',
    label: 'Open when I sign in to this computer',
    type: 'checkbox',
    checked: runs().login,
    click: (item) => runs({ login: item.checked }),
  }
  const items = [
    { label: 'Open in browser', click: () => ready && shell.openExternal(origin) },
    atLogin,
    { type: 'separator' },
    { label: 'Settings file', click: () => shell.openPath(path.join(DIR, 'settings.txt')) },
    { label: 'Log', click: () => shell.openPath(LOG) },
    { label: 'Data folder', click: () => shell.openPath(DIR) },
    { type: 'separator' },
    {
      label: 'Restart Arlo',
      click: () => {
        app.relaunch()
        app.quit()
      },
    },
  ]
  const quit = { label: 'Quit Arlo', click: () => app.quit() }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(MAC ? [{ role: 'appMenu' }] : []),
      { label: 'Arlo', submenu: [...items, ...(MAC ? [] : [quit])] },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ]),
  )
  if (MAC) return
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 32, height: 32 }))
  tray.setToolTip('Arlo Desktop')
  tray.on('click', show)
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open Arlo', click: show }, quit]))
}

// ---------------------------------------------------------------- the server

function startServer(env) {
  const started = Date.now()
  server = utilityProcess.fork(path.join(__dirname, '..', 'server', 'prod.mjs'), [], {
    // migrate() reads migrations/ from the working directory, and a process cannot work inside
    // app.asar: it fails to start and says nothing. The build puts the folder here instead.
    cwd: process.resourcesPath,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', log)
  server.stderr.on('data', log)
  // Settings asking, from whichever browser it is open in: see howItRuns in hosting.ts.
  server.on('message', ({ id, set }) => server?.postMessage({ id, runs: runs(set) }))
  server.on('exit', (code) => {
    server = null
    log(`server stopped (${code})`)
    if (quitting) return
    // One that ran for a while and fell over is started again, as the container would be. One
    // that cannot start has a reason, and a loop would only bury it.
    if (Date.now() - started > 60_000) startServer(env)
    else fail(new Error('The server stopped as soon as it started.'))
  })
}

async function start() {
  logFile = setup.openLog(DIR)
  log(`Arlo Desktop ${app.getVersion()} starting`)

  await setup.hold(DIR)
  const settings = setup.settings(DIR)
  const [port, dbPort] = await setup.freePorts(Number(settings.values.PORT) || 9005)
  if (quitting) return
  await setup.startDatabase(DIR, dbPort, settings.values, logFile)
  if (quitting) return
  startServer(setup.serverEnv(DIR, settings, port, dbPort))

  // No deadline: a migration over a large database takes what it takes, and a server that
  // gives up instead says so by exiting.
  origin = `http://127.0.0.1:${port}`
  while (!(await fetch(origin, { redirect: 'manual' }).then((r) => r.status < 500, () => false))) {
    if (quitting) return
    await setup.sleep(250)
  }
  ready = true
  log(`ready at ${origin}`)
  win?.loadURL(origin)
}

function fail(error) {
  if (quitting) return
  log(`failed: ${error.stack ?? error}`)
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    title: 'Arlo Desktop',
    message: 'Arlo could not start',
    detail: `${error.message}\n\nThe log says more, and your data has not been touched.`,
    buttons: ['Show the log', 'Quit'],
  })
  if (choice === 0) shell.openPath(LOG)
  app.quit()
}

/**
 * The server first, so that nothing is halfway through a write when the database stops.
 *
 * It is ended rather than asked, which is what `docker stop` comes to as well once WhatsApp
 * is holding it open. The database is the one that has to finish, and is waited for.
 */
function stop() {
  if (quitting) return
  quitting = true
  win?.hide()
  server?.kill()
  setup.stopDatabase(DIR)
  log('stopped')
}

// ---------------------------------------------------------------- lifecycle

// One at a time: a second would start another Postgres on the same files, so it hands over to
// the first instead. `--quit` is how the installer and the smoke test ask that one to stop, and
// it returns when there is no first one left.
const first = app.requestSingleInstanceLock()
if (process.argv.includes('--quit')) {
  const wait = () => (app.requestSingleInstanceLock() ? app.exit(0) : setTimeout(wait, 250))
  wait()
} else if (!first) {
  app.exit(0)
} else {
  app.on('second-instance', (_event, argv) => (argv.includes('--quit') ? app.quit() : show()))
  app.on('activate', show)
  app.on('window-all-closed', () => {}) // Having no window is not a reason to stop.
  app.on('before-quit', stop)
  app.whenReady().then(() => {
    menus()
    session.defaultSession.on('will-download', (_event, item, contents) => {
      const from = BrowserWindow.fromWebContents(contents)
      item.once('done', () => from && from !== win && !from.isDestroyed() && !from.isVisible() && from.destroy())
    })
    if (!process.argv.includes('--hidden') && !app.getLoginItemSettings().wasOpenedAtLogin) show()
    return start().catch(fail)
  })
}
