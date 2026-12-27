import { useMemo, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Image, Pressable, StyleSheet, View } from 'react-native'
import type { GeneratedImageArtifact } from '@/domain/messagePresentation'
import type { Attachment } from '@/types/runtime'
import { ErrorNotice } from './errors/ErrorNotice'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { imageResource } from './useMarkdownImages'
import { imageGap, imageHeight, imageStep, useGalleryWindow } from './useGalleryViewport'

export function GeneratedImageGallery({
  messageId,
  images,
}: {
  messageId: string
  images: GeneratedImageArtifact[]
}) {
  const { start, end, setOffset } = useGalleryWindow(messageId, images.length)
  return (
    <View
      onLayout={event => setOffset(event.nativeEvent.layout.y)}
      style={[styles.gallery, { height: images.length * imageStep - imageGap }]}
      testID="generated-image-gallery"
    >
      {images.slice(start, end).map((image, index) => (
        <View key={image.id} style={[styles.slot, { top: (start + index) * imageStep }]}>
          <GeneratedImage image={image} index={start + index} />
        </View>
      ))}
    </View>
  )
}

function GeneratedImage({ image, index }: { image: GeneratedImageArtifact; index: number }) {
  const preview = useMobileFilePreview()
  const { id, src, alt, mimeType, fileExtension, size, width, height, workspaceFile } = image
  const name = `generated-image-${index + 1}${fileExtension}`
  const device = workspaceFile?.device_id
  const root = workspaceFile?.workspace_path
  const path = workspaceFile?.path
  // The transcript creates fresh objects on every stream update. Keep the same read
  // while the underlying file is unchanged.
  const attachment = useMemo<Attachment | undefined>(
    () =>
      device && root && path
        ? {
            id: index + 1,
            filename: name,
            file_size: size,
            mime_type: mimeType,
            status: 'ready',
            file_extension: fileExtension,
            created_at: '',
            workspace_file: { device_id: device, workspace_path: root, path },
            image_width: width,
            image_height: height,
          }
        : undefined,
    [device, root, path, index, name, size, mimeType, fileExtension, width, height]
  )
  const acquire = preview?.acquireImage
  const resource = useMemo(
    () => attachment && imageResource(id, acquire, attachment),
    [id, attachment, acquire]
  )
  if (resource && attachment)
    return (
      <WorkspaceImage
        resource={resource}
        id={id}
        alt={alt}
        onPress={() => preview?.openAttachment(attachment)}
      />
    )
  if (!src) return null
  return (
    <ImageButton
      id={id}
      uri={src}
      alt={alt}
      onPress={preview ? () => preview.openFile({ kind: 'image', dataUri: src, name }) : undefined}
    />
  )
}

interface ImageProps {
  id: string
  alt: string
  onPress?: () => void
}

function WorkspaceImage({
  resource,
  ...props
}: ImageProps & { resource: ReturnType<typeof imageResource> }) {
  const { status, data, error } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  if (status === 'error')
    return (
      <ErrorNotice
        title="无法加载生成图片"
        error={error}
        onRetry={resource.reload}
        testID={`generated-image-error-${props.id}`}
      />
    )
  if (status !== 'ready' || !data)
    return (
      <ActivityIndicator
        style={styles.image}
        accessibilityLabel="正在加载生成图片"
        testID={`generated-image-loading-${props.id}`}
      />
    )
  return (
    <ImageButton
      {...props}
      key={data.document.uri}
      uri={data.document.uri}
      onRetry={() => {
        data.invalidate()
        return resource.reload()
      }}
    />
  )
}

function ImageButton({
  id,
  uri,
  alt,
  onPress,
  onRetry,
}: ImageProps & { uri: string; onRetry?: () => Promise<void> }) {
  const [failure, setFailure] = useState<Error>()
  if (failure)
    return (
      <ErrorNotice
        title="无法显示生成图片"
        error={failure}
        onRetry={onRetry}
        testID={`generated-image-error-${id}`}
      />
    )
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`预览 ${alt}`}
      disabled={!onPress}
      onPress={onPress}
      testID={`generated-image-preview-${id}`}
    >
      <Image
        accessibilityLabel={alt}
        resizeMode="contain"
        source={{ uri }}
        onError={({ nativeEvent }) => setFailure(new Error(nativeEvent.error))}
        style={styles.image}
        testID="generated-image"
      />
    </Pressable>
  )
}

const styles = StyleSheet.create({
  gallery: { width: '100%', marginBottom: 12 },
  slot: { position: 'absolute', width: '100%' },
  image: { width: '100%', height: imageHeight, borderRadius: 12 },
})
