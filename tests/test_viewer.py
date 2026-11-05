import base64
import json
import os
import socket
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.request import urlopen as raw_urlopen

import pytest

from expr_tracker import _native


@pytest.fixture
def viewer(tmp_path, monkeypatch):
    log = tmp_path / "project" / "run"
    log.mkdir(parents=True)
    (log / "metrics.jsonl").write_text(
        '{"_step":0,"_time":1,"loss":1,"huge":9007199254740993}\n'
        '{"_step":1,"_time":2,"loss":NaN}\n'
    )
    parts = log / "metrics.jsonl.parts"
    parts.mkdir()
    (parts / "00000001.jsonl").write_text(
        '{"_step":2,"_time":3,"loss":0.5}\n'
        '{"_step":0,"_time":4,"accuracy":0.9}\n'
    )
    (log / "config.json").write_text('{"lr":0.001}')
    (log / "spans.jsonl").write_text(
        '{"_step":0,"name":"first","start":1,"dur_ms":2}\n'
        '{"_step":0,"name":"second","start":2,"dur_ms":3}\n'
        '{"_step":2,"name":"third","start":3,"dur_ms":4}\n'
    )
    assets = Path(__file__).parents[1] / "src" / "expr_tracker" / "_web"
    assert (assets / "index.html").is_file(), "Build web assets before viewer tests"
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    process = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys; from pathlib import Path; from expr_tracker import _native;"
            "_native.serve(Path(sys.argv[1]),Path(sys.argv[2]),'0.0.0.0',int(sys.argv[3]))",
            str(log),
            str(assets),
            str(port),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    base = f"http://127.0.0.1:{port}"
    try:
        assert b"http://0.0.0.0:" in process.stderr.readline()
        key_line = process.stderr.readline().decode().strip()
        assert key_line.startswith("Access key (username et): ")
        key = key_line.removeprefix("Access key (username et): ")
        assert len(key) >= 43
        authorization = "Basic " + base64.b64encode(f"et:{key}".encode()).decode()

        def authenticated_open(url, **kwargs):
            request = Request(url) if isinstance(url, str) else url
            if not request.has_header("Authorization"):
                request.add_header("Authorization", authorization)
            return raw_urlopen(request, **kwargs)

        monkeypatch.setattr(sys.modules[__name__], "urlopen", authenticated_open)
        deadline = time.monotonic() + 15
        while True:
            if process.poll() is not None:
                stdout, stderr = process.communicate()
                pytest.fail(f"Viewer exited: {stdout.decode()}\n{stderr.decode()}")
            try:
                with urlopen(base + "/api/runs", timeout=1) as response:
                    runs = json.load(response)
                break
            except URLError:
                if time.monotonic() >= deadline:
                    pytest.fail("Viewer did not become responsive")
                time.sleep(0.05)
        yield base, runs[0]["id"], log
    finally:
        process.terminate()
        try:
            process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate(timeout=10)


def fetch(base, endpoint):
    with urlopen(base + endpoint, timeout=10) as response:
        return json.load(response)


def source_history(base, run, sources, mode="sum", endpoint="/api/history/stream", **options):
    query = urlencode({
        "run": run, "files": json.dumps(sources), "aggregation": mode,
        "metrics": json.dumps(["loss"]), "max_points": 64, **options,
    })
    if endpoint == "/api/history":
        return fetch(base, endpoint + "?" + query)
    with urlopen(base + endpoint + "?" + query, timeout=10) as response:
        frames = [json.loads(line) for line in response]
    assert frames[-1]["type"] == "end", frames
    return {
        "x": [x for frame in frames if frame["type"] == "points" for x in frame["x"]],
        "series": [{"values": [y for frame in frames if frame["type"] == "points" for y in frame["ys"][0]]}],
        "total": frames[0]["total"], "warnings": frames[-1]["warnings"],
    }


@pytest.mark.parametrize("endpoint", ["/api/history", "/api/history/stream"])
@pytest.mark.parametrize(("mode", "expected"), [
    ("sum", [None, 4, 8, 8, None, 10]),
    ("mean", [None, 2, 8, 4, None, 10]),
    ("max", [None, 4, 8, 6, None, 10]),
    ("min", [None, 0, 8, 2, None, 10]),
])
def test_source_aggregation_aligns_steps_not_rows_metrics_or_timestamps(viewer, endpoint, mode, expected):
    base, run, log = viewer
    sources = ["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl"]
    (log / sources[0]).write_text(
        '{"_step":-1,"_time":90,"unrelated":99}\n'
        '{"_step":2,"_time":102,"loss":2,"decoy":10000}\n'
        '{"_step":0,"_time":100,"loss":0}\n'
        '{"_step":0,"other":999}\n'
        '{"_step":3,"_time":103,"loss":null}\n'
        '{"_step":4,"_time":104,"loss":NaN}\n'
    )
    (log / sources[1]).write_text(
        '{"_step":2,"_time":1002,"loss":6}\n'
        '{"_step":1,"_time":1001,"loss":8}\n'
        '{"_step":0,"_time":1000,"loss":4}\n'
        '{"_step":3,"_time":1003,"loss":null}\n'
        '{"_step":4,"_time":1004,"loss":10}\n'
    )
    (log / "metrics.trainer-r0.jsonl").write_text('{"_step":0,"_time":-10000,"loss":99999}\n')
    result = source_history(base, run, sources, mode, endpoint)
    assert result["x"] == [-1, 0, 1, 2, 3, 4]
    assert result["series"][0]["values"] == expected
    assert any("non-finite source observations" in warning for warning in result["warnings"])
    relative = source_history(base, run, sources, mode, endpoint, axis="relative", from_step="2", to_step="3")
    assert relative["x"] == [12]
    assert relative["series"][0]["values"] == [expected[3]]
    assert source_history(base, run, sources, mode, endpoint, axis="time", from_step="2", to_step="3")["x"] == [102]


@pytest.mark.parametrize("endpoint", ["/api/history", "/api/history/stream"])
def test_source_aggregation_precedes_sampling_and_preserves_combined_extrema(viewer, endpoint):
    base, run, log = viewer
    sources = ["metrics.rollout-0.jsonl", "metrics.rollout-1.jsonl"]
    for index, source in enumerate(sources):
        (log / source).write_text("".join(json.dumps({
            "_step": step, "loss": (step * 100 + (50000 if step == 123 else 0)) * (1 if index == 0 else -1)
            + (777 if index == 1 and step == 321 else 0),
        }) + "\n" for step in range(501)))
    result = source_history(base, run, sources, endpoint=endpoint)
    assert result["total"] == 501
    assert len(result["x"]) <= 64
    assert 321 in result["x"]
    assert max(result["series"][0]["values"]) == pytest.approx(777)
    assert min(result["series"][0]["values"]) == 0


def test_source_aggregation_reports_overflow_and_rejects_invalid_sources(viewer):
    base, run, log = viewer
    maximum = sys.float_info.max
    sources = [f"metrics.rollout-{index}.jsonl" for index in range(3)]
    for index, source in enumerate(sources):
        (log / source).write_text(json.dumps({"_step": 0, "loss": maximum if index < 2 else -maximum}) + "\n")
    result = source_history(base, run, sources[:2])
    assert result["series"][0]["values"] == [None]
    assert any("numeric range" in warning for warning in result["warnings"])
    assert source_history(base, run, sources[:2], "mean")["series"][0]["values"] == [maximum]
    assert source_history(base, run, sources)["series"][0]["values"] == [maximum]
    for overrides in [
        {"files": "[]"}, {"files": json.dumps([sources[0], sources[0]])},
        {"files": json.dumps(["spans.jsonl"])}, {"files": json.dumps(["../metrics.jsonl"])},
        {"aggregation": "overlay"}, {"file": sources[0]},
    ]:
        query = urlencode({"run": run, "files": json.dumps(sources), "aggregation": "sum", "metrics": '["loss"]', **overrides})
        with urlopen(base + "/api/history/stream?" + query, timeout=10) as response:
            frames = [json.loads(line) for line in response]
        assert frames[-1]["type"] == "error", (overrides, frames)


def test_source_aggregation_ignores_sources_with_only_timestamps_or_other_metrics(viewer):
    base, run, log = viewer
    sources = [f"metrics.trainer-r{rank}.jsonl" for rank in range(3)]
    for source, row in zip(sources, [
        {"_step": 0, "_time": 100, "loss": 3},
        {"_step": 0, "_time": 101},
        {"_step": 0, "_time": 102, "decoy": 9000},
    ], strict=True):
        (log / source).write_text(json.dumps(row) + "\n")
    result = source_history(base, run, sources, "mean")
    assert result["series"][0]["values"] == [3]
    assert any("2 selected sources have no recorded values" in warning for warning in result["warnings"])


@pytest.mark.parametrize("endpoint", ["/api/history", "/api/history/stream"])
def test_relative_time_uses_each_sources_first_valid_timestamp(viewer, endpoint):
    base, run, log = viewer
    sources = {
        "metrics.elapsed.jsonl": 1_700_000_000,
        "metrics.other.jsonl": 1_800_000_000,
    }

    def history(source, **options):
        query = urlencode({
            "run": run, "file": source, "metrics": json.dumps(["loss"]),
            "axis": "relative", "max_points": 64, **options,
        })
        if endpoint == "/api/history":
            return fetch(base, endpoint + "?" + query)["x"]
        with urlopen(base + endpoint + "?" + query, timeout=10) as response:
            frames = [json.loads(line) for line in response]
        assert frames[-1]["type"] == "end", frames
        return [x for frame in frames if frame["type"] == "points" for x in frame["x"]]

    for source, start in sources.items():
        (log / source).write_text(
            '{"_step":-1,"_time":null,"loss":99}\n'
            + json.dumps({"_step": 0, "_time": start, "unrelated": 1}) + "\n"
            + "".join(json.dumps({
                "_step": step, "_time": start + step * 0.5, "loss": step,
            }) + "\n" for step in range(1, 200))
        )
        xs = history(source)
        assert xs[0] == 0
        assert xs[-1] == 99.5
        assert len(xs) <= 64
        assert history(source, from_step="100", to_step="103") == [50, 50.5, 51]
        with (log / source).open("a") as output:
            output.write(json.dumps({"_step": 200, "_time": start + 100, "loss": 0}) + "\n")
        assert history(source)[-1] == 100
        assert history(source, axis="time", from_step="100", to_step="103") == [
            start + 50, start + 50.5, start + 51,
        ]
    (log / "metrics.missing.jsonl").write_text('{"_step":0,"loss":1}\n')
    assert history("metrics.missing.jsonl") == []


def test_packaged_native_server_serves_assets_and_segmented_history(viewer):
    base, run, _ = viewer
    with urlopen(base, timeout=10) as response:
        assert "Experiment tracker" in response.read().decode()
        assert response.headers["X-Content-Type-Options"] == "nosniff"
    detail = fetch(base, f"/api/run?run={run}")
    assert detail["rows"] == 3
    assert detail["metrics"] == ["accuracy", "huge", "loss"]
    assert detail["config"]["config.json"]["lr"] == 0.001
    history = fetch(
        base, f"/api/history?run={run}&metrics=%5B%22loss%22%5D&max_points=64"
    )
    assert history["x"] == [0, 1, 2]
    assert history["series"][0]["values"] == [1, None, 0.5]
    assert history["series"][0]["nonfinite"] == 1
    rows = fetch(base, f"/api/records?run={run}")["records"]
    patched = next(row for row in rows if row["_step"] == 0)
    assert patched["loss"] == 1
    assert patched["accuracy"] == 0.9
    assert patched["huge"] == {"$et.integer": "9007199254740993"}


def test_viewer_follows_append_and_rotation_without_reading_torn_rows(viewer):
    base, run, log = viewer
    fetch(base, f"/api/run?run={run}")
    active = log / "metrics.jsonl.parts" / "00000001.jsonl"
    with active.open("a") as output:
        output.write('{"_step":3,"_time":5,"loss":0.25')
    assert fetch(base, f"/api/run?run={run}")["rows"] == 3
    with active.open("a") as output:
        output.write("}\n")
    assert fetch(base, f"/api/run?run={run}")["rows"] == 4
    (active.parent / "00000002.jsonl").write_text(
        '{"_step":4,"_time":6,"loss":0.125}\n'
    )
    assert fetch(base, f"/api/run?run={run}")["rows"] == 5
    active.write_text('{"_step":2,"_time":3,"loss":0.7}\n')
    assert fetch(base, f"/api/run?run={run}")["rows"] == 4


def test_record_pagination_and_explicit_source_selection(viewer):
    base, run, _ = viewer
    first = fetch(base, f"/api/records?run={run}&limit=1")
    assert len(first["records"]) == 1
    assert first["next"] is not None
    second = fetch(base, f"/api/records?run={run}&limit=1&before={first['next']}")
    assert first["records"][0]["_step"] != second["records"][0]["_step"]
    with pytest.raises(HTTPError) as denied:
        fetch(base, f"/api/records?run={run}&file=../../outside.jsonl")
    assert denied.value.code == 404


def test_viewer_rejects_invalid_query_bounds_and_cross_origin(viewer):
    base, run, _ = viewer
    with pytest.raises(HTTPError) as invalid:
        fetch(
            base, f"/api/history?run={run}&metrics=%5B%22loss%22%5D&from_step=2&to_step=1"
        )
    assert invalid.value.code == 400
    request = Request(base + "/api/runs", headers={"Origin": "https://outside.example"})
    with pytest.raises(HTTPError) as denied, urlopen(request, timeout=10):
        pass
    assert denied.value.code == 403


def test_native_viewer_rejects_invalid_binding(tmp_path):
    with pytest.raises(ValueError, match="IP address"):
        _native.serve(tmp_path, tmp_path, "invalid-host", 9110)


def test_span_events_are_not_merged_and_step_ranges_apply(viewer):
    base, run, _ = viewer
    rows = fetch(base, f"/api/records?run={run}&file=spans.jsonl")["records"]
    assert len(rows) == 3
    ranged = fetch(
        base,
        f"/api/records?run={run}&file=spans.jsonl&from_step=0&to_step=1",
    )["records"]
    assert {row["name"] for row in ranged} == {"first", "second"}


def test_server_directory_browser_lists_only_directories_and_canonicalizes(viewer):
    base, _, log = viewer
    root = log.parents[1]
    (root / ".hidden").mkdir()
    (root / "ordinary.txt").write_text("not a directory")
    listing = fetch(base, "/api/directories?" + urlencode({"path": str(root)}))
    assert listing["path"] == str(root.resolve())
    assert listing["parent"] == str(root.parent.resolve())
    assert [entry["name"] for entry in listing["directories"]] == [".hidden", "project"]
    nested = fetch(base, "/api/directories?" + urlencode({"path": "../run"}))
    assert nested["path"] == str(log.resolve())
    assert fetch(base, "/api/root")["path"] == str(log.resolve())


def test_request_scoped_roots_do_not_conflict_across_concurrent_pages(viewer, tmp_path_factory):
    base, original, log = viewer
    other = tmp_path_factory.mktemp("other-viewer-root")
    # Match the relative name in the original root to catch run-ID collisions.
    other_run = other / "project" / "run"
    other_run.mkdir(parents=True)
    (other_run / "metrics.jsonl").write_text('{"_step":9,"_time":10,"other":42}\n')
    (other_run / "config.json").write_text('{"other":true}')
    root_query = urlencode({"root": str(other_run)})
    remote = fetch(base, "/api/runs?" + root_query)[0]
    assert remote["id"] != original
    assert fetch(base, "/api/directories?" + urlencode({"path": str(other)}))["path"] == str(other)

    def query(at):
        if at % 2:
            args = {"root": str(other_run), "run": remote["id"]}
            expected = "other"
        else:
            args = {"run": original}
            expected = "loss"
        assert expected in fetch(base, "/api/run?" + urlencode(args))["metrics"]
        assert fetch(base, "/api/records?" + urlencode(args))["records"]
        history = fetch(base, "/api/history?" + urlencode({**args, "metrics": json.dumps([expected])}))
        assert history["series"][0]["metric"] == expected
        fetch(base, "/api/runs" + ("?" + root_query if at % 2 else ""))

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(query, range(32)))
    assert fetch(base, "/api/root")["path"] == str(log)
    with pytest.raises(HTTPError) as wrong_scope:
        fetch(base, "/api/run?" + urlencode({"run": remote["id"]}))
    assert wrong_scope.value.code == 404


@pytest.mark.parametrize("endpoint,param", [("/api/directories", "path"), ("/api/root", "root"), ("/api/runs", "root")])
def test_server_directory_errors_are_explicit(viewer, endpoint, param):
    base, _, log = viewer
    for path, code in [("", 400), (str(log / "absent"), 404), (str(log / "metrics.jsonl"), 400)]:
        with pytest.raises(HTTPError) as error:
            fetch(base, endpoint + "?" + urlencode({param: path}))
        assert error.value.code == code
        assert json.load(error.value)["error"]


@pytest.mark.parametrize("endpoint", ["/api/directories", "/api/root", "/api/runs"])
def test_directory_endpoints_preserve_origin_guard(viewer, endpoint):
    base, _, _ = viewer
    with pytest.raises(HTTPError) as denied, urlopen(Request(base + endpoint, headers={"Origin": "https://untrusted.example"}), timeout=10):
        pass
    assert denied.value.code == 403


@pytest.mark.parametrize("endpoint", ["/api/root", "/api/directories", "/api/runs", "/api/run", "/api/history", "/api/history/stream", "/api/records", "/api/session"])
@pytest.mark.parametrize("headers", [{}, {"Authorization": "Basic wrong-key"}])
def test_all_viewer_routes_require_the_random_key(viewer, endpoint, headers):
    base, _, _ = viewer
    with pytest.raises(HTTPError) as denied:
        raw_urlopen(Request(base + endpoint, headers=headers), timeout=10)
    assert denied.value.code == 401
    assert denied.value.headers["WWW-Authenticate"] is None


def test_login_shell_is_public_but_data_is_not(viewer):
    base, _, _ = viewer
    with raw_urlopen(base, timeout=10) as response:
        assert response.status == 200
        assert "Experiment tracker" in response.read().decode()
        assert response.headers.get("WWW-Authenticate") is None


def test_directory_aliases_and_escaped_segments(viewer, tmp_path_factory):
    base, run, log = viewer
    outside = tmp_path_factory.mktemp("viewer-segment-outside")
    alias = log.parents[1] / "alias"
    try:
        alias.symlink_to(outside, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("Directory symlinks are unavailable")
    listing = fetch(base, "/api/directories?" + urlencode({"path": str(log.parents[1])}))
    assert "alias" in [entry["name"] for entry in listing["directories"]]
    assert fetch(base, "/api/directories?" + urlencode({"path": str(alias)}))["path"] == str(outside)
    segment = outside / "segment.jsonl"
    segment.write_text('{"_step":5,"outside":true}\n')
    escaped = log / "metrics.jsonl.parts" / "00000002.jsonl"
    escaped.symlink_to(segment)
    with pytest.raises(HTTPError) as denied:
        fetch(base, "/api/run?" + urlencode({"run": run}))
    assert denied.value.code == 403


@pytest.mark.skipif(os.name != "posix", reason="POSIX directory permissions")
def test_directory_permission_denied_is_not_an_empty_listing(viewer):
    if os.geteuid() == 0:
        pytest.skip("Root bypasses directory permission checks")
    base, _, log = viewer
    denied_path = log.parents[1] / "unreadable"
    denied_path.mkdir()
    denied_path.chmod(0)
    try:
        with pytest.raises(HTTPError) as error:
            fetch(base, "/api/directories?" + urlencode({"path": str(denied_path)}))
        assert error.value.code == 403
        assert "Cannot access server directory" in json.load(error.value)["error"]
    finally:
        denied_path.chmod(0o700)


def test_runs_only_load_the_explicit_directory_without_recursion(viewer):
    base, run, log = viewer
    for parent in (log.parent, log.parents[1]):
        assert fetch(base, "/api/runs?" + urlencode({"root": str(parent)})) == []
    assert fetch(base, "/api/runs?" + urlencode({"root": str(log)}))[0]["id"] == run
    child = log / "nested-run"
    child.mkdir()
    (child / "metrics.jsonl").write_text('{"_step":0,"nested":1}\n')
    assert len(fetch(base, "/api/runs")) == 1
    nested = fetch(base, "/api/runs?" + urlencode({"root": str(child)}))
    assert len(nested) == 1
    assert nested[0]["id"] != run


def test_metadata_only_does_not_require_valid_config_sidecars(viewer):
    base, run, log = viewer
    (log / "config.json").write_text("invalid JSON")
    data = fetch(base, f"/api/run?run={run}&metadata_only=true")
    assert data["config"] == {}
    assert data["rows"] == 3
    with pytest.raises(HTTPError):
        fetch(base, f"/api/run?run={run}")


def test_run_identity_uses_tracker_metadata_and_refreshes_its_cache(viewer):
    base, run, log = viewer
    (log / "config.json").unlink()
    config = log / "config.trainer-r0.json"
    config.write_text(json.dumps({"tracker": {"name": "actual-training-run", "project": "research"}}))
    listed = fetch(base, "/api/runs")[0]
    assert listed["id"] == run
    assert listed["name"] == "actual-training-run"
    assert listed["project"] == "research"
    assert fetch(base, f"/api/run?run={run}&metadata_only=true")["run"]["name"] == "actual-training-run"
    config.write_text(json.dumps({"tracker": {"name": "renamed-training-run", "project": "another-project"}}))
    assert fetch(base, "/api/runs")[0]["name"] == "renamed-training-run"
    (log / "config.json").write_text(json.dumps({"tracker": {"name": "primary-name"}}))
    assert fetch(base, "/api/runs")[0]["name"] == "primary-name"
    (log / "config.json").write_text("not JSON")
    assert fetch(base, f"/api/run?run={run}&metadata_only=true")["run"]["name"] == log.name


def test_stream_preserves_6001_points_for_120_metrics_in_bounded_frames(viewer):
    base, run, log = viewer
    metrics = [f"train/m{i:03}" for i in range(120)]
    with (log / "metrics.jsonl").open("w") as output:
        for step in range(6001):
            row = {"_step": step, "_time": step + 1, **{metric: step + i for i, metric in enumerate(metrics)}}
            if step == 10:
                row[metrics[0]] = float("nan")
            output.write(json.dumps(row) + "\n")
    args = urlencode({"run": run, "metrics": json.dumps(metrics), "max_points": 10000})
    with urlopen(base + "/api/history/stream?" + args, timeout=30) as response:
        assert response.headers["Content-Type"] == "application/x-ndjson"
        start = json.loads(response.readline())
        assert start["type"] == "start"
        assert start["metrics"] == metrics
        assert start["total"] == 6001
        frames = [json.loads(line) for line in response]
    assert frames[-1]["type"] == "end"
    assert frames[-1]["nonfinite"][0] == 1
    chunks = frames[:-1]
    assert all(frame["type"] == "points" and len(frame["x"]) <= 256 for frame in chunks)
    assert [x for frame in chunks for x in frame["x"]] == list(range(6001))
    assert all(len(frame["ys"]) == 120 for frame in chunks)
    assert [y for frame in chunks for y in frame["ys"][119]] == list(range(119, 6120))
    # Disconnecting an early reader must release the per-log query lock.
    with urlopen(base + "/api/history/stream?" + args, timeout=10) as response:
        assert json.loads(response.readline())["type"] == "start"
    assert fetch(base, f"/api/run?run={run}&metadata_only=true")["rows"] == 6001


def test_stream_reports_query_failures_and_validates_limits(viewer):
    base, run, _ = viewer
    for args in ({"metrics": "[]"}, {"metrics": '["loss"]', "max_points": 20001}):
        with pytest.raises(HTTPError) as failed:
            fetch(base, "/api/history/stream?" + urlencode({"run": run, **args}))
        assert failed.value.code == 400
    args = urlencode({"run": run, "metrics": '["loss"]', "file": "missing.jsonl"})
    with urlopen(base + "/api/history/stream?" + args, timeout=10) as response:
        assert json.loads(response.readline())["type"] == "error"


def test_persisted_login_and_logout_survive_server_restarts(tmp_path):
    assets = Path(__file__).parents[1] / "src" / "expr_tracker" / "_web"
    auth_file = tmp_path / "private" / "auth.json"
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    process = None

    def start():
        nonlocal process
        process = subprocess.Popen(
            [sys.executable, "-c",
             "import sys; from pathlib import Path; from expr_tracker import _native;"
             "_native.serve(Path(sys.argv[1]),Path(sys.argv[2]),'127.0.0.1',int(sys.argv[3]),auth_file=Path(sys.argv[4]))",
             str(tmp_path), str(assets), str(port), str(auth_file)],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        assert b"Experiment viewer:" in process.stderr.readline()
        line = process.stderr.readline().decode().strip()
        assert line.startswith("Access key (username et): ")
        return line.removeprefix("Access key (username et): ")

    def stop():
        if process and process.poll() is None:
            process.terminate()
            try:
                process.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate(timeout=10)

    try:
        key = start()
        request = Request(base + "/api/login", data=json.dumps({"key": key}).encode(),
                          headers={"Content-Type": "application/json"})
        with raw_urlopen(request, timeout=10) as response:
            cookie = response.headers["Set-Cookie"]
            assert "Max-Age=2592000" in cookie
            cookie = cookie.split(";")[0]
        if os.name == "posix":
            assert auth_file.stat().st_mode & 0o777 == 0o600
        stop()
        assert start() == key
        with raw_urlopen(Request(base + "/api/session", headers={"Cookie": cookie}), timeout=10) as response:
            assert json.load(response)["authenticated"]
        with raw_urlopen(Request(base + "/api/logout", method="POST", headers={"Cookie": cookie}), timeout=10) as response:
            assert response.status == 204
        stop()
        assert start() == key
        with pytest.raises(HTTPError) as expired:
            raw_urlopen(Request(base + "/api/session", headers={"Cookie": cookie}), timeout=10)
        assert expired.value.code == 401
    finally:
        stop()
