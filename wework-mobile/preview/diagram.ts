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
      if (!artifact) return notify('error')
      const image = new Image()
      image.src = artifact.src
      await image.decode()
      notify(artifact.src)
    } catch {
      notify('error')
    }
  },
  { once: true }
)
