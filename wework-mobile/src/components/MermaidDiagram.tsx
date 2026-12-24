import { scheduleDiagram } from './diagramQueue'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Platform, Pressable, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import type { WebView } from 'react-native-webview'
import * as Clipboard from 'expo-clipboard'
import { showErrorAlert } from '@/services/errorAlerts'
import { ErrorNotice } from './errors/ErrorNotice'

async function loadViewer() {
  const { WebView } = await import('react-native-webview')
  const root =
    Platform.OS === 'ios'
      ? (await import('@dr.pogodin/react-native-fs')).MainBundlePath
      : '/android_asset'
  return { WebView, source: { uri: encodeURI('file://' + root + '/wework-preview/diagram.html') } }
}

let viewerModule: ReturnType<typeof loadViewer> | undefined
function getViewer() {
  return (viewerModule ??= loadViewer().catch(error => {
    viewerModule = undefined
    throw error
  }))
}

export const MermaidDiagram = memo(function MermaidDiagram({
  code,
  children,
  onCopied,
}: {
  code: string
  children: ReactNode
  onCopied?: () => void
}) {
  const { dark, colors } = useTheme()
  const webview = useRef<WebView>(null)
  const [viewer, setViewer] = useState<Awaited<ReturnType<typeof loadViewer>>>()
  const [error, setError] = useState<Error>()
  const [image, setImage] = useState('')
  const [compiling, setCompiling] = useState(false)
  const preview = useMemo(
    () =>
      image
        ? {
            html: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=10"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>body{margin:0}img{width:100vw;height:100vh;object-fit:contain;display:block}</style><img alt="Mermaid" src="${image}">`,
          }
        : undefined,
    [image]
  )
  const [source, setSource] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    getViewer().then(
      value => {
        if (active) setViewer(value)
      },
      cause => {
        if (active) setError(cause)
      }
    )
    return () => {
      active = false
    }
  }, [attempt])
  useEffect(() => {
    if (!viewer || image || error || source) return
    return scheduleDiagram(() => setCompiling(true))
  }, [viewer, image, error, source])
  useEffect(() => {
    if (!compiling || image || error || source) return
    const timer = setTimeout(() => setError(new Error('图表加载超时')), 20000)
    return () => clearTimeout(timer)
  }, [compiling, image, error, source])
  const copy = async () => {
    try {
      if (await Clipboard.setStringAsync(code)) onCopied?.()
    } catch (cause) {
      showErrorAlert(cause, { title: '无法复制图表源码' })
    }
  }
  const fail = () => setError(new Error('Mermaid 图表无法渲染'))
  return (
    <View
      style={[
        styles.card,
        { borderColor: colors.outlineVariant, backgroundColor: colors.elevation.level1 },
      ]}
    >
      <View style={styles.toolbar}>
        <Text style={{ flex: 1, color: colors.onSurfaceVariant }}>Mermaid</Text>
        {!error && (
          <Pressable
            testID="mermaid-toggle-source"
            accessibilityRole="button"
            style={styles.action}
            onPress={() => {
              setCompiling(false)
              setSource(!source)
            }}
          >
            <Text style={{ color: colors.primary }}>{source ? '图表' : '源码'}</Text>
          </Pressable>
        )}
        <Pressable
          testID="mermaid-copy"
          accessibilityRole="button"
          accessibilityLabel="复制 Mermaid 源码"
          style={styles.action}
          onPress={copy}
        >
          <Text style={{ color: colors.primary }}>复制</Text>
        </Pressable>
      </View>
      {error ? (
        <ErrorNotice
          error={error}
          title="无法显示图表"
          testID="mermaid-error"
          onRetry={() => {
            setError(undefined)
            setImage('')
            setCompiling(false)
            setSource(false)
            retry(attempt + 1)
          }}
        />
      ) : (
        !source && (
          <View style={styles.preview}>
            {viewer && (preview || compiling) && (
              <viewer.WebView
                key={preview ? 'image' : 'compiler'}
                ref={webview}
                testID="mermaid-preview"
                source={preview ?? viewer.source}
                javaScriptEnabled={!preview}
                style={styles.web}
                originWhitelist={['*']}
                allowFileAccess={false}
                allowFileAccessFromFileURLs={false}
                allowUniversalAccessFromFileURLs={false}
                javaScriptCanOpenWindowsAutomatically={false}
                setBuiltInZoomControls
                setDisplayZoomControls={false}
                onShouldStartLoadWithRequest={request =>
                  request.url === viewer.source.uri || request.url === 'about:blank'
                }
                onLoad={
                  preview
                    ? undefined
                    : () =>
                        webview.current?.injectJavaScript(
                          `window.dispatchEvent(new CustomEvent('diagram',{detail:${JSON.stringify({ code, dark })}}));true;`
                        )
                }
                onMessage={
                  preview
                    ? undefined
                    : ({ nativeEvent: { data } }) => {
                        if (
                          data.startsWith('data:image/svg+xml;charset=utf-8,') &&
                          !/["<>]/.test(data)
                        )
                          setImage(data)
                        else fail()
                      }
                }
                onError={fail}
                onRenderProcessGone={fail}
                onContentProcessDidTerminate={fail}
              />
            )}
            {!preview && <ActivityIndicator style={StyleSheet.absoluteFill} />}
          </View>
        )
      )}
      {(error || source) && children}
    </View>
  )
})

const styles = StyleSheet.create({
  card: {
    marginVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  toolbar: { flexDirection: 'row', alignItems: 'center', paddingLeft: 14, paddingRight: 6 },
  action: { minHeight: 48, minWidth: 52, alignItems: 'center', justifyContent: 'center' },
  preview: { height: 260, marginHorizontal: 8, marginBottom: 8 },
  web: { backgroundColor: 'transparent' },
})
