// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::{self, Write};

use serde::Serialize;

#[derive(Default)]
struct ByteCount(usize);

impl Write for ByteCount {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct BoundedByteCount {
    count: usize,
    limit: usize,
}

impl Write for BoundedByteCount {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.count = self.count.saturating_add(bytes.len());
        if self.count > self.limit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "byte limit exceeded",
            ));
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Measure the escaped JSON wire size without allocating a serialized copy.
pub(crate) fn try_encoded_len<T: Serialize + ?Sized>(value: &T) -> serde_json::Result<usize> {
    let mut count = ByteCount::default();
    serde_json::to_writer(&mut count, value)?;
    Ok(count.0)
}

pub(crate) fn encoded_len<T: Serialize + ?Sized>(value: &T) -> usize {
    try_encoded_len(value).unwrap_or_default()
}

/// Measure escaped JSON wire size, aborting early as soon as it exceeds `limit`.
pub(crate) fn encoded_len_within<T: Serialize + ?Sized>(value: &T, limit: usize) -> Option<usize> {
    let mut counter = BoundedByteCount { count: 0, limit };
    serde_json::to_writer(&mut counter, value)
        .ok()
        .map(|()| counter.count)
}
