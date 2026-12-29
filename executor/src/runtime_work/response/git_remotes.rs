// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::HashMap, fs};

use crate::local::command::strip_http_userinfo;

pub(super) fn git_origin_url(config: &str) -> Option<String> {
    let url = fetch_urls(config, |name| name == "origin")?.remove("origin")?;
    strip_http_userinfo(&url).filter(|url| !url.is_empty())
}

pub(crate) fn visit_workspace_remotes(root: &str, mut visit: impl FnMut(&str)) {
    let Some((_, common)) = super::git_directories_at_workspace(root) else {
        return;
    };
    let Ok(config) = fs::read_to_string(common.join("config")) else {
        return;
    };
    let Some(urls) = fetch_urls(&config, |_| true) else {
        return;
    };
    for value in urls.into_values() {
        if let Some(url) = strip_http_userinfo(&value) {
            visit(&url);
        }
    }
}

fn fetch_urls(config: &str, include: impl Fn(&str) -> bool) -> Option<HashMap<String, String>> {
    let mut urls = HashMap::new();
    let mut remote = None;
    let mut lines = config.strip_prefix('\u{feff}').unwrap_or(config).lines();

    while let Some(line) = lines.next() {
        let mut line = line.trim_start();
        if line.starts_with('[') {
            remote = None;
            let Some((name, rest)) = read_git_config_section(line) else {
                continue;
            };
            remote = name.filter(|name| include(name));
            line = rest.trim_start();
        }
        if line.starts_with(['#', ';']) {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("url") {
            if let Some(name) = remote.as_ref() {
                let url = read_git_config_value(value, &mut lines)?;
                // An empty URL clears all earlier entries, including in repeated sections.
                if url.is_empty() {
                    urls.remove(name);
                } else {
                    urls.entry(name.clone()).or_insert(url);
                }
                continue;
            }
        }
        // A continued value can contain text that looks like a remote section.
        if value.ends_with('\\') {
            read_git_config_value(value, &mut lines)?;
        }
    }
    Some(urls)
}

fn read_git_config_section(line: &str) -> Option<(Option<String>, &str)> {
    let header = line.strip_prefix('[')?;
    let separator =
        header.find(|character: char| character == ']' || character.is_ascii_whitespace())?;
    let (section, rest) = header.split_at(separator);
    if let Some(rest) = rest.strip_prefix(']') {
        // Git lowercases subsections only in its deprecated dotted form.
        let remote = section
            .split_once('.')
            .filter(|(key, name)| key.eq_ignore_ascii_case("remote") && !name.is_empty())
            .map(|(_, name)| name.to_ascii_lowercase());
        return Some((remote, rest));
    }

    let quoted = rest.trim_start().strip_prefix('"')?;
    let mut subsection = String::new();
    let mut chars = quoted.char_indices();
    while let Some((index, character)) = chars.next() {
        match character {
            '"' => {
                let rest = quoted[index + 1..].strip_prefix(']')?;
                return Some((
                    (section.eq_ignore_ascii_case("remote") && !subsection.is_empty())
                        .then_some(subsection),
                    rest,
                ));
            }
            '\\' => subsection.push(chars.next()?.1),
            character => subsection.push(character),
        }
    }
    None
}

fn read_git_config_value<'a>(mut line: &'a str, lines: &mut std::str::Lines<'a>) -> Option<String> {
    let mut value = String::new();
    let mut quoted = false;
    let mut end = 0;
    'logical: loop {
        let mut chars = line.chars();
        while let Some(character) = chars.next() {
            match character {
                '\\' => {
                    let escaped = match chars.next() {
                        Some('n') => '\n',
                        Some('t') => '\t',
                        Some('b') => '\u{8}',
                        Some(character @ ('\\' | '"')) => character,
                        Some(_) => return None,
                        None => {
                            line = lines.next()?;
                            continue 'logical;
                        }
                    };
                    value.push(escaped);
                    end = value.len();
                }
                '"' => quoted = !quoted,
                '#' | ';' if !quoted => break 'logical,
                character if !quoted && value.is_empty() && character.is_ascii_whitespace() => {}
                character => {
                    value.push(character);
                    if quoted || !character.is_ascii_whitespace() {
                        end = value.len();
                    }
                }
            }
        }
        break;
    }
    if quoted {
        return None;
    }
    value.truncate(end);
    Some(value)
}
