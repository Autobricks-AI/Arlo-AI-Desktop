/** The Postgres that the installers carry and that `npm start` runs. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const WORK = path.join(import.meta.dirname, 'build')
const PGSQL = path.join(WORK, 'pgsql')

/**
 * PostgreSQL 18.6 and pgvector 0.8.6 for Windows, where pgvector publishes no build and
 * compiling needs Visual Studio. Pinned by its checksum: what was tested is what ships.
 *
 * Stay on 18, for the reason in postgres.sh.
 */
const WINDOWS_PG = {
  url: 'https://github.com/boomship/postgres-vector-embedded/releases/download/v0.3.1/postgres-lite-win32-x64.tar.gz',
  sha256: '920bebd11a2cc336096b3df382ed02c21df050d18a25420bf9049e50dd5bb38e',
}

/** Put Postgres in desktop/build/pgsql, unless it is there already. */
export async function postgres() {
  if (existsSync(PGSQL)) return
  console.log(process.platform === 'win32' ? 'Downloading Postgres, once.' : 'Compiling Postgres, once. It takes a few minutes.')
  const fresh = `${PGSQL}.new`
  rmSync(fresh, { recursive: true, force: true })
  mkdirSync(WORK, { recursive: true })

  if (process.platform === 'win32') {
    const response = await fetch(WINDOWS_PG.url)
    if (!response.ok) throw new Error(`Could not download Postgres: ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== WINDOWS_PG.sha256) throw new Error(`The Postgres download is not the one that was tested: ${sha256}`)
    const archive = path.join(WORK, 'pgsql.tar.gz')
    writeFileSync(archive, bytes)
    mkdirSync(fresh)
    // Windows's own tar. The one Git brings reads the C: in a path as the name of a computer.
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xzf', archive, '-C', fresh, '--strip-components=1'])
    rmSync(archive)
    // The one in there only runs on newer processors. See vector.sh.
    copyFileSync(path.join(import.meta.dirname, 'vector.dll'), path.join(fresh, 'lib', 'vector.dll'))
  } else {
    execFileSync('sh', [path.join(import.meta.dirname, 'postgres.sh'), fresh], { stdio: 'inherit' })
  }
  renameSync(fresh, PGSQL)
}
