export async function pickSettingsFile() {
  const [{ getDocumentAsync }, { File }] = await Promise.all([
    import('expo-document-picker'),
    import('expo-file-system'),
  ])
  const result = await getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
    type: '*/*',
  })
  if (result.canceled) return
  const file = new File(result.assets[0].uri)
  try {
    if (file.size > 1024 * 1024) throw new Error('文件超过 1 MB，请选择更小的文本文件。')
    return await file.text()
  } finally {
    if (file.exists) file.delete()
  }
}
