import { useCallback, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { StyleSheet, View } from 'react-native'
import { ActivityIndicator } from 'react-native-paper'
import type { WebViewNavigation } from 'react-native-webview'
import type { MobileVisualizationLocation } from '@/services/mobileVisualization'
import {
  INITIAL_VISUALIZATION_HEIGHT,
  MAX_VISUALIZATION_HEIGHT,
  visualizationFrameHeight,
} from '../../../../packages/chat-core/src/inline-visualization'
import { ErrorNotice } from '../errors/ErrorNotice'
import { inlineHeightFromUrl, visualizationDocument } from './visualizationDocument'

export function MobileVisualizationPreview({
  location,
  inline = false,
}: {
  location: MobileVisualizationLocation
  inline?: boolean
}) {
  const { title, mode, resource } = location
  const { data, status, error } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const id = useId()
  const [height, setHeight] = useState(INITIAL_VISUALIZATION_HEIGHT)
  const overflow = inline && height > MAX_VISUALIZATION_HEIGHT
  const resize = useCallback(({ url }: WebViewNavigation) => {
    const next = inlineHeightFromUrl(url)
    if (next !== undefined) setHeight(next)
  }, [])
  const source = useMemo(
    () =>
      data && {
        html: visualizationDocument(
          data.fragment,
          title,
          !inline && mode === 'wide',
          inline ? id : undefined
        ),
      },
    [data, title, inline, mode, id]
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
        <View style={inline ? { height: visualizationFrameHeight(height) } : styles.content}>
          {data && source && status === 'ready' && (
            <data.WebView
              testID={inline ? 'markdown-visualization-preview' : 'visualization-preview'}
              style={styles.web}
              scrollEnabled={!inline || overflow}
              nestedScrollEnabled={false}
              onNavigationStateChange={inline ? resize : undefined}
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

const styles = StyleSheet.create({ content: { flex: 1 }, web: { backgroundColor: 'transparent' } })
