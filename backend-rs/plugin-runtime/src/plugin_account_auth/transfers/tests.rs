use super::*;

#[test]
fn the_transfer_query_keeps_the_recorded_predicates() {
    let sql = transfer_statement();
    assert!(sql.contains("kinds.kind = 'ConnectorTransfer'"));
    assert!(sql.contains("kinds.namespace = 'plugin-auth'"));
    assert!(sql.contains(
        "CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), \
         '$.\"installed_plugin_id\"') WHEN 'null' THEN NULL ELSE \
         CAST(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), \
         '$.\"installed_plugin_id\"') AS SIGNED INTEGER) END = ?"
    ));
    assert!(sql.contains(
        "CASE JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), \
         '$.\"connector_slug\"') WHEN 'null' THEN NULL ELSE \
         JSON_UNQUOTE(JSON_EXTRACT(JSON_EXTRACT(kinds.json, '$.\"spec\"'), \
         '$.\"connector_slug\"')) END = ?"
    ));
    assert!(!sql.contains("ORDER BY"));
}

#[test]
fn the_target_query_filters_the_account_identity_with_limit_one() {
    let sql = target_statement();
    assert!(sql.contains("'$.\"sourceIdentity\"'"));
    assert!(sql.contains("'$.\"connectorSlug\"'"));
    assert!(sql.contains("'$.\"accountId\"'"));
    assert!(sql.ends_with("LIMIT 1"));
}
