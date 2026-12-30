declare const __BROWSER_ANNOTATION_COPY__: Record<string, Record<string, string>>
let language = 'en'
export function setAnnotationLocale(locale: string) {
  language = locale.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
}
export function copy(key: string) {
  return __BROWSER_ANNOTATION_COPY__[language][key]
}
