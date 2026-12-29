// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn system_lookups_render_text_with_owner_and_namespace() {
    for kind in [TOKEN_ISSUER_KIND, SIGNING_KEY_KIND] {
        let sql = system_kind_query(42, kind);
        assert!(sql.ends_with(&format!(
            "WHERE kinds.id = 42 AND kinds.kind = '{kind}' AND kinds.user_id = 0 AND kinds.namespace = 'system' \n LIMIT 1"
        )));
    }
}

fn user(id: i64, user_name: &str) -> crate::attachments_task_all::auth::CurrentUser {
    crate::attachments_task_all::auth::CurrentUser {
        id,
        user_name: user_name.to_owned(),
        preferences: "{}".to_owned(),
        subtask_id: None,
        scope: ExecutionScope::Personal,
    }
}

/// Synthetic `TokenIssuer` and `SigningKey` documents with matching references.
const TEST_ISSUER_JSON: &str = r#"{"kind": "TokenIssuer", "spec": {"issuer": "wegent", "enabled": true, "audience": "example-audience", "description": "Example authorization", "maxTtlSeconds": 1800, "signingKeyRef": {"kindId": 401}, "defaultTtlSeconds": 600}, "status": {"state": "Available", "message": null}, "metadata": {"name": "example-audience", "labels": null, "namespace": "system", "displayName": null}, "apiVersion": "agent.wecode.io/v1"}"#;
const TEST_SIGNING_KEY_JSON: &str = r#"{"kind": "SigningKey", "spec": {"kid": "example-key-01", "algorithm": "RS256", "description": "Example signature verification", "publicKeyPem": "-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n", "privateKeyEncrypted": "ciphertext"}, "status": {"state": "Available", "message": null}, "metadata": {"name": "example-audience-key", "labels": null, "namespace": "system", "displayName": null}, "apiVersion": "agent.wecode.io/v1"}"#;

#[test]
fn recorded_token_issuer_document_decodes_its_spec() {
    let document: TokenIssuerKindDocument =
        serde_json::from_str(TEST_ISSUER_JSON).expect("the recorded CRD decodes");
    let spec = document.spec;
    assert_eq!(spec.issuer, "wegent");
    assert_eq!(spec.audience, "example-audience");
    assert_eq!(spec.signing_key_ref.kind_id, 401);
    assert_eq!(spec.default_ttl_seconds, 600);
    assert_eq!(spec.max_ttl_seconds, 1800);
    assert!(spec.enabled);
}

#[test]
fn recorded_signing_key_document_decodes_its_spec() {
    let document: SigningKeyKindDocument =
        serde_json::from_str(TEST_SIGNING_KEY_JSON).expect("the recorded CRD decodes");
    assert_eq!(document.spec.kid, "example-key-01");
    assert_eq!(document.spec.private_key_encrypted, "ciphertext");
}

#[test]
fn handler_is_registered() {
    const PATH: &str = "/api/v1/token-issuers/:issuer_id/issue";
    // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
    const POST: u16 = 1 << 5;
    let registered =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)())
            .any(|route| route.path == PATH && route.methods & POST != 0);
    assert!(registered, "POST {PATH} must be registered by the router");
}

#[test]
fn response_renders_the_declared_field_order() {
    let response = TokenIssueResponse {
        access_token: "token".to_owned(),
        token_type: "Bearer",
        expires_in: 600,
        issuer_id: 402,
        kid: "example-key-01".to_owned(),
        issued_at: 1792119498,
        expires_at: 1792120098,
    };
    assert_eq!(
        serde_json::to_string(&response).unwrap(),
        "{\"access_token\":\"token\",\"token_type\":\"Bearer\",\"expires_in\":600,\
         \"issuer_id\":402,\"kid\":\"example-key-01\",\
         \"issued_at\":1792119498,\"expires_at\":1792120098}"
    );
}

#[test]
fn request_accepts_unknown_fields_and_optional_expires_in() {
    let body = serde_json::json!({
        "include_custom_claim": true,
        "bogus": "x"
    });
    let parsed = parse_issue_request(&body).expect("extra fields are allowed");
    assert_eq!(parsed.request.expires_in, None);
    assert_eq!(parsed.body.get("bogus").and_then(Value::as_str), Some("x"));

    let body = serde_json::json!({"expires_in": 300});
    let parsed = parse_issue_request(&body).expect("expires_in in range");
    assert_eq!(parsed.request.expires_in, Some(300));

    let body = serde_json::json!({"expires_in": null});
    let parsed = parse_issue_request(&body).expect("explicit null is valid for Option");
    assert_eq!(parsed.request.expires_in, None);

    // The inclusive bounds themselves are valid (`ge=60, le=86400`).
    let body = serde_json::json!({"expires_in": 60});
    assert_eq!(
        parse_issue_request(&body).unwrap().request.expires_in,
        Some(60)
    );
    let body = serde_json::json!({"expires_in": 86400});
    assert_eq!(
        parse_issue_request(&body).unwrap().request.expires_in,
        Some(86400)
    );
}

#[test]
fn request_rejects_out_of_range_and_non_integer_expires_in() {
    let body = serde_json::json!({"expires_in": 59});
    let error = parse_issue_request(&body).unwrap_err();
    assert_eq!(
        error.status(),
        brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        error.body_json()["detail"],
        "Request parameter validation failed"
    );
    assert_eq!(
        error.body_json()["errors"][0],
        serde_json::json!({
            "type": "greater_than_equal", "loc": ["body", "expires_in"],
            "msg": "Input should be greater than or equal to 60",
            "input": 59, "ctx": {"ge": 60},
        })
    );

    let body = serde_json::json!({"expires_in": 86401});
    let error = parse_issue_request(&body).unwrap_err();
    assert_eq!(
        error.body_json()["errors"][0],
        serde_json::json!({
            "type": "less_than_equal", "loc": ["body", "expires_in"],
            "msg": "Input should be less than or equal to 86400",
            "input": 86401, "ctx": {"le": 86400},
        })
    );

    let body = serde_json::json!({"expires_in": "abc"});
    let error = parse_issue_request(&body).unwrap_err();
    assert_eq!(
        error.body_json()["errors"][0],
        serde_json::json!({
            "type": "int_parsing", "loc": ["body", "expires_in"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": "abc",
        })
    );

    let body = serde_json::json!([]);
    let error = parse_issue_request(&body).unwrap_err();
    assert_eq!(
        error.body_json()["errors"][0],
        serde_json::json!({
            "type": "model_attributes_type", "loc": ["body"],
            "msg": "Input should be a valid dictionary or object to extract fields from",
            "input": [],
        })
    );
}

#[test]
fn pydantic_lax_expires_in_forms_are_accepted() {
    for (raw, expected) in [
        (serde_json::json!(60.0), 60),
        (serde_json::json!(" 300 "), 300),
        (serde_json::json!("3_00"), 300),
    ] {
        let body = serde_json::json!({"expires_in": raw});
        assert_eq!(
            parse_issue_request(&body).unwrap().request.expires_in,
            Some(expected)
        );
    }
    let body = serde_json::json!({"expires_in": true});
    assert_eq!(
        parse_issue_request(&body).err().unwrap().body_json()["errors"][0]["type"],
        "greater_than_equal"
    );
}

#[test]
fn unparsable_issuer_id_renders_the_fastapi_path_error() {
    let error = parse_int_path("issuer_id", "abc").unwrap_err();
    assert_eq!(
        error.body_json()["errors"][0],
        serde_json::json!({
            "type": "int_parsing", "loc": ["path", "issuer_id"],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": "abc",
        })
    );
}

#[test]
fn pem_decoding_strips_the_armor_lines() {
    // `MTIzNA==` is Base64 for `1234`.
    let pem = "-----BEGIN PRIVATE KEY-----\nMTIzNA==\n-----END PRIVATE KEY-----\n";
    assert_eq!(pem_to_der(pem), Some(b"1234".to_vec()));
    assert_eq!(pem_to_der("not a pem"), None);
}

/// A PKCS#8 `PrivateKeyInfo` carrying `payload` as its `privateKey` OCTET
/// STRING, built with the fixed DER framing (no key material).
fn pkcs8_fixture(payload: &[u8]) -> Vec<u8> {
    let mut inner = vec![0x02, 0x01, 0x00];
    inner.extend_from_slice(&[
        0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
    ]);
    assert!(payload.len() < 0x80, "fixture uses a single-byte length");
    inner.extend_from_slice(&[0x04, payload.len() as u8]);
    inner.extend_from_slice(payload);
    let mut out = vec![0x30, inner.len() as u8];
    out.extend_from_slice(&inner);
    out
}

#[test]
fn pkcs8_unwrapping_returns_the_inner_rsa_private_key() {
    let payload = b"PKCS#1 RSAPrivateKey payload";
    let pkcs8 = pkcs8_fixture(payload);
    assert_eq!(pkcs1_from_pkcs8(&pkcs8), Some(payload.to_vec()));

    // A non-SEQUENCE top level, a missing RSA OID, and a truncated body are
    // all rejected.
    assert_eq!(pkcs1_from_pkcs8(&[0x02, 0x01, 0x00]), None);
    assert_eq!(pkcs1_from_pkcs8(&[]), None);
    let mut wrong_oid = pkcs8_fixture(payload);
    wrong_oid[12] = 0x02;
    assert_eq!(pkcs1_from_pkcs8(&wrong_oid), None);
    assert_eq!(pkcs1_from_pkcs8(&pkcs8[..pkcs8.len() - 1]), None);
}

#[test]
fn der_lengths_support_single_and_long_forms() {
    assert_eq!(
        der_element(&[0x04, 0x02, 0xaa, 0xbb]),
        Some((0x04, &[0xaa, 0xbb][..], &[][..]))
    );
    // `04 81 02 aa bb`: one length byte, value 2.
    assert_eq!(
        der_element(&[0x04, 0x81, 0x02, 0xaa, 0xbb]),
        Some((0x04, &[0xaa, 0xbb][..], &[][..]))
    );
    // A length past the end of the input, and an indefinite-length form.
    assert_eq!(der_element(&[0x04, 0x03, 0xaa]), None);
    assert_eq!(der_element(&[0x04, 0x80]), None);
}

#[test]
fn pem_labels_select_the_expected_der_form() {
    let pkcs8 = pkcs8_fixture(b"inner");
    let pkcs8_pem = format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
        base64::engine::general_purpose::STANDARD.encode(&pkcs8)
    );
    assert_eq!(pem_label(&pkcs8_pem), Some("PRIVATE KEY"));
    // The PKCS#8 wrapper is removed before the bytes reach the signer.
    assert_eq!(rsa_signing_key_der(&pkcs8_pem), Some(b"inner".to_vec()));

    let rsa_label = "RSA PRIVATE KEY";
    let pkcs1_pem = format!("-----BEGIN {rsa_label}-----\nMTIzNA==\n-----END {rsa_label}-----\n");
    assert_eq!(pem_label(&pkcs1_pem), Some("RSA PRIVATE KEY"));
    // A PKCS#1 body is already in the expected form.
    assert_eq!(rsa_signing_key_der(&pkcs1_pem), Some(b"1234".to_vec()));

    assert_eq!(
        rsa_signing_key_der("-----BEGIN PUBLIC KEY-----\nMTIzNA==\n-----END PUBLIC KEY-----\n"),
        None
    );
    assert_eq!(rsa_signing_key_der("not a pem"), None);
}

#[test]
fn header_and_payload_render_like_pyjwt() {
    let mut claims = Map::new();
    claims.insert("iss".to_owned(), Value::String("wegent".to_owned()));
    claims.insert(
        "user_name".to_owned(),
        Value::String("example-user".to_owned()),
    );
    // PyJWT sorts header keys and keeps the claims insertion order.
    let payload = crate::json_compat::python_json_compact(&Value::Object(claims));
    assert_eq!(
        payload,
        "{\"iss\":\"wegent\",\"user_name\":\"example-user\"}"
    );
}

#[test]
fn current_user_exposes_the_claim_identity() {
    let user = user(301, "example-user");
    assert_eq!(format!("user:{}", user.id), "user:301");
    assert_eq!(user.user_name, "example-user");
}

#[test]
fn reserved_claims_are_not_overridden_by_extra_claims() {
    let mut claims = Map::new();
    claims.insert("iss".to_owned(), Value::String("wegent".to_owned()));
    claims.insert(
        "aud".to_owned(),
        Value::String("example-audience".to_owned()),
    );
    let extra = serde_json::json!({
        "iss": "other",
        "employee_id": "13280"
    });
    let Value::Object(extra) = extra else {
        panic!("extra claims are an object");
    };
    merge_extra_claims(&mut claims, extra);
    assert_eq!(claims["iss"], Value::String("wegent".to_owned()));
    assert_eq!(claims["aud"], Value::String("example-audience".to_owned()));
    assert_eq!(claims["employee_id"], Value::String("13280".to_owned()));
}
