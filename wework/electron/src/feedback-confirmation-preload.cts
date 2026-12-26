const { ipcRenderer } = require('electron') as typeof import('electron')

// Only this isolated window receives the review. Never interpret report text as markup.
ipcRenderer.once('feedback:review', (_event, fields: Record<string, string>) => {
  const decide = (accepted: boolean) => ipcRenderer.send('feedback:decision', accepted)
  const { close, ...labels } = fields
  for (const [id, value] of Object.entries(labels)) {
    document.getElementById(id)!.textContent = value
  }
  const dismiss = document.getElementById('close')!
  dismiss.setAttribute('aria-label', close)
  dismiss.onclick = () => decide(false)
  document.getElementById('cancel')!.onclick = () => decide(false)
  document.getElementById('submit')!.onclick = event => {
    if (event.isTrusted) decide(true)
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') decide(false)
  })
  document.title = fields.heading
  document.getElementById('cancel')!.focus()
  const height = ['header', 'article', 'dl', 'footer'].reduce((sum, selector) => {
    const element = document.querySelector(selector)!
    const style = getComputedStyle(element)
    return (
      sum +
      element.getBoundingClientRect().height +
      parseFloat(style.marginTop) +
      parseFloat(style.marginBottom)
    )
  }, 0)
  ipcRenderer.send('feedback:ready', Math.ceil(height) + 2)
})
