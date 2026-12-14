//! Device-owned one-shot timers use the subscription deadline without an external collector.
use super::*;

pub(super) const ID: &str = "wework/timer";

pub(super) fn provider() -> Value {
    json!({
        "id":ID, "displayName":"定时唤醒 / Timer", "resourceKinds":["delay"],
        "availability":{"status":"ready"}, "eventTypes":["timer.elapsed"],
        "resourceQuerySchema":{"type":"string","description":"Positive minutes as text, e.g. 5 or 0.5. Rounded up to seconds. Subscribe once per key with the returned source, omit match and timeout_seconds, then finish the turn. The delay starts at subscription. The owning executor must be running for delivery."}
    })
}

pub(super) fn resources(args: &Value) -> Result<Value, AppIpcError> {
    if args["kind"] != "delay" || args.get("cursor").is_some() {
        return Err(invalid("Timer requires kind delay and no cursor"));
    }
    let minutes = args["query"].as_str().unwrap_or_default().trim();
    let seconds = (minutes.parse::<f64>().unwrap_or_default() * 60.0).ceil();
    if !(1.0..=f64::from(u32::MAX)).contains(&seconds) {
        return Err(invalid(
            "Enter positive minutes within the 32-bit seconds limit",
        ));
    }
    Ok(json!({"items":[source(seconds as u32)],"hasMore":false}))
}

fn source(seconds: u32) -> Value {
    json!({"providerId":ID,"profile":"local","kind":"delay","id":seconds.to_string(),
        "name":format!("Timer · {seconds}s")})
}

pub(super) fn duration(args: &Value, filter: &Value) -> Result<u32, AppIpcError> {
    let seconds = args["source"]["id"]
        .as_str()
        .and_then(|id| id.parse::<u32>().ok())
        .filter(|&s| s > 0 && args["source"] == source(s))
        .ok_or_else(|| invalid("Use the exact discovered timer resource"))?;
    if args.get("timeout_seconds").is_some()
        || !filter.as_object().is_some_and(|fields| fields.is_empty())
    {
        return Err(invalid(
            "Timer waits use the discovered delay. Omit match and timeout_seconds",
        ));
    }
    Ok(seconds)
}

#[test]
fn reject_invalid_delays_and_conflicting_deadlines() {
    for query in ["0", "-1", "NaN", "inf", "1e20", "soon"] {
        assert!(resources(&json!({"kind":"delay","query":query})).is_err());
    }
    let args = json!({"source":source(60),"timeout_seconds":30});
    assert!(duration(&args, &json!({})).is_err());
}
