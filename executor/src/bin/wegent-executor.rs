// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{env, time::Duration};

#[cfg(unix)]
use std::thread;

use wegent_executor::app::cli::CliArgs;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[cfg(target_os = "macos")]
fn configure_allocator() {
    // Values match mimalloc v2/v3 `mi_option_e` in libmimalloc-sys 0.1.49.
    // Immediate purging lets macOS reclaim empty slices via MADV_FREE_REUSABLE
    // right after a burst instead of pinning peak phys_footprint while idle.
    const MI_OPTION_PURGE_DECOMMITS: i32 = 5;
    const MI_OPTION_PURGE_DELAY: i32 = 15;
    extern "C" {
        fn mi_option_set(option: i32, value: libc::c_long);
    }
    unsafe {
        if env::var_os("MIMALLOC_PURGE_DECOMMITS").is_none() {
            mi_option_set(MI_OPTION_PURGE_DECOMMITS, 1);
        }
        if env::var_os("MIMALLOC_PURGE_DELAY").is_none() {
            mi_option_set(MI_OPTION_PURGE_DELAY, 0);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn configure_allocator() {}

/// Upper bound for tearing the runtime down once the app side is gone.
///
/// Tokio's runtime shutdown waits for the blocking pool without a timeout, and
/// the blocking pool holds the child stdio reads that keep this process alive.
/// The bound keeps the exit deterministic instead of relying on the app to
/// force-kill the tree.
const RUNTIME_SHUTDOWN_BUDGET: Duration = Duration::from_secs(2);

/// How long the app sidecar lifecycle watchdog waits for the shutdown it
/// requests before exiting the process unconditionally. Nothing is left to ask
/// again once the desktop app is gone, so the exit stays bounded.
#[cfg(unix)]
const WATCHDOG_EXIT_GRACE: Duration = Duration::from_secs(3);

#[cfg(any(target_os = "macos", test))]
const OPEN_FILES_SOFT_LIMIT: u64 = 65_536;

#[cfg(any(target_os = "macos", test))]
fn open_files_soft_limit_target(hard_limit: u64, kernel_limit: Option<u64>) -> u64 {
    let target = OPEN_FILES_SOFT_LIMIT.min(hard_limit);
    kernel_limit.map_or(target, |limit| target.min(limit))
}

#[cfg(target_os = "macos")]
fn raise_open_files_soft_limit() {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    let result = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) };
    if result != 0 {
        eprintln!(
            "failed to read wegent-executor open files limit: {}",
            std::io::Error::last_os_error()
        );
        return;
    }

    let target = open_files_soft_limit_target(limit.rlim_max, macos_max_files_per_process());
    if limit.rlim_cur >= target {
        return;
    }

    let previous = limit.rlim_cur;
    limit.rlim_cur = target;
    let result = unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) };
    if result != 0 {
        eprintln!(
            "failed to raise wegent-executor open files soft limit from {previous} to {target}: {}",
            std::io::Error::last_os_error()
        );
    }
}

#[cfg(target_os = "macos")]
fn macos_max_files_per_process() -> Option<libc::rlim_t> {
    let name = b"kern.maxfilesperproc\0";
    let mut value: libc::c_int = 0;
    let mut value_size = std::mem::size_of_val(&value);
    let result = unsafe {
        libc::sysctlbyname(
            name.as_ptr().cast(),
            (&mut value as *mut libc::c_int).cast(),
            &mut value_size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 {
        eprintln!(
            "failed to read macOS max open files per process: {}",
            std::io::Error::last_os_error()
        );
        return None;
    }

    (value > 0).then_some(value as libc::rlim_t)
}

#[cfg(not(target_os = "macos"))]
fn raise_open_files_soft_limit() {}

fn main() {
    configure_allocator();
    if env::args().nth(1).as_deref() == Some("--workbench-runtime-work-storage") {
        let args: Vec<_> = env::args_os().skip(2).collect();
        let result = match args.as_slice() {
            [command, home, stopped, version]
                if command == "migrate" && stopped == "--executor-stopped" && version == "--version" =>
                wegent_executor::runtime_work::runtime_work_storage_command("migrate", std::path::Path::new(home), None),
            [command, home, stopped, version]
                if command == "replace-staged" && stopped == "--executor-stopped" && version == "--version" =>
                wegent_executor::runtime_work::runtime_work_storage_command("replace-staged", std::path::Path::new(home), None),
            [command, home, destination, version] if command == "export" && version == "--version" =>
                wegent_executor::runtime_work::runtime_work_storage_command("export", std::path::Path::new(home), Some(std::path::Path::new(destination))),
            _ => Err(std::io::Error::other("Expected migrate <executor home> --executor-stopped or export <executor home> <destination>")),
        };
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        println!(r#"{{"runtime_work_storage":1,"complete":true}}"#);
        return;
    }
    if env::args().nth(1).as_deref() == Some("--workbench-codex-providers-migrate") {
        wegent_executor::logging::reserve_executor_stdout_for_protocol();
        let args: Vec<_> = env::args().skip(2).collect();
        let result = match args.as_slice() {
            [request, stopped, version]
                if stopped == "--executor-stopped" && version == "--version" =>
            {
                wegent_executor::local::codex_provider_migration::run(request)
            }
            _ => Err("Codex provider migration requires a request and --executor-stopped".into()),
        };
        match result {
            Ok(response) => println!("{response}"),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    let app_startup = env::var_os("WEGENT_APP_IPC_ENDPOINT").is_some();
    if app_startup {
        eprintln!("executor startup: process entered");
    }
    if env::args().nth(1).as_deref() == Some("--workbench-project-state") {
        if let Err(error) = wegent_executor::runtime_work::run_project_state_query() {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if env::args().nth(1).as_deref() == Some("--migrate-workspace-metadata") {
        let args: Vec<_> = env::args().skip(2).collect();
        let result = match args.as_slice() {
            [root, stopped] if stopped == "--executor-stopped" =>
                wegent_executor::migrate_workspace_metadata(std::path::Path::new(root)),
            _ => Err("Stop every executor sharing this workspace, then run --migrate-workspace-metadata <absolute-workspace-root> --executor-stopped".into()),
        };
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        println!("Workspace metadata migration complete; repositories were not moved");
        return;
    }
    if env::args().nth(1).as_deref() == Some("--workbench-codex-migration-check") {
        let result = env::args()
            .nth(2)
            .ok_or_else(|| "Missing Codex Home".to_owned())
            .and_then(|home| {
                wegent_executor::local::workbench_codex_migration::check(std::path::Path::new(
                    &home,
                ))
            });
        // Return bounded, credential-free diagnostics without initializing the runtime.
        println!(
            "{}",
            match result {
                Ok(()) => serde_json::json!({"codex_home_migration": 1, "allowed": true}),
                Err(reason) =>
                    serde_json::json!({"codex_home_migration": 1, "allowed": false, "reason": reason}),
            }
        );
        return;
    }
    if env::args().nth(1).as_deref() == Some("--workbench-lock") {
        let result = env::args()
            .nth(2)
            .ok_or_else(|| "Missing migration lock resources".to_owned())
            .and_then(|resources| {
                wegent_executor::local::workbench_lock::run(
                    &resources,
                    env::args().any(|argument| argument == "--workbench-lock-wait"),
                )
            });
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::local::workbench_schema::is_query(env::args().skip(1)) {
        println!("{}", wegent_executor::local::workbench_schema::response());
        return;
    }
    raise_open_files_soft_limit();
    if wegent_executor::plugin_python::is_plugin_python_command() {
        match runtime().block_on(wegent_executor::plugin_python::run()) {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("plugin Python execution failed: {error}");
                std::process::exit(1);
            }
        }
    }
    if wegent_executor::artifact_cli::is_artifact_command() {
        if let Err(error) = runtime().block_on(wegent_executor::artifact_cli::run()) {
            eprintln!("artifact command failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::plugin_workspace_cli::is_plugin_workspace_command() {
        if let Err(error) = runtime().block_on(wegent_executor::plugin_workspace_cli::run()) {
            eprintln!("plugin workspace command failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::connector_mcp::is_connector_mcp_command() {
        if let Err(error) = runtime().block_on(wegent_executor::connector_mcp::run()) {
            eprintln!("connector MCP server failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::browser_mcp::is_browser_mcp_command() {
        if let Err(error) = runtime().block_on(wegent_executor::browser_mcp::run()) {
            eprintln!("browser MCP server failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::computer_use_mcp::is_computer_use_mcp_command() {
        if let Err(error) = runtime().block_on(wegent_executor::computer_use_mcp::run()) {
            eprintln!("computer use MCP server failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    if wegent_executor::task_runtime::mcp::is_space_mcp_command() {
        if let Err(error) = runtime().block_on(wegent_executor::task_runtime::mcp::run()) {
            eprintln!("task MCP server failed: {error}");
            std::process::exit(1);
        }
        return;
    }

    let args = match CliArgs::parse_from(env::args()) {
        Ok(args) => args,
        Err(error) => {
            wegent_executor::logging::write_executor_error_line(&error.to_string());
            std::process::exit(2);
        }
    };
    if !args.help && !args.version {
        install_app_sidecar_lifecycle_watchdog();
    }
    if app_startup {
        eprintln!("executor startup: loading shell environment");
    }
    let shell_environment = if should_hydrate_shell_environment(&args) {
        Some(wegent_executor::process_environment::hydrate_process_environment())
    } else {
        None
    };
    if app_startup {
        eprintln!("executor startup: shell environment loaded");
    }
    // Loopback backend sockets must bypass system HTTP proxies. Set this before
    // Tokio starts: POSIX environment mutation can race with TLS and DNS readers.
    env::set_var("NO_PROXY", "localhost,127.0.0.1,::1");
    let runtime_instance = runtime();
    if app_startup {
        eprintln!("executor startup: async runtime initialized");
    }
    let outcome = runtime_instance.block_on(wegent_executor::app::run_with_shell_environment(
        args,
        shell_environment,
    ));
    shutdown_runtime(runtime_instance);
    #[cfg(windows)]
    let outcome = finish_shutdown(
        outcome,
        wegent_executor::agents::confirm_dropped_agent_processes_exited(),
    );
    if let Err(error) = outcome {
        wegent_executor::logging::write_executor_error_line(&error.to_string());
        std::process::exit(error.exit_code());
    }
}

fn shutdown_runtime(runtime_instance: tokio::runtime::Runtime) {
    let started = std::time::Instant::now();
    let budget = wegent_executor::agents::remaining_shutdown_budget(RUNTIME_SHUTDOWN_BUDGET);
    runtime_instance.shutdown_timeout(budget);
    if started.elapsed() >= budget {
        wegent_executor::logging::write_executor_log_line(&format!(
            "executor runtime shutdown exceeded {}ms; exiting without draining blocking tasks",
            budget.as_millis()
        ));
    }
}

#[cfg(any(windows, test))]
fn finish_shutdown(
    outcome: Result<(), wegent_executor::app::AppError>,
    native_exit: Result<(), String>,
) -> Result<(), wegent_executor::app::AppError> {
    use wegent_executor::app::AppError;
    match outcome {
        Err(AppError::AgentShutdown(error)) => error
            .resolve(native_exit.is_ok())
            .map_err(AppError::AgentShutdown),
        Err(error) => Err(error),
        Ok(()) => native_exit.map_err(AppError::Server),
    }
}

fn should_hydrate_shell_environment(args: &CliArgs) -> bool {
    !args.help
        && !args.version
        && !args.upgrade
        && env::var_os("WEGENT_INHERIT_PROCESS_ENVIRONMENT").as_deref()
            != Some(std::ffi::OsStr::new("1"))
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Tokio runtime should initialize")
}

#[cfg(unix)]
fn install_app_sidecar_lifecycle_watchdog() {
    let Some(lifecycle_fd) = env::var("WEGENT_APP_LIFECYCLE_FD")
        .ok()
        .and_then(|value| value.trim().parse::<libc::c_int>().ok())
        .filter(|value| *value >= 3)
    else {
        return;
    };
    eprintln!("app sidecar lifecycle watchdog armed fd={lifecycle_fd}");
    thread::spawn(move || {
        let mut byte = 0_u8;
        loop {
            let read_result = unsafe { libc::read(lifecycle_fd, (&mut byte as *mut u8).cast(), 1) };
            if read_result > 0 {
                continue;
            }
            if read_result < 0
                && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
            {
                continue;
            }
            break;
        }
        // The owner is gone: request the same shutdown an owner disconnect
        // performs, so the agent processes this executor drove are stopped by
        // their owner. Nothing is left to request it again, so exit anyway if
        // the request cannot complete.
        wegent_executor::app::terminate_configuration_process_groups();
        unsafe {
            libc::killpg(libc::getpgrp(), libc::SIGTERM);
        }
        thread::sleep(WATCHDOG_EXIT_GRACE);
        // A session already preparing when the owner disappeared may have
        // registered during graceful shutdown. Do not let it escape _exit.
        wegent_executor::app::terminate_configuration_process_groups();
        unsafe {
            libc::_exit(0);
        }
    });
}

#[cfg(not(unix))]
fn install_app_sidecar_lifecycle_watchdog() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_native_exit_does_not_override_the_primary_runtime_error() {
        use wegent_executor::app::AppError;
        for native_exit in [Ok(()), Err("cleanup failed".to_owned())] {
            let outcome =
                finish_shutdown(Err(AppError::Server("runtime failed".into())), native_exit);
            assert!(
                matches!(outcome, Err(AppError::Server(message)) if message == "runtime failed")
            );
        }
        assert!(finish_shutdown(Ok(()), Err("unconfirmed tree".into())).is_err());
    }

    #[test]
    fn open_files_target_uses_configured_limit_when_supported() {
        assert_eq!(
            open_files_soft_limit_target(u64::MAX, Some(245_760)),
            OPEN_FILES_SOFT_LIMIT
        );
    }

    #[test]
    fn open_files_target_respects_process_hard_limit() {
        assert_eq!(open_files_soft_limit_target(4_096, Some(245_760)), 4_096);
    }

    #[test]
    fn open_files_target_respects_macos_kernel_limit() {
        assert_eq!(open_files_soft_limit_target(u64::MAX, Some(24_576)), 24_576);
    }
}
