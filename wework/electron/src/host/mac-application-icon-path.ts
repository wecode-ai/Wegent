import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

const SYSTEM_APPLICATION_ROOTS = [
  '/Applications',
  '/System/Applications',
  '/System/Library/CoreServices',
] as const

interface MacApplicationPathOptions {
  homeDirectory: string
  allowedRoots?: readonly string[]
}

export async function resolveAllowedMacApplicationPath(
  path: string,
  options: MacApplicationPathOptions
): Promise<string | null> {
  try {
    const realApplicationPath = await realpath(path)
    const applicationStat = await stat(realApplicationPath)
    if (!applicationStat.isDirectory()) return null

    const configuredRoots = options.allowedRoots ?? [
      ...SYSTEM_APPLICATION_ROOTS,
      join(options.homeDirectory, 'Applications'),
    ]
    const allowedRoots = await Promise.all(
      configuredRoots.map(async root => {
        try {
          return await realpath(root)
        } catch {
          return resolve(root)
        }
      })
    )
    return allowedRoots.some(root => isPathInside(root, realApplicationPath))
      ? realApplicationPath
      : null
  } catch {
    return null
  }
}

export async function resolveContainedMacBundleFilePath(
  applicationPath: string,
  ...segments: string[]
): Promise<string | null> {
  try {
    const realApplicationPath = await realpath(applicationPath)
    const realFilePath = await realpath(join(realApplicationPath, ...segments))
    const fileStat = await stat(realFilePath)
    return fileStat.isFile() && isPathInside(realApplicationPath, realFilePath)
      ? realFilePath
      : null
  } catch {
    return null
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relativePath = relative(resolve(root), resolve(candidate))
  return (
    relativePath === '' ||
    (!relativePath.startsWith('../') && relativePath !== '..' && !isAbsolute(relativePath))
  )
}
