use super::*;
use flate2::read::GzDecoder;

fn restore(mut packet: Value, directory: &Path) -> Value {
    let mut bytes = Vec::new();
    loop {
        assert!(serde_json::to_vec(&packet).unwrap().len() < 512 * 1024);
        let transfer = &packet["transfer"];
        assert_eq!(transfer["offset"], bytes.len());
        bytes.extend(
            STANDARD
                .decode(transfer["payload"].as_str().unwrap())
                .unwrap(),
        );
        let Some(offset) = transfer["nextOffset"].as_u64() else {
            break;
        };
        packet = read_chunk(
            directory,
            &json!({"snapshotId": transfer["snapshotId"], "offset": offset}),
        )
        .unwrap();
    }
    let mut packed: Value = serde_json::from_reader(GzDecoder::new(bytes.as_slice())).unwrap();
    let references = packed["references"].as_array().unwrap().clone();
    let strings = packed["strings"].as_array().unwrap().clone();
    for reference in references {
        let mut current = &mut packed["transcript"];
        for key in reference["path"].as_array().unwrap() {
            current = match key {
                Value::String(key) => &mut current[key],
                _ => &mut current[key.as_u64().unwrap() as usize],
            };
        }
        assert!(current.is_null());
        *current = strings[reference["index"].as_u64().unwrap() as usize].clone();
    }
    packed["transcript"].take()
}

fn large_transcript() -> Value {
    // Deterministic high-entropy text does not disappear under gzip, unlike a
    // repeated-character fixture. Include multibyte text across chunk boundaries.
    let text: String = (0..28_000)
        .map(|i| format!("{:x}中文🙂\n", Sha256::digest(i.to_string().as_bytes())))
        .collect();
    json!({
        "success": true, "messages": [{"content": text, "blocks": [{"tool_output": {"content": text}}]}],
        "turns": [{"id": "turn-1", "items": [{"type": "assistant_text", "content": text}]}],
        "beforeCursor": "opaque-provider-cursor", "hasMoreBefore": true,
        "fullContent": false, "running": true,
    })
}

#[test]
fn escaped_history_batches_compressor_writes_without_changing_json() {
    #[derive(Default)]
    struct CountingWriter {
        bytes: Vec<u8>,
        writes: usize,
    }
    impl Write for CountingWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.writes += 1;
            self.bytes.extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let packed = pack(large_transcript());
    let mut unbuffered = CountingWriter::default();
    serde_json::to_writer(&mut unbuffered, &packed).unwrap();

    let buffered = write_packed_json(CountingWriter::default(), &packed).unwrap();

    assert_eq!(buffered.bytes, unbuffered.bytes);
    assert!(
        buffered.writes * 100 < unbuffered.writes,
        "small compressor writes were not batched: {} versus {}",
        buffered.writes,
        unbuffered.writes
    );
}

#[test]
fn buffered_serialization_reports_final_write_failure() {
    #[derive(Debug)]
    struct FailedWriter;
    impl Write for FailedWriter {
        fn write(&mut self, _bytes: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::other("snapshot sink unavailable"))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let error = write_packed_json(FailedWriter, &json!({"small": "buffered until completion"}))
        .unwrap_err();

    assert_eq!(error.code, "transcript_transport_failed");
    assert!(error.message.contains("snapshot sink unavailable"));
}

#[test]
fn old_requests_keep_the_old_contract_and_unknown_versions_fail() {
    assert!(!requested(&json!({})).unwrap());
    assert!(!requested(&json!({"transcriptProtocolVersion":1})).unwrap());
    assert!(requested(&json!({"transcriptProtocolVersion":2})).unwrap());
    assert!(requested(&json!({"transcriptProtocolVersion":3})).is_err());
    assert!(requested(&json!({"transcriptProtocolVersion":"2"})).is_err());
}

#[test]
fn large_transcripts_publish_and_restore_beyond_windows_max_path() {
    let root = tempfile::tempdir().unwrap();
    let mut directory = root.path().to_path_buf();
    while directory.to_string_lossy().len() <= 260 {
        directory.push("long-transcript-directory");
    }
    let source = large_transcript();
    let packet = encode(&directory, source.clone()).unwrap();
    assert!(packet["transfer"]["nextOffset"].is_number());
    assert_eq!(restore(packet, &directory), source);
}

#[test]
fn large_utf8_and_structured_outputs_round_trip_in_bounded_chunks() {
    let root = tempfile::tempdir().unwrap();
    let source = large_transcript();
    let first = encode(root.path(), source.clone()).unwrap();
    assert!(first["transfer"]["nextOffset"].is_number());
    // The reader has no in-memory state: a fresh process can finish this snapshot.
    assert_eq!(restore(first, root.path()), source);
}

#[test]
fn publishing_an_existing_snapshot_preserves_the_file_and_active_readers() {
    let root = tempfile::tempdir().unwrap();
    let source = large_transcript();
    let first = encode(root.path(), source.clone()).unwrap();
    let id = first["transfer"]["snapshotId"].as_str().unwrap();
    let path = root.path().join(format!("{id}.gz"));
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // A live reader may deny replacement while allowing other readers.
        options.share_mode(1);
    }
    let _reader = options.open(&path).unwrap();

    let repeated = encode(root.path(), source.clone()).unwrap();

    assert_eq!(repeated, first);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
    assert_eq!(restore(repeated, root.path()), source);
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
}

#[test]
fn concurrent_identical_snapshots_publish_once_and_restore_completely() {
    let root = tempfile::tempdir().unwrap();
    let source = large_transcript();
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        let handles = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    let packet = encode(root.path(), source.clone()).unwrap();
                    assert_eq!(restore(packet.clone(), root.path()), source);
                    packet
                })
            })
            .collect::<Vec<_>>();
        let packets = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect::<Vec<_>>();
        assert!(packets.iter().all(|packet| packet == &packets[0]));
    });
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
}

#[test]
fn interning_preserves_duplicate_bodies_and_user_controlled_keys() {
    let text = "abc🙂".repeat(1024);
    let original =
        json!({"messages":[{"content":text}], "turns":[{"content":text}], "__proto__":text});
    let packed = pack(original.clone());
    assert_eq!(packed["strings"].as_array().unwrap().len(), 1);
    let root = tempfile::tempdir().unwrap();
    assert_eq!(
        restore(encode(root.path(), original.clone()).unwrap(), root.path()),
        original
    );
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}

#[test]
fn task_and_session_scope_reject_cross_conversation_continuations() {
    let root = tempfile::tempdir().unwrap();
    let owner = snapshot_directory(root.path(), &json!({"taskId":"a", "threadId":"s1"}));
    let packet = encode(&owner, large_transcript()).unwrap();
    let request = json!({"snapshotId":packet["transfer"]["snapshotId"], "offset":CHUNK_BYTES});
    for address in [
        json!({"taskId":"b","threadId":"s1"}),
        json!({"taskId":"a","threadId":"s2"}),
    ] {
        assert!(read_chunk(&snapshot_directory(root.path(), &address), &request).is_err());
    }
    for id in ["../../private", "", "g".repeat(64).as_str()] {
        assert!(read_chunk(&owner, &json!({"snapshotId":id,"offset":CHUNK_BYTES})).is_err());
    }
    assert!(read_chunk(
        &owner,
        &json!({"snapshotId":request["snapshotId"],"offset":1})
    )
    .is_err());
}

#[test]
fn expired_snapshots_fail_explicitly_and_can_be_republished() {
    let root = tempfile::tempdir().unwrap();
    let scope = snapshot_directory(root.path(), &json!({"taskId":"repeat", "threadId":"s"}));
    let packet = encode(&scope, large_transcript()).unwrap();
    let id = packet["transfer"]["snapshotId"].as_str().unwrap();
    let path = scope.join(format!("{id}.gz"));
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - SNAPSHOT_LIFETIME - Duration::from_secs(1))
        .unwrap();
    assert_eq!(snapshot_expired(&path).unwrap(), Some(true));
    assert!(read_chunk(&scope, &json!({"snapshotId":id,"offset":CHUNK_BYTES})).is_err());
    let gate = snapshot_expiration_gate(&path).unwrap();
    fs2::FileExt::lock_exclusive(&gate).unwrap();
    assert_eq!(retire_expired_snapshot(&path).unwrap(), None);
    let other_bucket = if scope
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("00")
    {
        "11"
    } else {
        "00"
    };
    let other_scope = scope.with_file_name(other_bucket.repeat(32));
    fs::create_dir(&other_scope).unwrap();
    let other_path = other_scope.join(format!("{id}.gz"));
    let other_file = File::create(&other_path).unwrap();
    other_file
        .set_modified(SystemTime::now() - SNAPSHOT_LIFETIME - Duration::from_secs(1))
        .unwrap();
    drop(other_file);
    assert_eq!(retire_expired_snapshot(&other_path).unwrap(), Some(false));
    assert!(!other_path.exists());
    assert_eq!(
        retain_unexpired_snapshot(&path, &|| Ok(()))
            .unwrap_err()
            .code,
        "runtime_read_busy"
    );
    assert!(path.exists());
    drop(gate);
    let source = large_transcript();
    let repeated = encode(&scope, source.clone()).unwrap();
    assert_eq!(repeated, packet);
    assert_eq!(retire_expired_snapshot(&path).unwrap(), Some(true));
    assert_eq!(restore(repeated, &scope), source);
}

#[test]
fn cleanup_only_sweeps_expired_transfer_snapshots() {
    let root = tempfile::tempdir().unwrap();
    let directory = snapshot_directory(root.path(), &json!({"taskId":"old", "threadId":"s"}));
    fs::create_dir_all(&directory).unwrap();
    let expired_path = directory.join(format!("{}.gz", "a".repeat(64)));
    let expired_native = directory.join(format!("{}.native.gz", "b".repeat(64)));
    let active_path = directory.join(format!("{}.gz", "c".repeat(64)));
    let unowned_gzip = directory.join("other.gz");
    let unknown_scope = directory.with_file_name("unknown");
    fs::create_dir_all(&unknown_scope).unwrap();
    let unowned_scope_snapshot = unknown_scope.join(format!("{}.gz", "d".repeat(64)));
    let unrelated_path = root.path().join("unrelated.gz");
    for path in [
        &expired_path,
        &expired_native,
        &active_path,
        &unowned_gzip,
        &unowned_scope_snapshot,
        &unrelated_path,
    ] {
        fs::write(path, "test snapshot").unwrap();
    }
    let expire = |path: &Path| {
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(SystemTime::now() - SNAPSHOT_LIFETIME - Duration::from_secs(1))
            .unwrap();
    };
    expire(&expired_path);
    expire(&expired_native);
    expire(&unowned_gzip);
    expire(&unowned_scope_snapshot);
    expire(&unrelated_path);
    remove_expired_transfers(root.path()).unwrap();
    assert!(!expired_path.exists());
    assert!(!expired_native.exists());
    assert!(active_path.exists());
    assert!(unowned_gzip.exists());
    assert!(unowned_scope_snapshot.exists());
    assert!(unrelated_path.exists());
}
