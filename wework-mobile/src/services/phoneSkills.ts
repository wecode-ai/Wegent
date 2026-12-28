import type { LocalRuntime } from './localRuntime'
export { listSkills, toggleSkill, type Skill } from './phoneSkillInventory'

export interface CommunitySkill {
  owner: string
  slug: string
  displayName: string
  summary: string
  version?: string
}
const hub = 'https://clawhub.ai/api/v1'
const maxBytes = 1024 * 1024

export function githubSkillUrl(input: string) {
  const url = new URL(input.includes('://') ? input : 'https://' + input)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    !url.pathname.endsWith('/SKILL.md')
  )
    throw new Error('请提供公开的 GitHub 技能文件链接。')
  if (url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/blob\/.+\/SKILL\.md$/.test(url.pathname)) {
    url.hostname = 'raw.githubusercontent.com'
    url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/')
  }
  if (url.hostname !== 'raw.githubusercontent.com') throw new Error('请提供 GitHub 文件链接。')
  url.search = ''
  url.hash = ''
  return url.toString()
}

async function getText(url: string, signal: AbortSignal) {
  const { fetch } = await import('expo/fetch')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  if (signal.aborted) cancel()
  signal.addEventListener('abort', cancel)
  const timeout = setTimeout(cancel, 15000)
  try {
    const response = await fetch(url, { signal: controller.signal, credentials: 'omit' })
    if (!response.ok || !response.body) throw new Error('获取技能失败，请检查链接或稍后重试。')
    const reader = response.body.getReader()
    let length = 0
    const decoder = new TextDecoder()
    const chunks: string[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        cancel()
        throw new Error('技能文件超过 1 MB。')
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
  }
}

export async function communitySkills(
  query: string,
  signal: AbortSignal
): Promise<CommunitySkill[]> {
  const path = query
    ? '/search?limit=25&q=' + encodeURIComponent(query)
    : '/skills?limit=25&sort=downloads'
  const body = JSON.parse(await getText(hub + path, signal))
  const items = query ? body.results : body.items
  if (!Array.isArray(items)) throw new Error('无法读取技能社区目录。')
  return items.flatMap(item => {
    if (typeof item?.slug !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(item.slug)) return []
    if (typeof item.ownerHandle !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(item.ownerHandle))
      return []
    const version = item.version ?? item.latestVersion?.version
    return [
      {
        owner: item.ownerHandle,
        slug: item.slug,
        displayName: typeof item.displayName === 'string' ? item.displayName : item.slug,
        summary: typeof item.summary === 'string' ? item.summary : '',
        version: typeof version === 'string' ? version : undefined,
      },
    ]
  })
}

export function downloadSkill(source: string | CommunitySkill, signal: AbortSignal) {
  const url =
    typeof source === 'string'
      ? githubSkillUrl(source.trim())
      : hub +
        '/skills/' +
        encodeURIComponent(source.slug) +
        '/file?path=SKILL.md&ownerHandle=' +
        encodeURIComponent(source.owner) +
        (source.version ? '&version=' + encodeURIComponent(source.version) : '')
  return getText(url, signal)
}

export async function skillManifest(content: string) {
  if (new TextEncoder().encode(content).length > maxBytes || content.includes('\0'))
    throw new Error('请使用 1 MB 以内的文本技能文件。')
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]+)$/.exec(content)
  if (!match || !match[2].trim()) throw new Error('技能需要 YAML 头部和正文。')
  const { parse } = await import('yaml')
  let metadata
  try {
    metadata = parse(match[1], { maxAliasCount: 0 })
  } catch {
    throw new Error('技能的 YAML 头部格式不正确。')
  }
  const { name, description } = metadata ?? {}
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
    throw new Error('名称应为小写字母、数字和连字符，最长 64 个字符。')
  if (typeof description !== 'string' || !description.trim())
    throw new Error('请在技能头部填写 description。')
  return { name, description, content }
}

export async function installSkill(
  runtime: LocalRuntime,
  manifest: Awaited<ReturnType<typeof skillManifest>>
) {
  const guard = runtime.createRequestGuard(runtime.status.deviceId!)
  const [{ File, Paths }, { randomUUID }] = await Promise.all([
    import('expo-file-system'),
    import('expo-crypto'),
  ])
  const file = new File(Paths.cache, randomUUID() + '.md')
  guard()
  try {
    file.create()
    file.write(manifest.content)
    await runtime.installSkill(file.uri, manifest.name)
  } finally {
    if (file.exists) file.delete()
  }
}
