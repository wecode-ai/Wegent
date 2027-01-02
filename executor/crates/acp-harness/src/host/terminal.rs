// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    future::Future,
    io,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::{oneshot, watch},
};
use wegent_subprocess::GroupedChild;

use super::{Environment, HOME_SETTINGS, MAX_BYTES};

const PIPE_DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);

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

// CreateProcess takes a path. Resolve it from the authorized directory handle
// so a redirected junction cannot select another directory after validation.
#[cfg(windows)]
fn directory_path(
    dir: &cap_std::fs::Dir,
    program: &std::ffi::OsStr,
) -> io::Result<std::path::PathBuf> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;

    let mut path = vec![0u16; 32768];
    // SAFETY: dir remains open and the buffer holds the supplied number of WCHARs.
    let len = unsafe {
        GetFinalPathNameByHandleW(dir.as_raw_handle(), path.as_mut_ptr(), path.len() as u32, 0)
    } as usize;
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    if len >= path.len() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let resolved = std::path::PathBuf::from(std::ffi::OsString::from_wide(&path[..len]));
    // The shared normalizer uses lossy conversion. Never change the selected directory.
    resolved.to_str().ok_or(io::ErrorKind::InvalidData)?;
    let cwd = wegent_filesystem::path_compat::strip_windows_verbatim_prefix(&resolved);
    if !cwd.is_absolute() || std::fs::canonicalize(&cwd)? != resolved {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    // cmd silently falls back to the Windows directory for UNC working directories.
    let program = std::path::Path::new(program);
    if cwd.as_os_str().as_encoded_bytes().starts_with(br"\\")
        && (wegent_subprocess::is_batch_file(program)
            || program.file_name().is_some_and(|name| {
                name.eq_ignore_ascii_case("cmd") || name.eq_ignore_ascii_case("cmd.exe")
            }))
    {
        return Err(io::ErrorKind::Unsupported.into());
    }
    Ok(cwd)
}

impl Terminal {
    pub(super) fn start(
        dir: cap_std::fs::Dir,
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
        cmd.current_dir(directory_path(&dir, cmd.as_std().get_program())?);
        cmd.args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in ["PATH", "LANG", "SystemRoot", "TEMP", "TMP", "TMPDIR"]
            .into_iter()
            .chain(HOME_SETTINGS.iter().copied())
        {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.envs(env.into_iter().map(|e| (e.name, e.value)));
        let mut child = GroupedChild::spawn(&mut cmd)?;
        // Keep cap-std's deny-delete handle through CreateProcess.
        #[cfg(windows)]
        drop(dir);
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
            let result = capture_until_exit(wait, stdout, stderr, &capture).await;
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

// Detached descendants can inherit the pipes after the foreground process is
// gone. Drain buffered data, but bound the lifetime of the two readers.
async fn capture_until_exit(
    wait: impl Future<Output = Option<Value>>,
    stdout: impl AsyncRead + Unpin,
    stderr: impl AsyncRead + Unpin,
    output: &Mutex<Output>,
) -> Option<Value> {
    let readers = async {
        tokio::join!(drain(stdout, output), drain(stderr, output));
    };
    tokio::pin!(readers, wait);
    tokio::select! {
        _ = &mut readers => wait.await,
        status = &mut wait => {
            if tokio::time::timeout(PIPE_DRAIN_TIMEOUT, readers).await.is_err() {
                output.lock().unwrap().truncated = true;
            }
            status
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn inherited_open_pipe_does_not_hold_exit_or_lose_buffered_bytes() {
        use tokio::io::AsyncWriteExt;
        let (mut writer, reader) = tokio::io::duplex(64);
        writer.write_all(b"before exit").await.unwrap();
        let output = Mutex::new(Output {
            limit: 64,
            ..Output::default()
        });
        let exit = json!({"exitCode":7});
        let result = tokio::time::timeout(
            PIPE_DRAIN_TIMEOUT * 2,
            capture_until_exit(
                std::future::ready(Some(exit.clone())),
                reader,
                tokio::io::empty(),
                &output,
            ),
        )
        .await
        .unwrap();
        assert_eq!(result, Some(exit));
        assert_eq!(
            output.lock().unwrap().snapshot(),
            json!({"output":"before exit", "truncated":true})
        );
        drop(writer);
    }
}
