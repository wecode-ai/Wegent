import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertUninstallCommandBelongs,
  assertWindowsArm64Pe,
  defaultWindowsUninstallDisplayName,
  electronBuilderNsisGuid,
  installerArguments,
  matchingWindowsUninstallEntry,
  normalizeWindowsUninstallCommand,
  parseWindowsUninstallEntries,
  parseWindowsInstallLocationEntries,
  productWindowsInstallEntries,
  windowsInstallFilePaths,
  windowsInstallLocationFromEntry,
  windowsInstallLocationLookupScript,
  windowsPeMachine,
} from './lib/windows-installer-lifecycle.mjs'

const installDirectory = 'C:\\Runner\\Temp\\wework-arm64-lifecycle'
const version = '0.6.14-beta.2'
const entry = {
  DisplayName: defaultWindowsUninstallDisplayName('WeWork', version),
  DisplayVersion: version,
  InstallLocation: installDirectory,
  UninstallString: `"${installDirectory}\\Uninstall WeWork.exe"`,
  QuietUninstallString: `"${installDirectory}\\Uninstall WeWork.exe" /S`,
}

test('normalizes quoted and unquoted Windows uninstall commands', () => {
  assert.deepEqual(normalizeWindowsUninstallCommand(entry.UninstallString), {
    executable: `${installDirectory}\\Uninstall WeWork.exe`,
    arguments: '',
  })
  assert.deepEqual(normalizeWindowsUninstallCommand(`${installDirectory}\\Uninstall.exe /S`), {
    executable: `${installDirectory}\\Uninstall.exe`,
    arguments: '/S',
  })
})

test('accepts registry JSON arrays and a single object', () => {
  assert.deepEqual(parseWindowsUninstallEntries(JSON.stringify(entry)), [entry])
  assert.deepEqual(parseWindowsUninstallEntries(JSON.stringify([entry])), [entry])
  const installLocation = {
    RegistryPath: 'HKCU:\\Software\\io.wecode.wework',
    InstallLocation: installDirectory,
  }
  assert.deepEqual(parseWindowsInstallLocationEntries(JSON.stringify(installLocation)), [
    installLocation,
  ])
  assert.deepEqual(parseWindowsInstallLocationEntries(JSON.stringify([installLocation])), [
    installLocation,
  ])
})

test('uses the branded application key for installation metadata', () => {
  const script = windowsInstallLocationLookupScript('io.example.workbench')
  assert.equal(electronBuilderNsisGuid('io.wecode.wework'), '55EB811C-998E-5DCC-A12F-3E9D70121C7F')
  assert.equal(
    electronBuilderNsisGuid('io.example.workbench'),
    '2C63600A-4C4D-5987-AF29-3C86E3C47830'
  )
  assert.match(script, /HKCU:\\Software\\2C63600A-4C4D-5987-AF29-3C86E3C47830/)
  assert.match(script, /HKLM:\\Software\\2C63600A-4C4D-5987-AF29-3C86E3C47830/)
  assert.throws(() => windowsInstallLocationLookupScript('bad\\path'), /identifier is invalid/)
})

test('requires both product and version to match', () => {
  const wrongVersion = { ...entry, DisplayVersion: '0.6.13' }
  assert.equal(
    matchingWindowsUninstallEntry([wrongVersion], {
      displayName: 'WeWork',
      displayNames: [defaultWindowsUninstallDisplayName('WeWork', version)],
      version,
    }),
    null
  )
  assert.equal(
    matchingWindowsUninstallEntry([entry], {
      displayName: 'WeWork',
      displayNames: [defaultWindowsUninstallDisplayName('WeWork', version)],
      version,
    }),
    entry
  )
})

test('detects existing installations across product versions', () => {
  assert.deepEqual(productWindowsInstallEntries([entry], 'WeWork'), [entry])
  assert.deepEqual(
    productWindowsInstallEntries([{ ...entry, DisplayName: 'WeWork 0.6.13' }], 'WeWork'),
    [{ ...entry, DisplayName: 'WeWork 0.6.13' }]
  )
  assert.deepEqual(
    productWindowsInstallEntries([{ ...entry, DisplayName: 'Other 1.0' }], 'WeWork'),
    []
  )
})

test('derives the installation directory when NSIS omits InstallLocation', () => {
  assert.equal(windowsInstallLocationFromEntry(entry), installDirectory)
  assert.equal(
    windowsInstallLocationFromEntry({ ...entry, InstallLocation: undefined }),
    installDirectory
  )
  assert.equal(
    windowsInstallLocationFromEntry({ ...entry, InstallLocation: `"${installDirectory}"` }),
    installDirectory
  )
})

test('rejects an uninstaller outside the isolated installation', () => {
  assert.doesNotThrow(() => assertUninstallCommandBelongs(entry, installDirectory))
  assert.throws(
    () =>
      assertUninstallCommandBelongs(
        { ...entry, UninstallString: '"C:\\Program Files\\WeWork\\Uninstall.exe"' },
        installDirectory
      ),
    /outside the installation directory/
  )
})

test('requires a custom absolute silent NSIS installation directory', () => {
  assert.deepEqual(installerArguments(installDirectory), ['/S', `/D=${installDirectory}`])
  assert.throws(() => installerArguments('relative\\path'), /absolute Windows directory/)
})

test('keeps every ARM64 payload beneath the installation directory', () => {
  const files = windowsInstallFilePaths({
    installLocation: installDirectory,
    executableName: 'WeWork',
    componentFiles: [`${installDirectory}\\resources\\codex\\codex.exe`],
  })
  assert.deepEqual(files, [
    `${installDirectory}\\WeWork.exe`,
    `${installDirectory}\\resources\\bin\\wegent-executor.exe`,
    `${installDirectory}\\resources\\bin\\dws.exe`,
    `${installDirectory}\\resources\\codex\\codex.exe`,
  ])
  assert.throws(
    () =>
      windowsInstallFilePaths({
        installLocation: installDirectory,
        executableName: 'WeWork',
        componentFiles: ['C:\\Runner\\Temp\\codex.exe'],
      }),
    /escapes the installation directory/
  )
})

test('accepts ARM64 PE files and rejects x64 PE files', () => {
  assert.equal(windowsPeMachine(peFixture(0xaa64)), 0xaa64)
  assert.doesNotThrow(() => assertWindowsArm64Pe(peFixture(0xaa64), 'WeWork.exe'))
  assert.throws(() => assertWindowsArm64Pe(peFixture(0x8664), 'WeWork.exe'), /not an ARM64 PE/)
})

function peFixture(machine) {
  const buffer = Buffer.alloc(128)
  buffer.write('MZ', 0, 'ascii')
  buffer.writeUInt32LE(64, 0x3c)
  buffer.write('PE\0\0', 64, 'ascii')
  buffer.writeUInt16LE(machine, 68)
  return buffer
}
