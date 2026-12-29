// External DingTalk protocol double; collection and dispatch remain production code.
use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{self, Command},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn format_utc_rfc3339(epoch_ms: i64) -> String {
    let total_secs = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn now_utc_rfc3339() -> String {
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock after epoch")
        .as_millis() as i64;
    format_utc_rfc3339(epoch_ms)
}

fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = raw.get(0..4)?.parse().ok()?;
    let month: i64 = raw.get(5..7)?.parse().ok()?;
    let day: i64 = raw.get(8..10)?.parse().ok()?;
    let hour: i64 = raw.get(11..13)?.parse().ok()?;
    let minute: i64 = raw.get(14..16)?.parse().ok()?;
    let second: i64 = raw.get(17..19)?.parse().ok()?;
    let mut rest = raw.get(19..)?;
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot
            .bytes()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        let frac = after_dot.get(..digits)?;
        let scaled = match digits {
            0 => return None,
            1 => frac.parse::<i64>().ok()? * 100,
            2 => frac.parse::<i64>().ok()? * 10,
            _ => frac.get(..3)?.parse::<i64>().ok()?,
        };
        millis = scaled;
        rest = after_dot.get(digits..)?;
    }
    let offset_ms = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' {
        let sign = if rest.starts_with('-') { -1 } else { 1 };
        let off_h: i64 = rest.get(1..3)?.parse().ok()?;
        let off_m: i64 = rest.get(4..6)?.parse().ok()?;
        sign * (off_h * 60 + off_m) * 60_000
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day);
    let utc_sec = days * 86_400 + hour * 3600 + minute * 60 + second;
    Some(utc_sec * 1000 + millis - offset_ms)
}

fn empty_scoped_inquiry(conversation_id: &str) -> String {
    format!(
        "{{\"result\":{{\"complete\":true,\"conversationMessagesList\":[],\"hasMore\":false,\"pagesFetched\":1}},\"scope\":{{\"filterApplied\":true,\"filterMode\":\"client\",\"requestedConversationIds\":[\"{conversation_id}\"],\"resultsWithinScope\":true,\"sourceComplete\":true,\"targetsValidated\":true}}}}"
    )
}

fn handle_delayed_index_search(root: &Path, start: &str, end: &str) -> bool {
    let spec_path = root.join("delayed-index-spec.txt");
    let Ok(spec) = fs::read_to_string(&spec_path) else {
        return false;
    };
    let mut conversation_id = "delayed-index-direct";
    let mut sender_id = "delayed-index-peer";
    let mut message_id = "DIRECT_DELAYED_INDEX_REPLY";
    let mut visible_after_calls: usize = 1;
    for line in spec.lines() {
        if let Some((key, value)) = line.split_once('=') {
            match key.trim() {
                "conversation_id" => conversation_id = value.trim(),
                "sender_id" => sender_id = value.trim(),
                "message_id" => message_id = value.trim(),
                "visible_after_calls" => {
                    if let Ok(parsed) = value.trim().parse::<usize>() {
                        visible_after_calls = parsed;
                    }
                }
                _ => {}
            }
        }
    }
    let time_path = root.join("delayed-index-message-time.txt");
    let Ok(create_time) = fs::read_to_string(&time_path).map(|s| s.trim().to_owned()) else {
        println!("{}", empty_scoped_inquiry(conversation_id));
        return true;
    };
    if create_time.is_empty() {
        println!("{}", empty_scoped_inquiry(conversation_id));
        return true;
    }
    let Some(create_ms) = parse_rfc3339_ms(&create_time) else {
        println!("{}", empty_scoped_inquiry(conversation_id));
        return true;
    };
    let Some(end_ms) = parse_rfc3339_ms(end) else {
        println!("{}", empty_scoped_inquiry(conversation_id));
        return true;
    };
    if end_ms <= create_ms {
        println!("{}", empty_scoped_inquiry(conversation_id));
        return true;
    }
    let log_path = root.join("delayed-index-calls.log");
    let previous_calls = fs::read_to_string(&log_path)
        .map(|text| text.lines().count())
        .unwrap_or(0);
    let call_number = previous_calls + 1;
    let in_window = parse_rfc3339_ms(start).is_some_and(|s| s <= create_ms && create_ms <= end_ms);
    let visible = call_number > visible_after_calls && in_window;
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .expect("record delayed-index search call");
    writeln!(
        log,
        "call={call_number}\tstart={start}\tend={end}\tcreate_time={create_time}\treturned={}",
        usize::from(visible)
    )
    .expect("write delayed-index search call");
    if visible {
        println!(
            "{{\"result\":{{\"complete\":true,\"conversationMessagesList\":[{{\"openConversationId\":\"{conversation_id}\",\"singleChat\":true,\"title\":\"Delayed Index Peer\",\"messages\":[{{\"openMessageId\":\"{message_id}\",\"openConversationId\":\"{conversation_id}\",\"conversationTitle\":\"Delayed Index Peer\",\"sender\":\"Delayed Index Peer\",\"senderOpenDingTalkId\":\"{sender_id}\",\"sendType\":\"user\",\"singleChat\":true,\"content\":\"Delayed direct confirmation\",\"createTime\":\"{create_time}\"}}]}}],\"hasMore\":false,\"pagesFetched\":1}},\"scope\":{{\"filterApplied\":true,\"filterMode\":\"client\",\"requestedConversationIds\":[\"{conversation_id}\"],\"resultsWithinScope\":true,\"sourceComplete\":true,\"targetsValidated\":true}}}}"
        );
    } else {
        println!("{}", empty_scoped_inquiry(conversation_id));
    }
    true
}

fn main() {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let binary = env::current_exe().expect("fixture executable");
    let root = binary.parent().unwrap().join("direct-recovery");
    let words = args.iter().map(String::as_str).collect::<Vec<_>>();
    let argument = |flag| {
        words
            .windows(2)
            .find(|pair| pair[0] == flag)
            .map(|pair| pair[1])
    };
    let is_active = fs::read_to_string(root.join("active")).unwrap_or_default() == "enabled";
    if words.starts_with(&["chat", "+messages-list-direct"])
        && root.join("direct-transport-offline").exists()
    {
        println!(r#"{{"success":false,"code":"request_failed"}}"#);
        process::exit(1);
    }
    if is_active && root.join("delayed-index-spec.txt").exists() {
        match words.as_slice() {
            ["profile", "list", ..] => {
                println!(
                    r#"{{"currentProfile":"connection-test-account","profiles":[{{"profile":"connection-test-account","userName":"Fixture","userId":"fixture-user"}},{{"profile":"fixture-org:fixture-user","userName":"Fixture","userId":"fixture-user","corpId":"fixture-org","corpName":"Fixture Organization","isCurrent":false,"isOrgCurrent":true,"status":"active"}}]}}"#
                );
                return;
            }
            ["auth", "status", ..]
                if argument("--profile") == Some("fixture-org:fixture-user") =>
            {
                println!(
                    r#"{{"success":true,"authenticated":true,"token_valid":true,"user_id":"fixture-user","corp_id":"fixture-org"}}"#
                );
                return;
            }
            ["contact", "user", "search", ..]
                if argument("--query") == Some("Delayed Index Peer") =>
            {
                println!(
                    r#"{{"result":[{{"userId":"delayed-index-peer","openDingTalkId":"delayed-index-peer","name":"Delayed Index Peer"}}]}}"#
                );
                return;
            }
            ["chat", "conversation-info", ..]
                if argument("--open-dingtalk-id") == Some("delayed-index-peer") =>
            {
                println!(
                    r#"{{"success":true,"result":{{"conversationInfo":{{"openConversationId":"delayed-index-direct","singleChat":true,"title":"Delayed Index Peer"}}}}}}"#
                );
                return;
            }
            ["chat", "message", "send", ..]
                if argument("--open-dingtalk-id") == Some("delayed-index-peer") =>
            {
                let time_path = root.join("delayed-index-message-time.txt");
                if !time_path.exists() {
                    fs::write(&time_path, now_utc_rfc3339())
                        .expect("persist delayed-index inquiry send time");
                }
                println!(
                    r#"{{"success":true,"result":{{"sendStatus":"SUCCESS","openMessageId":"DIRECT_DELAYED_INDEX_QUESTION","openConversationId":"delayed-index-direct"}}}}"#
                );
                return;
            }
            ["chat", "message", "search-advanced", ..]
                if argument("--sender-ids") == Some("delayed-index-peer") =>
            {
                if let (Some(start), Some(end)) = (argument("--start"), argument("--end")) {
                    if handle_delayed_index_search(&root, start, end) {
                        return;
                    }
                }
            }
            _ => {}
        }
    }
    if is_active
        && words.starts_with(&["chat", "message", "search-advanced"])
        && argument("--conversation-ids").is_none()
        && argument("--sender-ids").is_none()
    {
        if let Ok(rows) = fs::read_to_string(root.join("all-direct-index.tsv")) {
            let start = argument("--start").and_then(parse_rfc3339_ms).expect("search start");
            let end = argument("--end").and_then(parse_rfc3339_ms).expect("search end");
            let messages = rows.lines().filter_map(|row| {
                let (sent_at, message) = row.split_once('\t').expect("indexed message row");
                let sent_at = parse_rfc3339_ms(sent_at).expect("message timestamp");
                (start <= sent_at && sent_at <= end).then_some(message)
            }).collect::<Vec<_>>();
            println!(
                r#"{{"success":true,"result":{{"hasMore":false,"nextCursor":"0","conversationMessagesList":[{{"singleChat":true,"openConversationId":"all-direct-index-chat","messages":[{}]}}]}}}}"#,
                messages.join(",")
            );
            return;
        }
    }
    if argument("--conversation-ids") == Some("group-catch-up") {
        let start = argument("--start").and_then(parse_rfc3339_ms).expect("group start");
        let end = argument("--end").and_then(parse_rfc3339_ms).expect("group end");
        let old_start = fs::read_to_string(root.join("group-catch-up-start")).unwrap_or_default();
        if argument("--start") == Some(old_start.as_str()) {
            fs::write(root.join("group-catch-up-requested"), &old_start)
                .expect("record attempted stale group query");
            // Simulate an upstream request that outlives the host collection deadline.
            thread::park_timeout(Duration::from_secs(20));
        } else {
            let rows = fs::read_to_string(root.join("group-catch-up-messages.tsv"))
                .expect("group catch-up messages");
            let messages = rows.lines().filter_map(|row| {
                let (sent_at, message) = row.split_once('\t').expect("offline message row");
                let sent_at = parse_rfc3339_ms(sent_at).expect("message timestamp");
                (start <= sent_at && sent_at <= end).then_some(message)
            }).collect::<Vec<_>>();
            println!(
                r#"{{"success":true,"result":{{"hasMore":false,"nextCursor":"0","conversationMessagesList":[{{"singleChat":false,"openConversationId":"group-catch-up","messages":[{}]}}]}}}}"#,
                messages.join(",")
            );
            return;
        }
    }
    if is_active && words.starts_with(&["chat", "+messages-list-direct"])
        && argument("--open-dingtalk-id") == Some("all-direct-index-peer")
    {
        assert_eq!(argument("--profile"), Some("connection-test-account"));
        assert_eq!(argument("--limit"), Some("10"));
        println!(
            r#"{{"contractVersion":"im.message-list.v1","messages":[{{"messageId":"history-only","conversationId":"all-direct-index-chat","senderId":"all-direct-index-peer","sender":"Direct Index Peer","text":"fresh-direct-history","createTime":"{}"}}],"paginationKnown":true,"hasMore":false,"complete":true,"failedCount":0,"failures":[]}}"#,
            format_utc_rfc3339(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64 - 60_000)
        );
        return;
    }
    let file = match words.as_slice() {
        ["chat", "message", "search-advanced", ..] | ["chat", "message", "list-mentions", ..] => {
            Some("messages.json")
        }
        ["chat", "+messages-list-direct", ..] => Some("native.json"),
        _ => None,
    };
    if let Some(file) = file.filter(|_| is_active) {
        println!(
            "{}",
            fs::read_to_string(root.join(file)).expect("protocol response")
        );
        return;
    }
    let baseline = fs::read_to_string(root.join("baseline-path.txt")).unwrap();
    let status = Command::new(baseline.trim()).args(args).status().unwrap();
    process::exit(status.code().unwrap_or(1));
}
