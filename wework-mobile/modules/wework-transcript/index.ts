import { requireNativeModule } from 'expo'

export interface TranscriptDecoder {
  read(
    payload: string | null,
    final: boolean
  ): Promise<{ text: string; more: boolean; plain: boolean }>
  release(): void
}

interface TranscriptModule {
  TranscriptDecoder: new () => TranscriptDecoder
}

// Resolve the native binding only when a compressed response actually arrives.
export function createTranscriptDecoder(): TranscriptDecoder {
  const { TranscriptDecoder } = requireNativeModule<TranscriptModule>('WeworkTranscript')
  return new TranscriptDecoder()
}
