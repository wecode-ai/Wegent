import { execFileSync } from 'node:child_process'

const infoPlist = process.argv[2]
if (!infoPlist) throw new Error('Expected the built Info.plist path')

const configuredHost =
  process.env.WEWORK_POSTHOG_HOST?.trim() ||
  process.env.EXPO_PUBLIC_WEWORK_POSTHOG_HOST?.trim()
if (!configuredHost) process.exit(0)

const url = new URL(configuredHost)
if (url.protocol !== 'http:') process.exit(0)

const domain = url.hostname
if (!domain) throw new Error('PostHog host must include a hostname')

const plistBuddy = '/usr/libexec/PlistBuddy'
const exceptionPath = `:NSAppTransportSecurity:NSExceptionDomains:${domain}`

function setValue(command) {
  try {
    execFileSync(plistBuddy, ['-c', command, infoPlist], { stdio: 'pipe' })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Unable to configure PostHog App Transport Security: ${detail}`)
  }
}

try {
  execFileSync(plistBuddy, ['-c', 'Print :NSAppTransportSecurity', infoPlist], { stdio: 'pipe' })
} catch {
  setValue('Add :NSAppTransportSecurity dict')
}

try {
  execFileSync(plistBuddy, ['-c', 'Print :NSAppTransportSecurity:NSExceptionDomains', infoPlist], {
    stdio: 'pipe',
  })
} catch {
  setValue('Add :NSAppTransportSecurity:NSExceptionDomains dict')
}

try {
  execFileSync(plistBuddy, ['-c', `Print ${exceptionPath}`, infoPlist], { stdio: 'pipe' })
} catch {
  setValue(`Add ${exceptionPath} dict`)
}

const insecureLoadsPath = `${exceptionPath}:NSExceptionAllowsInsecureHTTPLoads`
try {
  execFileSync(plistBuddy, ['-c', `Print ${insecureLoadsPath}`, infoPlist], { stdio: 'pipe' })
  setValue(`Set ${insecureLoadsPath} true`)
} catch {
  setValue(`Add ${insecureLoadsPath} bool true`)
}
