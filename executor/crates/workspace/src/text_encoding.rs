// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Decoding of workspace text files that may predate UTF-8.

use std::borrow::Cow;

use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{DecoderResult, GB18030, GBK};

const MAX_SHORT_TEXT_CHARACTERS: usize = 8;

pub(crate) struct DecodedText<'a> {
    pub content: Cow<'a, str>,
    /// Whether the bytes are UTF-8, the only encoding that can be saved back.
    pub is_utf8: bool,
}

/// Decodes UTF-8 first, then Chinese GBK/GB18030, and otherwise keeps the lossy
/// UTF-8 text. `truncated` marks a prefix whose last character may be incomplete.
pub(crate) fn decode_text(bytes: &[u8], truncated: bool) -> DecodedText<'_> {
    let error = match std::str::from_utf8(bytes) {
        Ok(text) => {
            return DecodedText {
                content: Cow::Borrowed(text),
                is_utf8: true,
            }
        }
        Err(error) => error,
    };
    if truncated && error.error_len().is_none() {
        return DecodedText {
            content: String::from_utf8_lossy(&bytes[..error.valid_up_to()]),
            is_utf8: true,
        };
    }
    let lossy = || {
        String::from_utf8_lossy(if truncated {
            without_incomplete_utf8_tail(bytes)
        } else {
            bytes
        })
    };
    DecodedText {
        content: decode_chinese(bytes, truncated).map_or_else(lossy, Cow::Owned),
        is_utf8: false,
    }
}

/// Drops a last character that was cut off, but keeps bytes that are simply invalid.
fn without_incomplete_utf8_tail(bytes: &[u8]) -> &[u8] {
    (bytes.len().saturating_sub(3)..bytes.len())
        .find(|&start| {
            std::str::from_utf8(&bytes[start..])
                .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
        })
        .map_or(bytes, |start| &bytes[..start])
}

fn decode_chinese(bytes: &[u8], truncated: bool) -> Option<String> {
    if bytes.contains(&0) || is_mostly_utf8(bytes) {
        return None;
    }
    // Many legacy encodings also decode as GB18030, so validity alone is not enough.
    let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);
    detector.feed(bytes, !truncated);
    let guessed = detector.guess(None, Utf8Detection::Deny);
    if guessed != GBK && guessed != GB18030 && !is_short_common_chinese(bytes, truncated) {
        return None;
    }
    let mut decoder = GB18030.new_decoder_without_bom_handling();
    let capacity = decoder.max_utf8_buffer_length_without_replacement(bytes.len())?;
    let mut text = String::with_capacity(capacity);
    let (result, _) = decoder.decode_to_string_without_replacement(bytes, &mut text, !truncated);
    (result == DecoderResult::InputEmpty).then_some(text)
}

/// A few damaged bytes must not turn a UTF-8 document into GBK mojibake. Only
/// sequences of three or more bytes count: GBK characters often form valid
/// two-byte UTF-8 sequences by accident.
fn is_mostly_utf8(bytes: &[u8]) -> bool {
    let non_ascii = bytes.iter().filter(|byte| !byte.is_ascii()).count();
    let multibyte: usize = bytes
        .utf8_chunks()
        .flat_map(|chunk| chunk.valid().chars())
        .map(char::len_utf8)
        .filter(|length| *length >= 3)
        .sum();
    multibyte * 2 > non_ascii
}

/// Detection is unreliable for a handful of characters, so a short text also counts
/// as Chinese when every character is common Chinese in GB2312: level-1 hanzi
/// (rows B0-D7) or punctuation and full-width forms (rows A1 and A3). Text that is
/// mostly accented Latin letters in UTF-8 (lead byte C3) is damaged UTF-8 instead;
/// other two-byte sequences are too common in GBK, such as in "小学班".
fn is_short_common_chinese(bytes: &[u8], truncated: bool) -> bool {
    let mut rest = bytes;
    let mut characters = 0;
    let mut latin_characters = 0;
    while let [first, tail @ ..] = rest {
        rest = tail;
        if first.is_ascii() {
            continue;
        }
        match (first, tail) {
            (0xa1 | 0xa3 | 0xb0..=0xd7, [0xa1..=0xfe, after @ ..]) => rest = after,
            // The prefix ends inside a character, which the decoder drops.
            (0x81..=0xfe, []) if truncated => break,
            _ => return false,
        }
        characters += 1;
        latin_characters += usize::from(*first == 0xc3 && tail[0] <= 0xbf);
    }
    characters <= MAX_SHORT_TEXT_CHARACTERS && latin_characters * 2 <= characters
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gbk(text: &str) -> Vec<u8> {
        let (bytes, _, unmappable) = GB18030.encode(text);
        assert!(!unmappable);
        bytes.into_owned()
    }

    #[test]
    fn decodes_chinese_text_including_very_short_files() {
        for text in [
            "姓名,城市,金额\r\n张三,北京,100\r\n李四,上海,200\r\n",
            "这是一份中文测试文件\r\n第二行内容\r\n",
            "姓名",
            "你好",
            "中文",
            "测试",
            "合计,100",
            "你好，北京。",
            "朱镕基",
            "小学班",
            "id,备注\n1,已完成\n",
            "价格：￥100（含税）",
            "生僻字㐀𠀀与常用字混排",
        ] {
            let bytes = gbk(text);
            let decoded = decode_text(&bytes, false);
            assert_eq!(decoded.content, text);
            assert!(!decoded.is_utf8);
        }
    }

    #[test]
    fn bytes_valid_in_both_encodings_stay_utf8() {
        // GBK for "一" is also the UTF-8 encoding of U+04BB; UTF-8 always wins.
        let decoded = decode_text(b"\xd2\xbb", false);
        assert_eq!(decoded.content, "\u{4bb}");
        assert!(decoded.is_utf8);
    }

    #[test]
    fn keeps_other_content_as_lossy_utf8() {
        let encode = |encoding: &'static encoding_rs::Encoding, text: &str| {
            encoding.encode(text).0.into_owned()
        };
        let samples: [(&str, Vec<u8>); 16] = [
            ("latin1 Müller", b"M\xfcller".to_vec()),
            ("latin1 élève", b"\xe9l\xe8ve".to_vec()),
            (
                "latin1 sentence",
                b"Le gar\xe7on pr\xe9f\xe8re la cr\xe8me br\xfbl\xe9e".to_vec(),
            ),
            (
                "german csv",
                b"Name;Stra\xdfe\nJ\xf6rg M\xfcller;K\xf6nigstra\xdfe 5\n".to_vec(),
            ),
            (
                "shift_jis",
                encode(encoding_rs::SHIFT_JIS, "これは日本語のテキストファイルです"),
            ),
            ("short shift_jis", encode(encoding_rs::SHIFT_JIS, "日本語")),
            ("short big5", encode(encoding_rs::BIG5, "中文")),
            ("cyrillic", encode(encoding_rs::WINDOWS_1251, "Привет")),
            (
                "big5",
                encode(
                    encoding_rs::BIG5,
                    "這是一份繁體中文測試檔案，內容用於檢查編碼",
                ),
            ),
            (
                "euc-kr",
                encode(encoding_rs::EUC_KR, "이것은 한국어 텍스트 파일입니다"),
            ),
            ("png", b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec()),
            ("utf-16", b"\xff\xfe-N\x87e\n\0".to_vec()),
            ("invalid in both", b"\xff\xff\xff".to_vec()),
            (
                "utf-8 with a damaged byte",
                [&b"\xff"[..], "中文内容正常显示".as_bytes()].concat(),
            ),
            (
                "short utf-8 with a damaged byte",
                b"\xc3\xa9\xc3\xa9\xb0\xa9".to_vec(),
            ),
            (
                "utf-8 ending mid character",
                "这是一份中文测试文件".as_bytes()[..29].to_vec(),
            ),
        ];
        for (name, bytes) in samples {
            let decoded = decode_text(&bytes, false);
            assert_eq!(decoded.content, String::from_utf8_lossy(&bytes), "{name}");
            assert!(!decoded.is_utf8, "{name}");
        }
    }

    #[test]
    fn truncated_text_drops_only_the_incomplete_last_character() {
        let text = "中文内容".repeat(20);
        for (bytes, width, is_utf8) in
            [(text.clone().into_bytes(), 3, true), (gbk(&text), 2, false)]
        {
            for cut in bytes.len() - width..bytes.len() {
                let decoded = decode_text(&bytes[..cut], true);
                let expected: String = text.chars().take(cut / width).collect();
                assert_eq!(decoded.content, expected);
                assert_eq!(decoded.is_utf8, is_utf8);
            }
        }
    }

    #[test]
    fn truncated_mostly_ascii_text_keeps_its_last_chinese_characters() {
        let bytes = [vec![b'a'; 1000], gbk("你好")].concat();
        for (cut, expected) in [(1004, "你好"), (1003, "你"), (1002, "你"), (1001, "")] {
            let decoded = decode_text(&bytes[..cut], true);
            assert_eq!(decoded.content.trim_start_matches('a'), expected, "{cut}");
        }
    }

    #[test]
    fn truncated_damaged_utf8_drops_only_the_incomplete_last_character() {
        let damaged = [&b"\xff"[..], "中文".as_bytes()].concat();
        for (tail, expected) in [
            (&b""[..], "\u{fffd}中文"),
            (b"\xe4\xb8", "\u{fffd}中文"),
            (b"\xf0\x9f\x98", "\u{fffd}中文"),
            (b"\xff", "\u{fffd}中文\u{fffd}"),
        ] {
            let bytes = [&damaged, tail].concat();
            let decoded = decode_text(&bytes, true);
            assert_eq!(decoded.content, expected);
        }
    }
}
