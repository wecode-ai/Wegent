// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Account-owned Wework arrangements. Device runtimes execute the accepted occurrences.
mod api;
mod dispatch;
mod migration;
mod model;
mod run_store;
mod store;

pub(crate) use dispatch::{SCAN, register};
pub(crate) use migration::{abort_device_deletion, finish_device_deletion, prepare_admin_deletion};

fn stable_name(parts: &[&str]) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part);
    }
    format!("{:x}", hash.finalize())
}

fn random_id() -> anyhow::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes)
        .map_err(|_| anyhow::anyhow!("Could not generate cloud arrangement identity"))?;
    use std::fmt::Write;
    let mut id = String::with_capacity(32);
    for byte in bytes {
        write!(id, "{byte:02x}")?;
    }
    Ok(id)
}

#[cfg(test)]
mod tests {
    #[test]
    fn cloud_arrangement_routes_are_selected_by_the_hybrid_gateway() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config/routes.toml");
        let table =
            crate::RouteTable::compile(crate::hybrid::load_routes_config(&path).unwrap()).unwrap();
        for (method, path) in [
            (http::Method::GET, "/api/v1/wework-automations"),
            (http::Method::POST, "/api/v1/wework-automations"),
            (http::Method::PUT, "/api/v1/wework-automations/test"),
            (http::Method::POST, "/api/v1/wework-automations/test/rebind"),
            (
                http::Method::POST,
                "/api/v1/wework-automation-runs/42/admission",
            ),
            (
                http::Method::POST,
                "/api/v1/wework-automations/devices/test/prepare-deletion",
            ),
        ] {
            assert!(
                table.matches(&method, path),
                "{method} {path} must use Rust"
            );
        }
    }
}
