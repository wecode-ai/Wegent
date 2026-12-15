//! Shared project permission projection and approved catalog query dispatch.

pub use wegent_backend_persistence::project_projection::LOOP_ITEMS_COLUMNS;

/// The unlabeled `loop_items` entity projection that SQLAlchemy renders for a
/// `Session.get`/`db.get` lookup: the legacy `Query` API labels columns
/// `loop_items_<column>`, while `db.get` selects the bare columns. Derived
/// from [`LOOP_ITEMS_COLUMNS`] so the column list stays defined once.
pub fn entity_columns() -> String {
    LOOP_ITEMS_COLUMNS
        .split(", ")
        .map(|column| column.split(" AS ").next().unwrap_or(column))
        .collect::<Vec<_>>()
        .join(", ")
}

/// `cloud_project_visibility.ROLES_BY_PRIORITY`: lower number is the higher
/// privilege. `None` for a priority the union cannot emit, which the source
/// indexes as a missing key. The hierarchy is `Owner`, `Maintainer`,
/// `Developer`, `Reporter`, `Viewer`, `RestrictedAnalyst`, so priority `4` is
/// `Viewer` and `5` is `RestrictedAnalyst`.
pub fn role_for_priority(priority: i64) -> Option<&'static str> {
    match priority {
        0 => Some("Owner"),
        1 => Some("Maintainer"),
        2 => Some("Developer"),
        3 => Some("Reporter"),
        4 => Some("Viewer"),
        5 => Some("RestrictedAnalyst"),
        _ => None,
    }
}

// Keep the scalar's predicates shared with callers that use the ORM alias.
macro_rules! workspace_id_expression {
    ($alias:literal) => {
        concat!(
            "(SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END",
            $alias,
            " \n\
     FROM resource_members \n\
     WHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved')"
        )
    };
}

/// The single approved workspace parent of the selected project.
pub const WORKSPACE_ID_COLUMN: &str = concat!(workspace_id_expression!(" AS anon_2"), " AS anon_1");
pub const WORKSPACE_ID_EXPRESSION: &str = workspace_id_expression!("");

/// The project point read keeps the authorization and entity column labels.
pub fn project_access_point_statement(user_id: i32, project_id: i64) -> String {
    let columns = super::collaboration_access::access_projection();
    permission_statement(
        user_id,
        project_id,
        LOOP_ITEMS_COLUMNS,
        &format!("access.workspace_id AS anon_1, {columns}, access.priority AS anon_3_priority"),
    )
}

/// Provider writes only need the board project, workspace and effective role.
pub fn provider_access_statement(user_id: i32, project_id: i64) -> String {
    permission_statement(
        user_id,
        project_id,
        "loop_items.id AS loop_items_id, loop_items.public_id AS loop_items_public_id,  loop_items.project_key AS loop_items_project_key, loop_items.name AS loop_items_name,  loop_items.description AS loop_items_description, loop_items.created_by_user_id AS loop_items_created_by_user_id,  loop_items.status AS loop_items_status, loop_items.version AS loop_items_version,  loop_items.created_at AS loop_items_created_at, loop_items.updated_at AS loop_items_updated_at,  loop_items.metadata AS loop_items_metadata",
        "access.workspace_id AS workspace_id, access.priority AS priority, access.loop_items_id, access.loop_items_public_id, access.loop_items_project_key, access.loop_items_name, access.loop_items_description, access.loop_items_created_by_user_id, access.loop_items_status, access.loop_items_version, access.loop_items_created_at, access.loop_items_updated_at, access.loop_items_metadata",
    )
}

pub fn project_permission_statement(user_id: i32, project_id: i64) -> String {
    permission_statement(
        user_id,
        project_id,
        "loop_items.id AS loop_items_id",
        "access.workspace_id AS workspace_id, access.priority AS priority",
    )
}

fn permission_statement(user_id: i32, project_id: i64, columns: &str, projection: &str) -> String {
    include_str!("point_access.sql")
        .replace("{projection}", projection)
        .replace("{columns}", columns)
        .replace("{user_id}", &user_id.to_string())
        .replace("{project_id}", &project_id.to_string())
}

#[cfg(test)]
#[path = "access_tests.rs"]
mod tests;
