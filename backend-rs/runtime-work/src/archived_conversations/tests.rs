// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

const DEVICE: Device<'static> = Device {
    id: "desk",
    name: "",
    address: "host",
    source: "local",
};

#[test]
fn registers_archive_post_once() {
    assert_eq!(
        crate::registered_routes()
            .into_iter()
            .filter(
                |(path, methods)| *path == "/api/runtime-work/archived-conversations/list"
                    && methods & (1 << 5) != 0
            )
            .count(),
        1
    );
}

#[test]
fn cloud_filter_excludes_app() {
    let filter = Filter::parse(Some(json!({"source":"cloud"}))).unwrap();
    assert_ne!(filter.source, source(DeviceType::App));
    assert_eq!(filter.source, source(DeviceType::Remote));
    assert_eq!(
        response(vec![], &filter.sort),
        json!({"items":[],"projectGroups":[],"total":0})
    );
}

#[test]
fn validates_input_and_projects_only_device_filters() {
    let default = Filter::parse(None).unwrap();
    assert_eq!(default.source, "all");
    assert_eq!(default.sort, "updated");
    assert_eq!(default.payload().unwrap(), json!({}));
    for body in [
        json!({"projectId":0}),
        json!({"sort":"asc"}),
        json!({"source":"app"}),
        json!({"deviceId":1}),
    ] {
        assert!(Filter::parse(Some(body)).is_err());
    }
    let filter=Filter::parse(Some(json!({"workspace_path":" /work/ ","project_id":"4","search":" Demo ","runtimeProjectKey":"project:4"}))).unwrap();
    assert_eq!(
        filter.payload().unwrap(),
        json!({"workspacePath":"/work","search":"Demo"})
    );
    let project = Project {
        id: 4,
        device: "desk".into(),
        path: "/work".into(),
        name: Some("demo".into()),
    };
    let raw = json!({"local_task_id":" a ","workspacePath":"/work/","runtime":"unknown"});
    let projects = [project];
    let item = normalize_item(&raw, &DEVICE, &ProjectIndex::new(&projects))
        .unwrap()
        .unwrap();
    assert_eq!(item.id, "desk:a");
    assert!(item.runtime.is_none());
    assert!(filter.includes(&item));
    let fallback = normalize_item(&raw, &DEVICE, &ProjectIndex::new(&[]))
        .unwrap()
        .unwrap();
    assert!(!filter.includes(&fallback));
    assert_eq!(fallback.project_key, "desk:/work");
    assert_eq!(fallback.project_name, "work");
}

#[test]
fn sort_and_group_devices() {
    let empty = ProjectIndex::new(&[]);
    let items = || {
        [("z",5,1),("b",2,8),("A",1,3)].into_iter().map(|(id,created,updated)|normalize_item(&json!({"id":id,"workspacePath":"/demo","createdAt":created,"updatedAt":updated}),&DEVICE,&empty).unwrap().unwrap()).collect()
    };
    for (sort, first) in [("created", "z"), ("updated", "b"), ("alphabetical", "A")] {
        let body = response(items(), sort);
        assert_eq!(body["items"][0]["title"], first);
        assert_eq!(body["projectGroups"][0]["count"], 3);
        assert_eq!(body["total"], 3);
    }
}

#[test]
fn skips_missing_fields_and_resolves_addresses() {
    let empty = ProjectIndex::new(&[]);
    for raw in [
        Value::Null,
        json!({"taskId":" "}),
        json!({"taskId":"x","workspacePath":""}),
    ] {
        assert!(normalize_item(&raw, &DEVICE, &empty).unwrap().is_none());
    }
    assert_eq!(
        address(&json!({"remoteConfig":{"host":" host "}}), "dev"),
        "host"
    );
    assert_eq!(address(&json!({}), "dev"), "dev");
    assert_eq!(
        timestamp(&json!(1700000000000i64)),
        timestamp(&json!(1700000000))
    );
}

#[test]
fn duplicate_project_mappings_use_python_precedence() {
    let projects = [
        Project {
            id: 8,
            device: "desk".into(),
            path: "/work".into(),
            name: Some("newest".into()),
        },
        Project {
            id: 7,
            device: "desk".into(),
            path: "/work".into(),
            name: Some("middle".into()),
        },
        Project {
            id: 6,
            device: "desk".into(),
            path: "/work".into(),
            name: Some("oldest".into()),
        },
        Project {
            id: 5,
            device: "other".into(),
            path: "/work".into(),
            name: Some("other-device".into()),
        },
    ];
    let item = normalize_item(
        &json!({"id":"task","workspacePath":" /work/ "}),
        &DEVICE,
        &ProjectIndex::new(&projects),
    )
    .unwrap()
    .unwrap();

    assert_eq!(item.project_id, Some(6));
    assert_eq!(item.project_key, "project:6");
    assert_eq!(item.project_name, "oldest");
}

#[test]
fn project_groups_count_by_project_identity_and_preserve_order() {
    let projects = [
        Project {
            id: 2,
            device: "desk".into(),
            path: "/alpha".into(),
            name: Some("Same".into()),
        },
        Project {
            id: 1,
            device: "desk".into(),
            path: "/beta".into(),
            name: Some("same".into()),
        },
    ];
    let index = ProjectIndex::new(&projects);
    let items = ["alpha", "alpha", "beta", "loose"]
        .into_iter()
        .map(|id| {
            let path = if id == "loose" {
                "/zulu/".to_owned()
            } else {
                format!("/{id}")
            };
            normalize_item(&json!({"id":id,"workspacePath":path}), &DEVICE, &index)
                .unwrap()
                .unwrap()
        })
        .collect();

    let body = response(items, "alphabetical");
    assert_eq!(
        body["projectGroups"],
        json!([
            {"projectId":2,"projectKey":"project:2","projectName":"Same","count":2},
            {"projectId":1,"projectKey":"project:1","projectName":"same","count":1},
            {"projectId":null,"projectKey":"desk:/zulu","projectName":"zulu","count":1}
        ])
    );
}
