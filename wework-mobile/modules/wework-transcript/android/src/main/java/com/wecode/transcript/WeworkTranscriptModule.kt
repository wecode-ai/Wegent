package com.wecode.transcript

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedObject
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

class WeworkTranscriptModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("WeworkTranscript")

    Class(TranscriptDecoder::class) {
      Constructor { TranscriptDecoder() }
      AsyncFunction("read") { decoder: TranscriptDecoder, payload: String?, final: Boolean ->
        decoder.read(payload, final)
      }
    }
  }
}

class TranscriptDecoder : SharedObject() {
  private var reader = createReader()

  @OptIn(ExperimentalEncodingApi::class)
  @Synchronized
  fun read(payload: String?, final: Boolean): Map<String, Any> {
    check(reader != 0L)
    val data = payload?.let { Base64.Default.decode(it) }
    val output = readBlock(reader, data, final) ?: error("Corrupted gzip transcript")
    return mapOf(
      "text" to output.decodeToString(throwOnInvalidSequence = true),
      "more" to hasMore(reader),
      "plain" to isPlain(reader)
    )
  }

  @Synchronized
  override fun sharedObjectDidRelease() {
    destroyReader(reader)
    reader = 0
  }

  private external fun createReader(): Long
  private external fun readBlock(reader: Long, data: ByteArray?, final: Boolean): ByteArray?
  private external fun hasMore(reader: Long): Boolean
  private external fun isPlain(reader: Long): Boolean
  private external fun destroyReader(reader: Long)

  companion object {
    init { System.loadLibrary("wework_transcript") }
  }
}
