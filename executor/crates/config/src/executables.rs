//! Native harness discovery shared by conversation runners and terminal tools.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, OnceLock, Weak},
};

use crate::home::configured_home_dir;

const STANDARD_DEVELOPER_PATHS: &[&str] = &[
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/Library/Apple/usr/bin",
];

/// Use the same ordered search path for discovery and child processes.
pub fn process_search_paths<'a>(
    current: &'a str,
    runtime_bin: Option<&'a str>,
    extra: Option<&'a str>,
) -> impl Iterator<Item = PathBuf> + 'a {
    let mut seen = HashSet::new();
    runtime_bin
        .into_iter()
        .chain([current])
        .chain(extra)
        .flat_map(env::split_paths)
        .chain(STANDARD_DEVELOPER_PATHS.iter().map(PathBuf::from))
        .filter(move |path| !path.as_os_str().is_empty() && seen.insert(path.clone()))
}

#[derive(Clone, Copy)]
pub struct Harness {
    pub id: &'static str,
    pub command: &'static str,
    bundles: &'static [&'static str],
    home_dirs: &'static [&'static str],
}

pub const CODEX: Harness = Harness {
    bundles: if cfg!(target_os = "macos") {
        &[
            "/Applications/ChatGPT.app/Contents/Resources/codex",
            "/Applications/Codex.app/Contents/Resources/codex",
        ]
    } else {
        &[]
    },
    ..Harness::new("codex", "codex", &[])
};
pub const CLAUDE: Harness =
    Harness::new("claude_code", "claude", &[".claude/local", ".claude/bin"]);
pub const ANTIGRAVITY: Harness = Harness::new("antigravity", "agy", &[]);

/// Shared with the desktop picker. Only built-in commands and flags can be
/// registered here. A custom ACP entry has its own device-scoped identity.
#[derive(serde::Deserialize)]
pub struct AcpPreset {
    pub id: &'static str,
    pub kind: &'static str,
    pub label: &'static str,
    pub command: &'static str,
    pub args: Vec<String>,
    pub model_list_method: Option<&'static str>,
    pub client_meta: Option<serde_json::Value>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    home_dirs: Vec<&'static str>,
}

pub static ACP_PRESETS: LazyLock<Vec<AcpPreset>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("acp-presets.json")).expect("Invalid built-in ACP presets")
});

impl AcpPreset {
    pub fn by_id(id: &str) -> Option<&'static Self> {
        ACP_PRESETS.iter().find(|preset| preset.id == id)
    }

    pub fn by_kind(kind: &str) -> Option<&'static Self> {
        ACP_PRESETS.iter().find(|preset| preset.kind == kind)
    }

    pub fn harness(&'static self) -> Harness {
        Harness::new(self.kind, self.command, &self.home_dirs)
    }
}

pub static OPENCODE: LazyLock<Harness> =
    LazyLock::new(|| AcpPreset::by_kind("opencode").unwrap().harness());
pub static KIMI: LazyLock<Harness> =
    LazyLock::new(|| AcpPreset::by_kind("kimi_code").unwrap().harness());

impl Harness {
    const fn new(
        id: &'static str,
        command: &'static str,
        home_dirs: &'static [&'static str],
    ) -> Self {
        Self {
            id,
            command,
            home_dirs,
            bundles: &[],
        }
    }

    pub fn installed(self) -> Option<PathBuf> {
        self.find(self.command)
    }

    /// Explicit paths are authoritative, including when the installation is gone.
    pub fn find(self, executable: &str) -> Option<PathBuf> {
        let name = executable.trim();
        if name.is_empty() {
            return None;
        }
        if name.contains(['/', '\\']) {
            return executable_candidate(PathBuf::from(name));
        }
        if name == self.command {
            return self
                .default_probe()
                .get_or_init(|| self.search(name))
                .clone();
        }
        self.search(name)
    }

    // Share overlapping picker, terminal and startup lookups. Only built-in
    // names are keys, and the last caller drops the result, including misses.
    fn default_probe(self) -> Arc<OnceLock<Option<PathBuf>>> {
        type Probe = Weak<OnceLock<Option<PathBuf>>>;
        static PROBES: LazyLock<Mutex<HashMap<&'static str, Probe>>> =
            LazyLock::new(Default::default);
        let mut probes = PROBES.lock().unwrap_or_else(|error| error.into_inner());
        let entry = probes.entry(self.id).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let probe = Arc::default();
            *entry = Arc::downgrade(&probe);
            probe
        })
    }

    fn search(self, name: &str) -> Option<PathBuf> {
        let path = env::var("PATH").unwrap_or_default();
        let runtime_bin = env::var("WEWORK_RUNTIME_BIN").ok();
        let extra = env::var("WEGENT_EXTRA_PATHS").ok();
        let paths = process_search_paths(&path, runtime_bin.as_deref(), extra.as_deref())
            .chain(windows_fallback_search_paths());
        self.find_command(name, paths, configured_home_dir().as_deref())
    }

    fn find_command(
        self,
        name: &str,
        paths: impl Iterator<Item = PathBuf>,
        home: Option<&Path>,
    ) -> Option<PathBuf> {
        let default = name == self.command;
        let bundles = self.bundles.iter().filter(|_| default).map(PathBuf::from);
        let user_dirs = home.into_iter().flat_map(|home| {
            [".local/bin"]
                .into_iter()
                .chain(self.home_dirs.iter().copied().filter(|_| default))
                .chain([
                    ".npm-global/bin",
                    ".volta/bin",
                    ".bun/bin",
                    ".local/share/pnpm",
                ])
                .map(move |dir| home.join(dir))
        });
        let directories = paths.chain(user_dirs);
        // Never auto-select a binary relative to the current workspace.
        bundles
            .chain(
                directories
                    .filter(|dir| dir.is_absolute())
                    .map(|dir| dir.join(name)),
            )
            .find_map(executable_candidate)
    }

    pub fn resolve(self, value: &str) -> String {
        let value = value.trim();
        if is_resolved_path(value) {
            return value.to_owned();
        }
        self.find(value)
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| value.to_owned())
    }
}

/// A complete path needs no search or platform-specific suffix expansion.
pub fn is_resolved_path(value: &str) -> bool {
    let path = Path::new(value);
    path.is_absolute() && (!cfg!(windows) || path.extension().is_some())
}

pub fn resolve_codex_binary() -> String {
    read_binary("CODEX_BINARY_PATH", "CODEX_BIN", CODEX.command)
}

pub fn resolve_codex_binary_path(value: &str) -> String {
    CODEX.resolve(value)
}

pub fn resolve_claude_binary() -> String {
    resolve_claude_binary_path(&configured_claude_binary())
}

pub fn configured_claude_binary() -> String {
    read_binary("CLAUDE_BINARY_PATH", "CLAUDE_BIN", CLAUDE.command)
}

pub fn resolve_claude_binary_path(value: &str) -> String {
    CLAUDE.resolve(value)
}

fn read_binary(primary: &str, secondary: &str, default: &str) -> String {
    [primary, secondary]
        .into_iter()
        .filter_map(|key| env::var(key).ok())
        .find(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_owned())
        .unwrap_or_else(|| default.to_owned())
}

fn windows_fallback_search_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let mut paths = Vec::new();
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join("AppData/Roaming/npm"));
            paths.push(home.join(".cargo/bin"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            paths.push(PathBuf::from(local).join("npm"));
        }
        paths
    }
    #[cfg(not(windows))]
    Vec::new()
}

fn executable_candidate(path: PathBuf) -> Option<PathBuf> {
    #[cfg(windows)]
    if path.extension().is_none() {
        return ["exe", "cmd", "bat", "com"]
            .into_iter()
            .map(|ext| path.with_extension(ext))
            .find(|candidate| candidate.is_file());
    }
    let metadata = path.metadata().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    metadata.is_file().then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn discovery_tracks_user_installs_without_overriding_an_explicit_path() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let bin = home.join("path");
        let installed = home.join(".claude/local");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&installed).unwrap();
        let name = if cfg!(windows) {
            "claude.cmd"
        } else {
            "claude"
        };
        let explicit = bin.join(name);
        let user = installed.join(name);
        let discover =
            || CLAUDE.find_command(CLAUDE.command, [bin.clone()].into_iter(), Some(home));

        #[cfg(unix)]
        fs::write(&explicit, "not executable").unwrap();
        assert_eq!(discover(), None);
        fs::write(&user, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&user, fs::Permissions::from_mode(0o700)).unwrap();
        }
        assert_eq!(discover().as_ref(), Some(&user));
        #[cfg(windows)]
        assert_eq!(
            CLAUDE.resolve(user.with_extension("").to_str().unwrap()),
            user.to_string_lossy()
        );
        assert_eq!(CLAUDE.find(explicit.to_str().unwrap()), None);
        fs::copy(&user, &explicit).unwrap();
        assert_eq!(discover().as_ref(), Some(&explicit));
        fs::remove_file(explicit).unwrap();
        assert_eq!(discover(), Some(user));
    }
}
