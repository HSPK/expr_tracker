use super::*;
use http_body_util::BodyExt;
use tower::ServiceExt;

pub(super) fn viewer(root: &Path) -> Arc<Viewer> {
    Arc::new(Viewer {
        root: root.canonicalize().unwrap(),
        authorization: "Basic ZXQ6dGVzdC1rZXk=".into(),
        cookie_name: "et_session_9110".into(),
        auth: auth_store::AuthStore::open(None, "test-key".into()).unwrap(),
        identities: Mutex::new(HashMap::new()),
        discoveries: cache::Cache::default(),
        logs: cache::Cache::default(),
        azure: azure::Azure::default(),
        stopping: Arc::new(AtomicBool::new(false)),
    })
}

#[test]
fn discovery_only_inspects_the_selected_directory() {
    let directory = tempfile::tempdir().unwrap();
    let child = directory.path().join("project").join("run");
    std::fs::create_dir_all(&child).unwrap();
    std::fs::write(child.join("metrics.jsonl"), b"{\"_step\":0,\"v\":1}\n").unwrap();
    let viewer = viewer(directory.path());
    assert!(viewer.discover(directory.path()).unwrap().is_empty());
    let runs = viewer.discover(&child).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].name, "run");
    assert_eq!(runs[0].project, "project");
    std::fs::write(directory.path().join("metrics.jsonl"), b"{\"_step\":0}\n").unwrap();
    let runs = viewer.discover(directory.path()).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].directory, directory.path());
}

#[test]
fn source_queries_reuse_catalog_but_refresh_values_and_discover_new_sources() {
    let directory = tempfile::tempdir().unwrap();
    let source = "metrics.train-r0.jsonl";
    let other = "metrics.rollout-0.jsonl";
    let path = directory.path().join(source);
    let data = b"{\"_step\":0,\"v\":1}\n";
    std::fs::write(&path, data).unwrap();
    std::fs::write(directory.path().join(other), data).unwrap();
    let viewer = viewer(directory.path());
    let root = directory.path();
    let run = viewer.discover(root).unwrap().remove(0);
    std::fs::remove_file(root.join(other)).unwrap();
    std::fs::write(&path, b"{\"_step\":0,\"v\":2}\n{\"_step\":1,\"v\":3}\n").unwrap();
    let cached = viewer
        .source_run(root, &run.id, Some(source), None, None)
        .unwrap();
    assert_eq!(
        cached.files.len(),
        2,
        "Known source queries must not rescan the directory"
    );
    let (path, _) = viewer.file(&cached, Some(source)).unwrap();
    viewer
        .with_log(&path, false, |log| {
            assert_eq!(
                log.db
                    .query_row("SELECT count(*) FROM records", [], |row| row
                        .get::<_, i64>(0))?,
                2
            );
            Ok(())
        })
        .unwrap();
    let fresh = viewer
        .run(root, &run.id, Some(source), None, false)
        .unwrap();
    assert_eq!(
        fresh.files.len(),
        1,
        "Metadata requests must refresh the source catalog"
    );
    std::fs::write(root.join(other), data).unwrap();
    let added = viewer    .source_run(root, &run.id, Some(other), None, None).unwrap();
    assert_eq!(added.files.len(), 2);
    std::fs::remove_file(root.join(source)).unwrap();
    let removed = viewer
        .source_run(root, &run.id, Some(source), None, None)
        .unwrap();
    assert_eq!(
        viewer.file(&removed, Some(source)).unwrap_err().0,
        StatusCode::NOT_FOUND
    );
    std::fs::write(root.join("metrics.jsonl"), data).unwrap();
    let default = viewer.source_run(root, &run.id, None, None, None).unwrap();
    assert_eq!(
        viewer.file(&default, None).unwrap().0.file_name().unwrap(),
        "metrics.jsonl"
    );
}

#[test]
fn cached_logs_query_independently() {
    use std::sync::mpsc;
    use std::time::Duration;

    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("first.jsonl");
    let second = directory.path().join("second.jsonl");
    for path in [&first, &second] {
        std::fs::write(path, b"{\"_step\":0,\"v\":1}\n").unwrap();
    }
    let viewer = viewer(directory.path());
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let viewer = &viewer;
        let first = &first;
        let second = &second;
        let held = scope.spawn(move || {
            viewer.with_log(first, false, |_| {
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                Ok(())
            })
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let other = scope.spawn(move || {
            viewer.with_log(second, false, |_| {
                done_tx.send(()).unwrap();
                Ok(())
            })
        });
        let progressed = done_rx.recv_timeout(Duration::from_millis(500));
        release_tx.send(()).unwrap();
        held.join().unwrap().unwrap();
        other.join().unwrap().unwrap();
        assert!(progressed.is_ok(), "An unrelated cold log was blocked");
    });
}

#[test]
fn same_log_queries_remain_exclusive() {
    use std::sync::mpsc;
    use std::time::Duration;

    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("metrics.jsonl");
    std::fs::write(&path, b"{\"_step\":0,\"v\":1}\n").unwrap();
    let viewer = viewer(directory.path());
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let viewer = &viewer;
        let path = &path;
        let held = scope.spawn(move || {
            viewer.with_log(path, false, |_| {
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                Ok(())
            })
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let other = scope.spawn(move || {
            started_tx.send(()).unwrap();
            viewer.with_log(path, false, |_| {
                done_tx.send(()).unwrap();
                Ok(())
            })
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let overlapped = done_rx.recv_timeout(Duration::from_millis(50));
        release_tx.send(()).unwrap();
        held.join().unwrap().unwrap();
        other.join().unwrap().unwrap();
        assert!(overlapped.is_err());
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    });
}

#[test]
fn registry_capacity_and_active_index_lifetime_remain_bounded() {
    use std::sync::mpsc;
    use std::time::Duration;

    let directory = tempfile::tempdir().unwrap();
    let paths: Vec<_> = (0..33)
        .map(|index| directory.path().join(format!("{index}.jsonl")))
        .collect();
    let viewer = viewer(directory.path());
    for path in &paths {
        std::fs::write(path, b"{\"_step\":0,\"v\":1}\n").unwrap();
    }
    for path in &paths[..32] {
        viewer.with_log(path, false, |_| Ok(())).unwrap();
    }
    assert_eq!(viewer.logs.entries.lock().len(), 32);
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let viewer = &viewer;
        let first = &paths[0];
        let missing = &paths[32];
        let held = scope.spawn(move || {
            viewer.with_log(first, false, |_| {
                entered_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                Ok(())
            })
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let other = scope.spawn(move || {
            started_tx.send(()).unwrap();
            viewer.with_log(missing, false, |_| {
                done_tx.send(()).unwrap();
                Ok(())
            })
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let progressed = done_rx.recv_timeout(Duration::from_secs(2));
        release_tx.send(()).unwrap();
        held.join().unwrap().unwrap();
        other.join().unwrap().unwrap();
        assert!(progressed.is_ok(), "An idle cache entry should be evicted without waiting for the active index");
    });
    assert_eq!(viewer.logs.entries.lock().len(), 32);
}

#[test]
fn refresh_failure_drops_index_and_rebuilds_without_stale_records() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("metrics.jsonl");
    std::fs::write(&path, b"{\"_step\":0,\"old\":1}\n").unwrap();
    let viewer = viewer(directory.path());
    viewer.with_log(&path, false, |_| Ok(())).unwrap();
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(viewer.with_log(&path, false, |_| Ok(())).is_err());
    assert!(viewer.logs.entries.lock()[&path].lock().is_none());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, b"{\"_step\":2,\"new\":3}\n").unwrap();
    viewer
        .with_log(&path, false, |log| {
            assert!(!log.metrics.contains("old"));
            assert!(log.metrics.contains("new"));
            assert_eq!(
                log.db
                    .query_row::<i64, _, _>("SELECT count(*) FROM records", [], |row| row.get(0))?,
                1
            );
            Ok(())
        })
        .unwrap();
    assert!(viewer
        .with_log(&path, false, |_| Err::<(), _>(invalid("query error")))
        .is_err());
    assert!(viewer.logs.entries.lock()[&path].lock().is_some());
}

#[test]
fn invalidated_slots_do_not_displace_healthy_indices() {
    let directory = tempfile::tempdir().unwrap();
    let viewer = viewer(directory.path());
    for index in 0..32 {
        let path = directory.path().join(format!("{index}.jsonl"));
        std::fs::write(&path, b"{\"_step\":0,\"v\":1}\n").unwrap();
        viewer.with_log(&path, false, |_| Ok(())).unwrap();
    }
    let paths: Vec<_> = viewer.logs.entries.lock().keys().cloned().collect();
    let invalid = &paths[1];
    std::fs::remove_file(invalid).unwrap();
    std::fs::create_dir(invalid).unwrap();
    assert!(viewer.with_log(invalid, false, |_| Ok(())).is_err());
    let replacement = directory.path().join("replacement.jsonl");
    std::fs::write(&replacement, b"{\"_step\":0,\"v\":2}\n").unwrap();
    viewer.with_log(&replacement, false, |_| Ok(())).unwrap();
    let logs = viewer.logs.entries.lock();
    assert_eq!(logs.len(), 32);
    assert!(!logs.contains_key(invalid));
    assert!(paths
        .iter()
        .filter(|path| *path != invalid)
        .all(|path| logs.contains_key(path)));
}

#[test]
fn integer_step_order_is_exact_beyond_javascript_and_i64() {
    let values = [
        "-100000000000000000000",
        "-2",
        "0",
        "1",
        "9007199254740993",
        "100000000000000000000",
    ];
    let orders: Vec<_> = values
        .iter()
        .map(|value| bound(Some(value)).unwrap().unwrap())
        .collect();
    assert!(orders.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(bound(Some("1.5")).is_err());
    assert!(bound(Some("true")).is_err());
}

#[test]
fn index_merges_patches_without_losing_null_or_numeric_zero() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("metrics.jsonl");
    std::fs::write(
        &path,
        b"{\"_step\":0,\"_time\":1,\"a\":0}\n{\"_step\":1,\"a\":2}\n{\"_step\":0,\"b\":null}\n",
    )
    .unwrap();
    let mut log = CachedLog::new(Arc::new(AtomicBool::new(false))).unwrap();
    log.refresh(&path, false).unwrap();
    let data: String = log
        .db
        .query_row("SELECT data FROM records WHERE step='0'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let value: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(value["a"], 0);
    assert!(value["b"].is_null());
    assert_eq!(value["_time"], 1);
    assert_eq!(
        log.db
            .query_row::<u64, _, _>("SELECT count(*) FROM records", [], |row| row.get(0))
            .unwrap(),
        2
    );
}

#[test]
fn downsampling_is_bounded_and_preserves_spikes_and_nonfinite_gaps() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("metrics.jsonl");
    let mut data = String::new();
    for step in 0..1000 {
        let metric = if step == 501 {
            "9999"
        } else if step == 600 {
            "NaN"
        } else {
            "1"
        };
        data.push_str(&format!("{{\"_step\":{step},\"v\":{metric}}}\n"));
    }
    std::fs::write(&path, data).unwrap();
    let mut log = CachedLog::new(Arc::new(AtomicBool::new(false))).unwrap();
    log.refresh(&path, false).unwrap();
    let query = HistoryQuery {
        snapshot: None,
        root: None,
        run: String::new(),
        file: None,
        files: None,
        aggregation: None,
        metrics: "[\"v\"]".into(),
        axis: None,
        max_points: Some(64),
        from_step: None,
        to_step: None,
    };
    let value = chart(&log, &query).unwrap();
    assert!(value["x"].as_array().unwrap().len() <= 64);
    let values = value["series"][0]["values"].as_array().unwrap();
    assert!(values.contains(&json!(9999.0)));
    assert!(values.contains(&Value::Null));
    assert_eq!(value["series"][0]["nonfinite"], 1);
    assert_eq!(value["total"], 1000);
}

#[tokio::test]
async fn viewer_lists_real_runs_and_rejects_unknown_paths_and_hosts() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("metrics.jsonl"),
        b"{\"_step\":0,\"v\":1}\n",
    )
    .unwrap();
    let app = router(viewer(directory.path()), directory.path().to_path_buf());
    let request = axum::http::Request::builder()
        .uri("/api/runs")
        .header("host", "localhost:9110")
        .header("authorization", "Basic ZXQ6dGVzdC1rZXk=")
        .body(axum::body::Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let runs: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(runs.as_array().unwrap().len(), 1);
    let request = axum::http::Request::builder()
        .uri("/api/run?run=../../outside")
        .header("host", "localhost:9110")
        .header("authorization", "Basic ZXQ6dGVzdC1rZXk=")
        .body(axum::body::Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(request).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let request = axum::http::Request::builder()
        .uri("/api/runs")
        .header("host", "external.example:9110")
        .body(axum::body::Body::empty())
        .unwrap();
    assert_eq!(
        app.oneshot(request).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn authentication_covers_all_data_api_routes() {
    let directory = tempfile::tempdir().unwrap();
    let app = router(viewer(directory.path()), directory.path().to_path_buf());
    for path in ["/api/root", "/api/workspace", "/api/directories", "/api/runs",
        "/api/run", "/api/history", "/api/history/stream", "/api/records", "/api/session"] {
        for authorization in ["", "Basic wrong", "Bearer test-key"] {
            let request = axum::http::Request::builder()
                .uri(path)
                .header("host", "192.0.2.1:9110")
                .header("authorization", authorization)
                .body(axum::body::Body::empty()).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert!(!response.headers().contains_key(header::WWW_AUTHENTICATE));
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }

    }
    for (origin, expected) in [
        ("http://192.0.2.1:9110", StatusCode::OK),
        ("https://192.0.2.1:9110", StatusCode::OK),
        ("https://outside.example", StatusCode::FORBIDDEN),
    ] {
        let request = axum::http::Request::builder().uri("/api/root")
            .header("host", "192.0.2.1:9110")
            .header("origin", origin)
            .header("authorization", "Basic ZXQ6dGVzdC1rZXk=")
            .body(axum::body::Body::empty()).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), expected);
    }
}

#[tokio::test]
async fn workspace_api_shares_updates_and_protects_writes() {
    let directory = tempfile::tempdir().unwrap();
    let app = router(viewer(directory.path()), directory.path().to_path_buf());
    let request = |method: &str, body: String, authorization: &str, origin: &str| {
        axum::http::Request::builder().method(method).uri("/api/workspace")
            .header("host", "localhost:9110")
            .header("origin", origin)
            .header("authorization", authorization)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body)).unwrap()
    };
    let auth = "Basic ZXQ6dGVzdC1rZXk=";
    let origin = "http://localhost:9110";
    let response = app.clone().oneshot(request("GET", String::new(), auth, origin)).await.unwrap();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let mut saved: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(saved["revision"], 0);
    assert_eq!(saved["root"], json!(directory.path().canonicalize().unwrap()));
    assert_eq!(saved["runs"], json!([]));
    saved["root"] = json!("/shared/experiments");
    for (authorization, origin, expected) in [
        ("", origin, StatusCode::UNAUTHORIZED),
        (auth, "https://other.example", StatusCode::FORBIDDEN),
        (auth, origin, StatusCode::OK),
        (auth, origin, StatusCode::CONFLICT),
    ] {
        let response = app.clone().oneshot(request("PUT", saved.to_string(), authorization, origin)).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    let response = app.clone().oneshot(request("GET", String::new(), auth, origin)).await.unwrap();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let loaded: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(loaded["revision"], 1);
    assert_eq!(loaded["root"], "/shared/experiments");
    let mut expanded = loaded;
    expanded["figures"] = json!((0..1024).map(|index| {
        let metric = format!("train/metric-{index}");
        json!({"id": metric, "metric": metric, "automatic": true, "settings": {
            "smoothing": 0.0, "scale": "linear", "min": null, "max": null, "points": "auto", "height": 220
        }})
    }).collect::<Vec<_>>());
    let mut large_body = expanded.to_string();
    assert!(large_body.len() > 128 * 1024);
    large_body.push_str(&" ".repeat(2 * 1024 * 1024 - large_body.len()));
    let response = app
        .clone()
        .oneshot(request("PUT", large_body.clone(), auth, origin))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let response = app
        .clone()
        .oneshot(request("GET", String::new(), auth, origin))
        .await
        .unwrap();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let loaded: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(loaded["revision"], 2);
    assert_eq!(loaded["figures"], expanded["figures"]);
    large_body.push(' ');
    let response = app
        .oneshot(request("PUT", large_body, auth, origin))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn login_sessions_protect_data_without_a_browser_basic_auth_prompt() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("index.html"), "login shell").unwrap();
    let app = router(viewer(directory.path()), directory.path().to_path_buf());
    let request = |method: &str, path: &str, body: &str, cookie: &str, origin: &str| {
        axum::http::Request::builder().method(method).uri(path)
            .header("host", "localhost:9110").header("origin", origin)
            .header("content-type", "application/json").header("cookie", cookie)
            .body(axum::body::Body::from(body.to_owned())).unwrap()
    };
    let response = app.clone().oneshot(request("GET", "/", "", "", "http://localhost:9110")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let response = app.clone().oneshot(request("POST", "/api/login", r#"{"key":"wrong"}"#, "", "http://localhost:9110")).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    let response = app.clone().oneshot(request("POST", "/api/login", r#"{"key":"test-key"}"#, "", "https://localhost:9110")).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let cookie = response.headers()[header::SET_COOKIE].to_str().unwrap().to_owned();
    assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Strict") && cookie.contains("Secure"));
    assert!(cookie.contains("Max-Age=2592000"));
    assert!(!cookie.contains("test-key"));
    let token = cookie.split(';').next().unwrap();
    for path in ["/api/root", "/api/session"] {
        let response = app.clone().oneshot(request("GET", path, "", token, "https://localhost:9110")).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }
    let response = app.clone().oneshot(request("POST", "/api/logout", "", token, "https://localhost:9110")).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.headers()[header::SET_COOKIE].to_str().unwrap().contains("Max-Age=0"));
    let response = app.clone().oneshot(request("GET", "/api/root", "", token, "https://localhost:9110")).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let response = app.clone().oneshot(request("POST", "/api/login", r#"{"key":"test-key"}"#, "", "https://other.example")).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let oversized = serde_json::to_string(&json!({"key": "a".repeat(2048)})).unwrap();
    assert_eq!(app.oneshot(request("POST", "/api/login", &oversized, "", "http://localhost:9110")).await.unwrap().status(), StatusCode::PAYLOAD_TOO_LARGE);
}
