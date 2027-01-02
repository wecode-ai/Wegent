import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const revision = process.argv[2]
const changed = revision ? readFileSync(0, 'utf8').split('\n') : []
const pathFor = locale => `wework/src/i18n/locales/${locale}/homeTips.json`
const locales = ['zh-CN', 'en']

function isLocalized(value, locale) {
  if (typeof value !== 'string') return false
  return locale === 'zh-CN'
    ? /\p{Script=Han}/u.test(value)
    : /[a-z]/i.test(value) && !/\p{Script=Han}/u.test(value)
}

function readCatalog(locale) {
  const path = pathFor(locale)
  const raw = revision
    ? execFileSync('git', ['show', `${revision}:${path}`], { encoding: 'utf8' })
    : readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
  const { modules, items } = JSON.parse(raw)
  if (!Array.isArray(items) || items.length < 200) {
    throw new Error(`${path} must contain at least 200 tips`)
  }

  const ids = new Set()
  const texts = new Map()
  for (const [index, item] of items.entries()) {
    const { id, module, text } = item ?? {}
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) {
      throw new Error(`${path} item ${index + 1}: missing or duplicate ID ${id}`)
    }
    ids.add(id)
    if (typeof module !== 'string' || !module.trim() || !isLocalized(modules?.[module], locale)) {
      throw new Error(`${path}: missing or incorrect module for ${id}`)
    }
    if (!isLocalized(text, locale)) {
      throw new Error(`${path}: missing or incorrect language for ${id}`)
    }
    const key = text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}]/gu, '')
    if (texts.has(key)) {
      throw new Error(`${path}: duplicate tips ${texts.get(key)} and ${id}`)
    }
    texts.set(key, id)
  }
  return items
}

function warn(message) {
  console.warn(process.env.GITHUB_ACTIONS === 'true' ? '::warning::' + message : message)
}

function checkHomeTips() {
  const touched = locales.filter(locale => changed.includes(pathFor(locale)))
  if (revision && !touched.length) {
    if (
      changed.some(
        path =>
          /^(wework\/(src|dsh|electron\/src|wecode)|packages\/collaboration\/src)\//.test(path) &&
          !/\.(test|spec|stories)\.|\/(test|__tests__)\//.test(path)
      )
    ) {
      warn(
        'Wework 首页技巧提醒：如有新增或变更的用户功能，请同步维护 wework/src/i18n/locales/{zh-CN,en}/homeTips.json。'
      )
    }
    return
  }
  const [zh, en] = locales.map(readCatalog)
  if (zh.length !== en.length) throw new Error('Home tip counts differ across locales')
  zh.forEach(({ id, module }, index) => {
    if (en[index].id !== id)
      throw new Error(`Home tip ID mismatch at ${index + 1}: ${id} / ${en[index].id}`)
    if (en[index].module !== module)
      throw new Error(`Home tip module mismatch for ${id}: ${module} / ${en[index].module}`)
  })
  if (touched.length === 1) warn('Wework 首页技巧仅修改了一种语言，请确认另一种语言仍然准确。')
  console.log(`Verified ${zh.length} bilingual Wework home tips`)
}

checkHomeTips()
