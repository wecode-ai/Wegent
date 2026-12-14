// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use brz_ds::LocalCache;

use super::provider::ProviderError;

use crate::board_snapshot::repository::ProjectRow;

const ISSUE_PAGE_CACHE_TTL: Duration = Duration::from_secs(30);

/// Provider pages are stored as raw JSON, keyed by the project version and
/// the request parameters that determine the provider's response.
#[derive(Clone, Default)]
pub struct IssuePageCache {
    projects: Arc<Mutex<HashMap<String, Arc<ProjectPages>>>>,
}

type ProjectPages = LocalCache<PageCacheKey, Vec<serde_json::Value>, ProviderError>;

impl IssuePageCache {
    pub(super) fn pages(&self, project_id: &str) -> Arc<ProjectPages> {
        let mut projects = self.projects.lock().expect("issue page cache poisoned");
        if let Some(pages) = projects.get(project_id) {
            return Arc::clone(pages);
        }
        let pages = Arc::new(LocalCache::new(ISSUE_PAGE_CACHE_TTL));
        projects.insert(project_id.to_owned(), Arc::clone(&pages));
        pages
    }

    /// Drop the whole project generation, including in-flight page fetches.
    /// Readers that started before the write cannot repopulate the new cache.
    pub fn invalidate_project(&self, project_id: &str) {
        let detached = self
            .projects
            .lock()
            .expect("issue page cache poisoned")
            .remove(project_id);
        drop(detached);
    }
}

pub fn new_issue_page_cache() -> IssuePageCache {
    IssuePageCache::default()
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct PageCacheKey {
    project_version: i64,
    item_status: String,
    parent_id: Option<String>,
    page: u32,
    limit: i64,
}

impl PageCacheKey {
    pub(super) fn new(
        project: &ProjectRow,
        item_status: &str,
        parent_id: Option<&str>,
        page: u32,
        limit: i64,
    ) -> Self {
        Self {
            project_version: project.version,
            item_status: item_status.to_owned(),
            parent_id: parent_id.map(str::to_owned),
            page,
            limit,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalidation_detaches_inflight_pages_only_for_the_written_project() {
        let cache = new_issue_page_cache();
        let first = cache.pages("1");
        let other = cache.pages("2");
        cache.clone().invalidate_project("1");
        assert!(!Arc::ptr_eq(&first, &cache.pages("1")));
        assert!(Arc::ptr_eq(&other, &cache.pages("2")));
    }
}
