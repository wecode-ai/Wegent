import { renderDiagramArtifact } from '../../packages/collaboration/src/markdown/renderDiagramArtifact'

const host = window as Window & {
  ReactNativeWebView?: { postMessage(value: string): void }
}
const notify = (status: string) => host.ReactNativeWebView?.postMessage(status)

window.addEventListener(
  'diagram',
  async event => {
    const { code, dark } = (event as CustomEvent).detail
    try {
      const artifact = await renderDiagramArtifact(
        document,
        {
          code,
          kind: 'mermaid',
          theme: dark ? 'dark' : 'light',
        },
        () => true
      )
      if (!artifact) return
      const image = new Image()
      image.onload = () => notify(artifact.src)
      image.onerror = () => notify('error')
      image.src = artifact.src
      document.body.replaceChildren(image)
    } catch {
      notify('error')
    }
  },
  { once: true }
)
