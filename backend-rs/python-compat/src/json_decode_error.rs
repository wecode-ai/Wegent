// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Python JSONDecodeError diagnostics shared by raw-body request adapters.

pub struct JsonDecodeError {
    pub message: &'static str,
    pub line: usize,
    pub column: usize,
    pub position: usize,
}

impl std::fmt::Display for JsonDecodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "{}: line {} column {} (char {})",
            self.message, self.line, self.column, self.position
        )
    }
}

pub fn describe(text: &str, error: &serde_json::Error) -> JsonDecodeError {
    let message = error.to_string();
    let (error_line, reported_column) = (error.line(), error.column());
    // serde reports byte columns; Python reports character columns and offsets.
    let (mut offset, mut column) = char_position(
        text,
        error_line,
        reported_column,
        message.starts_with("EOF while parsing"),
    );
    let mut line = error_line;
    // Python reports the start of an unparsable literal token (`n`/`t`/`f`).
    if message.starts_with("expected ident") {
        let line_start = offset.saturating_sub(column.saturating_sub(1));
        let characters: Vec<char> = text.chars().collect();
        let mut start = offset.min(characters.len());
        while start > 0 && characters[start - 1].is_ascii_alphanumeric() {
            start -= 1;
        }
        offset = start;
        column = offset.saturating_sub(line_start) + 1;
    }
    let heading = if message.starts_with("expected value") {
        "Expecting value"
    } else if message.starts_with("key must be a string") {
        "Expecting property name enclosed in double quotes"
    } else if message.starts_with("expected `:`") {
        "Expecting ':' delimiter"
    } else if message.starts_with("expected `,` or `}`")
        || message.starts_with("expected `,` or `]`")
    {
        "Expecting ',' delimiter"
    } else if message.starts_with("trailing characters") {
        "Extra data"
    } else if message.starts_with("trailing comma") {
        if text.chars().nth(offset) == Some('}') {
            "Expecting property name enclosed in double quotes"
        } else {
            "Expecting value"
        }
    } else if message.starts_with("unterminated string") {
        "Unterminated string starting at"
    } else if message.starts_with("invalid escape") {
        let error_byte = line_start_byte(text, error_line) + reported_column.saturating_sub(1);
        let (escape_byte, unicode) =
            invalid_escape(text, error_byte).unwrap_or((error_byte.saturating_sub(1), false));
        let byte_index = escape_byte + usize::from(unicode);
        let (escape_line, escape_column, escape_offset) = position_of_byte(text, byte_index);
        line = escape_line;
        column = escape_column;
        offset = escape_offset;
        if unicode {
            "Invalid \\uXXXX escape"
        } else {
            "Invalid \\escape"
        }
    } else if message.starts_with("EOF while parsing") {
        eof_heading(&message, text)
    } else {
        "Expecting value"
    };
    JsonDecodeError {
        message: heading,
        line,
        column,
        position: offset,
    }
}

/// Python's heading for a truncated document, chosen from the parser state
/// serde reports plus the last token.
fn eof_heading(message: &str, text: &str) -> &'static str {
    let last = text.trim_end().chars().last();
    if message.contains("parsing a string") {
        return "Unterminated string starting at";
    }
    if message.contains("parsing a value") {
        return "Expecting value";
    }
    if message.contains("parsing an object") {
        return match last {
            Some('{') | Some(',') => "Expecting property name enclosed in double quotes",
            _ => "Expecting ',' delimiter",
        };
    }
    if message.contains("parsing a list") {
        return match last {
            Some('[') | Some(',') => "Expecting value",
            _ => "Expecting ',' delimiter",
        };
    }
    "Expecting value"
}

/// Byte index where a 1-based line starts.
fn line_start_byte(text: &str, line: usize) -> usize {
    if line <= 1 {
        return 0;
    }
    let mut current = 1;
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            current += 1;
            if current == line {
                return index + 1;
            }
        }
    }
    text.len()
}

/// Byte index of the active invalid escape and whether it is a `\u` escape.
fn invalid_escape(text: &str, error_byte: usize) -> Option<(usize, bool)> {
    let bytes = text.as_bytes();
    let mut in_string = false;
    let mut index = 0;
    while index < bytes.len() && index <= error_byte {
        let byte = bytes[index];
        if !in_string {
            in_string = byte == b'"';
            index += 1;
            continue;
        }
        if byte == b'"' {
            in_string = false;
            index += 1;
            continue;
        }
        if byte != b'\\' {
            index += 1;
            continue;
        }
        match bytes.get(index + 1).copied() {
            Some(b'u') => {
                let valid = bytes
                    .get(index + 2..index + 6)
                    .is_some_and(|hex| hex.iter().all(|byte| byte.is_ascii_hexdigit()));
                if !valid {
                    return Some((index, true));
                }
                index += 6;
            }
            Some(b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't') => {
                index += 2;
            }
            _ => return Some((index, false)),
        }
    }
    None
}

/// 1-based line/column and zero-based character offset for a byte index.
fn position_of_byte(text: &str, byte_index: usize) -> (usize, usize, usize) {
    let mut end = byte_index.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = &text[..end];
    let line = 1 + prefix.bytes().filter(|byte| *byte == b'\n').count();
    let line_start = prefix.rfind('\n').map_or(0, |position| position + 1);
    let column = prefix[line_start..].chars().count() + 1;
    let position = prefix.chars().count();
    (line, column, position)
}

/// Zero-based character offset and one-based character column for a serde
/// byte-based line/column position.
fn char_position(text: &str, line: usize, column: usize, eof: bool) -> (usize, usize) {
    let mut line_start = 0;
    let mut current = "";
    for (index, part) in text.split('\n').enumerate() {
        if index + 1 == line {
            current = part;
            break;
        }
        line_start += part.chars().count() + 1;
    }
    // EOF columns count the whole line; other columns count through the
    // reported character, so remove that byte before converting to characters.
    let bytes = if eof {
        column
    } else {
        column.saturating_sub(1)
    };
    let chars = prefix_chars(current, bytes);
    (line_start + chars, chars + 1)
}

fn prefix_chars(line: &str, bytes: usize) -> usize {
    let mut remaining = bytes.min(line.len());
    let mut chars = 0;
    for current in line.chars() {
        if current.len_utf8() > remaining {
            break;
        }
        remaining -= current.len_utf8();
        chars += 1;
    }
    chars
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_python_headings_and_character_positions() {
        for (text, message, line, column, position) in [
            (r#"{"a":"\x"}"#, "Invalid \\escape", 1, 7, 6),
            (r#"{"é":"\x"}"#, "Invalid \\escape", 1, 7, 6),
            (r#"{"a":"\uZZZZ"}"#, "Invalid \\uXXXX escape", 1, 8, 7),
            (r#"{"a":"\u12é4"}"#, "Invalid \\uXXXX escape", 1, 8, 7),
            (r#"{"a":"\u00\q"}"#, "Invalid \\uXXXX escape", 1, 8, 7),
            (r#"{"a":"\\u12\x"}"#, "Invalid \\escape", 1, 12, 11),
            (
                r#"{"é":1,}"#,
                "Expecting property name enclosed in double quotes",
                1,
                8,
                7,
            ),
            (
                "{\n  \"é\": 1,}",
                "Expecting property name enclosed in double quotes",
                2,
                10,
                11,
            ),
            ("[1,]", "Expecting value", 1, 4, 3),
            (r#"{"é": tru}"#, "Expecting value", 1, 7, 6),
            ("{\"é\":", "Expecting value", 1, 6, 5),
            ("{\"é\": 1", "Expecting ',' delimiter", 1, 8, 7),
            ("[1,\n2é]", "Expecting ',' delimiter", 2, 2, 5),
        ] {
            let error = serde_json::from_str::<serde_json::Value>(text).unwrap_err();
            let detail = describe(text, &error);
            assert_eq!(
                (detail.message, detail.line, detail.column, detail.position),
                (message, line, column, position),
                "{text:?}"
            );
        }
    }
}
