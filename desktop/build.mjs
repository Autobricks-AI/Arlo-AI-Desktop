/**
 * Build the installer for the computer this runs on.
 *
 *   npm ci && npm ci --prefix desktop
 *   npm run build --prefix desktop             # desktop/build/out: an .exe or a .dmg
 *   npm run build --prefix desktop -- --dir    # the app as a plain folder, quicker to test
 *
 * A Mac installer needs a Mac: Apple's signing and disk image tools exist nowhere else. The
 * workflow in .github/workflows/installers.yml has one of each.
 *
 * Signing is off unless its certificate is in the environment (CSC_LINK and CSC_KEY_PASSWORD,
 * and on a Mac APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID to have Apple check it).
 * Without them the app works, and the person installing it is warned first: see the README.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { build } from 'electron-builder'
import { postgres } from './postgres.mjs'

const HERE = import.meta.dirname
const ROOT = path.join(HERE, '..')
const WORK = path.join(HERE, 'build')
const PGSQL = path.join(WORK, 'pgsql')
const { name, version } = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8'))
const signed = !!process.env.CSC_LINK
// GitHub passes a secret nobody has set as an empty string, and on a Mac electron-builder takes
// an empty certificate for a real one and stops.
for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
  if (!process.env[key]) delete process.env[key]
}

// Set in any terminal inside an Electron app, VS Code's included, and it turns every Electron
// started from there into plain Node.
delete process.env.ELECTRON_RUN_AS_NODE
// Vite builds for whatever this says, and a development bundle answers every page with 500.
process.env.NODE_ENV = 'production'

// ---------------------------------------------------------------- build

await postgres()
execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], { cwd: ROOT, stdio: 'inherit' })

const built = await build({
  projectDir: ROOT,
  dir: process.argv.includes('--dir'),
  publish: 'never',
  config: {
    appId: 'ai.autobricks.arlo-desktop',
    productName: 'Arlo Desktop',
    copyright: 'Copyright © 2026 Autobricks AI Pte Ltd',
    electronVersion: '45.7.0',
    // Over the repository's own package.json, which describes the server.
    extraMetadata: { name, productName: 'Arlo Desktop', version, description: 'Arlo Desktop', main: 'desktop/main.cjs', author: { name: 'Autobricks AI' } },
    directories: { output: path.join(WORK, 'out'), buildResources: path.join(WORK, 'none') },
    npmRebuild: false,

    /*
     * A list of what goes in, never of what stays out, because this folder is where a
     * developer's .env is. Production dependencies are added to it automatically, and the
     * exclusions are build tools that arrive as dependencies of react-start and that nothing
     * in dist/ loads.
     */
    files: [
      'desktop/{main.cjs,setup.cjs,splash.html,icon.png}',
      'dist/**',
      'server/**',
      'setup/00-roles.sql',
      '.env.example',
      'package.json',
      '!node_modules/{vite,rollup,esbuild,typescript,prettier,lightningcss,lightningcss-*}/**',
      '!node_modules/{@rollup,@esbuild,@babel}/**',
      '!node_modules/@tanstack/{react-start,start-plugin-core,router-plugin,router-generator}/**',
      '!node_modules/**/*.map',
    ],
    asarUnpack: ['node_modules/{sharp,@img}/**'],
    // Beside the archive rather than in it: programs to run, and a folder the server works in.
    extraResources: [
      { from: PGSQL, to: 'pgsql', filter: ['bin/{postgres,initdb,pg_ctl}{,.exe}', 'bin/*.dll', 'lib/**', '!lib/{pkgconfig,pgxs}/**', '!**/*.{a,lib}', 'share/**'] },
      { from: 'migrations', to: 'migrations' },
      { from: 'LICENSE.md', to: 'LICENSE.md' },
      // Postgres may be passed on only with its licence, and its own build leaves that out.
      { from: path.join(HERE, 'NOTICES.txt'), to: 'NOTICES.txt' },
      // So that reading a scanned PDF downloads nothing. See serverEnv in setup.cjs.
      { from: path.join(HERE, 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int', 'eng.traineddata.gz'), to: 'eng.traineddata' },
    ],
    // So that the variable deleted above, or somebody's debugger flags, cannot do to an
    // installed copy what they do to a build.
    electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false },

    win: { target: 'nsis', icon: path.join(HERE, 'icon.png') },
    // For this user only, so it never asks for an administrator.
    nsis: { artifactName: 'Arlo-Desktop-Setup.${ext}', oneClick: true, perMachine: false, deleteAppDataOnUninstall: false, include: path.join(HERE, 'installer.nsh') },

    mac: {
      target: 'dmg',
      icon: path.join(HERE, 'icon.png'),
      category: 'public.app-category.business',
      minimumSystemVersion: '13.0',
      // '-' is a signature with nobody's name on it. Apple silicon runs nothing without one.
      identity: signed ? undefined : '-',
      hardenedRuntime: signed,
      notarize: signed,
    },
    dmg: { artifactName: 'Arlo-Desktop-mac-${arch}.${ext}' },
  },
})
console.log(built.join('\n'))
