// External DingTalk protocol double; collection and dispatch remain production code.
use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{self, Command},
    thread,
    time::Duration,
};

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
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
    let log_path = root.join("delayed-index-calls.log");
    let previous_calls = fs::read_to_string(&log_path)
        .map(|text| text.lines().count())
        .unwrap_or(0);
    let call_number = previous_calls + 1;
    let time_path = root.join("delayed-index-message-time.txt");
    let create_time = match fs::read_to_string(&time_path) {
        Ok(existing) if !existing.trim().is_empty() => existing.trim().to_owned(),
        _ => {
            fs::write(&time_path, start).expect("persist delayed-index createTime");
            start.to_owned()
        }
    };
    let in_window = match (
        parse_rfc3339_ms(start),
        parse_rfc3339_ms(&create_time),
        parse_rfc3339_ms(end),
    ) {
        (Some(s), Some(t), Some(e)) => s <= t && t <= e,
        _ => false,
    };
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
            "{{\"success\":true,\"result\":{{\"hasMore\":false,\"nextCursor\":\"0\",\"conversationMessagesList\":[{{\"openConversationId\":\"{conversation_id}\",\"singleChat\":true,\"messages\":[{{\"openMessageId\":\"{message_id}\",\"senderOpenDingTalkId\":\"{sender_id}\",\"sendType\":\"user\",\"content\":\"Delayed direct confirmation\",\"createTime\":\"{create_time}\"}}]}}]}}}}"
        );
    } else {
        println!(
            r#"{{"success":true,"result":{{"hasMore":false,"nextCursor":"0","conversationMessagesList":[]}}}}"#
        );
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
    if words.starts_with(&["chat", "+messages-list-direct"])
        && root.join("direct-transport-offline").exists()
    {
        println!(r#"{{"success":false,"code":"request_failed"}}"#);
        process::exit(1);
    }
    if words.starts_with(&["chat", "message", "search-advanced"])
        && argument("--sender-ids") == Some("delayed-index-peer")
    {
        if let (Some(start), Some(end)) = (argument("--start"), argument("--end")) {
            if handle_delayed_index_search(&root, start, end) {
                return;
            }
        }
    }
    if argument("--conversation-ids") == Some("group-catch-up") {
        if let Some(old_start) = fs::read_to_string(root.join("group-catch-up-start"))
            .ok()
            .filter(|start| argument("--start") == Some(start.as_str()))
        {
            fs::write(root.join("group-catch-up-requested"), &old_start)
                .expect("record attempted stale group query");
            // Simulate an upstream request that outlives the host collection deadline.
            thread::park_timeout(Duration::from_secs(20));
        } else {
            println!(
                "{}",
                fs::read_to_string(root.join("group-catch-up-message.json"))
                    .expect("group catch-up response")
            );
            return;
        }
    }
    let file = match words.as_slice() {
        ["chat", "message", "search-advanced", ..] | ["chat", "message", "list-mentions", ..] => {
            Some("messages.json")
        }
        ["chat", "+messages-list-direct", ..] => Some("native.json"),
        _ => None,
    };
    if let Some(file) =
        file.filter(|_| fs::read_to_string(root.join("active")).unwrap_or_default() == "enabled")
    {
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
