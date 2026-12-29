// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::HashMap, sync::LazyLock};

use serde_json::Value;

/// `_catalog_model_id_from_model_spec`: an explicit catalog id, else the Codex
/// catalog slug for the upstream model id.
pub fn catalog_model_id_from_spec(spec: &Value) -> Option<String> {
    let env = spec
        .get("modelConfig")
        .and_then(|config| config.get("env"))?;
    for key in [
        "weworkCloudModelCodexCatalogModelId",
        "weworkCloudModelCatalogModelId",
        "codex_catalog_model_id",
        "codexCatalogModelId",
    ] {
        if let Some(value) = env
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return Some(value.to_string());
        }
    }
    env.get("model_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .or_else(|| env.get("modelId").and_then(Value::as_str))
        .and_then(catalog_for_upstream)
        .map(str::to_owned)
}

#[derive(Default)]
struct Catalog {
    slugs: Vec<String>,
    exact: HashMap<String, usize>,
    contains: Vec<(String, usize)>,
}

impl Catalog {
    fn add(&mut self, entry: &Value) {
        let Some(slug) = entry["slug"].as_str() else {
            return;
        };
        let index = self.slugs.len();
        self.slugs.push(slug.to_owned());
        for key in [
            "upstream_model_id",
            "upstream_model_ids",
            "upstream_model_id_contains",
        ] {
            let field = &entry[key];
            let aliases = field
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(field));
            for alias in aliases
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if key == "upstream_model_id_contains" {
                    self.contains.push((alias.to_ascii_lowercase(), index));
                } else {
                    self.exact
                        .entry(alias.to_ascii_lowercase())
                        .or_insert(index);
                }
            }
        }
    }
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    let mut catalog = Catalog::default();
    for raw in [
        include_str!("../../../shared/assets/codex-models/deepseek.json"),
        include_str!("../../../shared/assets/codex-models/kimi.json"),
        include_str!("../../../shared/assets/codex-models/openai.json"),
        include_str!("../../../shared/assets/codex-models/wework.json"),
    ] {
        let resource: Value =
            serde_json::from_str(raw).expect("embedded Codex catalog is valid JSON");
        for entry in resource["models"].as_array().expect("models array") {
            catalog.add(entry);
        }
    }
    catalog
});

pub fn catalog_for_upstream(model: &str) -> Option<&'static str> {
    let model = model.trim().to_ascii_lowercase();
    let exact = CATALOG.exact.get(&model).copied();
    // The first matching entry wins, even if a later entry has an exact alias.
    let index = CATALOG
        .contains
        .iter()
        .take_while(|(_, index)| exact.is_none_or(|id| *index < id))
        .find_map(|(alias, index)| model.contains(alias).then_some(*index))
        .or(exact)?;
    Some(&CATALOG.slugs[index])
}

#[test]
fn catalog_respects_specific_aliases_and_explicit_overrides() {
    assert_eq!(
        catalog_for_upstream("  Business-Kimi-K3.1-Pro "),
        Some("wework-kimi-k3-1-pro")
    );
    let spec = serde_json::json!({"modelConfig":{"env":{
        "model_id":"deepseek-flash", "codexCatalogModelId":"my-custom-catalog"
    }}});
    assert_eq!(
        catalog_model_id_from_spec(&spec).as_deref(),
        Some("my-custom-catalog")
    );
}
