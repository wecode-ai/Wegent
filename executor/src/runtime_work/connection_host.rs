use crate::local::app_ipc::AppIpcError;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{Arc, Mutex, Once, OnceLock, RwLock},
    time::Duration,
};

type DependencySource = (String, String);
type DependencyKey = (String, String, String, String);
type ActionToolKey = (String, String, String, String, String);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ReviewReader {
    Native,
    Collected,
}

#[derive(Clone, Debug)]
struct ProviderMetadata {
    channel: Option<String>,
    activation_mode: String,
    #[allow(dead_code)]
    resource_selection: String,
    actions: BTreeMap<String, BTreeSet<String>>,
}

#[derive(Default, Clone, Debug)]
pub(crate) struct AuthoritativeDeclarations {
    references: Vec<Value>,
    dependencies: BTreeMap<DependencyKey, usize>,
    dependency_sources: BTreeSet<DependencySource>,
    uninstall_guard: BTreeMap<String, usize>,
    action_tools: BTreeMap<ActionToolKey, Value>,
    providers: BTreeMap<String, ProviderMetadata>,
    guidance: Vec<Value>,
    review_readers: BTreeMap<(String, String), Option<ReviewReader>>,
}

impl AuthoritativeDeclarations {
    pub(crate) fn parse_manifests(manifests: &[Value]) -> Result<Self, AppIpcError> {
        let mut out = Self::default();
        let mut seen_providers = BTreeSet::new();
        for manifest in manifests {
            out.append_manifest(None, manifest, &mut seen_providers, None, true)?;
        }
        Ok(out)
    }

    pub(crate) fn from_tiers(
        managed: &[Value],
        static_delivery: &[Value],
        account_bundles: &[Value],
        temporary_approved: &[(String, Value)],
        strict_static: bool,
    ) -> Result<Self, AppIpcError> {
        let mut out = Self::default();
        let mut seen_providers = BTreeSet::new();
        for manifest in managed {
            let _ = out.append_manifest(None, manifest, &mut seen_providers, None, false);
        }
        let mut static_seen = BTreeSet::new();
        for manifest in static_delivery {
            if strict_static {
                out.append_manifest(
                    None,
                    manifest,
                    &mut seen_providers,
                    Some(&mut static_seen),
                    true,
                )?;
            } else {
                let _ = out.append_manifest(None, manifest, &mut seen_providers, None, false);
            }
        }
        for manifest in account_bundles {
            let _ = out.append_manifest(None, manifest, &mut seen_providers, None, false);
        }
        for (prefix, manifest) in temporary_approved {
            let _ = out.append_manifest(
                Some(prefix.as_str()),
                manifest,
                &mut seen_providers,
                None,
                false,
            );
        }
        Ok(out)
    }

    fn append_manifest(
        &mut self,
        prefix: Option<&str>,
        manifest: &Value,
        seen_providers: &mut BTreeSet<String>,
        tier_seen: Option<&mut BTreeSet<String>>,
        strict_duplicate: bool,
    ) -> Result<(), AppIpcError> {
        let invalid = || {
            AppIpcError::new(
                "invalid_connection_manifest",
                "Installed connection declaration is invalid",
            )
        };
        let name = manifest["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .ok_or_else(invalid)?;
        let connections = &manifest["wework"]["connections"];
        if connections["apiVersion"] != 1 {
            return Err(invalid());
        }

        // Stage all mutations for this manifest and commit only after complete validation.
        let base_ref_index = self.references.len();
        let mut staged_references = Vec::new();
        let mut staged_dependencies = BTreeMap::new();
        let mut staged_dependency_sources = BTreeSet::new();
        let mut staged_uninstall_guard = BTreeMap::new();
        let mut staged_action_tools = BTreeMap::new();
        let mut staged_guidance = Vec::new();
        let mut staged_review_readers = BTreeMap::new();
        let mut staged_providers = BTreeMap::new();
        let mut staged_seen = BTreeSet::new();
        let mut staged_tier_seen = BTreeSet::new();

        for provider in connections["providers"].as_array().ok_or_else(invalid)? {
            let raw_id = provider["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?;
            let provider_id = match prefix {
                Some(prefix) => format!("{prefix}{name}/{raw_id}"),
                None => format!("{name}/{raw_id}"),
            };
            if let Some(tier) = tier_seen.as_deref() {
                if tier.contains(&provider_id) || !staged_tier_seen.insert(provider_id.clone()) {
                    if strict_duplicate {
                        return Err(invalid());
                    }
                    continue;
                }
                if seen_providers.contains(&provider_id) {
                    // Higher-priority tier (e.g. managed) already owns this provider.
                    continue;
                }
                staged_seen.insert(provider_id.clone());
            } else if seen_providers.contains(&provider_id)
                || !staged_seen.insert(provider_id.clone())
            {
                if strict_duplicate {
                    return Err(invalid());
                }
                continue;
            }

            let channel = match provider.get("channel").and_then(Value::as_str) {
                Some("email" | "message" | "git") => {
                    provider["channel"].as_str().map(str::to_owned)
                }
                Some(_) => return Err(invalid()),
                None => None,
            };
            let activation_mode = match provider.get("activationMode").and_then(Value::as_str) {
                Some("ordered") => "ordered".to_owned(),
                Some("time") | None => "time".to_owned(),
                Some(_) => return Err(invalid()),
            };
            let resource_selection = match provider.get("resourceSelection").and_then(Value::as_str)
            {
                Some("list") => "list".to_owned(),
                Some("search") | None => "search".to_owned(),
                Some(_) => return Err(invalid()),
            };

            let mut actions = BTreeMap::new();
            if let Some(raw_actions) = provider.get("actions").and_then(Value::as_array) {
                for action in raw_actions {
                    let Some(action_id) = action["id"].as_str().filter(|id| !id.is_empty()) else {
                        return Err(invalid());
                    };
                    let kinds: BTreeSet<String> = action["resourceKinds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|k| !k.is_empty())
                        .map(str::to_owned)
                        .collect();
                    actions
                        .entry(action_id.to_owned())
                        .or_insert_with(BTreeSet::new)
                        .extend(kinds);
                }
            }

            let uses = provider["uses"].as_array().ok_or_else(invalid)?;
            let mut declared_aliases = BTreeSet::new();
            for alias in uses {
                let alias = alias
                    .as_str()
                    .filter(|a| !a.is_empty())
                    .ok_or_else(invalid)?;
                declared_aliases.insert(alias.to_owned());
                let dependency = &connections["dependencies"][alias];
                if dependency["kind"] != "codexPlugin" {
                    return Err(invalid());
                }
                for source in std::iter::once(&dependency["source"]).chain(
                    dependency["alternateSources"]
                        .as_array()
                        .into_iter()
                        .flatten(),
                ) {
                    let marketplace = source["marketplaceId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(invalid)?;
                    let plugin = source["pluginId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(invalid)?;
                    let key = (
                        provider_id.clone(),
                        alias.to_owned(),
                        marketplace.to_owned(),
                        plugin.to_owned(),
                    );
                    if self.dependencies.contains_key(&key)
                        || staged_dependencies.contains_key(&key)
                    {
                        return Err(invalid());
                    }
                    let index = base_ref_index + staged_references.len();
                    staged_dependencies.insert(key, index);
                    staged_dependency_sources.insert((marketplace.to_owned(), plugin.to_owned()));
                    if !self.uninstall_guard.contains_key(plugin) {
                        staged_uninstall_guard
                            .entry(plugin.to_owned())
                            .or_insert(index);
                    }
                    let mcp = provider["mcpReadTools"].get(alias).filter(|v| !v.is_null());
                    let cli = provider["cliReadTools"].get(alias).filter(|v| !v.is_null());
                    let cli_action = provider["cliActionTools"]
                        .get(alias)
                        .filter(|v| !v.is_null());
                    let mut reference = json!({
                        "providerId": provider_id,
                        "alias": alias,
                        "marketplaceId": marketplace,
                        "pluginId": plugin,
                        "version": dependency["version"].as_str().unwrap_or("*"),
                        "mcpRead": mcp.is_some() || (cli.is_none() && cli_action.is_none()),
                        "readTools": mcp.cloned().unwrap_or(json!([])),
                        "cliReadTools": cli,
                    });
                    if let Some(cli_action) = cli_action {
                        reference["cliActionTools"] = cli_action.clone();
                    }
                    staged_references.push(reference);
                }
            }

            if let Some(cli_action_tools) = provider.get("cliActionTools") {
                if !cli_action_tools.is_null() {
                    let map = cli_action_tools.as_object().ok_or_else(invalid)?;
                    for (alias, spec) in map {
                        if !declared_aliases.contains(alias) {
                            return Err(invalid());
                        }
                        let dependency = &connections["dependencies"][alias];
                        let output_args = spec
                            .get("outputArgs")
                            .and_then(Value::as_array)
                            .ok_or_else(invalid)?;
                        if !output_args
                            .iter()
                            .all(|item| item.as_str().is_some_and(|s| !s.is_empty()))
                        {
                            return Err(invalid());
                        }
                        let actions_map = spec
                            .get("actions")
                            .and_then(Value::as_object)
                            .ok_or_else(invalid)?;
                        for (action_id, operations) in actions_map {
                            if !actions.contains_key(action_id) || !operations.is_object() {
                                return Err(invalid());
                            }
                            let mut action_decl = json!({
                                "outputArgs": output_args,
                                "operations": operations,
                            });
                            if let Some(slug) = spec.get("connectorSlug").and_then(Value::as_str) {
                                action_decl["connectorSlug"] = json!(slug);
                            }
                            if let Some(tool_id) = spec.get("toolId").and_then(Value::as_str) {
                                action_decl["toolId"] = json!(tool_id);
                            }
                            for source in std::iter::once(&dependency["source"]).chain(
                                dependency["alternateSources"]
                                    .as_array()
                                    .into_iter()
                                    .flatten(),
                            ) {
                                let marketplace =
                                    source["marketplaceId"].as_str().ok_or_else(invalid)?;
                                let plugin = source["pluginId"].as_str().ok_or_else(invalid)?;
                                let action_key = (
                                    provider_id.clone(),
                                    alias.clone(),
                                    marketplace.to_owned(),
                                    plugin.to_owned(),
                                    action_id.clone(),
                                );
                                staged_action_tools.insert(action_key, action_decl.clone());
                            }
                        }
                    }
                }
            }

            if provider["assistance"].is_object() {
                staged_guidance.push(json!({
                    "providerId": provider_id,
                    "assistance": provider["assistance"],
                }));
            }

            let native_review_kinds: BTreeSet<&str> = provider["reviewHistory"]["resourceKinds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            for kind in &native_review_kinds {
                staged_review_readers.insert(
                    (provider_id.clone(), (*kind).to_owned()),
                    Some(ReviewReader::Native),
                );
            }
            for kind in provider["resourceKinds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !native_review_kinds.contains(kind) {
                    staged_review_readers.insert(
                        (provider_id.clone(), kind.to_owned()),
                        Some(ReviewReader::Collected),
                    );
                }
            }

            staged_providers.insert(
                provider_id,
                ProviderMetadata {
                    channel,
                    activation_mode,
                    resource_selection,
                    actions,
                },
            );
        }

        // Commit staged changes atomically once the entire manifest validates.
        self.references.extend(staged_references);
        self.dependencies.extend(staged_dependencies);
        self.dependency_sources.extend(staged_dependency_sources);
        for (plugin, index) in staged_uninstall_guard {
            self.uninstall_guard.entry(plugin).or_insert(index);
        }
        self.action_tools.extend(staged_action_tools);
        self.guidance.extend(staged_guidance);
        self.review_readers.extend(staged_review_readers);
        self.providers.extend(staged_providers);
        seen_providers.extend(staged_seen);
        if let Some(tier) = tier_seen {
            tier.extend(staged_tier_seen);
        }
        Ok(())
    }

    pub(crate) fn references(&self) -> &[Value] {
        &self.references
    }

    pub(crate) fn grant(&self, params: &Value) -> Result<Value, AppIpcError> {
        let source = &params["source"];
        let lookup = || {
            let key = (
                params["providerId"].as_str()?.to_owned(),
                params["dependencyAlias"].as_str()?.to_owned(),
                source["marketplaceId"].as_str()?.to_owned(),
                source["pluginId"].as_str()?.to_owned(),
            );
            self.dependencies
                .get(&key)
                .map(|index| self.references[*index].clone())
        };
        lookup().ok_or_else(|| {
            AppIpcError::new(
                "connection_dependency_denied",
                "Connection dependency is not installed for this collector",
            )
        })
    }

    pub(crate) fn action_tool(
        &self,
        provider: &str,
        source: &Value,
        alias: &str,
        action_id: &str,
    ) -> Result<Value, AppIpcError> {
        let lookup = || {
            let key = (
                provider.to_owned(),
                alias.to_owned(),
                source["marketplaceId"].as_str()?.to_owned(),
                source["pluginId"].as_str()?.to_owned(),
                action_id.to_owned(),
            );
            self.action_tools.get(&key).cloned()
        };
        lookup().ok_or_else(|| {
            AppIpcError::new(
                "connection_action_denied",
                "Connection action tool is not declared in installed manifests",
            )
        })
    }
}

pub(crate) type AccountBundleFingerprint = (
    crate::local::plugin_import::PluginAccountScope,
    Vec<(String, String)>,
);

struct AuthoritativeRegistry {
    executor_home: PathBuf,
    revision: u64,
    account_generation: u64,
    managed: Vec<Value>,
    static_delivery: Vec<Value>,
    account_bundles: Vec<Value>,
    temporary_approved: Vec<(String, Value)>,
    account_bundle_fingerprint: Option<AccountBundleFingerprint>,
    published_managed_accounts: BTreeSet<PathBuf>,
    merged: Arc<AuthoritativeDeclarations>,
}

impl AuthoritativeRegistry {
    fn new(executor_home: PathBuf) -> Self {
        Self {
            executor_home,
            revision: 1,
            account_generation: 1,
            managed: Vec::new(),
            static_delivery: Vec::new(),
            account_bundles: Vec::new(),
            temporary_approved: Vec::new(),
            account_bundle_fingerprint: None,
            published_managed_accounts: BTreeSet::new(),
            merged: Arc::new(AuthoritativeDeclarations::default()),
        }
    }

    fn ensure_home(&mut self, current_home: &PathBuf) {
        if &self.executor_home != current_home {
            self.executor_home = current_home.clone();
            self.account_generation = self.account_generation.wrapping_add(1).max(1);
            self.managed.clear();
            self.static_delivery.clear();
            self.account_bundles.clear();
            self.temporary_approved.clear();
            self.account_bundle_fingerprint = None;
            self.published_managed_accounts.clear();
            self.rebuild();
        }
    }

    fn rebuild(&mut self) {
        self.revision = self.revision.wrapping_add(1).max(1);
        let merged = AuthoritativeDeclarations::from_tiers(
            &self.managed,
            &self.static_delivery,
            &self.account_bundles,
            &self.temporary_approved,
            false,
        )
        .unwrap_or_default();
        self.merged = Arc::new(merged);
    }
}

fn authoritative_registry() -> &'static RwLock<AuthoritativeRegistry> {
    static CHANNEL_RESOLVER_INIT: Once = Once::new();
    CHANNEL_RESOLVER_INIT.call_once(|| {
        crate::task_runtime::personal_stand_in::register_provider_channel_resolver(
            provider_channel,
        );
    });
    static REGISTRY: OnceLock<RwLock<AuthoritativeRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        RwLock::new(AuthoritativeRegistry::new(
            crate::config::paths::executor_home(),
        ))
    })
}

fn current_authoritative() -> Arc<AuthoritativeDeclarations> {
    let home = crate::config::paths::executor_home();
    if let Ok(guard) = authoritative_registry().read() {
        if guard.executor_home == home {
            return Arc::clone(&guard.merged);
        }
    }
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        return Arc::clone(&guard.merged);
    }
    Arc::new(AuthoritativeDeclarations::default())
}

pub(crate) fn dynamic_revision() -> u64 {
    let home = crate::config::paths::executor_home();
    if let Ok(guard) = authoritative_registry().read() {
        if guard.executor_home == home {
            return guard.revision;
        }
    }
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        return guard.revision;
    }
    0
}

pub(crate) fn account_generation() -> u64 {
    let home = crate::config::paths::executor_home();
    if let Ok(guard) = authoritative_registry().read() {
        if guard.executor_home == home {
            return guard.account_generation;
        }
    }
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        return guard.account_generation;
    }
    0
}

pub(crate) fn ensure_channel_resolver_registered() {
    let _ = authoritative_registry();
}

#[cfg(test)]
pub(crate) fn set_managed_manifests(manifests: Vec<Value>) {
    let home = crate::config::paths::executor_home();
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        if guard.managed == manifests {
            return;
        }
        guard.managed = manifests;
        guard.rebuild();
    }
}

pub(crate) fn publish_managed_manifests_if_generation(
    expected_generation: u64,
    account_dir: Option<PathBuf>,
    manifests: Vec<Value>,
) -> bool {
    let home = crate::config::paths::executor_home();
    let Ok(mut guard) = authoritative_registry().write() else {
        return false;
    };
    guard.ensure_home(&home);
    if guard.account_generation != expected_generation {
        return false;
    }
    if guard.managed != manifests {
        guard.managed = manifests;
        guard.rebuild();
    }
    if let Some(dir) = account_dir {
        guard.published_managed_accounts.insert(dir);
    }
    true
}

pub(crate) fn is_managed_account_published(
    expected_generation: u64,
    account_dir: &std::path::Path,
) -> bool {
    let home = crate::config::paths::executor_home();
    if let Ok(guard) = authoritative_registry().read() {
        if guard.executor_home == home {
            return guard.account_generation == expected_generation
                && guard.published_managed_accounts.contains(account_dir);
        }
    }
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        return guard.account_generation == expected_generation
            && guard.published_managed_accounts.contains(account_dir);
    }
    false
}

pub(crate) fn set_static_manifests(manifests: Vec<Value>) {
    let home = crate::config::paths::executor_home();
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        if guard.static_delivery == manifests {
            return;
        }
        guard.static_delivery = manifests;
        guard.rebuild();
    }
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) fn set_account_bundle_manifests(manifests: Vec<Value>) {
    let home = crate::config::paths::executor_home();
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        if guard.account_bundles == manifests {
            return;
        }
        guard.account_bundles = manifests;
        guard.rebuild();
    }
}

pub(crate) fn has_account_bundle_fingerprint(
    expected_generation: u64,
    fingerprint: &AccountBundleFingerprint,
) -> bool {
    let home = crate::config::paths::executor_home();
    if let Ok(guard) = authoritative_registry().read() {
        if guard.executor_home == home {
            return guard.account_generation == expected_generation
                && guard.account_bundle_fingerprint.as_ref() == Some(fingerprint);
        }
    }
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        return guard.account_generation == expected_generation
            && guard.account_bundle_fingerprint.as_ref() == Some(fingerprint);
    }
    false
}

pub(crate) fn set_account_bundle_manifests_if_generation(
    expected_generation: u64,
    manifests: Vec<Value>,
    fingerprint: Option<AccountBundleFingerprint>,
) -> bool {
    let home = crate::config::paths::executor_home();
    let Ok(mut guard) = authoritative_registry().write() else {
        return false;
    };
    guard.ensure_home(&home);
    if guard.account_generation != expected_generation {
        return false;
    }
    if guard.account_bundles != manifests {
        guard.account_bundles = manifests;
        guard.rebuild();
    }
    guard.account_bundle_fingerprint = fingerprint;
    true
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) fn set_temporary_manifests(manifests: Vec<(String, Value)>) {
    let home = crate::config::paths::executor_home();
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        if guard.temporary_approved == manifests {
            return;
        }
        guard.temporary_approved = manifests;
        guard.rebuild();
    }
}

pub(crate) fn set_temporary_manifests_if_generation(
    expected_generation: u64,
    manifests: Vec<(String, Value)>,
) -> bool {
    let home = crate::config::paths::executor_home();
    let Ok(mut guard) = authoritative_registry().write() else {
        return false;
    };
    guard.ensure_home(&home);
    if guard.account_generation != expected_generation {
        return false;
    }
    if guard.temporary_approved != manifests {
        guard.temporary_approved = manifests;
        guard.rebuild();
    }
    true
}

pub(crate) fn clear_account_manifests() {
    let home = crate::config::paths::executor_home();
    if let Ok(mut guard) = authoritative_registry().write() {
        guard.ensure_home(&home);
        guard.account_generation = guard.account_generation.wrapping_add(1).max(1);
        guard.account_bundle_fingerprint = None;
        guard.published_managed_accounts.clear();
        if guard.managed.is_empty()
            && guard.account_bundles.is_empty()
            && guard.temporary_approved.is_empty()
        {
            return;
        }
        guard.managed.clear();
        guard.account_bundles.clear();
        guard.temporary_approved.clear();
        guard.rebuild();
    }
}

pub(crate) fn merge_with_static_seed(
    static_seed: &[Value],
) -> Result<(u64, AuthoritativeDeclarations), AppIpcError> {
    let home = crate::config::paths::executor_home();
    let (revision, managed, static_delivery, account_bundles, temporary_approved) = {
        let mut guard = authoritative_registry()
            .write()
            .map_err(|_| unavailable())?;
        guard.ensure_home(&home);
        (
            guard.revision,
            guard.managed.clone(),
            if static_seed.is_empty() {
                guard.static_delivery.clone()
            } else {
                static_seed.to_vec()
            },
            guard.account_bundles.clone(),
            guard.temporary_approved.clone(),
        )
    };
    let merged = AuthoritativeDeclarations::from_tiers(
        &managed,
        &static_delivery,
        &account_bundles,
        &temporary_approved,
        !static_seed.is_empty(),
    )?;
    Ok((revision, merged))
}

fn live_host() -> Option<Arc<ConnectionHost>> {
    HOST.lock()
        .ok()
        .and_then(|guard| guard.clone())
        .filter(|host| host_is_live(host))
}

pub(crate) fn provider_channel(provider_id: &str) -> Option<String> {
    let auth = current_authoritative();
    if let Some(meta) = auth.providers.get(provider_id) {
        return meta.channel.clone();
    }
    live_host().and_then(|host| {
        host.providers
            .get(provider_id)
            .and_then(|meta| meta.channel.clone())
    })
}

pub(crate) fn uses_ordered_activation(provider_id: &str) -> bool {
    let auth = current_authoritative();
    if let Some(meta) = auth.providers.get(provider_id) {
        return meta.activation_mode == "ordered";
    }
    live_host().is_some_and(|host| {
        host.providers
            .get(provider_id)
            .is_some_and(|meta| meta.activation_mode == "ordered")
    })
}

pub(crate) fn provider_supports_action(
    provider_id: &str,
    kind: Option<&str>,
    action_id: &str,
) -> bool {
    let matches_action = |meta: &ProviderMetadata| {
        meta.actions.get(action_id).is_some_and(|kinds| match kind {
            Some(kind) => kinds.contains(kind),
            None => true,
        })
    };
    let auth = current_authoritative();
    if let Some(meta) = auth.providers.get(provider_id) {
        return matches_action(meta);
    }
    live_host().is_some_and(|host| host.providers.get(provider_id).is_some_and(matches_action))
}

/// Report whether `provider_id` declares outbound actions in currently loaded
/// authoritative or live host declarations.
///
/// Returns `Some(true)` if the provider declares outbound actions, `Some(false)`
/// only when the provider is positively known to be read-only (no actions), and
/// `None` when the provider manifest is not currently loaded.
pub(crate) fn outbound_action_capability(provider_id: &str) -> Option<bool> {
    let auth = current_authoritative();
    if let Some(meta) = auth.providers.get(provider_id) {
        return Some(!meta.actions.is_empty());
    }
    live_host().and_then(|host| {
        host.providers
            .get(provider_id)
            .map(|meta| !meta.actions.is_empty())
    })
}

pub(crate) fn declared_action_tool(
    provider: &str,
    source: &Value,
    alias: &str,
    action_id: &str,
) -> Result<Value, AppIpcError> {
    let auth = current_authoritative();
    if auth.providers.contains_key(provider) {
        return auth.action_tool(provider, source, alias, action_id);
    }
    if let Ok(decl) = auth.action_tool(provider, source, alias, action_id) {
        return Ok(decl);
    }
    if let Some(host) = live_host() {
        if let (Some(marketplace), Some(plugin)) = (
            source["marketplaceId"].as_str(),
            source["pluginId"].as_str(),
        ) {
            let key = (
                provider.to_owned(),
                alias.to_owned(),
                marketplace.to_owned(),
                plugin.to_owned(),
                action_id.to_owned(),
            );
            if let Some(decl) = host.action_tools.get(&key) {
                return Ok(decl.clone());
            }
        }
    }
    Err(AppIpcError::new(
        "connection_action_denied",
        "Connection action tool is not declared in installed manifests",
    ))
}

struct ConnectionHost {
    url: String,
    token: String,
    registered_at: Option<i64>,
    guidance: Vec<Value>,
    references: Vec<Value>,
    dependencies: BTreeMap<DependencyKey, usize>,
    dependency_sources: BTreeSet<DependencySource>,
    uninstall_guard: BTreeMap<String, usize>,
    action_tools: BTreeMap<ActionToolKey, Value>,
    providers: BTreeMap<String, ProviderMetadata>,
    review_readers: BTreeMap<(String, String), Option<ReviewReader>>,
}

static HOST: Mutex<Option<Arc<ConnectionHost>>> = Mutex::new(None);

impl ConnectionHost {
    fn new(mut value: Value) -> Self {
        let references = take_array(&mut value["dependencyReferences"]);
        let mut dependencies = BTreeMap::new();
        let mut dependency_sources = BTreeSet::new();
        let mut uninstall_guard = BTreeMap::new();
        let mut action_tools = BTreeMap::new();
        for (index, reference) in references.iter().enumerate() {
            let Some(plugin) = reference["pluginId"].as_str() else {
                continue;
            };
            uninstall_guard.entry(plugin.to_owned()).or_insert(index);
            let (Some(provider), Some(alias), Some(marketplace)) = (
                reference["providerId"].as_str(),
                reference["alias"].as_str(),
                reference["marketplaceId"].as_str(),
            ) else {
                continue;
            };
            dependency_sources.insert((marketplace.to_owned(), plugin.to_owned()));
            dependencies
                .entry((
                    provider.into(),
                    alias.into(),
                    marketplace.into(),
                    plugin.into(),
                ))
                .or_insert(index);
            if let Some(cli_action) = reference.get("cliActionTools").filter(|v| v.is_object()) {
                if let (Some(output_args), Some(actions_map)) = (
                    cli_action.get("outputArgs").and_then(Value::as_array),
                    cli_action.get("actions").and_then(Value::as_object),
                ) {
                    for (action_id, operations) in actions_map {
                        if !operations.is_object() {
                            continue;
                        }
                        let mut decl = json!({
                            "outputArgs": output_args,
                            "operations": operations,
                        });
                        if let Some(slug) = cli_action.get("connectorSlug").and_then(Value::as_str)
                        {
                            decl["connectorSlug"] = json!(slug);
                        }
                        if let Some(tool_id) = cli_action.get("toolId").and_then(Value::as_str) {
                            decl["toolId"] = json!(tool_id);
                        }
                        action_tools
                            .entry((
                                provider.to_owned(),
                                alias.to_owned(),
                                marketplace.to_owned(),
                                plugin.to_owned(),
                                action_id.clone(),
                            ))
                            .or_insert(decl);
                    }
                }
            }
        }
        let mut providers = BTreeMap::new();
        for entry in take_array(&mut value["providers"]) {
            let Some(provider_id) = entry["providerId"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            let channel = entry
                .get("channel")
                .and_then(Value::as_str)
                .filter(|ch| matches!(*ch, "email" | "message" | "git"))
                .map(str::to_owned);
            let activation_mode = match entry.get("activationMode").and_then(Value::as_str) {
                Some("ordered") => "ordered".to_owned(),
                _ => "time".to_owned(),
            };
            let resource_selection = match entry.get("resourceSelection").and_then(Value::as_str) {
                Some("list") => "list".to_owned(),
                _ => "search".to_owned(),
            };
            let mut actions = BTreeMap::new();
            for action in entry["actions"].as_array().into_iter().flatten() {
                let Some(id) = action["id"].as_str().filter(|id| !id.is_empty()) else {
                    continue;
                };
                let resource_kinds = action["resourceKinds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|k| !k.is_empty())
                    .map(str::to_owned);
                actions
                    .entry(id.to_owned())
                    .or_insert_with(BTreeSet::new)
                    .extend(resource_kinds);
            }
            providers.insert(
                provider_id.to_owned(),
                ProviderMetadata {
                    channel,
                    activation_mode,
                    resource_selection,
                    actions,
                },
            );
        }
        let review_readers = parse_rpc_review_readers(&mut value);
        Self {
            url: value["url"].as_str().unwrap_or_default().to_owned(),
            token: value["token"].as_str().unwrap_or_default().to_owned(),
            registered_at: value["registeredAt"].as_i64(),
            guidance: take_array(&mut value["providerGuidance"]),
            references,
            dependencies,
            dependency_sources,
            uninstall_guard,
            action_tools,
            providers,
            review_readers,
        }
    }

    /// Construct from a live RPC registration. On `connection_read_only` endpoints,
    /// `app_ipc` replaces `dependencyReferences` with disk-verified declarations and
    /// strips `providers`/`cliActionTools` before calling `configure`. On desktop owner
    /// endpoints, live static declarations serve as fallback behind `AuthoritativeRegistry`.
    fn from_rpc(value: Value) -> Self {
        Self::new(value)
    }
}

fn parse_rpc_review_readers(value: &mut Value) -> BTreeMap<(String, String), Option<ReviewReader>> {
    let mut review_readers = BTreeMap::new();
    for (field, reader) in [
        ("reviewHistoryProviders", ReviewReader::Native),
        ("observationOnlyProviders", ReviewReader::Collected),
    ] {
        for declaration in take_array(&mut value[field]) {
            let Some(provider) = declaration["providerId"].as_str() else {
                continue;
            };
            for kind in declaration["resourceKinds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                review_readers
                    .entry((provider.to_owned(), kind.to_owned()))
                    .and_modify(|existing| {
                        if *existing != Some(reader) {
                            *existing = None;
                        }
                    })
                    .or_insert(Some(reader));
            }
        }
    }
    review_readers
}

fn take_array(value: &mut Value) -> Vec<Value> {
    match value.take() {
        Value::Array(entries) => entries,
        _ => Vec::new(),
    }
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "connection_host_unavailable",
        "The Wework connection runtime is unavailable on this device",
    )
}

pub(crate) fn configure(mut value: Value) -> Result<(), AppIpcError> {
    validate_host(&value)?;
    // Ensure channel resolver is registered even before any manifest setter runs.
    let _ = current_authoritative();
    value["registeredAt"] = json!(chrono::Utc::now().timestamp());
    let host = Arc::new(ConnectionHost::from_rpc(value));
    *HOST.lock().map_err(|_| unavailable())? = Some(host);
    Ok(())
}

pub(super) fn validate_host(payload: &Value) -> Result<(), AppIpcError> {
    let valid = payload["url"]
        .as_str()
        .and_then(|url| url::Url::parse(url).ok())
        .is_some_and(|url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port().is_some()
                && url.path() == "/wework/connections/v1/rpc"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        });
    let token = payload["token"].as_str().unwrap_or_default();
    if !valid || token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppIpcError::new(
            "invalid_connection_host",
            "Invalid connection runtime endpoint",
        ));
    }
    Ok(())
}

pub(crate) fn assert_dependency_unused(plugin_id: &str) -> Result<(), AppIpcError> {
    let host = HOST.lock().map_err(|_| unavailable())?.clone();
    let Some(host) = host.filter(|h| host_is_live(h)) else {
        return Ok(());
    };
    let auth = current_authoritative();
    if let Some(index) = auth.uninstall_guard.get(plugin_id) {
        let reference = &auth.references[*index];
        return Err(AppIpcError::new(
            "connection_dependency_in_use",
            format!(
                "Disable connection plugin {} before removing its Codex dependency",
                reference["providerId"].as_str().unwrap_or_default()
            ),
        ));
    }
    if let Some(index) = host.uninstall_guard.get(plugin_id) {
        let reference = &host.references[*index];
        return Err(AppIpcError::new(
            "connection_dependency_in_use",
            format!(
                "Disable connection plugin {} before removing its Codex dependency",
                reference["providerId"].as_str().unwrap_or_default()
            ),
        ));
    }
    Ok(())
}

#[cfg(test)]
fn assert_host_dependency_unused(
    host: &ConnectionHost,
    plugin_id: &str,
) -> Result<(), AppIpcError> {
    if !host_is_live(host) {
        return Ok(());
    }
    if let Some(index) = host.uninstall_guard.get(plugin_id) {
        let reference = &host.references[*index];
        return Err(AppIpcError::new(
            "connection_dependency_in_use",
            format!(
                "Disable connection plugin {} before removing its Codex dependency",
                reference["providerId"].as_str().unwrap_or_default()
            ),
        ));
    }
    Ok(())
}

fn host_is_live(host: &ConnectionHost) -> bool {
    host.registered_at
        .is_some_and(|at| chrono::Utc::now().timestamp() - at <= 15)
}

pub(crate) fn provider_guidance() -> Vec<Value> {
    let host = HOST.lock().ok().and_then(|host| host.clone());
    let Some(host) = host.filter(|h| host_is_live(h)) else {
        return Vec::new();
    };
    let auth = current_authoritative();
    let mut combined = auth.guidance.clone();
    for entry in &host.guidance {
        if let Some(provider_id) = entry["providerId"].as_str() {
            if !auth.providers.contains_key(provider_id) {
                combined.push(entry.clone());
            }
        }
    }
    combined
}

/// The live plugin declaration only selects a reader. The role's current source grant
/// must still authorize the concrete resource on every page.
pub(crate) fn review_reader(provider: &str, kind: &str) -> Option<ReviewReader> {
    let host = HOST.lock().ok().and_then(|guard| guard.clone())?;
    if !host_is_live(&host) {
        return None;
    }
    let auth = current_authoritative();
    if auth.providers.contains_key(provider) {
        return auth
            .review_readers
            .get(&(provider.to_owned(), kind.to_owned()))
            .copied()
            .flatten();
    }
    host.review_readers
        .get(&(provider.to_owned(), kind.to_owned()))
        .copied()
        .flatten()
}

#[cfg(test)]
fn live_review_reader(host: &ConnectionHost, provider: &str, kind: &str) -> Option<ReviewReader> {
    if !host_is_live(host) {
        return None;
    }
    host.review_readers
        .get(&(provider.to_owned(), kind.to_owned()))
        .copied()
        .flatten()
}

#[cfg(test)]
fn live_provider_guidance(host: &ConnectionHost) -> Vec<Value> {
    if !host_is_live(host) {
        return Vec::new();
    }
    host.guidance.clone()
}

fn dependency_source(source: &Value) -> Option<DependencySource> {
    Some((
        source["marketplaceId"].as_str()?.to_owned(),
        source["pluginId"].as_str()?.to_owned(),
    ))
}

pub(super) fn declared_dependency_sources(
    requested: &Value,
) -> Result<BTreeSet<DependencySource>, AppIpcError> {
    let host = HOST
        .lock()
        .map_err(|_| unavailable())?
        .clone()
        .filter(|host| host_is_live(host))
        .ok_or_else(unavailable)?;
    let auth = current_authoritative();
    let mut combined = auth.dependency_sources.clone();
    combined.extend(host.dependency_sources.iter().cloned());
    let Some(requested) = requested.as_array() else {
        return Ok(combined);
    };
    Ok(requested
        .iter()
        .filter_map(dependency_source)
        .filter(|source| combined.contains(source))
        .collect())
}

pub(crate) fn declared_dependency(
    provider: &str,
    source: &Value,
    alias: Option<&str>,
) -> Result<Value, AppIpcError> {
    let host = HOST
        .lock()
        .map_err(|_| unavailable())?
        .clone()
        .filter(|host| host_is_live(host))
        .ok_or_else(unavailable)?;
    let auth = current_authoritative();
    let key = (|| {
        Some((
            provider.to_owned(),
            alias?.to_owned(),
            source["marketplaceId"].as_str()?.to_owned(),
            source["pluginId"].as_str()?.to_owned(),
        ))
    })()
    .ok_or_else(|| {
        AppIpcError::new(
            "connection_dependency_denied",
            "Connection dependency is not registered",
        )
    })?;
    if let Some(index) = auth.dependencies.get(&key) {
        return Ok(auth.references[*index].clone());
    }
    if !auth.providers.contains_key(provider) {
        if let Some(index) = host.dependencies.get(&key) {
            return Ok(host.references[*index].clone());
        }
    }
    Err(AppIpcError::new(
        "connection_dependency_denied",
        "Connection dependency is not registered",
    ))
}

#[cfg(test)]
fn find_declared_dependency(
    host: &ConnectionHost,
    provider: &str,
    source: &Value,
    alias: Option<&str>,
) -> Result<Value, AppIpcError> {
    let lookup = || {
        let key = (
            provider.to_owned(),
            alias?.to_owned(),
            source["marketplaceId"].as_str()?.to_owned(),
            source["pluginId"].as_str()?.to_owned(),
        );
        host.dependencies
            .get(&key)
            .map(|index| host.references[*index].clone())
    };
    lookup().ok_or_else(|| {
        AppIpcError::new(
            "connection_dependency_denied",
            "Connection dependency is not registered",
        )
    })
}

pub(crate) async fn call(
    method: &str,
    provider: Option<&str>,
    input: Value,
) -> Result<Value, AppIpcError> {
    call_scoped(method, provider, input, None).await
}

pub(crate) fn is_temporary_provider(id: &str) -> bool {
    id.starts_with("temporary-connection:")
}

pub(crate) fn task_scope(task: &str) -> String {
    format!("task:{task}")
}

pub(crate) fn assistant_scope(user: i64, role: &str) -> String {
    format!("assistant:{user}:{role}")
}

pub(crate) async fn call_scoped(
    method: &str,
    provider: Option<&str>,
    input: Value,
    scope: Option<&str>,
) -> Result<Value, AppIpcError> {
    let host = HOST
        .lock()
        .map_err(|_| unavailable())?
        .clone()
        .ok_or_else(unavailable)?;
    if !host_is_live(&host) {
        return Err(unavailable());
    }
    post_host_rpc(&host.url, &host.token, method, provider, input, scope).await
}

async fn post_host_rpc(
    url: &str,
    token: &str,
    method: &str,
    provider: Option<&str>,
    input: Value,
    scope: Option<&str>,
) -> Result<Value, AppIpcError> {
    let timeout_secs = match method {
        "stageTemporary" => 920,
        "collectCloudObservation" => 420,
        _ => 60,
    };
    let mut payload = json!({
        "method": method,
        "providerId": provider,
        "input": input,
    });
    if method == "manageEmailAccounts" {
        payload["timeoutMs"] = json!(timeout_secs * 1000);
    }
    if let Some(scope) = scope {
        payload["scope"] = json!(scope);
    }
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|_| unavailable())?
        .post(url)
        .bearer_auth(token)
        .json(&payload)
        .send()
        .await
        .map_err(send_transport_error)?;
    let body: Value = response.json().await.map_err(response_transport_error)?;
    if body["ok"] != true {
        return Err(response_error(method, &body["error"]));
    }
    Ok(body["result"].clone())
}

fn response_failed() -> AppIpcError {
    AppIpcError::new(
        "connection_host_response_failed",
        "The Wework connection runtime closed or returned an invalid response",
    )
}

fn send_transport_error(error: reqwest::Error) -> AppIpcError {
    if error.is_timeout() {
        AppIpcError::new("request_timeout", "Connection request timed out")
    } else if error.is_connect() {
        unavailable()
    } else {
        response_failed()
    }
}

fn response_transport_error(error: reqwest::Error) -> AppIpcError {
    if error.is_timeout() {
        AppIpcError::new("request_timeout", "Connection request timed out")
    } else {
        response_failed()
    }
}

pub(super) fn collection_runtime_retry_after_ms(code: &str) -> Option<u64> {
    // A runtime read timeout is not a provider rejection or an action outcome.
    matches!(
        code,
        "request_timeout"
            | "connection_timeout"
            | "connection_host_unavailable"
            | "connection_host_response_failed"
    )
    .then_some(30_000)
}

fn response_error(method: &str, error: &Value) -> AppIpcError {
    let mut failure = AppIpcError::new(
        error["code"].as_str().unwrap_or("connection_failed"),
        error["message"].as_str().unwrap_or("Connection failed"),
    );
    failure.provider_code = error["providerCode"]
        .as_str()
        .filter(|code| {
            !code.is_empty()
                && code.len() <= 64
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-.:".contains(&byte))
        })
        .map(str::to_owned);
    if method == "collectObservation"
        && !matches!(
            failure.code.as_str(),
            "connector_auth_required"
                | "connection_response_invalid"
                | "invalid_connection"
                | "forbidden"
                | "connection_tool_denied"
                | "connection_cli_request_failed"
                | "connection_cli_response_invalid"
        )
    {
        if let Some(delay) = error["retryAfterMs"]
            .as_u64()
            .filter(|delay| (1..=3_600_000).contains(delay))
            .or_else(|| collection_runtime_retry_after_ms(&failure.code))
        {
            return failure.with_retry_after_ms(delay);
        }
    }
    failure
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_readers_are_current_and_exclusive_per_provider_and_kind() {
        let mut host = json!({
            "registeredAt":chrono::Utc::now().timestamp(),
            "reviewHistoryProviders":[{"providerId":"mail","resourceKinds":["thread"]}],
            "observationOnlyProviders":[{"providerId":"mail","resourceKinds":["inbox"]}]
        });
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            live_review_reader(&snapshot, "mail", "thread"),
            Some(ReviewReader::Native)
        );
        assert_eq!(
            live_review_reader(&snapshot, "mail", "inbox"),
            Some(ReviewReader::Collected)
        );
        assert_eq!(live_review_reader(&snapshot, "other", "thread"), None);
        assert_eq!(live_review_reader(&snapshot, "mail", "other"), None);
        host["observationOnlyProviders"][0]["resourceKinds"] = json!(["thread", "inbox"]);
        assert_eq!(
            live_review_reader(&ConnectionHost::new(host.clone()), "mail", "thread"),
            None
        );
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        assert_eq!(
            live_review_reader(&ConnectionHost::new(host.clone()), "mail", "inbox"),
            None
        );
    }

    #[test]
    fn connection_guidance_expires_with_the_registered_host() {
        let mut host = json!({"registeredAt":chrono::Utc::now().timestamp(),"providerGuidance":[{"providerId":"mail","assistance":{"observe":["new mail"]}}]});
        assert_eq!(
            live_provider_guidance(&ConnectionHost::new(host.clone())).len(),
            1
        );
        host["providerGuidance"] = json!([]);
        assert!(live_provider_guidance(&ConnectionHost::new(host.clone())).is_empty());
        host["providerGuidance"] = json!([{"providerId":"mail"}]);
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        assert!(live_provider_guidance(&ConnectionHost::new(host.clone())).is_empty());
    }

    #[test]
    fn collection_retry_metadata_is_bounded_and_never_authorizes_action_replay() {
        let error =
            json!({"code":"plugin_transport_failed","message":"Offline","retryAfterMs":45000});
        assert_eq!(
            response_error("collectObservation", &error).retry_after_ms,
            Some(45000)
        );
        for code in [
            "connector_auth_required",
            "connection_response_invalid",
            "invalid_connection",
            "forbidden",
            "connection_tool_denied",
            "connection_cli_request_failed",
            "connection_cli_response_invalid",
        ] {
            let mut permanent = error.clone();
            permanent["code"] = json!(code);
            assert_eq!(
                response_error("collectObservation", &permanent).retry_after_ms,
                None
            );
        }
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
        for delay in [
            json!(0),
            json!(-1),
            json!(3600001),
            json!("45000"),
            json!(1.5),
        ] {
            let mut invalid = error.clone();
            invalid["retryAfterMs"] = delay;
            assert_eq!(
                response_error("collectObservation", &invalid).retry_after_ms,
                None
            );
        }
    }

    #[test]
    fn cli_request_cause_survives_host_rpc_and_only_collection_can_back_off() {
        let error = json!({"code":"connection_cli_request_unavailable","message":"Plugin tool request failed (request_failed)","providerCode":"request_failed","retryAfterMs":30000});
        let failure = response_error("collectObservation", &error);
        assert_eq!(failure.retry_after_ms, Some(30000));
        assert_eq!(failure.provider_code.as_deref(), Some("request_failed"));
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
        for code in ["", "private token", "invalid\ncode"] {
            let mut invalid = error.clone();
            invalid["providerCode"] = json!(code);
            assert_eq!(
                response_error("collectObservation", &invalid).provider_code,
                None
            );
        }
    }

    #[test]
    fn runtime_timeouts_retry_collection_only_without_provider_retry_metadata() {
        let error = json!({"code":"request_timeout","message":"Executor read timed out"});
        assert_eq!(
            response_error("collectObservation", &error).retry_after_ms,
            Some(30_000)
        );
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
    }

    #[test]
    fn connection_mcp_dependency_grants_are_exact_and_read_tools_come_from_the_host() {
        let host = json!({"dependencyReferences":[{"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","readTools":[{"server":"mail","tool":"read"}]}]});
        let host = ConnectionHost::new(host);
        let source = json!({"marketplaceId":"company","pluginId":"mail@company"});
        let granted =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("mail")).unwrap();
        assert_eq!(
            granted["readTools"],
            json!([{"server":"mail","tool":"read"}])
        );
        assert!(
            find_declared_dependency(&host, "@other/mail/inbox", &source, Some("mail")).is_err()
        );
        assert!(find_declared_dependency(
            &host,
            "@test/mail/inbox",
            &json!({"marketplaceId":"other","pluginId":"mail@company"}),
            Some("mail")
        )
        .is_err());
        assert!(
            find_declared_dependency(&host, "@test/mail/inbox", &json!({}), Some("mail")).is_err()
        );
        assert!(find_declared_dependency(&host, "@test/mail/inbox", &source, None).is_err());
        assert!(
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("unknown")).is_err()
        );
    }

    #[test]
    fn connection_dependency_alias_selects_its_own_read_contract_for_the_same_plugin() {
        let host = json!({"dependencyReferences":[
            {"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"list":{}}}},
            {"providerId":"@test/mail/inbox","alias":"archive","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"search":{}}}},
            {"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"delete":{}}}}
        ]});
        let host = ConnectionHost::new(host);
        let source = json!({"marketplaceId":"company","pluginId":"mail@company"});
        let first =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("mail")).unwrap();
        let second =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("archive")).unwrap();
        assert!(first["cliReadTools"]["operations"].get("list").is_some());
        assert!(first["cliReadTools"]["operations"].get("search").is_none());
        assert!(first["cliReadTools"]["operations"].get("delete").is_none());
        assert!(second["cliReadTools"]["operations"].get("search").is_some());
        assert!(second["cliReadTools"]["operations"].get("list").is_none());
    }

    #[test]
    fn stand_in_connection_dependencies_block_only_exact_live_references() {
        let mut host = json!({"registeredAt":chrono::Utc::now().timestamp(),"dependencyReferences":[{"providerId":"@test/mail/inbox","pluginId":"mail@company"}]});
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            assert_host_dependency_unused(&snapshot, "mail@company")
                .unwrap_err()
                .code,
            "connection_dependency_in_use"
        );
        assert!(assert_host_dependency_unused(&snapshot, "mail@other").is_ok());
        host["dependencyReferences"][0]["pluginId"] = json!("mail@wework-personal");
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            assert_host_dependency_unused(&snapshot, "mail@wework-personal")
                .unwrap_err()
                .code,
            "connection_dependency_in_use"
        );
        assert!(assert_host_dependency_unused(&snapshot, "mail@company").is_ok());
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        let snapshot = ConnectionHost::new(host);
        assert!(assert_host_dependency_unused(&snapshot, "mail@wework-personal").is_ok());
    }

    #[test]
    fn authoritative_declarations_merge_priority_and_validate_cli_action_tools() {
        let managed = json!({
            "name": "@example/mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {
                        "mail": {
                            "kind": "codexPlugin",
                            "source": {"marketplaceId": "wework", "pluginId": "mail@wework"}
                        }
                    },
                    "providers": [{
                        "id": "inbox",
                        "uses": ["mail"],
                        "channel": "email",
                        "activationMode": "ordered",
                        "resourceSelection": "list",
                        "resourceKinds": ["inbox", "sent"],
                        "reviewHistory": {"resourceKinds": ["inbox"]},
                        "actions": [{"id": "send_email", "resourceKinds": ["inbox"]}],
                        "cliActionTools": {
                            "mail": {
                                "connectorSlug": "mail-acct",
                                "outputArgs": ["--json"],
                                "actions": {
                                    "send_email": {
                                        "send": {"command": ["send"], "parameters": {"to": "--to"}}
                                    }
                                }
                            }
                        }
                    }]
                }
            }
        });
        let static_old = json!({
            "name": "@example/mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "inbox",
                        "uses": [],
                        "channel": "message",
                        "activationMode": "time"
                    }]
                }
            }
        });
        let temp_pkg = json!({
            "name": "@example/temp",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "feed",
                        "uses": [],
                        "resourceKinds": ["feed"]
                    }]
                }
            }
        });

        let decl = AuthoritativeDeclarations::from_tiers(
            std::slice::from_ref(&managed),
            &[static_old],
            &[],
            &[("temporary-connection:abc/".to_owned(), temp_pkg)],
            false,
        )
        .unwrap();

        // Managed overrides static for same providerId
        assert_eq!(
            decl.providers["@example/mail/inbox"].channel.as_deref(),
            Some("email")
        );
        assert_eq!(
            decl.providers["@example/mail/inbox"].activation_mode,
            "ordered"
        );
        assert_eq!(
            decl.review_readers[&("@example/mail/inbox".into(), "inbox".into())],
            Some(ReviewReader::Native)
        );
        assert_eq!(
            decl.review_readers[&("@example/mail/inbox".into(), "sent".into())],
            Some(ReviewReader::Collected)
        );
        assert!(decl
            .providers
            .contains_key("temporary-connection:abc/@example/temp/feed"));

        let action = decl
            .action_tool(
                "@example/mail/inbox",
                &json!({"marketplaceId": "wework", "pluginId": "mail@wework"}),
                "mail",
                "send_email",
            )
            .unwrap();
        assert_eq!(action["connectorSlug"], "mail-acct");
        assert!(action["operations"]["send"].is_object());

        // Undeclared actionId in cliActionTools must be rejected
        let mut invalid = managed.clone();
        invalid["wework"]["connections"]["providers"][0]["cliActionTools"]["mail"]["actions"]
            ["undeclared_action"] = json!({"run": {"command": ["run"], "parameters": {}}});
        assert_eq!(
            AuthoritativeDeclarations::parse_manifests(&[invalid])
                .unwrap_err()
                .code,
            "invalid_connection_manifest"
        );

        // Action-only alias must not grant MCP reads, and must retain cliActionTools for CLI dependency resolution
        let grant = decl
            .grant(&json!({
                "providerId": "@example/mail/inbox",
                "dependencyAlias": "mail",
                "source": {"marketplaceId": "wework", "pluginId": "mail@wework"}
            }))
            .unwrap();
        assert_eq!(grant["mcpRead"], false);
        assert!(grant["cliReadTools"].is_null());
        assert!(grant["cliActionTools"]["actions"]["send_email"].is_object());
    }

    #[test]
    fn strict_static_preserves_managed_precedence_and_discards_failed_manifest_staging() {
        let managed = json!({
            "name": "@example/mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "inbox",
                        "uses": [],
                        "channel": "email",
                        "activationMode": "ordered"
                    }]
                }
            }
        });
        let static_overlap = json!({
            "name": "@example/mail",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "inbox",
                        "uses": [],
                        "channel": "message",
                        "activationMode": "time"
                    }]
                }
            }
        });
        let static_other = json!({
            "name": "@example/other",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{
                        "id": "feed",
                        "uses": []
                    }]
                }
            }
        });

        // strict_static = true allows managed to override an overlapping static provider.
        let merged = AuthoritativeDeclarations::from_tiers(
            std::slice::from_ref(&managed),
            &[static_overlap.clone(), static_other],
            &[],
            &[],
            true,
        )
        .unwrap();
        assert_eq!(
            merged.providers["@example/mail/inbox"].channel.as_deref(),
            Some("email")
        );
        assert!(merged.providers.contains_key("@example/other/feed"));

        // Duplicate providers within static_delivery itself must still fail when strict_static = true.
        assert_eq!(
            AuthoritativeDeclarations::from_tiers(
                std::slice::from_ref(&managed),
                &[static_overlap.clone(), static_overlap],
                &[],
                &[],
                true,
            )
            .unwrap_err()
            .code,
            "invalid_connection_manifest"
        );

        // A failing manifest in a permissive tier must not leak partial references or corrupt grants.
        let malformed_dup_alias = json!({
            "name": "@example/broken",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {
                        "mail": {
                            "kind": "codexPlugin",
                            "source": {"marketplaceId": "wework", "pluginId": "mail@wework"}
                        }
                    },
                    "providers": [{
                        "id": "inbox",
                        "uses": ["mail", "mail"]
                    }]
                }
            }
        });
        let valid_after = json!({
            "name": "@example/good",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {
                        "cli": {
                            "kind": "codexPlugin",
                            "source": {"marketplaceId": "wework", "pluginId": "cli@wework"}
                        }
                    },
                    "providers": [{
                        "id": "reader",
                        "uses": ["cli"]
                    }]
                }
            }
        });
        let safe = AuthoritativeDeclarations::from_tiers(
            &[malformed_dup_alias, valid_after],
            &[],
            &[],
            &[],
            false,
        )
        .unwrap();
        assert!(!safe.providers.contains_key("@example/broken/inbox"));
        assert_eq!(safe.references().len(), 1);
        assert!(safe
            .grant(&json!({
                "providerId": "@example/broken/inbox",
                "dependencyAlias": "mail",
                "source": {"marketplaceId": "wework", "pluginId": "mail@wework"}
            }))
            .is_err());
        let good_grant = safe
            .grant(&json!({
                "providerId": "@example/good/reader",
                "dependencyAlias": "cli",
                "source": {"marketplaceId": "wework", "pluginId": "cli@wework"}
            }))
            .unwrap();
        assert_eq!(good_grant["providerId"], "@example/good/reader");
        assert_eq!(good_grant["mcpRead"], true);
    }

    #[test]
    fn stale_account_generation_cannot_publish_manifests_or_caches_after_clear() {
        let _lock = crate::test_env::lock();
        clear_account_manifests();
        let gen_a = account_generation();
        let manifest_a = json!({
            "name": "@example/acct-a",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{"id": "inbox", "uses": [], "channel": "email"}]
                }
            }
        });
        let scope_a =
            crate::local::plugin_import::PluginAccountScope::new("https://example.test", 7)
                .unwrap();
        let fp_a: AccountBundleFingerprint = (
            scope_a.clone(),
            vec![("@example/acct-a".into(), "sha256:aaa".into())],
        );
        let dir_a = PathBuf::from("/tmp/managed-acct-a");

        // Account switches / disconnects before A's background sync finishes.
        clear_account_manifests();
        let gen_b = account_generation();
        assert_ne!(gen_a, gen_b);

        assert!(!publish_managed_manifests_if_generation(
            gen_a,
            Some(dir_a.clone()),
            vec![manifest_a.clone()]
        ));
        assert!(!is_managed_account_published(gen_a, &dir_a));
        assert!(!is_managed_account_published(gen_b, &dir_a));

        assert!(!set_account_bundle_manifests_if_generation(
            gen_a,
            vec![manifest_a.clone()],
            Some(fp_a.clone())
        ));
        assert!(!has_account_bundle_fingerprint(gen_a, &fp_a));
        assert!(!has_account_bundle_fingerprint(gen_b, &fp_a));

        assert!(!set_temporary_manifests_if_generation(
            gen_a,
            vec![("temporary-connection:old/".to_owned(), manifest_a.clone())]
        ));
        assert_eq!(provider_channel("@example/acct-a/inbox"), None);

        // Current generation commits manifests and caches atomically.
        assert!(publish_managed_manifests_if_generation(
            gen_b,
            Some(dir_a.clone()),
            vec![manifest_a.clone()]
        ));
        assert!(is_managed_account_published(gen_b, &dir_a));
        assert!(set_account_bundle_manifests_if_generation(
            gen_b,
            vec![manifest_a],
            Some(fp_a.clone())
        ));
        assert!(has_account_bundle_fingerprint(gen_b, &fp_a));
        assert_eq!(
            provider_channel("@example/acct-a/inbox").as_deref(),
            Some("email")
        );

        // Next clear atomically bumps generation and invalidates both caches.
        clear_account_manifests();
        let gen_c = account_generation();
        assert!(!is_managed_account_published(gen_b, &dir_a));
        assert!(!is_managed_account_published(gen_c, &dir_a));
        assert!(!has_account_bundle_fingerprint(gen_b, &fp_a));
        assert!(!has_account_bundle_fingerprint(gen_c, &fp_a));
    }

    #[test]
    fn incomplete_account_bundle_publish_clears_fingerprint_and_recovers_on_retry() {
        let _lock = crate::test_env::lock();
        clear_account_manifests();
        let gen = account_generation();
        let manifest_a = json!({
            "name": "@example/bundle-a",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{"id": "inbox", "uses": [], "channel": "email"}]
                }
            }
        });
        let manifest_b = json!({
            "name": "@example/bundle-b",
            "wework": {
                "connections": {
                    "apiVersion": 1,
                    "dependencies": {},
                    "providers": [{"id": "feed", "uses": [], "channel": "message"}]
                }
            }
        });
        let scope = crate::local::plugin_import::PluginAccountScope::new("https://example.test", 7)
            .unwrap();
        let fp1: AccountBundleFingerprint = (
            scope,
            vec![
                ("@example/bundle-a".into(), "sha256:aaa".into()),
                ("@example/bundle-b".into(), "sha256:bbb".into()),
            ],
        );

        // 1. Complete publish caches fp1 and exposes both providers.
        assert!(set_account_bundle_manifests_if_generation(
            gen,
            vec![manifest_a.clone(), manifest_b.clone()],
            Some(fp1.clone())
        ));
        assert!(has_account_bundle_fingerprint(gen, &fp1));
        assert_eq!(
            provider_channel("@example/bundle-a/inbox").as_deref(),
            Some("email")
        );
        assert_eq!(
            provider_channel("@example/bundle-b/feed").as_deref(),
            Some("message")
        );

        // 2. Incomplete publish (fingerprint = None) drops the missing provider and clears fp1.
        assert!(set_account_bundle_manifests_if_generation(
            gen,
            vec![manifest_a.clone()],
            None
        ));
        assert!(!has_account_bundle_fingerprint(gen, &fp1));
        assert_eq!(
            provider_channel("@example/bundle-a/inbox").as_deref(),
            Some("email")
        );
        assert_eq!(provider_channel("@example/bundle-b/feed"), None);

        // 3. Subsequent complete publish with the same fp1 restores the missing provider and re-caches fp1.
        assert!(set_account_bundle_manifests_if_generation(
            gen,
            vec![manifest_a, manifest_b],
            Some(fp1.clone())
        ));
        assert!(has_account_bundle_fingerprint(gen, &fp1));
        assert_eq!(
            provider_channel("@example/bundle-a/inbox").as_deref(),
            Some("email")
        );
        assert_eq!(
            provider_channel("@example/bundle-b/feed").as_deref(),
            Some("message")
        );

        clear_account_manifests();
    }

    #[tokio::test]
    async fn transport_errors_distinguish_pre_connect_from_dropped_or_truncated_responses() {
        use crate::runtime_work::connection_action_lease::{
            is_pre_delivery_rejection, ActionOutbox, EmailOutboxKey, OutboxReservation,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let temp = tempfile::tempdir().unwrap();
        let outbox = ActionOutbox::new(temp.path().join("action-outbox"));
        let make_key = |work_id: &str| {
            ActionOutbox::key_for_email(&EmailOutboxKey {
                user: 7,
                provider: "@example/mail/inbox",
                profile: &json!("acct-1"),
                source_id: &json!("INBOX"),
                message_id: &json!("msg-1"),
                work_id,
                to: &json!("bob@example.com"),
                subject: &json!("Re: hi"),
                text: &json!("body"),
                reply: true,
            })
        };

        // 1. Unreachable host (port refused before request transmission) -> pre-delivery rejection -> rolls back outbox.
        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);
        let key_refused = make_key("work-refused");
        assert_eq!(
            outbox.reserve_sending(&key_refused).unwrap(),
            OutboxReservation::Reserved
        );
        let err = post_host_rpc(
            &format!("http://{closed_addr}/wework/connections/v1/rpc"),
            &"a".repeat(64),
            "executeAction",
            Some("@example/mail/inbox"),
            json!({}),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "connection_host_unavailable");
        assert!(is_pre_delivery_rejection(&err));
        outbox.rollback_sending(&key_refused).unwrap();
        assert!(outbox.check_duplicate(&key_refused).unwrap().is_none());

        // 2. Server accepts request and drops connection without a response -> post-send failure -> retains sending.
        let drop_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let drop_addr = drop_listener.local_addr().unwrap();
        let drop_server = tokio::spawn(async move {
            let (mut socket, _) = drop_listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            drop(socket);
        });
        let key_dropped = make_key("work-dropped");
        assert_eq!(
            outbox.reserve_sending(&key_dropped).unwrap(),
            OutboxReservation::Reserved
        );
        let err = post_host_rpc(
            &format!("http://{drop_addr}/wework/connections/v1/rpc"),
            &"a".repeat(64),
            "executeAction",
            Some("@example/mail/inbox"),
            json!({}),
            None,
        )
        .await
        .unwrap_err();
        drop_server.await.unwrap();
        assert_eq!(err.code, "connection_host_response_failed");
        assert!(!is_pre_delivery_rejection(&err));
        assert_eq!(
            outbox.reserve_sending(&key_dropped).unwrap_err().code,
            "email_send_unknown"
        );

        // 3. Server accepts request and returns a truncated response body -> post-send failure -> retains sending.
        let trunc_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let trunc_addr = trunc_listener.local_addr().unwrap();
        let trunc_server = tokio::spawn(async move {
            let (mut socket, _) = trunc_listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{\"ok\":true")
                .await;
            drop(socket);
        });
        let key_trunc = make_key("work-truncated");
        assert_eq!(
            outbox.reserve_sending(&key_trunc).unwrap(),
            OutboxReservation::Reserved
        );
        let err = post_host_rpc(
            &format!("http://{trunc_addr}/wework/connections/v1/rpc"),
            &"a".repeat(64),
            "executeAction",
            Some("@example/mail/inbox"),
            json!({}),
            None,
        )
        .await
        .unwrap_err();
        trunc_server.await.unwrap();
        assert_eq!(err.code, "connection_host_response_failed");
        assert!(!is_pre_delivery_rejection(&err));
        assert_eq!(
            outbox.reserve_sending(&key_trunc).unwrap_err().code,
            "email_send_unknown"
        );
    }
}
