// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::{self, Write};

use serde_json::Value;

#[derive(Default)]
struct ByteCount(usize);

impl Write for ByteCount {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Measure the escaped JSON wire size without allocating a serialized copy.
pub(crate) fn try_encoded_len(value: &Value) -> serde_json::Result<usize> {
    let mut count = ByteCount::default();
    serde_json::to_writer(&mut count, value)?;
    Ok(count.0)
}

pub(crate) fn encoded_len(value: &Value) -> usize {
    try_encoded_len(value).unwrap_or_default()
}
