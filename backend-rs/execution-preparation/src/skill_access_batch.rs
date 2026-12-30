//! Batch authorization of user Skill bindings, preserving binding order.
use super::*;
use brz_collections::BrzHashSet;

pub(super) async fn visible<M: Mysql>(
    mysql: &M,
    user: i64,
    target: &str,
    mut bindings: Vec<SkillKindRow>,
    access: Option<&SkillAccess<'_>>,
) -> MysqlResult<Vec<SkillKindRow>> {
    bindings.retain(|b| is_user_default_binding(&b.kinds_json.0, target));
    let bound = bindings
        .iter()
        .filter_map(|b| extract_skill_id(&b.kinds_json.0))
        .collect::<BrzHashSet<_>>();
    let rows = wegent_capabilities::skill_access::fetch(mysql, bound).await?;
    let mut allowed = HashSet::new();
    let mut groups = Vec::new();
    for row in rows {
        if access.is_none() || row.direct_access(user) {
            allowed.insert(row.kinds_id);
        } else if row.kinds_namespace != "default" {
            groups.push((row.kinds_namespace, row.kinds_id))
        }
    }
    groups.sort();
    for chunk in groups.chunk_by(|a, b| a.0 == b.0) {
        if let Some(check) = access
            && check.reporter_access(user, &chunk[0].0).await?
        {
            allowed.extend(chunk.iter().map(|entry| entry.1));
        }
    }
    bindings.retain(|b| extract_skill_id(&b.kinds_json.0).is_some_and(|id| allowed.contains(&id)));
    Ok(bindings)
}
