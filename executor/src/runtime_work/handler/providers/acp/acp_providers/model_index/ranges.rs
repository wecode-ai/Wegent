// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

// Bound temporary payloads and check matching providers together. Scoped
// queries validate once before searching, including the App Key fence.
pub(super) struct VisibleModels<'db> {
    pub(super) db: &'db Connection,
    checked: std::collections::BTreeMap<String, bool>,
    last_hidden: Option<String>,
}

pub(super) struct Hit {
    pub provider: String,
    pub position: i64,
    pub ordinal: i64,
    pub model: Option<Value>,
}

impl<'db> VisibleModels<'db> {
    pub(super) fn new(db: &'db Connection) -> Self {
        Self {
            db,
            checked: Default::default(),
            last_hidden: None,
        }
    }

    pub(super) fn unavailable(&mut self, id: &str) -> Result<bool, AppIpcError> {
        if let Some(hidden) = self.checked.get(id) {
            return Ok(*hidden);
        }
        let hidden = unavailable(self.db, id)?;
        self.checked.insert(id.to_owned(), hidden);
        Ok(hidden)
    }

    pub(super) fn batch(&mut self, rows: &mut rusqlite::Rows<'_>) -> Result<Vec<Hit>, AppIpcError> {
        let mut batch = Vec::new();
        let mut missing = std::collections::BTreeSet::new();
        while batch.len() < 64 {
            let Some(row) = rows.next().map_err(store_error)? else {
                break;
            };
            // The exact label branch yields a null placeholder for an ID hit.
            // Keep the merge streaming without copying or decoding it twice.
            if matches!(
                row.get_ref(0).map_err(store_error)?,
                rusqlite::types::ValueRef::Null
            ) {
                continue;
            }
            let provider: String = row.get(1).map_err(store_error)?;
            if !self.checked.contains_key(&provider) && provider != app_key::ID {
                missing.insert(provider.clone());
            }
            let position: i64 = row.get(2).map_err(store_error)?;
            let ordinal = if row.as_ref().column_count() == 4 {
                row.get(3).map_err(store_error)?
            } else {
                position
            };
            let raw: String = row.get(0).map_err(store_error)?;
            batch.push((provider, position, ordinal, raw));
        }
        if !missing.is_empty() {
            let ids = missing.iter().map(String::as_str).collect::<Vec<_>>();
            let hidden = inventory::hidden_providers(self.db, &ids)?;
            self.checked
                .extend(missing.into_iter().map(|id| (id, false)));
            self.checked.extend(hidden.into_iter().map(|id| (id, true)));
        }
        batch
            .into_iter()
            .map(|(provider, position, ordinal, raw)| {
                let hidden = self.unavailable(&provider)?;
                let model = if hidden {
                    None
                } else {
                    decode_payload(&provider, raw.as_bytes())
                };
                if !hidden && model.is_none() {
                    self.checked.insert(provider.clone(), true);
                }
                self.last_hidden = model.is_none().then(|| provider.clone());
                Ok(Hit {
                    provider,
                    position,
                    ordinal,
                    model,
                })
            })
            .collect()
    }

    pub(super) fn ends_hidden(&self) -> bool {
        self.last_hidden.is_some()
    }

    pub(super) fn skip_hidden_tail(&self, rowid: i64) -> Result<i64, AppIpcError> {
        if let Some(id) = &self.last_hidden {
            if let Some((lo, hi)) = provider_interval(self.db, id, rowid)? {
                if lo <= rowid {
                    return Ok(hi);
                }
            }
        }
        Ok(rowid)
    }
}

// The upper bound is exclusive. SQLite sorts the empty blob used for an
// unbounded end after every TEXT provider ID.
type ExactRange<'a> = (&'a str, i64, Option<&'static str>);

pub(super) fn exact_ranges<'a>(
    db: &Connection,
    after: &'a str,
    ordinal: i64,
) -> Result<impl Iterator<Item = ExactRange<'a>>, AppIpcError> {
    let split = after <= app_key::ID && unavailable(db, app_key::ID)?;
    let first = (after, ordinal, split.then_some(app_key::ID));
    let second = split.then_some((app_key::ID, i64::MAX, None));
    Ok(std::iter::once(first).chain(second))
}

// Provider replacement appends all search keys in ordinal order under one
// SQLite write transaction. Cleanup only deletes a prefix. Seek over the
// remaining rowid interval in FTS instead of joining every discarded match.
pub(super) fn fuzzy_ranges(
    db: &Connection,
    after: i64,
    scoped: bool,
) -> Result<[(i64, i64); 2], AppIpcError> {
    if scoped || !unavailable(db, app_key::ID)? {
        return Ok([(after, i64::MAX), (0, 0)]);
    }
    let gap = provider_interval(db, app_key::ID, after)?;
    Ok(match gap {
        Some((lo, hi)) => [(after, lo - 1), (hi, i64::MAX)],
        None => [(after, i64::MAX), (0, 0)],
    })
}

fn provider_interval(
    db: &Connection,
    provider: &str,
    after: i64,
) -> Result<Option<(i64, i64)>, AppIpcError> {
    db.query_row(
        "SELECT lo.rowid, hi.rowid FROM provider_model_search_keys lo
         CROSS JOIN provider_model_search_keys hi
         WHERE lo.provider_id=?1 AND hi.provider_id=?1
           AND lo.ordinal=(SELECT min(ordinal) FROM provider_model_search_keys WHERE provider_id=?1)
           AND hi.ordinal=(SELECT max(ordinal) FROM provider_model_search_keys WHERE provider_id=?1)
           AND hi.rowid-lo.rowid=hi.ordinal-lo.ordinal AND hi.rowid>?2",
        params![provider, after],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    )
    .optional()
    .map_err(store_error)
}

fn apply_stale_overlay(
    mut models: Vec<Value>,
    overlay: Option<&stale_models::StaleAntigravityOverlay>,
) -> Vec<Value> {
    let Some(overlay) = overlay else {
        return models;
    };
    models.retain_mut(|model| {
        if overlay.is_stale_payload(model) {
            return false;
        }
        overlay.normalize_payload(model);
        true
    });
    models
}

pub(in crate::runtime_work::handler) fn search(
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    let path = provider_db_path();
    if !path.try_exists().map_err(store_error)? {
        return Ok(Vec::new());
    }
    let mut db = provider_db()?;
    let overlay = if stale_models::should_check_provider(provider) {
        stale_models::ensure_antigravity_clean(&mut db, &path)?
    } else {
        None
    };
    let snapshot = db.transaction().map_err(store_error)?;
    let matched = apply_stale_overlay(
        exact_matches(&snapshot, name, provider)?,
        overlay.as_deref(),
    );
    let matched = if matched.is_empty() {
        apply_stale_overlay(
            fuzzy_matches(&snapshot, name, provider)?,
            overlay.as_deref(),
        )
    } else {
        matched
    };
    drop(snapshot);
    if provider.is_none_or(|id| id == app_key::ID) {
        app_key::resume_cleanup(db)?;
    }
    Ok(matched)
}

pub(super) fn exact_matches(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    let mut visible = VisibleModels::new(db);
    if let Some(id) = provider {
        if visible.unavailable(id)? {
            return Ok(Vec::new());
        }
    }
    let mut statement = db
        .prepare_cached(exact_query(provider.is_some()))
        .map_err(store_error)?;
    let mut result = Vec::new();
    if let Some(provider) = provider {
        let mut rows = statement
            .query(params![name, provider])
            .map_err(store_error)?;
        while let Some(row) = rows.next().map_err(store_error)? {
            let raw = row
                .get_ref(0)
                .map_err(store_error)?
                .as_str()
                .map_err(store_error)?;
            let Some(model) = decode_payload(provider, raw.as_bytes()) else {
                break;
            };
            result.push(model);
        }
    } else {
        for (start, pos, end) in exact_ranges(db, "", -1)? {
            let mut after = start.to_owned();
            let mut ordinal = pos;
            'range: loop {
                let mut rows = statement
                    .query(params![name, after, ordinal, end])
                    .map_err(store_error)?;
                loop {
                    let batch = visible.batch(&mut rows)?;
                    if batch.is_empty() {
                        break;
                    }
                    let skip = batch
                        .last()
                        .filter(|_| visible.last_hidden.is_some())
                        .map(|item| item.provider.clone());
                    result.extend(batch.into_iter().filter_map(|item| item.model));
                    if let Some(id) = skip {
                        after = id;
                        ordinal = i64::MAX;
                        continue 'range;
                    }
                }
                break;
            }
        }
    }
    Ok(result)
}

pub(super) fn exact_query(scoped: bool) -> &'static str {
    // A scoped OR predicate can scan every model for the selected provider.
    // Merge the two indexed ranges while returning each row only once.
    if scoped {
        "SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
         WHERE model_id = ?1 COLLATE NOCASE AND provider_id = ?2
         UNION ALL
         SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_label
         WHERE label = ?1 COLLATE NOCASE AND provider_id = ?2 AND model_id != ?1 COLLATE NOCASE
         ORDER BY provider_id, ordinal"
    } else {
        // Filtering overlapping IDs in the label branch can scan an entire
        // hidden range before SQLite emits the first row of the merge.
        "SELECT payload, provider_id, ordinal FROM provider_models INDEXED BY provider_models_id
         WHERE provider_id < coalesce(?4, x'') AND (provider_id, ordinal) > (?2, ?3)
           AND model_id = ?1 COLLATE NOCASE
         UNION ALL
         SELECT CASE WHEN model_id != ?1 COLLATE NOCASE THEN payload END, provider_id, ordinal
         FROM provider_models INDEXED BY provider_models_label
         WHERE provider_id < coalesce(?4, x'') AND (provider_id, ordinal) > (?2, ?3)
           AND label = ?1 COLLATE NOCASE
         ORDER BY provider_id, ordinal"
    }
}

pub(super) fn fuzzy_query_text(name: &str, provider: Option<&str>) -> String {
    let phrase = format!(
        "{{model_id label}} : \"{}\"",
        search_text(&name.to_lowercase())
    );
    match provider {
        Some(provider) => format!("scope : \"{}\" AND {phrase}", search_scope(provider)),
        None => phrase,
    }
}

pub(super) fn fuzzy_matches(
    db: &Connection,
    name: &str,
    provider: Option<&str>,
) -> Result<Vec<Value>, AppIpcError> {
    let mut visible = VisibleModels::new(db);
    if let Some(id) = provider {
        if visible.unavailable(id)? {
            return Ok(Vec::new());
        }
    }
    let query = fuzzy_query_text(name, provider);
    let mut statement = db.prepare_cached(FUZZY_QUERY).map_err(store_error)?;
    // FTS can seek by rowid. Group only visible matches for the public
    // provider/ordinal order instead of sorting hidden rows in SQLite.
    let mut groups = std::collections::BTreeMap::<String, Vec<(i64, Value)>>::new();
    for (mut start, end) in fuzzy_ranges(db, 0, provider.is_some())? {
        'range: while start < end {
            let mut rows = statement
                .query(params![query, start, -1, end])
                .map_err(store_error)?;
            loop {
                let batch = visible.batch(&mut rows)?;
                let Some(last) = batch.last() else { break };
                let current = last.position;
                let next = visible.skip_hidden_tail(current)?;
                for item in batch {
                    if let Some(model) = item.model {
                        groups
                            .entry(item.provider)
                            .or_default()
                            .push((item.ordinal, model));
                    }
                }
                if next > current {
                    start = next;
                    continue 'range;
                }
            }
            break;
        }
    }
    let mut result = Vec::new();
    for mut group in groups.into_values() {
        if !group.is_sorted_by_key(|(ordinal, _)| *ordinal) {
            group.sort_unstable_by_key(|(ordinal, _)| *ordinal);
        }
        result.extend(group.into_iter().map(|(_, model)| model));
    }
    Ok(result)
}

pub(super) const FUZZY_QUERY: &str = "
    SELECT model.payload, key.provider_id, provider_model_search.rowid, key.ordinal FROM provider_model_search
    CROSS JOIN provider_model_search_keys AS key ON key.rowid = provider_model_search.rowid
    CROSS JOIN provider_models AS model USING (provider_id, ordinal)
    WHERE provider_model_search MATCH ?1 AND provider_model_search.rowid > ?2
      AND provider_model_search.rowid <= ?4
    ORDER BY provider_model_search.rowid LIMIT ?3
";
