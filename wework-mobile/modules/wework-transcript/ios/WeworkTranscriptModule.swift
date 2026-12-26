import ExpoModulesCore
import Foundation

public final class WeworkTranscriptModule: Module {
  public func definition() -> ModuleDefinition {
    Name("WeworkTranscript")

    Class(TranscriptDecoder.self) {
      Constructor { TranscriptDecoder() }
      AsyncFunction("read") { (decoder: TranscriptDecoder, payload: String?, final: Bool) in
        try decoder.read(payload, final: final)
      }
    }
  }
}

private final class TranscriptDecoder: SharedObject {
  private let reader = ww_transcript_create()

  deinit {
    ww_transcript_destroy(reader)
  }

  func read(_ payload: String?, final: Bool) throws -> [String: Any] {
    guard let reader else { throw TranscriptError() }
    let accepted: Bool
    if let payload {
      guard let bytes = Data(base64Encoded: payload), !bytes.isEmpty else { throw TranscriptError() }
      accepted = bytes.withUnsafeBytes { buffer in
        ww_transcript_read(reader, buffer.bindMemory(to: UInt8.self).baseAddress, buffer.count, final)
      }
    } else {
      accepted = ww_transcript_read(reader, nil, 0, final)
    }
    guard accepted, let data = ww_transcript_data(reader),
      let text = String(bytes: UnsafeBufferPointer(start: data, count: ww_transcript_size(reader)), encoding: .utf8)
    else { throw TranscriptError() }
    return ["text": text, "more": ww_transcript_more(reader), "plain": ww_transcript_plain(reader)]
  }
}

private final class TranscriptError: Exception, @unchecked Sendable {
  override var reason: String { "Corrupted gzip transcript" }
}
