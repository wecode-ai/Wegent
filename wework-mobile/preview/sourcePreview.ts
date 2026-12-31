export async function readSourcePreview(file: Blob): Promise<{ text: string }> {
  return { text: await file.text() }
}
