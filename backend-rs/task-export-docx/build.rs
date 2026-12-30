// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, fs, path::PathBuf};

// Both Word style parts share the catalog, but have different root namespaces
// and document-specific styles. Preserve python-docx's two wire formats.
fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let defaults = include_str!("src/templates/style-defaults.xml.inc");
    let styles = include_str!("src/templates/shared-styles.xml.inc");
    for (name, template, pretty) in [
        (
            "styles.xml",
            include_str!("src/templates/styles.xml.in"),
            false,
        ),
        (
            "stylesWithEffects.xml",
            include_str!("src/templates/stylesWithEffects.xml.in"),
            true,
        ),
    ] {
        let expanded = template
            .replace("{{defaults}}", defaults)
            .replace("{{styles}}", styles);
        fs::write(out.join(name), serialize_styles(&expanded, pretty)).unwrap();
    }
}

// These templates contain only elements and attributes, never mixed content.
fn serialize_styles(xml: &str, pretty: bool) -> String {
    let mut output = String::with_capacity(xml.len());
    let mut depth = 0usize;
    for tag in xml
        .split_inclusive('>')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        assert!(
            tag.starts_with('<') && tag.ends_with('>'),
            "expected a style element"
        );
        if tag.starts_with("</") {
            depth -= 1;
        }
        if pretty {
            output.push_str(&"  ".repeat(depth));
        }
        output.push_str(tag);
        if pretty || tag.ends_with("?>") {
            output.push('\n');
        }
        if !tag.starts_with("</") && !tag.ends_with("/>") && !tag.ends_with("?>") {
            depth += 1;
        }
    }
    assert_eq!(depth, 0);
    output
}
