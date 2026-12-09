// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Opt-in stage timing without state contents, paths or process command lines.
use std::{
    io::Write,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

pub struct Stage {
    name: &'static str,
    timing: Option<(u64, Instant)>,
    stderr: bool,
}

impl Stage {
    pub fn start(name: &'static str) -> Self {
        let output = std::env::var("WEWORK_PROJECT_INDEX_DIAGNOSTICS");
        let stderr = output.as_deref() == Ok("stderr");
        let timing = (stderr || output.as_deref() == Ok("1"))
            .then(|| (NEXT_ID.fetch_add(1, Ordering::Relaxed), Instant::now()));
        let stage = Self {
            name,
            timing,
            stderr,
        };
        stage.log("begin");
        stage
    }

    fn log(&self, status: &str) {
        if let Some((id, started)) = self.timing {
            let fields = [
                ("id", id.to_string()),
                ("thread", format!("{:?}", std::thread::current().id())),
                ("stage", self.name.into()),
                ("status", status.into()),
                ("elapsed_ms", started.elapsed().as_millis().to_string()),
            ];
            if self.stderr {
                let line = crate::format_executor_log("project index stage", &fields);
                let _ = writeln!(std::io::stderr().lock(), "{line}");
            } else {
                crate::log_executor_event("project index stage", &fields);
            }
        }
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        self.log("end")
    }
}

pub fn trace<T>(name: &'static str, action: impl FnOnce() -> T) -> T {
    let _stage = Stage::start(name);
    action()
}
