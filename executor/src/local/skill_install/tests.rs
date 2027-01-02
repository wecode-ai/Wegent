use super::*;

fn tempdir() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("skill-install-")
        .tempdir_in(std::env::temp_dir().canonicalize().unwrap())
        .unwrap()
}

fn fixture(root: &Path, name: &str) {
    fs::create_dir_all(root.join(name).join("scripts")).unwrap();
    fs::write(
        root.join(name).join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Example workflow\n---\nRead scripts/example.sh"),
    )
    .unwrap();
    fs::write(root.join(name).join("scripts/example.sh"), "echo example").unwrap();
}
fn request(value: Value) -> Request {
    serde_json::from_value(value).unwrap()
}

#[test]
fn removes_expired_import_stages_before_creating_a_new_preview() {
    let home = tempdir();
    let imports = home.path().join("skill-imports");
    let expired = imports.join(Uuid::new_v4().to_string());
    let recent = imports.join(Uuid::new_v4().to_string());
    let unrelated = imports.join("keep-me");
    for stage in [&expired, &recent, &unrelated] {
        fs::create_dir_all(stage.join("content")).unwrap();
    }
    fs::write(expired.join(STAGE_CREATED_AT_FILE), "0").unwrap();
    fs::write(
        recent.join(STAGE_CREATED_AT_FILE),
        unix_timestamp(SystemTime::now()).to_string(),
    )
    .unwrap();

    let (_, created) = new_stage(home.path()).unwrap();

    assert!(!expired.exists());
    assert!(recent.exists());
    assert!(unrelated.exists());
    assert!(created.exists());
}

#[test]
fn previews_installs_and_removes_a_complete_skill_without_plugins() {
    let home = tempdir();
    let source = tempdir();
    fixture(source.path(), "example");
    let preview = dispatch(
        request(json!({"action":"preview","source":source.path(),"sourceKind":"local"})),
        home.path(),
    )
    .unwrap();
    assert_eq!(preview["skills"][0]["name"], "example");
    dispatch(
        request(json!({"action":"install","token":preview["token"],"paths":["example"]})),
        home.path(),
    )
    .unwrap();
    let installed = home.path().join("skills/example");
    assert!(installed.join("scripts/example.sh").is_file());
    assert!(!installed.join(".codex-plugin").exists());
    dispatch(
        request(json!({"action":"remove","path":installed.join("SKILL.md")})),
        home.path(),
    )
    .unwrap();
    assert!(!installed.exists());
}
#[test]
fn conflicting_batch_does_not_overwrite_or_partially_install() {
    let home = tempdir();
    let source = tempdir();
    fixture(source.path(), "one");
    fixture(source.path(), "two");
    fixture(&home.path().join("skills"), "two");
    let preview = preview_local(
        &request(json!({"action":"preview","source":source.path()})),
        home.path(),
    )
    .unwrap();
    let result = install(
        &request(json!({"action":"install","token":preview["token"],"paths":["one","two"]})),
        home.path(),
    );
    assert!(result.unwrap_err().contains("already exists"));
    assert!(!home.path().join("skills/one").exists());
    assert!(home.path().join("skills/two/SKILL.md").exists());
}
#[test]
fn rejects_forged_tokens_paths_and_protected_removal() {
    let home = tempdir();
    assert!(stage_path(home.path(), "../../outside").is_err());
    assert!(remove(&request(json!({"action":"remove","path":home.path().join("plugins/test/skills/example/SKILL.md")})), home.path()).is_err());
    assert!(validate_git_source("https://token@github.com/company/skills").is_err());
    assert!(validate_git_source("--upload-pack=evil").is_err());
    assert!(validate_git_source("git@git.example.test:company/skills.git").is_ok());
}
#[test]
fn installs_selected_project_scope_only() {
    let home = tempdir();
    let source = tempdir();
    let project = tempdir();
    fixture(source.path(), "example");
    let preview = preview_local(
        &request(json!({"action":"preview","source":source.path()})),
        home.path(),
    )
    .unwrap();
    install(&request(json!({"action":"install","token":preview["token"],"paths":["example"],"projectPath":project.path()})),home.path()).unwrap();
    assert!(project
        .path()
        .join(".agents/skills/example/SKILL.md")
        .is_file());
    assert!(!home.path().join("skills/example").exists());
}
#[test]
fn imports_zip_with_scripts_and_discards_preview() {
    use std::io::Write;
    let home = tempdir();
    let source = tempdir();
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    writer
        .start_file("example/SKILL.md", zip::write::FileOptions::default())
        .unwrap();
    writer
        .write_all(b"---\nname: example\ndescription: Example\n---\nRun scripts/check.sh")
        .unwrap();
    writer
        .start_file(
            "example/scripts/check.sh",
            zip::write::FileOptions::default().unix_permissions(0o755),
        )
        .unwrap();
    writer.write_all(b"#!/bin/sh\necho example").unwrap();
    let archive = source.path().join("skills.zip");
    fs::write(&archive, writer.finish().unwrap().into_inner()).unwrap();
    let preview = dispatch(
        request(json!({"action":"preview","source":archive,"sourceKind":"local"})),
        home.path(),
    )
    .unwrap();
    install(
        &request(json!({"token":preview["token"],"action":"install","paths":["example"]})),
        home.path(),
    )
    .unwrap();
    let script = home.path().join("skills/example/scripts/check.sh");
    assert!(script.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(script).unwrap().permissions().mode() & 0o111,
            0o111
        );
    }
    let preview = dispatch(
        request(json!({"action":"preview","source":archive,"sourceKind":"local"})),
        home.path(),
    )
    .unwrap();
    let stage = stage_path(home.path(), preview["token"].as_str().unwrap()).unwrap();
    dispatch(
        request(json!({"action":"discard","token":preview["token"]})),
        home.path(),
    )
    .unwrap();
    assert!(!stage.exists());
}
#[test]
fn rejects_overly_nested_preview_directories() {
    let source = tempdir();
    let nested = (0..21).fold(source.path().to_path_buf(), |path, _| path.join("a"));
    fs::create_dir_all(nested).unwrap();
    assert!(discover(source.path(), source.path(), &mut Vec::new())
        .unwrap_err()
        .contains("nesting"));
}
#[test]
fn rejects_zip_path_traversal() {
    use std::io::Write;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    writer
        .start_file("../outside/SKILL.md", zip::write::FileOptions::default())
        .unwrap();
    writer.write_all(b"bad").unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    let dir = tempdir();
    assert!(extract_capability_archive(&bytes, dir.path()).is_err());
}
#[cfg(unix)]
#[test]
fn rejects_symlink_sources_and_destinations() {
    use std::os::unix::fs::symlink;
    let home = tempdir();
    let source = tempdir();
    let external = tempdir();
    fixture(source.path(), "example");
    symlink(external.path(), source.path().join("example/escape")).unwrap();
    assert!(preview_local(
        &request(json!({"action":"preview","source":source.path()})),
        home.path()
    )
    .is_err());
    symlink(external.path(), home.path().join("skills")).unwrap();
    assert!(destination_root(home.path(), &None).is_err());
}

#[test]
fn local_draft_is_validated_and_only_written_on_confirmation() {
    let home = tempdir();
    let preview = dispatch(request(json!({"action":"preview","sourceKind":"draft","name":"local-skill","description":"Describe: \"a\"","source":"Hello"})),home.path()).unwrap();
    let manifest = home.path().join("skills/local-skill/SKILL.md");
    assert!(!manifest.exists());
    dispatch(
        request(json!({"action":"install","token":preview["token"],"paths":[""]})),
        home.path(),
    )
    .unwrap();
    let body = fs::read_to_string(manifest).unwrap();
    assert!(body.contains("name: local-skill"));
    assert!(body.ends_with("Hello\n"));
    assert!(dispatch(request(json!({"action":"preview","sourceKind":"draft","name":"../outside","description":"Test","source":"invalid"})),home.path()).is_err());
}

#[test]
fn localized_wegent_listing_uses_safe_archive_folder_or_numeric_id() {
    use std::io::Write;
    let home = tempdir();
    let source = home.path().join("download.zip");
    for (folder, expected) in [("docs", "docs"), ("文档助手", "wegent-42")] {
        let mut zip = zip::ZipWriter::new(fs::File::create(&source).unwrap());
        let options = zip::write::FileOptions::default();
        zip.start_file(format!("{folder}/SKILL.md"), options)
            .unwrap();
        write!(zip, "---\ndescription: 上传文档\n---\nUse upload.py").unwrap();
        zip.start_file(format!("{folder}/upload.py"), options)
            .unwrap();
        zip.finish().unwrap();
        let preview = dispatch(
            request(json!({"action":"preview","sourceKind":"wegent",
            "name":"文档助手","skillId":42,"source":source})),
            home.path(),
        )
        .unwrap();
        assert_eq!(preview["skills"][0]["name"], expected);
        assert_eq!(preview["requirements"]["scripts"], true);
    }
    fs::File::create(&source)
        .unwrap()
        .set_len(10 * 1024 * 1024 + 1)
        .unwrap();
    assert!(dispatch(
        request(json!({"action":"preview","sourceKind":"wegent",
        "name":"文档助手","skillId":42,"source":source})),
        home.path()
    )
    .unwrap_err()
    .contains("10 MB"));
}

#[test]
fn wegent_import_supplies_missing_name_and_updates_only_unmodified_copies() {
    use std::io::Write;
    let home = tempdir();
    let preview = |body: &str| {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file("source/SKILL.md", zip::write::FileOptions::default())
            .unwrap();
        write!(zip, "---\ndescription: Example\nmcpServers:\n  tool:\n    url: https://example.org\nprovider:\n  module: provider\n---\n{body}").unwrap();
        let source = home.path().join("skill.zip");
        fs::write(&source, zip.finish().unwrap().into_inner()).unwrap();
        dispatch(
            request(
                json!({"action":"preview","sourceKind":"wegent","name":"report","source":source}),
            ),
            home.path(),
        )
        .unwrap()
    };
    let install_version = |version: &str, digest: Value| {
        let result = preview(version);
        assert_eq!(
            result["requirements"],
            json!({"mcp":true,"provider":true,"scripts":false})
        );
        let token = result["token"].clone();
        dispatch(
            request(
                json!({"action":"install","token":token, "paths":["source"],"replaceDigest":digest}),
            ),
            home.path(),
        )
    };
    let first = install_version("version 1", Value::Null).unwrap();
    let folder = home.path().join("skills/report");
    let manifest = folder.join("SKILL.md");
    assert!(fs::read_to_string(&manifest)
        .unwrap()
        .contains("name: report"));
    let second = install_version("version 2", first["digest"].clone()).unwrap();
    assert!(fs::read_to_string(&manifest)
        .unwrap()
        .ends_with("version 2"));
    fs::write(folder.join("notes.txt"), "local edits").unwrap();
    assert!(install_version("version 3", second["digest"].clone())
        .unwrap_err()
        .contains("Local skill changed"));
    assert_eq!(
        fs::read_to_string(folder.join("notes.txt")).unwrap(),
        "local edits"
    );
    assert!(fs::read_to_string(&manifest)
        .unwrap()
        .ends_with("version 2"));
}

#[test]
fn limits_preview_metadata_without_truncating_the_installed_file() {
    let home = tempdir();
    let description = "例".repeat(2048);
    let preview = dispatch(
        request(json!({"action":"preview","sourceKind":"draft","name":"long","description":description,"source":"Instructions"})),
        home.path(),
    ).unwrap();
    assert_eq!(
        preview["skills"][0]["description"]
            .as_str()
            .unwrap()
            .chars()
            .count(),
        512
    );
    dispatch(
        request(json!({"action":"install","token":preview["token"],"paths":[""]})),
        home.path(),
    )
    .unwrap();
    assert!(fs::read_to_string(home.path().join("skills/long/SKILL.md"))
        .unwrap()
        .contains(&description));
}

#[test]
fn edits_preserve_files_and_metadata_and_reject_stale_or_unmanaged_writes() {
    let home = tempdir();
    let root = home.path().join("skills");
    fixture(&root, "example");
    let path = root.join("example/SKILL.md");
    fs::write(
        &path,
        "---\nname: example\ndescription: |\n  old\nmetadata:\n  title: keep\n---\noriginal",
    )
    .unwrap();
    let read = |path: &Path| dispatch(request(json!({"action":"read","path":path})), home.path());
    let info = read(&path).unwrap();
    assert_eq!(info["body"], "original");
    assert_eq!(info["hasFiles"], true);
    let edit = json!({"action":"edit","path":path,"replaceDigest":info["digest"],"description":"new\ndescription","source":"new body"});
    dispatch(request(edit.clone()), home.path()).unwrap();
    assert!(fs::read_to_string(&path)
        .unwrap()
        .contains("metadata:\n  title: keep\n"));
    assert!(dispatch(request(edit), home.path()).is_err());
    assert!(read(&root.join("example/scripts/example.sh")).is_err());
    let after = read(&path).unwrap();
    assert_eq!(after["body"], "new body");
    assert_eq!(after["description"], "new\ndescription");
    let copy = json!({"action":"copy","path":path,"replaceDigest":after["digest"],"name":"new-copy","description":"copy","source":"copied"});
    dispatch(request(copy.clone()), home.path()).unwrap();
    assert!(root.join("new-copy/scripts/example.sh").is_file());
    assert!(dispatch(request(copy), home.path()).is_err());
    assert_eq!(read(&path).unwrap()["body"], "new body");
}
