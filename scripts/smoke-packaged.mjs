// Unpacks the packaged app (from the DMG or the MSI in dist/) into a temporary folder and runs it with --smoke. Leaves
// an installed Winnow alone. Exits 0 only if the app does, and if the license files are where the notices say.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CREDITED_AS_LGPL, creditedAsLgpl } from './sources/sources.ts'

function only(pattern) {
  const found = globSync(pattern)
  if (found.length !== 1) throw new Error(`Expected one ${pattern}, found ${found.length}`)
  return found[0]
}

const unpackers = {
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
    const msi = resolve(only('dist/*.msi'))
    const binaries = msiBinaries(msi)
    if (binaries.length > 0) throw new Error(`The installer has programs of its own: ${binaries.join(', ')}`)
    // Not /i: that would replace the user's installed Winnow. /a only unpacks the files, and registers nothing.
    const target = join(dir, 'app')
    execFileSync('msiexec', ['/a', msi, '/qn', '/norestart', `TARGETDIR=${target}`])
    return join(target, 'winnow', 'Winnow.exe')
  },
}

/** What an MSI has to run while it installs, such as plug-ins. The files that it installs aren't among these. */
function msiBinaries(msi) {
  const script = `
    $ErrorActionPreference = 'Stop'
    $installer = New-Object -ComObject WindowsInstaller.Installer
    function Call($object, $name, $kind, $values) { $object.GetType().InvokeMember($name, $kind, $null, $object, $values) }
    $db = Call $installer 'OpenDatabase' 'InvokeMethod' @($env:MSI, 0)
    function Names($query) {
      $view = Call $db 'OpenView' 'InvokeMethod' @($query)
      Call $view 'Execute' 'InvokeMethod' $null | Out-Null
      while ($record = Call $view 'Fetch' 'InvokeMethod' $null) { Call $record 'StringData' 'GetProperty' @(1) }
    }
    $tables = @(Names 'SELECT Name FROM _Tables')
    if ($tables -notcontains 'File') { throw 'Could not read the tables' }
    if ($tables -contains 'Binary') { Names 'SELECT Name FROM Binary' }`
  const options = { encoding: 'utf8', env: { ...process.env, MSI: msi } }
  return execFileSync('powershell', ['-NoProfile', '-Command', script], options).split(/\r?\n/).filter(Boolean)
}

const unpack = unpackers[process.platform]
if (!unpack) throw new Error(`No packaged app for ${process.platform}`)

/** From the app's resources: what THIRD-PARTY-NOTICES.txt names. */
const licenseFiles = {
  darwin: [
    'LICENSE.electron.txt',
    'LICENSES.chromium.html',
    'app.asar.unpacked/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.8.dylib',
  ],
  win32: [
    '../LICENSE.electron.txt',
    '../LICENSES.chromium.html',
    'app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
    'app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-cpp-8.18.8.dll',
  ],
}[process.platform].concat(
  ['LICENSE.txt', 'THIRD-PARTY-NOTICES.txt', ...globSync('*.txt', { cwd: 'licenses' })].map((file) => `licenses/${file}`),
  'app.asar.unpacked/node_modules/libheif-js/libheif-wasm/libheif-bundle.js',
)

const dir = mkdtempSync(join(tmpdir(), 'winnow-smoke-'))
const executable = unpack(dir)
const resources = join(dirname(executable), process.platform === 'darwin' ? '../Resources' : 'resources')
const missing = licenseFiles.filter((file) => !existsSync(join(resources, file)))
if (missing.length > 0) console.error(`Not in the resources of the app: ${missing.join(', ')}`)
const credits = readFileSync(join(resources, licenseFiles.find((file) => file.endsWith('LICENSES.chromium.html'))), 'utf8')
const unknown = creditedAsLgpl(credits).filter((part) => !(part in CREDITED_AS_LGPL))
if (unknown.length > 0) console.error(`Parts of Electron that may need their source in the release: ${unknown.join(', ')}`)
if (missing.length === 0) console.log(`All ${licenseFiles.length} license files and replaceable libraries are there`)
console.log(`Running ${executable} --smoke`)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
// Its own data folder, because an installed Winnow may be using the default one.
const args = ['--smoke', `--user-data-dir=${join(dir, 'data')}`]
const { status, signal, error } = spawnSync(executable, args, { env, stdio: 'inherit', timeout: 120_000 })
if (status !== 0) console.error(`Smoke test failed: ${error?.message ?? `exit code ${status}, signal ${signal}`}`)
rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
process.exit(status === 0 && missing.length === 0 && unknown.length === 0 ? 0 : 1)
