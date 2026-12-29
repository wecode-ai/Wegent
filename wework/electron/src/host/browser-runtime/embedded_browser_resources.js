;(() => {
  const { action, options, expectedUrl } = __WEWORK_RESOURCE_INPUT__
  if (location.href !== expectedUrl) return null
  if (action === 'clipboard') return clipboard(options)
  if (action === 'exportSubtitles') return subtitles(options)
  if (action === 'assets' || action === 'export') return resources(options)
  return null

  function resources({ assetTypes, contains, limit }) {
    const result = []
    const seen = new Set()
    const filter = Array.isArray(assetTypes) ? new Set(assetTypes) : null
    const text = String(contains ?? '').toLowerCase()
    const max = Math.max(1, Math.min(100, Number(limit) || 50))
    function add(url, type, title = '') {
      if (
        !url ||
        !type ||
        result.length >= max ||
        seen.has(url) ||
        url.length > 8192 ||
        (filter?.size && !filter.has(type))
      )
        return
      if (!URL.canParse(url)) return
      const value = new URL(url)
      if (
        !['http:', 'https:', 'blob:'].includes(value.protocol) ||
        value.username ||
        value.password
      )
        return
      if (value.protocol === 'blob:' && value.origin !== location.origin) return
      if (
        text &&
        !String(title + ' ' + value.pathname)
          .toLowerCase()
          .includes(text)
      )
        return
      seen.add(url)
      result.push({ url, type, title: String(title).slice(0, 200) })
    }
    if (
      document.contentType === 'application/pdf' ||
      document.querySelector('embed[type="application/pdf"][src="about:blank"]')
    ) {
      add(location.href, 'pdf', document.title)
    }
    for (const item of document.querySelectorAll(
      'img,video,audio,source,object,embed,iframe,a[href],link[rel="stylesheet"]'
    )) {
      if (result.length >= max) break
      const url = item.currentSrc || item.src || item.href || item.data
      const tag = item.localName
      const type =
        tag === 'img'
          ? 'image'
          : tag === 'link'
            ? 'style'
            : tag === 'audio' || tag === 'video'
              ? tag
              : tag === 'source' && ['video', 'audio'].includes(item.parentElement?.localName)
                ? item.parentElement.localName
                : item.type === 'application/pdf' || /\.pdf(?:[?#]|$)/i.test(url)
                  ? 'pdf'
                  : null
      add(url, type, item.alt || item.title || (tag === 'a' ? item.textContent?.slice(0, 200) : ''))
      if (tag === 'video' && item.poster) add(item.poster, 'image', item.title)
    }
    if (result.length < max)
      for (const { name, initiatorType } of performance.getEntriesByType('resource')) {
        if (result.length >= max) break
        if (/\.(woff2?|ttf|otf)(?:[?#]|$)/i.test(name)) add(name, 'font')
        else if (initiatorType === 'css' && /\.(png|jpe?g|webp|avif|svg|gif)(?:[?#]|$)/i.test(name))
          add(name, 'image')
      }
    return {
      items: result,
      pdf:
        document.contentType === 'application/pdf' ||
        !!document.querySelector('embed[type="application/pdf"][src="about:blank"]'),
    }
  }

  // Read one already available track. Never enable a track, play media or open a panel.
  function subtitles({ language, allowSource, maxBytes, maxCues }) {
    const players = document.querySelectorAll('video,audio')
    if (players.length > 64) return { error: 'subtitle_limit' }
    const candidates = []
    let count = 0
    for (const player of players) {
      const tracks = player.textTracks
      if (!tracks?.length) continue
      count += tracks.length
      if (count > 128) return { error: 'subtitle_limit' }
      const elements = new Map()
      for (const node of player.querySelectorAll(':scope > track[src]')) {
        elements.set(node.track, node)
      }
      for (let i = 0; i < tracks.length; i++) {
        const track = tracks[i]
        if (track.kind !== 'captions' && track.kind !== 'subtitles') continue
        const node = elements.get(track)
        const cues = track.cues
        const source = !cues?.length && allowSource && trackSource(node)
        if (!cues?.length && !source) continue
        candidates.push({
          language: trackLanguage(track.language),
          priority: track.mode === 'showing' ? 2 : node?.default ? 1 : 0,
          cues,
          source,
        })
      }
    }
    const panel = transcriptPanel()
    if (panel) candidates.push(panel)
    if (!candidates.length) return { error: 'subtitles_unavailable' }
    const chosen = chooseTrack(candidates, language)
    if (chosen.error) return chosen
    if (chosen.source) return { source: chosen.source, language: chosen.language }
    return collectCues(chosen, maxBytes, maxCues)
  }

  function collectCues(chosen, maxBytes, maxCues) {
    const cues = chosen.panel
      ? chosen.panel.querySelectorAll(
          'ytd-transcript-segment-renderer,transcript-segment-view-model'
        )
      : chosen.cues
    if (cues.length > maxCues) return { error: 'subtitle_limit' }
    const rows = []
    const encoder = new TextEncoder()
    for (let i = 0; i < cues.length; i++) {
      const cue = chosen.panel ? transcriptCue(cues[i], rows.at(-1)) : cues[i]
      if (!cue) continue
      const { startTime, endTime, text } = cue
      if (typeof text !== 'string') return { error: 'invalid_subtitles' }
      if (text.length > maxBytes) return { error: 'subtitle_limit' }
      maxBytes -= encoder.encode(text).byteLength
      if (maxBytes < 0) return { error: 'subtitle_limit' }
      rows.push({ start: startTime, end: endTime, text })
    }
    if (!rows.length) return { error: 'subtitles_unavailable' }
    return { language: chosen.language, cues: rows, transcript: !!chosen.panel }
  }

  function trackSource(node) {
    if (!node?.getAttribute('src')?.trim() || node.src.length > 8192 || !URL.canParse(node.src))
      return null
    const url = new URL(node.src)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== location.origin ||
      url.username ||
      url.password
    )
      return null
    return url.href
  }

  function trackLanguage(value) {
    if (!value || value.length > 63) return 'und'
    try {
      return Intl.getCanonicalLocales(value)[0] || 'und'
    } catch {
      return 'und'
    }
  }

  function chooseTrack(candidates, language) {
    if (language) {
      const exact = candidates.filter(item => item.language.toLowerCase() === language)
      candidates = exact.length
        ? exact
        : candidates.filter(item => item.language.toLowerCase().startsWith(language + '-'))
    }
    if (!candidates.length) return { error: 'subtitle_language_unavailable' }
    const priority = Math.max(...candidates.map(item => item.priority))
    const preferred = candidates.filter(item => item.priority === priority)
    return preferred.length === 1 ? preferred[0] : { error: 'ambiguous_subtitles' }
  }

  function visibleText(element) {
    return (
      element &&
      !element.closest('[hidden],[aria-hidden="true"]') &&
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
  }

  function transcriptPanel() {
    if (
      location.protocol !== 'https:' ||
      location.pathname !== '/watch' ||
      !['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(location.host)
    )
      return null
    const panel = document.querySelector(
      'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"][visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]'
    )
    if (!visibleText(panel)) return null
    const lang = panel.querySelector('ytd-transcript-renderer[lang]')?.lang || panel.lang
    return { panel, language: trackLanguage(lang), priority: 1 }
  }

  // YouTube renders start times only. Use the next displayed boundary for each
  // segment and a short closing interval for the last one.
  function transcriptCue(segment, previous) {
    const time = segment.querySelector('.segment-timestamp,.ytwTranscriptSegmentViewModelTimestamp')
    const body = segment.querySelector('.segment-text,.ytwTranscriptSegmentViewModelText')
    if (!visibleText(time) || !visibleText(body)) return null
    const match = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)$/.exec(time.innerText.trim())
    if (!match) return {}
    const startTime = Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3])
    if (previous && previous.start < startTime) previous.end = startTime
    return { startTime, endTime: startTime + 5, text: body.innerText }
  }

  function clipboard({ operation, text, html, pngBase64 }) {
    const field = document.activeElement
    if (
      field?.matches(
        'input[type="password"],[autocomplete*="password"],[autocomplete*="one-time-code"],[autocomplete^="cc-"]'
      )
    )
      return { error: 'sensitive_input' }
    const input = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
    if (operation === 'copy') {
      if (input && field.selectionStart !== null)
        return { text: field.value.slice(field.selectionStart, field.selectionEnd) }
      const selection = getSelection()
      if (!selection?.rangeCount || selection.isCollapsed) return { error: 'empty_selection' }
      const range = selection.getRangeAt(0)
      const selected = selection.toString()
      if (selected.length > 131072) return { error: 'clipboard_too_large' }
      const wrapper = document.createElement('div')
      wrapper.append(range.cloneContents())
      return { text: selected, html: cleanMarkup(wrapper) }
    }
    if (!(field?.isContentEditable || (input && !field.disabled && !field.readOnly)))
      return { error: 'focus_an_editable_field' }
    const data = new DataTransfer()
    if (typeof text === 'string') data.setData('text/plain', text)
    if (html) {
      const template = document.createElement('template')
      template.innerHTML = html
      html = cleanMarkup(template.content)
      data.setData('text/html', html)
    }
    if (pngBase64) {
      const bytes = Uint8Array.from(atob(pngBase64), ch => ch.charCodeAt(0))
      data.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }))
    }
    const dispatched = field.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    )
    if (!dispatched) return { ok: true, handledByPage: true, verified: false }
    if (!field.isConnected || document.activeElement !== field) return { error: 'focus_changed' }
    if (html && field.isContentEditable)
      return { ok: document.execCommand('insertHTML', false, html) }
    if (typeof text === 'string') return { ok: document.execCommand('insertText', false, text) }
    return { error: 'paste_unsupported' }
  }
  function cleanMarkup(root) {
    const safe = document.createElement('div')
    const allowed = new Set(
      'p div br b strong em i s u pre code ol ul li blockquote h1 h2 h3 h4 span sub sup table tr td th tbody'.split(
        ' '
      )
    )
    let count = 0
    function copy(node, parent, depth) {
      if (++count > 4096 || depth > 50) throw new Error('Clipboard selection is too large.')
      if (node.nodeType === Node.TEXT_NODE) {
        parent.append(document.createTextNode(node.textContent))
        return
      }
      if (
        node.nodeType !== Node.ELEMENT_NODE ||
        ['script', 'style', 'iframe', 'object', 'form', 'input', 'textarea', 'template'].includes(
          node.localName
        )
      )
        return
      let target = parent
      if (allowed.has(node.localName)) {
        target = document.createElement(node.localName)
        parent.append(target)
      }
      for (const child of node.childNodes) copy(child, target, depth + 1)
    }
    for (const child of root.childNodes) copy(child, safe, 0)
    return safe.innerHTML
  }
})()
