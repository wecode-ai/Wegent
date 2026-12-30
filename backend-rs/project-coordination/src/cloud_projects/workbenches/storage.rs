use super::*;

// Workbench rows omit cloud_project_id. Match the column default with <=> to
// seek the same index prefix on both nullable and empty-string schemas.

// All entry points (including locked writes) use the same active binding.
// Keep these as direct joins so FOR UPDATE/SHARE locks the underlying rows.
pub(super) const ACTIVE: &str = include_str!("active.sql");
pub(super) const LIVE: &str = concat!(
    include_str!("active.sql"),
    "JOIN loop_items s ON s.resource_type='wb_session' AND i.id=s.parent_id
        AND i.version=s.version AND g.version=CAST(s.metadata->>'$.grant' AS SIGNED)
        AND s.due_at>CURRENT_TIMESTAMP()"
);

pub(super) const AUDIT: &str = "INSERT INTO loop_items
    (resource_type,description,created_at,updated_at,id,project_space,user_id,kind,name)
    VALUES ('wb_audit','',NOW(),NOW(),UUID(),?,?,?,?)";

// Length prefixes preserve boundaries even for arbitrary UTF-8 or embedded NUL.
pub(super) fn prefix(domain: &str, parts: [&str; 3]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u32).to_be_bytes());
        hash.update(part);
    }
    format!("wb:{domain}:{:x}:", hash.finalize())
}
