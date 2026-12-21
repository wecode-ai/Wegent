// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Metadata-only Git review and literal, workspace-relative file patches.
use super::*;
use std::io::Read;

pub(crate) fn supports(key: &str) -> bool {
    matches!(
        key,
        "git_branch_diff" | "git_diff_unstaged" | "git_diff_staged" | "git_diff_last_commit"
    )
}

pub(crate) async fn read(key: &str, path: &str, args: &[String]) -> CommandResult {
    let started = Instant::now();
    match time::timeout(
        GIT_CALL_TIMEOUT,
        read_inner(key, Path::new(path), args, started + GIT_CALL_TIMEOUT),
    )
    .await
    {
        Ok(Ok(stdout)) => CommandResult::ok(stdout),
        Ok(Err(message)) => CommandResult::error(message, started.elapsed().as_secs_f64(), false),
        Err(_) => CommandResult::error(
            "Git review timed out".into(),
            started.elapsed().as_secs_f64(),
            true,
        ),
    }
}

fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\0')
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && Path::new(path)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
}

async fn read_inner(
    key: &str,
    cwd: &Path,
    args: &[String],
    deadline: Instant,
) -> Result<Value, String> {
    let env = build_env(&HashMap::new());
    let run = |argv: Vec<String>| {
        let env = &env;
        async move {
            let result = run_git_capture(
                &argv,
                Some(cwd),
                env,
                GIT_CALL_TIMEOUT,
                MAX_DIFF_OUTPUT_BYTES,
            )
            .await
            .map_err(|e| e.message)?;
            if result.truncated {
                return Err("Git output exceeded the preview size limit".to_owned());
            }
            if !result.success
                && !(argv.iter().any(|arg| arg == "--no-index")
                    && result.stdout.starts_with(b"diff --git "))
            {
                return Err(result.stderr);
            }
            Ok(stdout_text(&result.stdout))
        }
    };
    let paths = match args {
        [op] if op == "summary" => &args[1..],
        [op, rest @ ..]
            if op == "file"
                && (1..=2).contains(&rest.len())
                && rest.iter().all(|p| valid_path(p)) =>
        {
            rest
        }
        _ => return Err("Invalid Git review request".into()),
    };
    let paths = if paths.len() == 2 && paths[0] == paths[1] {
        &paths[..1]
    } else {
        paths
    };
    let mut argv = owned_args(&[
        "--literal-pathspecs",
        "diff",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
    ]);
    if paths.is_empty() {
        argv.extend(owned_args(&["--raw", "--numstat", "-z"]));
    }
    match key {
        "git_branch_diff" => {
            let base = resolve_diff_base(Some(cwd), &env, GIT_CALL_TIMEOUT).await;
            let merge = match base {
                Some(base) => merge_base_of(&base, Some(cwd), &env, GIT_CALL_TIMEOUT).await,
                None => None,
            };
            if let Some(rev) = merge {
                argv.push(rev)
            } else if head_commit_exists(Some(cwd), &env, GIT_CALL_TIMEOUT).await {
                argv.push("HEAD".into())
            }
        }
        "git_diff_staged" => argv.push("--cached".into()),
        "git_diff_last_commit" => argv.push("HEAD~1..HEAD".into()),
        "git_diff_unstaged" => (),
        _ => return Err("Invalid Git review mode".into()),
    }
    argv.push("--".into());
    argv.extend_from_slice(paths);
    let output = run(argv).await?;
    let branch = key == "git_branch_diff";
    if !paths.is_empty() && (!branch || !output.is_empty()) {
        return Ok(Value::String(output));
    }
    let mut files = parse_summary(&output).ok_or("Invalid Git statistics")?;
    if branch {
        let mut others = owned_args(&[
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
        ]);
        others.extend_from_slice(paths);
        let names = run(others).await?;
        if let Some(file) = paths.first() {
            if !names.split_terminator('\0').any(|name| name == file) {
                return Ok(Value::String(String::new()));
            }
            return run(owned_args(&[
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                "/dev/null",
                file,
            ]))
            .await
            .map(Value::String);
        }
        if names.is_empty() {
            return Ok(Value::Array(files));
        }
        let root = cwd.to_owned();
        files = tokio::task::spawn_blocking(move || add_untracked(&root, &names, files, deadline))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    }
    Ok(Value::Array(files))
}

// --raw records precede --numstat records in the same order. With -z, a
// rename has two separate names in both sections, including tabs/newlines.
fn parse_summary(output: &str) -> Option<Vec<Value>> {
    let mut fields = output.split_terminator('\0').peekable();
    let mut files = Vec::new();
    while fields.peek().is_some_and(|s| s.starts_with(':')) {
        let kind = fields.next()?.split_whitespace().last()?.chars().next()?;
        let first = fields.next()?;
        let path = if kind == 'R' { fields.next()? } else { first };
        let status = match kind {
            'R' => "renamed",
            'A' => "added",
            'D' => "deleted",
            _ => "modified",
        };
        let mut row = json!({"path":path,"status":status});
        if kind != 'A' {
            row["oldPath"] = json!(first);
        }
        files.push(row);
    }
    for row in &mut files {
        let mut stat = fields.next()?.splitn(3, '\t');
        for key in ["additions", "deletions"] {
            row[key] = json!(match stat.next()? {
                "-" => 0,
                n => n.parse::<usize>().ok()?,
            });
        }
        let mut name = stat.next()?;
        if name.is_empty() {
            fields.next()?;
            name = fields.next()?;
        }
        if row["path"] != name {
            return None;
        }
    }
    fields.next().is_none().then_some(files)
}

fn add_untracked(
    root: &Path,
    names: &str,
    mut files: Vec<Value>,
    deadline: Instant,
) -> std::io::Result<Vec<Value>> {
    let check_deadline = || {
        if Instant::now() >= deadline {
            Err(std::io::Error::from(std::io::ErrorKind::TimedOut))
        } else {
            Ok(())
        }
    };
    let mut buffer = [0u8; 65536];
    let canonical_root = root.canonicalize()?;
    for name in names.split_terminator('\0') {
        check_deadline()?;
        let path = root.join(name);
        let meta = path.symlink_metadata()?;
        let additions = if meta.is_symlink() {
            1
        } else if meta.is_file() {
            if !path.canonicalize()?.starts_with(&canonical_root) {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            let mut file = std::fs::File::open(path)?;
            let mut lines = 0;
            let mut partial = false;
            let mut offset = 0usize;
            loop {
                check_deadline()?;
                let n = file.read(&mut buffer)?;
                if n == 0 {
                    break lines + usize::from(partial);
                }
                if buffer[..n.min(8000usize.saturating_sub(offset))].contains(&0) {
                    break 0;
                }
                lines += buffer[..n].iter().filter(|&&b| b == b'\n').count();
                partial = buffer[n - 1] != b'\n';
                offset += n;
            }
        } else {
            continue;
        };
        files.push(json!({"path":name,"status":"added","additions":additions,"deletions":0}));
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn review_limits_content_to_the_selected_literal_path() {
        let repo = tempfile::tempdir().unwrap();
        let path = repo.path().to_str().unwrap();
        let git = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .current_dir(path)
                .args(args)
                .status()
                .unwrap()
                .success());
        };
        git(&["init", "-q", "-b", "main"]);
        let write = |name: &str, text: &str| std::fs::write(repo.path().join(name), text).unwrap();
        write("a[1]", "before\n");
        write("a1", "before\n");
        git(&["add", "."]);
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=t@example.org",
            "commit",
            "-qm",
            "seed",
        ]);
        write("a[1]", "selected\n");
        write("a1", "unrelated\n");
        write("new 中文", "one\ntwo");
        let key = "git_branch_diff";
        let list = read(key, path, &owned_args(&["summary"])).await;
        assert!(list.success, "{}", list.stderr);
        let rows = list.stdout.as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2]["additions"], 2);
        assert!(!list.stdout.to_string().contains("unrelated"));
        for (name, expected) in [("a[1]", "+selected"), ("new 中文", "+two")] {
            let patch = read(key, path, &owned_args(&["file", name, name])).await;
            assert!(patch.success, "{:?}", patch.error);
            let text = patch.stdout.as_str().unwrap();
            assert!(text.contains(expected), "{text}");
            assert!(!text.contains("unrelated"));
        }
        assert!(
            !read(key, path, &owned_args(&["file", "../outside"]))
                .await
                .success
        );
        let pages = super::super::file_pages::FilePages::default();
        let contents = "x".repeat(550_000);
        write("large", &contents);
        let mut args = owned_args(&["file", "large", "large"]);
        let first = pages.read(repo.path().into(), path, None, key, &args).await;
        args.push(first["diffCursor"].as_str().unwrap().into());
        write("large", "edited");
        let last = pages.read(repo.path().into(), path, None, key, &args).await;
        let patch = first["stdout"].as_str().unwrap().to_owned() + last["stdout"].as_str().unwrap();
        assert!(patch.contains(&contents));
        assert!(last.get("diffCursor").is_none());
        git(&["mv", "a1", "renamed"]);
        let staged = read("git_diff_staged", path, &owned_args(&["summary"])).await;
        assert_eq!(staged.stdout[0]["oldPath"], "a1");
        assert_eq!(staged.stdout[0]["status"], "renamed");
    }
}
