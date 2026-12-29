// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::SECTION_TITLES;

/// Every `(?:##\s*)?<title>[:：]` header in the text, as
/// `(header_start, title, content_start)` ordered by position.
fn section_headers(text: &str) -> Vec<(usize, &'static str, usize)> {
    let mut headers: Vec<(usize, &'static str, usize)> = Vec::new();
    for title in SECTION_TITLES {
        let mut search_from = 0;
        while let Some(offset) = text[search_from..].find(title) {
            let index = search_from + offset;
            let after = index + title.len();
            let Some(colon) = text[after..].chars().next() else {
                break;
            };
            if colon != ':' && colon != '：' {
                search_from = after;
                continue;
            }
            let before = text[..index].trim_end();
            let header_start = if before.ends_with("##") {
                before.len() - 2
            } else {
                index
            };
            let mut content_start = after + colon.len_utf8();
            while let Some(ch) = text[content_start..].chars().next() {
                if !ch.is_whitespace() {
                    break;
                }
                content_start += ch.len_utf8();
            }
            headers.push((header_start, title, content_start));
            search_from = after;
        }
    }
    headers.sort_by_key(|(start, _, _)| *start);
    headers
}

/// `normalize_prompt_markdown`.
pub(super) fn normalize_prompt_markdown(prompt: &str) -> String {
    let normalized = prompt.trim();
    if normalized.is_empty() {
        return normalized.to_string();
    }
    if SECTION_TITLES
        .iter()
        .all(|title| normalized.contains(&format!("## {title}")))
    {
        return normalized.to_string();
    }
    // The source regex uses lookahead; the Rust regex crate does not support
    // it, so the optional `##` marker and section boundaries are scanned
    // directly with the same positions.
    let headers = section_headers(normalized);
    let Some((intro_end, _, _)) = headers
        .iter()
        .find(|(_, title, _)| *title == "你的工作方式")
        .copied()
    else {
        return normalized.to_string();
    };
    let intro = normalized[..intro_end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if !intro.starts_with("你是") {
        return normalized.to_string();
    }
    let mut sections: std::collections::HashMap<&str, String> = std::collections::HashMap::new();
    for (index, (_, title, content_start)) in headers.iter().enumerate() {
        let end = headers
            .get(index + 1)
            .map(|(start, _, _)| *start)
            .unwrap_or(normalized.len());
        sections.insert(title, normalized[*content_start..end].to_string());
    }
    if sections.len() != SECTION_TITLES.len() {
        return normalized.to_string();
    }
    let mut items_per_section: Vec<Vec<String>> = Vec::new();
    for title in SECTION_TITLES {
        let items = split_section_items(&sections[&title]);
        if items.is_empty() {
            return normalized.to_string();
        }
        items_per_section.push(items);
    }
    let mut lines = vec![intro];
    for (title, items) in SECTION_TITLES.iter().zip(items_per_section.iter()) {
        lines.push(String::new());
        lines.push(format!("## {title}"));
        for item in items {
            if !item.trim().is_empty() {
                lines.push(format!("- {item}"));
            }
        }
    }
    lines.join("\n").trim().to_string()
}

fn split_section_items(content: &str) -> Vec<String> {
    let normalized = content.trim();
    if normalized.is_empty() {
        return Vec::new();
    }
    let bullet = regex::Regex::new(r"^(?:[-*•]|\d+[.)])\s*").ok();
    let lines: Vec<&str> = normalized
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let bullets: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|line| {
            bullet
                .as_ref()
                .is_some_and(|pattern| pattern.is_match(line))
        })
        .collect();
    let mut items = Vec::new();
    if !bullets.is_empty() {
        for line in bullets {
            let item = strip_list_marker(line, bullet.as_ref());
            if !item.is_empty() && !items.contains(&item) {
                items.push(item);
            }
        }
        return items;
    }
    let sentence = regex::Regex::new(r"[^；;。]+[；;。]?").ok();
    if let Some(sentence) = sentence {
        for part in sentence.find_iter(normalized) {
            let item = strip_list_marker(part.as_str(), bullet.as_ref());
            if !item.is_empty() && !items.contains(&item) {
                items.push(item);
            }
        }
    }
    items
}

fn strip_list_marker(text: &str, pattern: Option<&regex::Regex>) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    pattern
        .map(|pattern| pattern.replace(trimmed, "").trim().to_string())
        .unwrap_or_else(|| trimmed.to_string())
}
