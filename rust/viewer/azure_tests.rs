use super::*;
use std::io::{BufRead, BufReader, Write};

fn blob(name: &str, etag: &str, size: u64) -> Blob {
    Blob {
        name: name.into(),
        properties: Properties {
            etag: etag.into(),
            size,
            modified: "Sun, 08 Nov 2026 09:00:00 GMT".into(),
        },
    }
}

fn read_request(socket: &std::net::TcpStream) -> String {
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(socket.try_clone().unwrap());
    let mut request = String::new();
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            return request;
        }
        request.push_str(&line);
    }
}

fn respond(mut socket: std::net::TcpStream, status: &str, body: &str) {
    write!(
        socket,
        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
}

fn listing(files: &[Blob]) -> String {
    let entries: String = files.iter().map(|blob| format!(
        "<Blob><Name>{}</Name><Properties><Last-Modified>{}</Last-Modified><Etag>{}</Etag><Content-Length>{}</Content-Length></Properties></Blob>",
        blob.name, blob.properties.modified, blob.properties.etag, blob.properties.size,
    )).collect();
    format!("<EnumerationResults><Blobs>{entries}</Blobs></EnumerationResults>")
}

fn mock_azure(responses: Vec<(&'static str, String)>) -> (String, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(15);
        for (expected, body) in responses {
            let socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error)
                        if error.kind() == io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("missing Azure request: {error}"),
                }
            };
            let request = read_request(&socket);
            assert!(request.contains(expected), "{request}");
            respond(socket, "200 OK", &body);
        }
    });
    (endpoint, server)
}

#[test]
fn azure_downloads_only_requested_sources_and_preserves_unchanged_indexes() {
    let data = "{\"_step\":0,\"loss\":1}\n";
    let mut files = vec![
        blob("run/metrics.train-r0.jsonl", "train", data.len() as u64),
        blob("run/metrics.rollout-0.jsonl", "rollout", 1_000_000_000),
        blob("run/spans.worker-r0.jsonl", "spans", 1_000_000_000),
    ];
    let first = listing(&files);
    files[1].properties.etag = "changed-unselected-rollout".into();
    let changed = listing(&files);
    let (endpoint, server) = mock_azure(vec![
        ("prefix=run%2F", first.clone()),
        ("prefix=run%2F", first),
        ("GET /container/run/metrics.train-r0.jsonl", data.into()),
        ("prefix=run%2F", changed.clone()),
        ("prefix=run%2F", changed),
        ("GET /container/run/metrics.train-r0.jsonl", data.into()),
    ]);
    let root = tempfile::tempdir().unwrap();
    let mut viewer = crate::viewer::tests::viewer(root.path());
    let azure = &mut Arc::get_mut(&mut viewer).unwrap().azure;
    azure.endpoint = Some(endpoint);
    azure.state.get_mut().token = Some(("test-token".into(), u64::MAX));
    let location = Path::new("az://account/container/run");
    let discovered = viewer.discover(location).unwrap().remove(0);
    assert_eq!(discovered.files.len(), 3);
    assert_eq!(discovered.bytes, 2_000_000_000 + data.len() as u64);
    assert!(!discovered.directory.join("metrics.train-r0.jsonl").exists());
    let first = viewer
        .run(
            location,
            &discovered.id,
            Some("metrics.train-r0.jsonl"),
            None,
            false,
        )
        .unwrap();
    let (path, _) = viewer.file(&first, Some("metrics.train-r0.jsonl")).unwrap();
    viewer
        .with_log(&path, false, |log| {
            assert!(log.metrics.contains("loss"));
            Ok(())
        })
        .unwrap();
    let cached = viewer.source_run(
        location, &first.id, Some("metrics.train-r0.jsonl"), None, first.version.as_deref(),
    ).unwrap();
    assert_eq!(cached.directory, first.directory);
    assert_eq!(viewer.source_run(
        location, "unknown-run", Some("metrics.train-r0.jsonl"), None, first.version.as_deref(),
    ).err().unwrap().0, StatusCode::NOT_FOUND);
    assert!(!first.directory.join("metrics.rollout-0.jsonl").exists());
    assert!(!first.directory.join("spans.worker-r0.jsonl").exists());
    let unchanged = viewer
        .run(
            location,
            &first.id,
            Some("metrics.train-r0.jsonl"),
            None,
            false,
        )
        .unwrap();
    assert_eq!(
        unchanged.directory, first.directory,
        "Unrelated source changes must not invalidate this source's SQLite index"
    );
    assert_eq!(unchanged.files.len(), 3);
    viewer.azure.snapshots.entries.lock().clear();
    let reloaded = viewer.source_run(
        location, &first.id, Some("metrics.train-r0.jsonl"), None, first.version.as_deref(),
    ).unwrap();
    assert_ne!(reloaded.directory, first.directory);
    assert_eq!(reloaded.version, first.version);
    server.join().unwrap();
}

#[test]
fn azure_defers_other_rank_configs_until_inspection() {
    let data = "{\"_step\":0,\"loss\":1}\n";
    let trainer = r#"{"tracker":{"name":"configured","project":"project"}}"#;
    let rollout = r#"{"tracker":{"name":"other-rank"}}"#;
    let files = vec![
        blob(
            "run/config.rollout-0.json",
            "rollout-config",
            rollout.len() as u64,
        ),
        blob(
            "run/config.trainer-r0.json",
            "trainer-config",
            trainer.len() as u64,
        ),
        blob("run/metrics.train-r0.jsonl", "train", data.len() as u64),
    ];
    let listing = listing(&files);
    let (endpoint, server) = mock_azure(vec![
        ("prefix=run%2F", listing.clone()),
        ("GET /container/run/config.trainer-r0.json", trainer.into()),
        ("prefix=run%2F", listing.clone()),
        ("GET /container/run/config.trainer-r0.json", trainer.into()),
        ("GET /container/run/metrics.train-r0.jsonl", data.into()),
        ("prefix=run%2F", listing),
        ("GET /container/run/config.rollout-0.json", rollout.into()),
        ("GET /container/run/config.trainer-r0.json", trainer.into()),
        ("GET /container/run/metrics.train-r0.jsonl", data.into()),
    ]);
    let root = tempfile::tempdir().unwrap();
    let mut viewer = crate::viewer::tests::viewer(root.path());
    let azure = &mut Arc::get_mut(&mut viewer).unwrap().azure;
    azure.endpoint = Some(endpoint);
    azure.state.get_mut().token = Some(("test-token".into(), u64::MAX));
    let location = Path::new("az://account/container/run");
    let discovered = viewer.discover(location).unwrap().remove(0);
    assert_eq!(discovered.name, "configured");
    assert_eq!(discovered.project, "project");
    assert_eq!(discovered.bytes, data.len() as u64);
    assert!(!discovered.directory.join("config.rollout-0.json").exists());
    let metadata = viewer
        .run(
            location,
            &discovered.id,
            Some("metrics.train-r0.jsonl"),
            None,
            false,
        )
        .unwrap();
    assert_eq!(metadata.name, "configured");
    assert!(!metadata.directory.join("config.rollout-0.json").exists());
    let inspection = viewer
        .run(
            location,
            &discovered.id,
            Some("metrics.train-r0.jsonl"),
            None,
            true,
        )
        .unwrap();
    let configs = sidecars(&inspection, "config").unwrap();
    assert_eq!(configs.as_object().unwrap().len(), 2);
    assert_eq!(
        configs["config.rollout-0.json"]["tracker"]["name"],
        "other-rank"
    );
    server.join().unwrap();
}

#[test]
fn overlapping_azure_sources_share_listing_but_later_refreshes_remain_fresh() {
    use std::sync::mpsc;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let root = tempfile::tempdir().unwrap();
    let mut viewer = crate::viewer::tests::viewer(root.path());
    let azure = &mut Arc::get_mut(&mut viewer).unwrap().azure;
    azure.endpoint = Some(endpoint);
    azure.state.get_mut().token = Some(("test-token".into(), u64::MAX));
    let data = "{\"_step\":0,\"loss\":1}\n";
    let mut files = vec![
        blob("run/metrics.train-r0.jsonl", "train", data.len() as u64),
        blob("run/metrics.rollout-0.jsonl", "rollout", data.len() as u64),
        blob("run/spans.worker-r0.jsonl", "spans", 100_000_000),
    ];
    let initial = listing(&files);
    files.push(blob("run/metrics.train-r1.jsonl", "new", 1000));
    let updated = listing(&files);
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let server = scope.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(15);
            for index in 0..6 {
                let socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error)
                            if error.kind() == io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("missing Azure request {index}: {error}"),
                    }
                };
                let request = read_request(&socket);
                if index == 0 {
                    assert!(request.contains("prefix=run%2F"));
                    entered_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                    respond(socket, "200 OK", &initial);
                } else if index <= 2 {
                    assert!(
                        request.starts_with("GET /container/run/metrics."),
                        "{request}"
                    );
                    assert!(!request.contains("spans"));
                    respond(socket, "200 OK", data);
                } else {
                    assert!(request.contains("prefix=run%2F"), "{request}");
                    if index == 4 {
                        respond(socket, "503 Service Unavailable", "unavailable");
                    } else {
                        respond(socket, "200 OK", &updated);
                    }
                }
            }
        });
        let viewer = &viewer;
        let mut workers = Vec::new();
        for index in 0..16 {
            workers.push(scope.spawn(move || {
                let location = Location::from_path(Path::new("az://account/container/run"))
                    .unwrap()
                    .unwrap();
                let source = if index % 2 == 0 {
                    "metrics.train-r0.jsonl"
                } else {
                    "metrics.rollout-0.jsonl"
                };
                viewer
                    .azure
                    .discover_sources(viewer, &location, Some(&[source.into()]), false)
                    .unwrap()
            }));
        }
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let pins: usize = viewer
                .azure
                .snapshots
                .entries
                .lock()
                .values()
                .map(|slot| Arc::strong_count(slot) - 1)
                .sum();
            if pins == 16 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "Concurrent source requests did not start"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        release_tx.send(()).unwrap();
        for worker in workers {
            assert_eq!(worker.join().unwrap()[0].files.len(), 3);
        }
        let location = Path::new("az://account/container/run");
        assert_eq!(viewer.discover(location).unwrap()[0].files.len(), 4);
        let error = match viewer.discover(location) {
            Err(error) => error,
            Ok(_) => panic!("Failed refresh must not return stale metadata"),
        };
        assert_eq!(error.0, StatusCode::BAD_GATEWAY);
        assert_eq!(viewer.discover(location).unwrap()[0].files.len(), 4);
        server.join().unwrap();
    });
}

#[test]
fn azure_paths_round_trip_and_encode_blob_names() {
    let location = Location::from_path(Path::new("az://account/container/run name/"))
        .unwrap()
        .unwrap();
    assert_eq!(location.uri(), "az://account/container/run name");
    assert_eq!(
        location
            .url(Some("run name/metrics.jsonl"))
            .unwrap()
            .as_str(),
        "https://account.blob.core.windows.net/container/run%20name/metrics.jsonl"
    );
    assert!(valid_root(Path::new(&location.uri())));
    for value in [
        "az:/account/container",
        "az://account",
        "az://account/container/../run",
        "az://account/container/run?sig=secret",
    ] {
        assert!(Location::from_path(Path::new(value)).is_err(), "{value}");
    }
    assert!(Location::from_path(Path::new("/local/run"))
        .unwrap()
        .is_none());
}

#[test]
fn parses_paginated_azure_listing() {
    let page: Enumeration = quick_xml::de::from_str(r#"<EnumerationResults><Blobs>
      <Blob><Name>run/metrics.jsonl</Name><Properties><Last-Modified>Sun, 08 Nov 2026 09:00:00 GMT</Last-Modified><Etag>"one"</Etag><Content-Length>12</Content-Length></Properties></Blob>
      <BlobPrefix><Name>run/child/</Name></BlobPrefix>
      </Blobs><NextMarker>next&amp;page</NextMarker></EnumerationResults>"#).unwrap();
    assert_eq!(page.next_marker, "next&page");
    assert_eq!(page.blobs.files[0].properties.etag, "\"one\"");
    assert_eq!(page.blobs.prefixes[0].name, "run/child/");
}

#[test]
fn parses_interleaved_blob_and_directory_entries() {
    let file = |name| {
        format!(
            r#"<Blob><Name>run/{name}</Name><Properties><Last-Modified>Sun, 08 Nov 2026 09:00:00 GMT</Last-Modified><Etag>"one"</Etag><Content-Length>12</Content-Length></Properties></Blob>"#
        )
    };
    let directory = |name| format!("<BlobPrefix><Name>run/{name}/</Name></BlobPrefix>");
    for entries in [
        vec![
            directory("a"),
            file("config.json"),
            directory("d"),
            file("metrics.jsonl"),
            directory("z"),
        ],
        vec![
            file("config.json"),
            directory("d"),
            file("metrics.jsonl"),
            directory("z"),
        ],
    ] {
        let xml = format!("<EnumerationResults><Blobs>{}</Blobs><NextMarker>next</NextMarker></EnumerationResults>", entries.join(""));
        let page: Enumeration = quick_xml::de::from_str(&xml).unwrap();
        assert_eq!(page.next_marker, "next");
        assert_eq!(
            page.blobs
                .files
                .iter()
                .map(|b| b.name.as_str())
                .collect::<Vec<_>>(),
            ["run/config.json", "run/metrics.jsonl"]
        );
        let expected = if entries.len() == 5 {
            vec!["run/a/", "run/d/", "run/z/"]
        } else {
            vec!["run/d/", "run/z/"]
        };
        assert_eq!(
            page.blobs
                .prefixes
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            expected
        );
    }
}

#[test]
fn snapshots_refresh_rewrites_segments_and_failures() {
    let files = vec![
        blob("run/metrics.jsonl", "one", 4),
        blob("run/metrics.jsonl.parts/1.jsonl", "part", 4),
    ];
    let first = sync_snapshot(None, "run/", &files, |_, path| {
        std::fs::write(path, "old\n")?;
        Ok(())
    })
    .unwrap();
    let unchanged = sync_snapshot(Some(&first), "run/", &files, |_, _| {
        panic!("unchanged blobs must not download")
    })
    .unwrap();
    assert_eq!(first.directory.path(), unchanged.directory.path());
    let mut rewritten = files.clone();
    rewritten[0].properties.etag = "two".into();
    let second = sync_snapshot(Some(&first), "run/", &rewritten, |b, path| {
        assert_eq!(b.name, "run/metrics.jsonl");
        std::fs::write(path, "new\n")?;
        Ok(())
    })
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(second.directory.path().join("metrics.jsonl")).unwrap(),
        "new\n"
    );
    assert_eq!(
        std::fs::read_to_string(first.directory.path().join("metrics.jsonl")).unwrap(),
        "old\n"
    );
    let third = sync_snapshot(Some(&second), "run/", &rewritten[..1], |_, _| {
        panic!("unchanged blob")
    })
    .unwrap();
    assert!(!third.directory.path().join("metrics.jsonl.parts").exists());
    assert!(sync_snapshot(
        Some(&third),
        "run/",
        &[blob("run/metrics.jsonl", "three", 4)],
        |_, _| Err(invalid("download failed"))
    )
    .is_err());
    assert_eq!(
        std::fs::read_to_string(third.directory.path().join("metrics.jsonl")).unwrap(),
        "new\n"
    );
}

#[test]
fn azure_http_browsing_discovery_and_refresh() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let empty = "<EnumerationResults><Blobs/><NextMarker/></EnumerationResults>".to_owned();
    let old = "{\"_step\":0,\"loss\":1}\n";
    let new = "{\"_step\":0,\"loss\":2}\n";
    let part = "{\"_step\":1,\"loss\":3}\n";
    let listing = |etag: &str| {
        format!(
            r#"<EnumerationResults><Blobs><Blob><Name>run/metrics.jsonl</Name><Properties><Last-Modified>Sun, 08 Nov 2026 09:00:00 GMT</Last-Modified><Etag>"{etag}"</Etag><Content-Length>{}</Content-Length></Properties></Blob>{}</Blobs></EnumerationResults>"#,
            old.len(),
            if etag == "two" {
                "<BlobPrefix><Name>run/metrics.jsonl.parts/</Name></BlobPrefix>"
            } else {
                ""
            }
        )
    };
    let responses = vec![
        ("delimiter=%2F", "<EnumerationResults><Blobs><BlobPrefix><Name>run/child/</Name></BlobPrefix></Blobs><NextMarker>page2</NextMarker></EnumerationResults>".into()),
        ("marker=page2", empty),
        ("prefix=run%2F", listing("one")),
        ("prefix=run%2F", listing("one")),
        ("if-match: \"one\"", old.into()),
        ("prefix=run%2F", listing("one")),
        ("prefix=run%2F", listing("two")),
        ("prefix=run%2Fmetrics.jsonl.parts%2F", format!(r#"<EnumerationResults><Blobs><Blob><Name>run/metrics.jsonl.parts/1.jsonl</Name><Properties><Last-Modified>Sun, 08 Nov 2026 09:00:00 GMT</Last-Modified><Etag>"part"</Etag><Content-Length>{}</Content-Length></Properties></Blob></Blobs></EnumerationResults>"#, part.len())),
        ("if-match: \"two\"", new.into()),
        ("if-match: \"part\"", part.into()),
    ];
    let server = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(15);
        for (expected, body) in responses {
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    Err(e) => panic!("missing Azure request: {e}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut request = String::new();
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                request.push_str(&line);
            }
            assert!(request.contains(expected), "{request}");
            assert!(
                request.contains("authorization: Bearer test-token"),
                "{request}"
            );
            assert!(request.contains("x-ms-date:"), "{request}");
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        }
    });
    let root = tempfile::tempdir().unwrap();
    let mut viewer = crate::viewer::tests::viewer(root.path());
    let viewer_mut = Arc::get_mut(&mut viewer).unwrap();
    viewer_mut.azure.endpoint = Some(endpoint);
    viewer_mut.azure.state.get_mut().token = Some(("test-token".into(), u64::MAX));
    let location = Location::from_path(Path::new("az://account/container/run"))
        .unwrap()
        .unwrap();
    let browse = viewer.azure.browse(&location).unwrap();
    assert_eq!(
        browse.directories[0].path,
        "az://account/container/run/child"
    );
    assert_eq!(browse.parent.as_deref(), Some("az://account/container"));
    let discovered = viewer
        .discover(Path::new(&location.uri()))
        .unwrap()
        .remove(0);
    assert!(!discovered.directory.join("metrics.jsonl").exists());
    assert_eq!(discovered.files.len(), 1);
    let first = viewer
        .run(
            Path::new(&location.uri()),
            &discovered.id,
            None,
            None,
            false,
        )
        .unwrap();
    assert_eq!(first.name, "run");
    assert_eq!(first.project, "container");
    assert_eq!(first.root.to_str().unwrap(), location.uri());
    let (path, spans) = viewer.file(&first, None).unwrap();
    viewer
        .with_log(&path, spans, |log| {
            assert!(log.metrics.contains("loss"));
            Ok(())
        })
        .unwrap();
    let same = viewer
        .run(Path::new(&location.uri()), &first.id, None, None, false)
        .unwrap();
    assert_eq!(same.directory, first.directory);
    let updated = viewer
        .run(Path::new(&location.uri()), &first.id, None, None, false)
        .unwrap();
    assert_eq!(first.id, updated.id);
    assert_ne!(first.directory, updated.directory);
    assert_ne!(first.version, updated.version, "Same-size rewrites must change the chart cache version");
    assert_eq!(
        std::fs::read_to_string(updated.directory.join("metrics.jsonl.parts/1.jsonl")).unwrap(),
        part
    );
    assert_eq!(
        std::fs::read_to_string(updated.directory.join("metrics.jsonl")).unwrap(),
        new
    );
    assert_eq!(
        std::fs::read_to_string(first.directory.join("metrics.jsonl")).unwrap(),
        old
    );
    server.join().unwrap();
}

#[test]
fn slow_azure_run_does_not_block_another_run() {
    use std::sync::mpsc;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let root = tempfile::tempdir().unwrap();
    let mut viewer = crate::viewer::tests::viewer(root.path());
    let azure = &mut Arc::get_mut(&mut viewer).unwrap().azure;
    azure.endpoint = Some(endpoint);
    azure.state.get_mut().token = Some(("test-token".into(), u64::MAX));
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            let accept = || loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("missing Azure request: {e}"),
                }
            };
            let read = |socket: &std::net::TcpStream| {
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut request = String::new();
                loop {
                    let mut line = String::new();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    request.push_str(&line);
                }
                request
            };
            let respond = |mut socket: std::net::TcpStream| {
                let body = "<EnumerationResults><Blobs/></EnumerationResults>";
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                )
                .unwrap();
            };
            let slow = accept();
            assert!(read(&slow).contains("prefix=slow%2F"));
            entered_tx.send(()).unwrap();
            scope.spawn(move || {
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                respond(slow);
            });
            let fast = accept();
            assert!(read(&fast).contains("prefix=fast%2F"));
            respond(fast);
        });
        let viewer = &viewer;
        let slow = scope.spawn(move || viewer.discover(Path::new("az://account/container/slow")));
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let fast = scope.spawn(move || {
            let result = viewer.discover(Path::new("az://account/container/fast"));
            done_tx.send(result.is_ok()).unwrap();
            result
        });
        let progressed = done_rx.recv_timeout(Duration::from_secs(2));
        release_tx.send(()).unwrap();
        slow.join().unwrap().unwrap();
        fast.join().unwrap().unwrap();
        assert!(progressed.unwrap(), "Unrelated Azure run was blocked");
    });
}
