// SPDX-License-Identifier: Apache-2.0

//! Run a plugin's Python script without changing the surrounding task environment.

use std::{env, ffi::OsString, fs, path::Path, path::PathBuf, process::Stdio};

use tokio::process::Command;

pub(crate) const INSTRUCTIONS: &str = r#"Wework Python plugin execution:
When a plugin skill needs to execute a bundled Python script, use the host runner:
  "$WEGENT_EXECUTOR_BINARY" plugin-python /absolute/plugin/path/scripts/example.py [script arguments]
In PowerShell use: & $env:WEGENT_EXECUTOR_BINARY plugin-python <script-path> <arguments>.
This host rule overrides python/python3/uv invocation examples in plugin skills. Read the skill first, resolve its actual script path, and pass script arguments unchanged. Keep the task's working directory. The runner checks the plugin script, prepares Wework Python on demand, shows preparation progress in the desktop UI, selects a ready interpreter, and runs only that plugin child with it. Managed Python is preferred; during preparation the host may temporarily select a validated local Python only when the plugin explicitly declares compatible, dependency-free execution. Use the shell tool's background/session support when preparation takes time, and wait for the same process to finish. Do not start a second preparation or switch to system Python after a preparation error; report the failure and let the user retry from the progress notice or execution environment settings.
Use this runner only for scripts belonging to a plugin package. Ordinary project scripts and shell commands keep their existing Python environment. Do not export PATH, PYTHONHOME or PYTHONPATH for the task, install system Python, or install packages into the shared managed interpreter. Plugin-specific dependency environments remain the plugin's responsibility.
"#;

/// Plugin runner guidance for the current execution environment.
pub fn instructions() -> &'static str {
    if crate::python_runtime::managed_python_bridge_configured() {
        INSTRUCTIONS
    } else {
        r#"For plugin scripts declaring runtimeRequirements.python.systemFallback with an exact Python 3.x minor version and dependencies: [] (or the verified wegent-knowledge 0.2.2 script), use "$WEGENT_EXECUTOR_BINARY" plugin-python /absolute/plugin/path/scripts/example.py [script arguments]. This injects the current task identity using the device's installed interpreter. Never install Python or dependencies."#
    }
}
pub fn is_plugin_python_command() -> bool {
    env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("plugin-python"))
}

pub async fn run() -> Result<i32, String> {
    let mut args = env::args_os().skip(2);
    let first = args
        .next()
        .ok_or("usage: wegent-executor plugin-python <plugin-script.py> [script arguments]")?;
    let mcp = first == "--mcp";
    let script = if mcp {
        args.next()
            .ok_or("Plugin Python MCP requires a script path")?
    } else {
        first
    };
    run_script(Path::new(&script), args, mcp).await
}

async fn run_script(
    script: &Path,
    args: impl IntoIterator<Item = OsString>,
    mcp: bool,
) -> Result<i32, String> {
    let (script, manifest) = plugin_script(script)?;
    let interpreter = if crate::python_runtime::managed_python_bridge_configured() {
        crate::python_runtime::prepare_plugin_python(&plugin_root(&script)?, !mcp).await?
    } else if !mcp {
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            standalone(&script, &manifest),
        )
        .await
        .map_err(|_| "Python interpreter selection timed out")??
    } else {
        return Err("Wework managed Python is unavailable on this execution device".into());
    };
    let mut command = plugin_command(&interpreter, &script, args, mcp)?;
    inject_current(
        &mut command,
        manifest
            .pointer("/runtimeRequirements/python/refreshRuntimeToken")
            .is_some_and(|v| v == true),
    )
    .await?;
    #[cfg(unix)]
    if mcp {
        use std::os::unix::process::CommandExt;
        return Err(format!(
            "Failed to execute the plugin Python MCP: {}",
            command.as_std_mut().exec()
        ));
    }
    let status = command
        .status()
        .await
        .map_err(|error| format!("Failed to execute the plugin Python script: {error}"))?;
    Ok(status.code().unwrap_or(1))
}

fn plugin_manifest(root: &Path) -> Result<serde_json::Value, String> {
    [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]
        .iter()
        .filter_map(|path| {
            let bytes = fs::read(root.join(path)).ok()?;
            serde_json::from_slice::<serde_json::Value>(&bytes).ok()
        })
        .find(|m| {
            m["name"]
                .as_str()
                .is_some_and(|name| !name.trim().is_empty())
        })
        .ok_or_else(|| "The plugin Python script's plugin manifest is invalid".into())
}

fn system_version(script: &Path, manifest: &serde_json::Value) -> Result<String, String> {
    let fallback = manifest.pointer("/runtimeRequirements/python/systemFallback");
    if let Some(requirement) = fallback {
        let version = requirement["version"].as_str().unwrap_or_default();
        if requirement["dependencies"]
            .as_array()
            .is_some_and(Vec::is_empty)
            && version
                .strip_prefix("3.")
                .is_some_and(|minor| !minor.is_empty() && minor.bytes().all(|c| c.is_ascii_digit()))
        {
            return Ok(version.to_owned());
        }
    } else if manifest["name"] == "wegent-knowledge"
        && manifest["version"] == "0.2.2"
        && script == plugin_root(script)?.join("scripts/knowledge_mcp.py")
    {
        return Ok("3.10+".into());
    }
    Err("Standalone Python requires runtimeRequirements.python.systemFallback with a 3.x minor version and empty dependencies".into())
}

async fn standalone(
    script: &Path,
    manifest: &serde_json::Value,
) -> Result<crate::python_runtime::PluginPythonInterpreter, String> {
    let version = system_version(script, manifest)?;
    let suffix = env::consts::EXE_SUFFIX;
    let generic = if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    };
    let exact = format!("python{version}{suffix}");
    let mut seen = std::collections::HashSet::new();
    for dir in
        env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute())
    {
        for name in [generic, exact.as_str()] {
            if name == exact && version.ends_with('+') {
                continue;
            }
            let path = dir.join(name);
            let Ok(target) = path.canonicalize() else {
                continue;
            };
            if !seen.insert(target) || !path.is_file() {
                continue;
            }
            let mut probe = Command::new(&path);
            probe
                .env_clear()
                .args(["-I", "-B", "-S", "-c", VERSION_CHECK, &version])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if matches!(tokio::time::timeout(std::time::Duration::from_secs(2),probe.status()).await, Ok(Ok(status)) if status.success())
            {
                return Ok(crate::python_runtime::PluginPythonInterpreter {
                    path,
                    source: "standalone".into(),
                    version,
                });
            }
        }
    }
    Err(format!("Plugin requires Python {version}"))
}

const VERSION_CHECK: &str = "import sys; v=sys.argv[1]; sys.exit(0 if (sys.version_info[:2]>=(3,10) if v=='3.10+' else v=='.'.join(map(str,sys.version_info[:2]))) else 1)";

async fn inject_current(command: &mut Command, refresh: bool) -> Result<(), String> {
    let Ok(url) = env::var("WEGENT_TURN_BROKER") else {
        return Ok(());
    };
    let error = "Cannot obtain current task credentials";
    let url = reqwest::Url::parse(&url).map_err(|_| error)?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.path() != "/v1/runtime"
    {
        return Err(error.into());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(std::time::Duration::from_secs(
            crate::plugin_account_auth::broker::runtime::RESOLVE_SECONDS
                + crate::plugin_account_auth::broker::runtime::MAX_AUTH_WAIT
                + 2,
        ))
        .build()
        .map_err(|_| error)?;
    let value = client
        .post(url)
        .bearer_auth(env::var("WEGENT_TURN_BROKER_TOKEN").map_err(|_| error)?)
        .json(&env::var("WEGENT_TASK_ID").map_err(|_| error)?)
        .send()
        .await
        .map_err(|_| error)?
        .error_for_status()
        .map_err(|_| error)?
        .text()
        .await
        .map_err(|_| error)?;
    if value.is_empty() {
        return Err(error.into());
    }
    // Opted-in processes POST the JSON task ID with this turn's bearer before each request.
    if !refresh {
        command
            .env_remove("WEGENT_TURN_BROKER")
            .env_remove("WEGENT_TURN_BROKER_TOKEN");
    }
    command.env("WEGENT_RUNTIME_AUTH_TOKEN", value);
    Ok(())
}

const KNOWLEDGE_022_SHA256: &str =
    "403143ceedcd8b90024a5053cf830382a33d6f08df4d5c5f82d01bba5d92078b";

fn standalone_args(command: &mut Command, version: &str, digest: &str) {
    // Check the actual interpreter in the isolated script process.
    command.args(["-I","-B","-S","-c",concat!(
            "import runpy,sys; v=sys.argv.pop(1); ",
            "ok=sys.version_info[:2]>=(3,10) if v=='3.10+' else v=='.'.join(map(str,sys.version_info[:2])); ",
            "ok or sys.exit('Plugin requires Python '+v); ",
            "digest=sys.argv.pop(1); sys.argv.pop(0);\n",
            "if v=='3.10+':\n",
            " import hashlib,pathlib\n",
            " code=pathlib.Path(sys.argv[0]).read_bytes()\n",
            " if hashlib.sha256(code).hexdigest()!=digest: sys.exit('Unverified legacy knowledge script')\n",
            " exec(compile(code,sys.argv[0],'exec'),{'__name__':'__main__','__file__':sys.argv[0]})\n",
            "else: import os; sys.path.insert(0,os.path.dirname(sys.argv[0])); runpy.run_path(sys.argv[0],run_name='__main__')"
        )]).arg(version).arg(digest);
}

fn plugin_command(
    interpreter: &crate::python_runtime::PluginPythonInterpreter,
    script: &Path,
    args: impl IntoIterator<Item = OsString>,
    mcp: bool,
) -> Result<Command, String> {
    let mut command = Command::new(&interpreter.path);
    interpreter.configure(&mut command)?;
    if interpreter.source == "standalone" {
        standalone_args(&mut command, &interpreter.version, KNOWLEDGE_022_SHA256);
    }
    if mcp {
        command.args(["-E", "-s", "-B"]);
    }
    command
        .arg(script)
        .args(args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    // The installation bridge is a host capability, not a plugin credential.
    command.env_remove("WEWORK_PYTHON_RUNTIME_URL");
    command.env_remove("WEWORK_PYTHON_RUNTIME_TOKEN");
    Ok(command)
}

fn plugin_script(path: &Path) -> Result<(PathBuf, serde_json::Value), String> {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .map_err(|error| error.to_string())?
            .join(path)
    };
    if path.extension().and_then(|value| value.to_str()) != Some("py") {
        return Err("The plugin runner requires a Python script path".to_owned());
    }
    let script = path
        .canonicalize()
        .map_err(|error| format!("Plugin Python script is unavailable: {error}"))?;
    if !script.is_file() {
        return Err("The plugin Python script must be a regular file".to_owned());
    }
    let root = plugin_root(&path)?;
    if !script.starts_with(&root) {
        return Err("The Python script resolves outside its plugin package".to_owned());
    }
    Ok((script, plugin_manifest(&root)?))
}

fn plugin_root(path: &Path) -> Result<PathBuf, String> {
    path.ancestors()
        .skip(1)
        .find(|directory| {
            [".codex-plugin/plugin.json", ".claude-plugin/plugin.json"]
                .iter()
                .any(|manifest| directory.join(manifest).is_file())
        })
        .ok_or("The Python script must belong to a plugin package")?
        .canonicalize()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "plugin_python_tests.rs"]
mod tests;
