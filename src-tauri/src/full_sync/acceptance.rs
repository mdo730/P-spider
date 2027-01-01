fn inspect_archive(path: &Path) -> Vec<String> {
    let mut zip = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut names = vec![];
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).unwrap();
        let mut text = String::new();
        entry.read_to_string(&mut text).unwrap();
        assert!(
            !text.contains("PRIVATE_TEST"),
            "unexpected private value in {}",
            entry.name()
        );
        names.push(entry.name().to_owned());
    }
    names
}

#[test]
fn both_new_archives_exclude_secrets_and_old_packages_keep_local_accounts() {
    let dir = fixture("private");
    let source = dir.join("source");
    let settings = json!({"version":10, "state":{
        "pixiv":{"refreshToken":"PRIVATE_TEST","cookie":"PRIVATE_TEST","userId":"PRIVATE_TEST"},
        "proxy":{"url":"PRIVATE_TEST"}, "builtinProxy":{"subscriptionUrl":"PRIVATE_TEST"},
        "agentSnapshot":{"allowLiveAccess":true, "libraryPermission":"full", "directory":"PRIVATE_TEST"},
        "imageSearch":{"engine":"google_lens","saucenaoKey":"PRIVATE_TEST","explorerMenu":true},
        "app":{"autoStart":true,"theme":"dark"},"futureAccount":{"auth":"PRIVATE_TEST"},
        "vision":{"pythonPath":"PRIVATE_TEST","engine":"external"}
    }});
    let app = json!({"version":1,"state":{"cookieString":"PRIVATE_TEST","systemProxyUrl":"PRIVATE_TEST","searchHistory":["interest"]}});
    let auth = json!({"state":{"utoken":"PRIVATE_TEST"}});
    let files = [
        ("settings.json", settings),
        ("app-state.json", app),
        ("hpoi-auth.json", auth),
    ];
    let mut legacy = zip::ZipWriter::new(fs::File::create(dir.join("data.pspider")).unwrap());
    let opts = zip::write::FileOptions::default();
    legacy.start_file("manifest.json", opts).unwrap();
    legacy.write_all(br#"{"format":1}"#).unwrap();
    for (name, value) in &files {
        fs::write(source.join(name), value.to_string()).unwrap();
        legacy.start_file(*name, opts).unwrap();
        legacy.write_all(value.to_string().as_bytes()).unwrap();
    }
    legacy.finish().unwrap();
    let clean = dir.join("clean.pspider");
    export_from(source.clone(), clean.to_string_lossy().into_owned()).unwrap();
    let entries = inspect_archive(&clean);
    assert!(entries.contains(&"settings.json".to_string()));
    assert!(!entries
        .iter()
        .any(|n| n == "hpoi-auth.json" || n == "app-state.json"));
    let names: Vec<String> = files.iter().map(|(name, _)| name.to_string()).collect();
    let zip = dir.join("user.zip");
    crate::backup::export_user_backup(
        source.to_string_lossy().into_owned(),
        zip.to_string_lossy().into_owned(),
        names.clone(),
        "{}".into(),
    )
    .unwrap();
    assert!(!inspect_archive(&zip).contains(&"hpoi-auth.json".to_string()));
    let local = json!({"version":10,"state":{"pixiv":{"refreshToken":"local-token"},"agentSnapshot":{"libraryPermission":"read"},"imageSearch":{"saucenaoKey":"local-key"}}});
    fs::write(dir.join("settings.json"), local.to_string()).unwrap();
    fs::write(
        dir.join("app-state.json"),
        r#"{"state":{"cookieString":"local-cookie"}}"#,
    )
    .unwrap();
    fs::write(
        dir.join("hpoi-auth.json"),
        r#"{"state":{"utoken":"local-hpoi"}}"#,
    )
    .unwrap();
    let before = snapshot(&dir);
    let preview = run_import(&dir, true).unwrap();
    assert_eq!(preview["skippedLocalOnly"].as_array().unwrap().len(), 3);
    assert_eq!(snapshot(&dir), before);
    run_import(&dir, false).unwrap();
    let check = || {
        let v = read_json(&dir.join("settings.json")).unwrap();
        assert_eq!(v["state"]["pixiv"], local["state"]["pixiv"]);
        assert_eq!(v["state"]["agentSnapshot"], local["state"]["agentSnapshot"]);
        assert_eq!(v["state"]["app"], json!({"theme":"dark"}));
        assert_eq!(
            v["state"]["imageSearch"],
            json!({"engine":"google_lens","saucenaoKey":"local-key"})
        );
        assert!(!v.to_string().contains("PRIVATE_TEST"));
        assert_eq!(
            read_json(&dir.join("app-state.json")).unwrap()["state"]["cookieString"],
            "local-cookie"
        );
        assert_eq!(
            read_json(&dir.join("hpoi-auth.json")).unwrap()["state"]["utoken"],
            "local-hpoi"
        );
    };
    check();
    crate::backup::import_user_backup(
        dir.to_string_lossy().into_owned(),
        dir.join("data.pspider").to_string_lossy().into_owned(),
        names,
    )
    .unwrap();
    check();
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn undo_survives_duplicate_import_and_restores_exact_originals() {
    let dir = fixture("undo");
    let before = snapshot(&dir);
    run_import(&dir, false).unwrap();
    let plan = recovery::preview(&dir).unwrap().unwrap();
    assert!(plan.conflicts.is_empty());
    assert_eq!(plan.restore.len(), 2);
    assert_eq!(plan.remove, ["subscriptions.json"]);
    assert!(recovery::request(&dir, "wrong").is_err());
    assert_eq!(run_import(&dir, false).unwrap()["totalAdded"], 0);
    recovery::request(&dir, &plan.batch).unwrap();
    assert!(run_import(&dir, false).is_err());
    assert!(dir.join("subscriptions.json").exists());
    assert!(recovery::resume_undo(&dir).unwrap());
    assert!(!recovery::resume_undo(&dir).unwrap());
    assert!(recovery::preview(&dir).unwrap().is_none());
    assert_history(&dir, &["local"]);
    let mut before = before;
    let mut after = snapshot(&dir);
    before.remove("history.db");
    after.remove("history.db");
    assert_eq!(after, before);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn undo_stops_on_changes_before_confirmation_or_before_restart() {
    let dir = fixture("conflict-undo");
    run_import(&dir, false).unwrap();
    let plan = recovery::preview(&dir).unwrap().unwrap();
    let saved = fs::read(dir.join("settings.json")).unwrap();
    fs::write(dir.join("settings.json"), "later edit").unwrap();
    assert!(recovery::request(&dir, &plan.batch).is_err());
    fs::write(dir.join("settings.json"), saved).unwrap();
    recovery::request(&dir, &plan.batch).unwrap();
    let history = fs::read(dir.join("downloads.jsonl")).unwrap();
    fs::write(dir.join("subscriptions.json"), "later subscription").unwrap();
    assert!(recovery::resume_undo(&dir).is_err());
    assert_eq!(
        fs::read(dir.join("subscriptions.json")).unwrap(),
        b"later subscription"
    );
    assert_eq!(fs::read(dir.join("downloads.jsonl")).unwrap(), history);
    assert_eq!(recovery::preview(&dir).unwrap().unwrap().conflicts.len(), 1);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn undo_only_removes_inserted_maps_and_can_resume_after_sqlite_commit() {
    use crate::library_merge::backup;
    let dir = fixture("undo-maps");
    let root = dir.to_string_lossy();
    let maps = |pairs: Value| {
        serde_json::from_value::<backup::Backup>(json!({
            "files":[], "directories":[], "accounts":[], "folders":pairs
        }))
        .unwrap()
    };
    let initial = maps(json!([["first", "keep"]]));
    backup::import(&dir, &root, &root, &initial, false).unwrap();
    let both = maps(json!([["first", "ignored"], ["second", "new"]]));
    publish_files(&dir, &[], 22, true, |token| {
        backup::import_batch(&dir, &root, &root, &both, false, token).map(|_| ())
    })
    .unwrap();
    let plan = recovery::preview(&dir).unwrap().unwrap();
    assert_eq!(plan.mappings, 1);
    recovery::request(&dir, &plan.batch).unwrap();
    let request = dir.join(".p-spider-import-undo-request.json");
    let record = read_json(&request).unwrap();
    fs::rename(request, dir.join(".p-spider-import-undoing.json")).unwrap();
    assert_eq!(
        backup::undo_batch(&dir, record["maps"].as_str().unwrap(), true).unwrap(),
        1
    );
    assert!(recovery::resume_undo(&dir).unwrap());
    assert_eq!(
        backup::import(&dir, &root, &root, &initial, true).unwrap(),
        (0, 1)
    );
    assert_eq!(
        backup::import(&dir, &root, &root, &both, true).unwrap(),
        (1, 1)
    );
    fs::remove_dir_all(dir).unwrap();
}
