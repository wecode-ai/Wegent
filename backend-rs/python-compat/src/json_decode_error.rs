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
    let (line, reported_column) = (error.line(), error.column());
    // serde reports byte columns; Python reports character columns and offsets.
    let (mut offset, mut column) = char_position(
        text,
        line,
        reported_column,
        message.starts_with("EOF while parsing"),
    );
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
        escape_heading(text, &mut offset, &mut column)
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

/// Python's heading and position for serde's `invalid escape` error.
fn escape_heading(text: &str, offset: &mut usize, column: &mut usize) -> &'static str {
    let characters: Vec<char> = text.chars().collect();
    let simple_escape = *offset > 0 && characters.get(*offset - 1) == Some(&'\\');
    let unicode_escape = *offset >= 5
        && characters.get(*offset - 5) == Some(&'\\')
        && characters.get(*offset - 4) == Some(&'u');
    if !simple_escape && unicode_escape {
        *offset -= 4;
        *column = (*column).saturating_sub(4);
        "Invalid \\uXXXX escape"
    } else {
        *offset = (*offset).saturating_sub(1);
        *column = (*column).saturating_sub(1);
        "Invalid \\escape"
    }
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
