import { useMemo, useState, useSyncExternalStore } from 'react'
import { StyleSheet, View } from 'react-native'
import { ActivityIndicator } from 'react-native-paper'
import { createAsyncResource } from '../../../../packages/chat-core/src/async-resource'
import {
  CODEX_VISUALIZATION_HOST_STYLES,
  escapeHtmlAttribute,
} from '../../../../packages/chat-core/src/inline-visualization'
import { readMobileVisualization } from '@/services/mobileVisualization'
import type { RuntimeApi } from '@/services/runtimeApi'
import { ErrorNotice } from '../errors/ErrorNotice'
import { FileBrowserHeader } from './FileBrowserChrome'
import type { FileLocation } from './FileBrowserModal'

type VisualizationLocation = Extract<FileLocation, { kind: 'visualization' }>

// Keep untrusted HTML in an opaque origin. Neither the outer page nor its frame needs a native bridge.
function visualizationDocument(fragment: string, title: string, wide: boolean) {
  const viewport = wide ? 'width=1024' : 'width=device-width,initial-scale=1'
  const frame = `<!doctype html><html><head><meta charset="utf-8">
    <style>${CODEX_VISUALIZATION_HOST_STYLES}</style>
    </head><body>${fragment}</body></html>`
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="${viewport},maximum-scale=5">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'">
    <style>:root{color-scheme:light dark}html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%}</style>
    </head><body><iframe title="${escapeHtmlAttribute(title)}" sandbox="allow-scripts"
    srcdoc="${escapeHtmlAttribute(frame)}"></iframe></body></html>`
}

export function MobileVisualizationPreview({
  api,
  location,
  onClose,
}: {
  api: RuntimeApi
  location: VisualizationLocation
  onClose: () => void
}) {
  const { target, path, mode } = location
  const title = location.title ?? path.split(/[\\/]/).at(-1)!
  const resource = useMemo(
    () =>
      createAsyncResource(path, async signal => {
        const [{ WebView }, fragment] = await Promise.all([
          import('react-native-webview'),
          readMobileVisualization(api, target, path, signal),
        ])
        return {
          WebView,
          source: { html: visualizationDocument(fragment, title, mode === 'wide') },
        }
      }),
    [api, target, path, title, mode]
  )
  const { data, status, error } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const [failure, setFailure] = useState<Error>()
  const [ready, setReady] = useState(false)
  const terminated = () => setFailure(new Error('交互预览已被系统关闭，请重试。'))
  return (
    <>
      <FileBrowserHeader title={title} path={path} onClose={onClose} actions={[]} />
      {failure || status === 'error' ? (
        <ErrorNotice
          error={failure ?? error}
          title="无法打开交互预览"
          testID="visualization-error"
          onRetry={() => {
            setReady(false)
            setFailure(undefined)
            return resource.reload()
          }}
        />
      ) : (
        <View style={styles.content}>
          {data && status === 'ready' && (
            <data.WebView
              testID="visualization-preview"
              accessibilityLabel={title}
              source={data.source}
              originWhitelist={['*']}
              onShouldStartLoadWithRequest={({ url }) => /^about:(blank|srcdoc)(#|$)/.test(url)}
              javaScriptEnabled
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              javaScriptCanOpenWindowsAutomatically={false}
              domStorageEnabled={false}
              sharedCookiesEnabled={false}
              thirdPartyCookiesEnabled={false}
              geolocationEnabled={false}
              setBuiltInZoomControls
              setDisplayZoomControls={false}
              onLoad={() => setReady(true)}
              onError={({ nativeEvent }) => setFailure(new Error(nativeEvent.description))}
              onRenderProcessGone={terminated}
              onContentProcessDidTerminate={terminated}
            />
          )}
          {!ready && (
            <ActivityIndicator testID="visualization-loading" style={StyleSheet.absoluteFill} />
          )}
        </View>
      )}
    </>
  )
}

const styles = StyleSheet.create({ content: { flex: 1 } })
