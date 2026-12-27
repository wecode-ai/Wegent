import { useMemo, useState, useSyncExternalStore } from 'react'
import { StyleSheet, View } from 'react-native'
import { ActivityIndicator } from 'react-native-paper'
import type { MobileVisualizationLocation } from '@/services/mobileVisualization'
import {
  CODEX_VISUALIZATION_HOST_STYLES,
  escapeHtmlAttribute,
} from '../../../../packages/chat-core/src/inline-visualization'
import { ErrorNotice } from '../errors/ErrorNotice'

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
  location,
  inline = false,
}: {
  location: MobileVisualizationLocation
  inline?: boolean
}) {
  const { title, mode, resource } = location
  const { data, status, error } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const source = useMemo(
    () => data && { html: visualizationDocument(data.fragment, title, !inline && mode === 'wide') },
    [data, title, inline, mode]
  )
  const [failure, setFailure] = useState<Error>()
  const [ready, setReady] = useState(false)
  const terminated = () => setFailure(new Error('交互预览已被系统关闭，请重试。'))
  return (
    <>
      {failure || status === 'error' ? (
        <ErrorNotice
          error={failure ?? error}
          title="无法打开交互预览"
          testID={inline ? 'markdown-visualization-error' : 'visualization-error'}
          onRetry={() => {
            setReady(false)
            setFailure(undefined)
            if (status === 'error') return resource.reload()
          }}
        />
      ) : (
        <View style={inline ? styles.inline : styles.content}>
          {data && source && status === 'ready' && (
            <data.WebView
              testID={inline ? 'markdown-visualization-preview' : 'visualization-preview'}
              nestedScrollEnabled={inline}
              accessibilityLabel={title}
              source={source}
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
            <ActivityIndicator
              pointerEvents="none"
              testID={inline ? 'markdown-visualization-loading' : 'visualization-loading'}
              style={StyleSheet.absoluteFill}
            />
          )}
        </View>
      )}
    </>
  )
}

const styles = StyleSheet.create({ content: { flex: 1 }, inline: { height: 440 } })
