// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    future::Future,
    io,
    path::Path,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::{oneshot, watch},
};
use wegent_subprocess::GroupedChild;

use super::{Environment, MAX_BYTES};

pub(super) struct Terminal {
    output: Arc<Mutex<Output>>,
    kill: Option<oneshot::Sender<()>>,
    exit: watch::Receiver<Option<Value>>,
}

#[derive(Default)]
struct Output {
    bytes: VecDeque<u8>,
    truncated: bool,
    limit: usize,
}

impl Output {
    fn append(&mut self, chunk: &[u8]) {
        self.bytes.extend(chunk);
        if self.bytes.len() > self.limit {
            self.bytes.drain(..self.bytes.len() - self.limit);
            self.truncated = true;
        }
    }

    fn snapshot(&mut self) -> Value {
        let bytes = self.bytes.make_contiguous();
        let start = bytes
            .iter()
            .position(|b| b & 0xc0 != 0x80)
            .unwrap_or(bytes.len());
        let text = String::from_utf8_lossy(&bytes[start..]);
        let offset = text.ceil_char_boundary(text.len().saturating_sub(self.limit));
        json!({"output":&text[offset..],"truncated":self.truncated || offset > 0})
    }
}

impl Terminal {
    pub(super) fn start(
        dir: cap_std::fs::Dir,
        _cwd: &Path,
        command: String,
        args: Vec<String>,
        env: Vec<Environment>,
        limit: Option<usize>,
    ) -> io::Result<Self> {
        let mut cmd = Command::new(command);
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: fchdir is async-signal-safe and the closure owns the directory.
            unsafe {
                cmd.pre_exec(move || {
                    if libc::fchdir(dir.as_raw_fd()) == 0 {
                        Ok(())
                    } else {
                        Err(io::Error::last_os_error())
                    }
                });
            }
        }
        #[cfg(windows)]
        {
            let _pinned = dir;
            cmd.current_dir(_cwd);
        }
        cmd.args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in ["PATH", "LANG", "SystemRoot", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.envs(env.into_iter().map(|e| (e.name, e.value)));
        let mut child = GroupedChild::spawn(&mut cmd)?;
        let stdout = child.take_stdout().expect("piped stdout");
        let stderr = child.take_stderr().expect("piped stderr");
        let output = Arc::new(Mutex::new(Output {
            limit: limit.unwrap_or(MAX_BYTES).min(MAX_BYTES),
            ..Output::default()
        }));
        let (kill, stop) = oneshot::channel();
        let (done, exit) = watch::channel(None);
        let capture = output.clone();
        tokio::spawn(async move {
            let wait = async move {
                tokio::select! {
                    result = child.wait_and_terminate_group() => result.map(status).ok(),
                    _ = stop => Some(json!({"signal":"SIGKILL"})),
                }
            };
            let (result, _, _) =
                tokio::join!(wait, drain(stdout, &capture), drain(stderr, &capture));
            if let Some(result) = result {
                done.send_replace(Some(result));
            }
        });
        Ok(Self {
            output,
            kill: Some(kill),
            exit,
        })
    }

    pub(super) fn snapshot(&self) -> Value {
        let exit = self.exit.borrow().clone();
        let mut value = self.output.lock().unwrap().snapshot();
        if let Some(exit) = exit {
            value["exitStatus"] = exit;
        }
        value
    }

    pub(super) fn kill(&mut self) {
        if let Some(stop) = self.kill.take() {
            let _ = stop.send(());
        }
    }

    pub(super) fn wait(&self) -> impl Future<Output = io::Result<Value>> + Send + 'static {
        let mut exit = self.exit.clone();
        async move {
            let status = exit
                .wait_for(Option::is_some)
                .await
                .map_err(io::Error::other)?;
            status
                .clone()
                .ok_or_else(|| io::ErrorKind::BrokenPipe.into())
        }
    }
}

fn status(exit: ExitStatus) -> Value {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = exit.signal() {
            return json!({"signal":signal.to_string()});
        }
    }
    json!({"exitCode":exit.code()})
}

async fn drain(mut stream: impl AsyncRead + Unpin, output: &Mutex<Output>) {
    let mut buf = [0; 8192];
    while let Ok(n) = stream.read(&mut buf).await {
        if n == 0 {
            break;
        }
        output.lock().unwrap().append(&buf[..n]);
    }
}
