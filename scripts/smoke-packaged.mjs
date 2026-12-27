// Installs the packaged app the way a user would (from the DMG or the NSIS installer in dist/) into a temporary
// folder and runs it with --smoke. Exits 0 only if the app does.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, globSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function only(pattern) {
  const found = globSync(pattern)
  if (found.length !== 1) throw new Error(`Expected one ${pattern}, found ${found.length}`)
  return found[0]
}

const installers = {
  darwin(dir) {
    const mount = join(dir, 'dmg')
    execFileSync('hdiutil', ['attach', only('dist/*.dmg'), '-nobrowse', '-readonly', '-mountpoint', mount])
    try {
      cpSync(join(mount, 'Winnow.app'), join(dir, 'Winnow.app'), { recursive: true, verbatimSymlinks: true })
    } finally {
      execFileSync('hdiutil', ['detach', mount, '-force'])
    }
    return join(dir, 'Winnow.app/Contents/MacOS/Winnow')
  },
  win32(dir) {
    const target = join(dir, 'app')
    execFileSync(only('dist/*.exe'), ['/S', `/D=${target}`])
    return join(target, 'Winnow.exe')
  },
}

const install = installers[process.platform]
if (!install) throw new Error(`No packaged app for ${process.platform}`)

const dir = mkdtempSync(join(tmpdir(), 'winnow-smoke-'))
const executable = install(dir)
console.log(`Running ${executable} --smoke`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const { status, signal, error } = spawnSync(executable, ['--smoke'], { env, stdio: 'inherit', timeout: 120_000 })
if (status !== 0) console.error(`Smoke test failed: ${error?.message ?? `exit code ${status}, signal ${signal}`}`)
rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
process.exit(status === 0 ? 0 : 1)
