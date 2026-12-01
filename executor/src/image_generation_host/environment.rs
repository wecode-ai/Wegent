//! Explicit plugin configuration stays private to its declared provider process.

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
};

pub(super) const PYTHON_RUNNER_ENV_VARS: &[&str] = &[
    "WEWORK_PYTHON_RUNTIME_URL",
    "WEWORK_PYTHON_RUNTIME_TOKEN",
    "WEGENT_PYTHON_PATH",
];

const OS_ENV_VARS: &[&str] = &[
    "PATH",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "USER",
    "LOGNAME",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
];

pub(super) fn validate_names(names: &[String]) -> Result<(), String> {
    let mut unique = BTreeSet::new();
    if names.len() > 64
        || names.iter().any(|name| {
            let first = name.as_bytes().first().copied();
            name.len() > 128
                || !first.is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                || reserved_name(&environment_key(name))
                || !unique.insert(environment_key(name))
        })
    {
        return Err("Invalid or reserved image provider environment declaration".to_owned());
    }
    Ok(())
}

fn environment_key(name: &str) -> String {
    #[cfg(windows)]
    {
        name.to_ascii_uppercase()
    }
    #[cfg(not(windows))]
    {
        name.to_owned()
    }
}

fn reserved_name(name: &str) -> bool {
    OS_ENV_VARS.contains(&name)
        || PYTHON_RUNNER_ENV_VARS.contains(&name)
        || crate::agents::task_identity::TASK_SCOPED_ENV_KEYS.contains(&name)
        || name == super::CONTEXT_ENV
        || name == "WEWORK_IMAGE_PROVIDER_TOKEN"
        || matches!(
            name,
            "BASH_ENV"
                | "ENV"
                | "SHELLOPTS"
                | "CDPATH"
                | "IFS"
                | "NODE_OPTIONS"
                | "NODE_PATH"
                | "PYTHONHOME"
                | "PYTHONPATH"
                | "PYTHONUSERBASE"
                | "PYTHONNOUSERSITE"
                | "PYTHONSTARTUP"
                | "PYTHONINSPECT"
                | "PYTHONBREAKPOINT"
                | "PYTHONEXECUTABLE"
        )
        || ["DYLD_", "LD_"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
}

pub(super) fn provider_environment(
    names: &[String],
    python_runner: bool,
    source: impl IntoIterator<Item = (OsString, OsString)>,
) -> BTreeMap<String, OsString> {
    let mut allowed: BTreeSet<String> = OS_ENV_VARS
        .iter()
        .copied()
        .chain(
            crate::agents::task_identity::TASK_SCOPED_ENV_KEYS
                .iter()
                .copied(),
        )
        .chain(names.iter().map(String::as_str))
        .map(environment_key)
        .collect();
    if python_runner {
        allowed.extend(
            PYTHON_RUNNER_ENV_VARS
                .iter()
                .map(|name| environment_key(name)),
        );
    }
    source
        .into_iter()
        .filter_map(|(name, value)| {
            let name = environment_key(name.to_str()?);
            allowed.contains(name.as_str()).then_some((name, value))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_generation_declared_environment_preserves_only_the_selected_provider() {
        let source: BTreeMap<OsString, OsString> = BTreeMap::from(
            [
                ("PATH".to_owned(), "/runtime/bin".to_owned()),
                ("WEGENT_TASK_WORKSPACE".to_owned(), "/workspace".to_owned()),
                ("AUTH_TOKEN".to_owned(), String::new()),
                (
                    "VENDOR_IMAGE_API_KEY".to_owned(),
                    "selected-secret".to_owned(),
                ),
                (
                    "OTHER_IMAGE_API_KEY".to_owned(),
                    "unrelated-secret".to_owned(),
                ),
                (
                    super::super::CONTEXT_ENV.to_owned(),
                    "default-provider-secret".to_owned(),
                ),
                (
                    "WEWORK_PYTHON_RUNTIME_TOKEN".to_owned(),
                    "preparation-token".to_owned(),
                ),
                ("PYTHONPATH".to_owned(), "/untrusted/python".to_owned()),
            ]
            .map(|(name, value)| (name.into(), value.into())),
        );
        let selected = vec!["VENDOR_IMAGE_API_KEY".to_owned()];
        let plain = provider_environment(&selected, false, source.clone());
        assert_eq!(plain["VENDOR_IMAGE_API_KEY"], "selected-secret");
        assert_eq!(plain["AUTH_TOKEN"], "");
        assert_eq!(plain["PATH"], "/runtime/bin");
        assert!(!plain.contains_key("OTHER_IMAGE_API_KEY"));
        assert!(!plain.contains_key(super::super::CONTEXT_ENV));
        assert!(!plain.contains_key("WEWORK_PYTHON_RUNTIME_TOKEN"));
        assert!(!plain.contains_key("PYTHONPATH"));
        let python = provider_environment(&selected, true, source);
        assert_eq!(python["WEWORK_PYTHON_RUNTIME_TOKEN"], "preparation-token");
        assert!(!python.contains_key("OTHER_IMAGE_API_KEY"));
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            let invalid = OsString::from_vec(vec![0xff]);
            let source = [
                (OsString::from("OTHER_IMAGE_API_KEY"), invalid.clone()),
                (invalid.clone(), OsString::from("unrelated")),
                (OsString::from("VENDOR_IMAGE_API_KEY"), invalid.clone()),
            ];
            let retained = provider_environment(&selected, false, source);
            assert_eq!(retained.len(), 1);
            assert_eq!(retained["VENDOR_IMAGE_API_KEY"], invalid);
        }
    }

    #[test]
    fn image_generation_environment_declarations_cannot_override_host_authority() {
        validate_names(&[]).unwrap();
        validate_names(&[
            "VENDOR_IMAGE_API_KEY".to_owned(),
            "VENDOR_IMAGE_CONFIG".to_owned(),
            "vendor_image_key".to_owned(),
            "_vendor_config".to_owned(),
        ])
        .unwrap();
        for names in [
            vec!["AUTH_TOKEN"],
            vec!["WEWORK_IMAGE_CONTEXT"],
            vec!["WEWORK_IMAGE_PROVIDER_TOKEN"],
            vec!["WEWORK_PYTHON_RUNTIME_TOKEN"],
            vec!["PATH"],
            vec!["PYTHONPATH"],
            vec!["LD_PRELOAD"],
            vec!["NODE_OPTIONS"],
            vec!["bad-name"],
            vec![""],
            vec!["1_BAD"],
            vec!["VENDOR_KEY", "VENDOR_KEY"],
        ] {
            assert!(
                validate_names(&names.into_iter().map(str::to_owned).collect::<Vec<_>>()).is_err()
            );
        }
    }
}
