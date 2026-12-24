use super::*;

#[test]
fn device_delivery_keeps_its_exact_native_target() {
    let value = json!({"deviceId":"remote-device","taskId":"task","session":{"engine":"Codex","id":"original-thread"}});
    let target = Target::parse(&value).unwrap();
    assert_eq!(target.value(), value);
    assert_eq!(
        target.subscription_id(&json!("wait")),
        super::super::state::subscription_identity(
            &json!("remote-device"),
            &json!("task"),
            &json!("wait")
        )
    );
    for invalid in [
        json!({"kind":"backend_task","taskId":42,"botId":23,"session":{"engine":"Codex","id":"thread"}}),
        json!({"deviceId":"","taskId":"task","session":{"engine":"Codex","id":"thread"}}),
        json!({"deviceId":"remote-device","taskId":"task","session":{"engine":"unknown","id":"thread"}}),
        json!({"deviceId":"remote-device","taskId":"task","session":{"engine":"Codex","id":" "}}),
    ] {
        assert!(Target::parse(&invalid).is_err());
    }
}

#[test]
fn registration_cannot_supply_another_execution_or_collector_identity() {
    let input = super::super::tests::attach("task", "wait");
    assert!(Target::registration(&input["subscription"]).is_ok());
    for field in ["collector", "collector_device_id", "target", "preparation"] {
        let mut changed = input["subscription"].clone();
        changed[field] = json!({"deviceId":"another-device"});
        assert!(Target::registration(&changed).is_err());
    }
}

#[test]
fn project_wait_retains_the_grant_without_changing_the_collector() {
    let mut input = super::super::tests::attach("task", "wait");
    let sub = &mut input["subscription"];
    sub["session"]["issue"] = json!({"project":"100","issue":"item","execution":3});
    let identity = wegent_protocol::connection_events::observation_identity(&sub["source"]);
    let mut selected = identity.clone();
    selected["projectConnectionId"] = json!("123");
    selected["allowSend"] = json!(false);
    sub["request_intent"] = json!({"source":selected,"match":sub["match"],"continuation":sub["continuation"],"wait_for_event":false,"timeout_seconds":345600});
    let mut state = super::super::state::empty();
    let attached = super::super::tests::run(&mut state, input.clone(), 0);
    assert_eq!(attached["subscription"]["intent"]["source"], identity);
    assert_eq!(
        attached["subscription"]["intent"]["target"]["session"],
        input["subscription"]["session"]
    );
    assert_eq!(
        attached["subscription"]["requestIntent"]["source"],
        selected
    );
    let mut changed = input.clone();
    changed["subscription"]["session"]["issue"]["execution"] = json!(4);
    assert!(super::super::state::apply(&mut state, &changed, 1).is_err());
    for bad in [
        json!({"execution":1}),
        json!({"project":"100","issue":"item","execution":0}),
        json!({"project":"100","issue":"item","execution":3,"extra":1}),
    ] {
        input["subscription"]["session"]["issue"] = bad;
        assert!(Target::registration(&input["subscription"]).is_err());
    }
}
