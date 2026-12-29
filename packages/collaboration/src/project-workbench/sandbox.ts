// This document is constant host code, never markup from a package. The frame
// owns every Blob URL so that neither a script nor an SVG can inherit the host
// origin. All URLs are released with the frame's document.
const bootstrap = String.raw`
(() => {
  'use strict'
  const nonce = new URLSearchParams(location.hash.slice(1)).get('wegentNonce')
  if (window === parent || window.origin !== 'null' || !nonce) return
  const scriptNonce = document.currentScript.nonce
  const channel = new MessageChannel()
  const control = channel.port1
  const fail = () => control.postMessage('invalid')
  const text = new TextDecoder('utf-8', { fatal: true })

  function render({ entry, files }) {
    const urls = new Map()
    const imports = Object.create(null)
    function resource(path, ref) {
      if (!ref || ref.startsWith('#') || ref.startsWith('data:')) return ref
      const url = new URL(ref, 'bundle:///' + path)
      if (url.protocol !== 'bundle:' || url.host) return ''
      const target = url.pathname.slice(1)
      const asset = files.get(target)
      if (!asset) return ''
      if (!urls.has(target)) {
        // Mark in progress first to terminate cyclic CSS imports.
        urls.set(target, '')
        const bytes = asset.type === 'text/css'
          ? css(target, text.decode(asset.data)) : asset.data
        urls.set(target, URL.createObjectURL(new Blob([bytes], { type: asset.type })))
      }
      return urls.get(target) + url.hash
    }
    // Consume comments, strings and malformed URLs once. Never search the
    // entire remaining stylesheet for each unmatched url( in untrusted CSS.
    function css(path, source) {
      const tokens = /\/\*|["']|url\(\s*|@import\s+(?=["'])/gi
      const pieces = []
      let start = 0
      let match
      while ((match = tokens.exec(source))) {
        const token = match[0]
        if (token === '/*') {
          const end = source.indexOf('*/', tokens.lastIndex)
          if (end < 0) break
          tokens.lastIndex = end + 2
          continue
        }
        const literal = token.length === 1
        const imported = token[0] === '@'
        let pos = tokens.lastIndex
        const quote = literal ? token : (source[pos] === '"' || source[pos] === "'") ? source[pos++] : ''
        const begin = pos
        while (pos < source.length) {
          if (source[pos] === '\\') pos += 2
          else if (quote ? source[pos] === quote : source[pos] === ')') break
          else pos++
        }
        if (pos >= source.length) break
        const ref = source.slice(begin, pos).trim()
        if (quote) pos++
        tokens.lastIndex = pos
        if (literal) continue
        if (!imported) {
          while (pos < source.length && /\s/.test(source[pos])) pos++
          if (source[pos] !== ')') continue
          tokens.lastIndex = ++pos
        }
        pieces.push(source.slice(start, match.index), imported ? '@import ' : '',
          'url(', JSON.stringify(resource(path, ref)), ')')
        start = pos
      }
      if (!pieces.length) return source
      pieces.push(source.slice(start))
      return pieces.join('')
    }

    for (const [path, file] of files) {
      if (file.type === 'text/javascript' || file.type === 'application/json')
        imports[file.alias] = resource(path, '/' + path)
    }
    const map = document.createElement('script')
    map.type = 'importmap'
    map.nonce = scriptNonce
    map.textContent = JSON.stringify({ imports })
    document.head.append(map)

    const doc = new DOMParser().parseFromString(text.decode(files.get(entry).data), 'text/html')
    for (const node of doc.querySelectorAll('base, meta[http-equiv], iframe, object, embed, link:not([rel="stylesheet"])'))
      node.remove()
    for (const node of doc.querySelectorAll('link[href],img[src],source[src],image[href]')) {
      const key = node.hasAttribute('src') ? 'src' : 'href'
      const url = resource(entry, node.getAttribute(key))
      if (url) node.setAttribute(key, url)
      else node.removeAttribute(key)
    }
    for (const node of doc.querySelectorAll('style')) node.textContent = css(entry, node.textContent)
    for (const node of doc.querySelectorAll('[style]')) node.setAttribute('style', css(entry, node.getAttribute('style')))
    const scripts = []
    for (const node of doc.querySelectorAll('script')) {
      const src = node.getAttribute('src')
      if (!src) continue
      const url = resource(entry, src)
      if (!url || !url.startsWith('blob:')) throw Error('Missing script')
      const script = document.createElement('script')
      script.type = node.type
      script.async = node.hasAttribute('async')
      script.src = url
      script.onerror = fail
      scripts.push(script)
      node.remove()
    }
    document.documentElement.lang = doc.documentElement.lang
    document.documentElement.className = doc.documentElement.className
    document.head.append(...doc.head.childNodes)
    document.body.replaceWith(doc.body)
    for (const script of scripts) document.body.append(script)
  }

  control.onmessage = ({ data }) => {
    control.onmessage = ({ data, ports }) => {
      if (data.type !== 'wegent.workbench.connect' || data.nonce !== nonce || !ports[0]) return
      // Deliver the SDK's window event only inside the document which opened
      // this port. A navigation cannot receive the capability or the context.
      window.dispatchEvent(new MessageEvent('message', { source: parent, data, ports }))
      control.close()
    }
    try { render(data) } catch { fail() }
  }
  parent.postMessage({ type: 'wegent.workbench.bootstrap', protocolMajor: 1, nonce }, '*', [channel.port2])
})()
`

export function sandboxUrl(nonce: string) {
  if (!/^[a-f0-9]{48}$/.test(nonce)) throw new Error('INVALID_BUNDLE')
  const policy = [
    "default-src 'none'",
    "script-src 'nonce-" + nonce + "' blob:",
    "style-src blob: 'unsafe-inline'",
    'img-src blob: data:',
    'font-src blob:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "connect-src 'none'",
    "object-src 'none'",
  ].join('; ')
  const page =
    '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    policy +
    '">' +
    '<body><script nonce="' +
    nonce +
    '">' +
    bootstrap +
    '</script>'
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(page) + '#wegentNonce=' + nonce
}
