"""The full CLI surface: every command, every format, and their error paths."""

import json
import os

import pytest
from click.testing import CliRunner

from expr_tracker import cli
from expr_tracker.history import HistoryStore


@pytest.fixture
def runner(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(os, "environ", os.environ.copy())
    return CliRunner()


@pytest.fixture
def run_dir(tmp_path):
    """A finished run with predictable metrics."""
    store = HistoryStore()
    store.init(project="p", name="r", dir=str(tmp_path))
    for step in range(10):
        payload = {"loss": 1.0 / (step + 1), "lr": 0.1}
        if step % 3 == 0:
            payload["eval/acc"] = step / 10
        store.log(payload)
    store.finish()
    return str(store.log_dir)


def invoke(runner, *args):
    result = runner.invoke(cli.main, list(args))
    assert result.exit_code == 0, result.output
    return result.output


def test_serve_preserves_azure_uri(runner, monkeypatch, tmp_path):
    from expr_tracker import _native

    received = []
    monkeypatch.setattr(_native, "serve", lambda *args, **kwargs: received.append(args))
    invoke(
        runner, "serve", "--root", "az://account/container/run",
        "--auth-file", str(tmp_path / "auth.json"),
    )
    assert received[0][0] == "az://account/container/run"


# ------------------------------------------------------------------ history


@pytest.fixture
def streamed_run_dir(tmp_path):
    """A run written only by named streams, as separate processes produce."""
    for stream, metric in (("data", "produce/rows"), ("train", "loss")):
        store = HistoryStore()
        store.init(
            project="p",
            name="s",
            dir=str(tmp_path),
            stream=stream,
        )
        for step in range(4):
            store.log({metric: float(step)})
        store.finish()
    return str(store.log_dir)


def test_history_reads_a_named_stream(runner, streamed_run_dir):
    output = invoke(runner, "history", streamed_run_dir, "--stream", "data", "-n", "-1")
    assert "produce/rows" in output.splitlines()[0]
    assert len(output.strip().splitlines()) == 6  # header, rule, four rows


def test_history_streams_are_read_apart(runner, streamed_run_dir):
    data = invoke(runner, "history", streamed_run_dir, "--stream", "data", "-n", "-1")
    train = invoke(runner, "history", streamed_run_dir, "--stream", "train", "-n", "-1")
    assert "loss" not in data and "produce/rows" not in train


def test_history_default_stream_is_the_unnamed_one(runner, run_dir):
    assert invoke(
        runner, "history", run_dir, "--stream", "default", "-n", "2"
    ) == invoke(runner, "history", run_dir, "-n", "2")


def test_history_says_what_streams_exist(runner, streamed_run_dir):
    """Asking for the unnamed producer of a stream-only run must be actionable."""
    result = runner.invoke(cli.main, ["history", streamed_run_dir])
    assert result.exit_code != 0
    assert "metrics.data.jsonl" in str(result.exception)


def test_history_table_is_the_default(runner, run_dir):
    output = invoke(runner, "history", run_dir, "-n", "3")
    lines = output.strip().splitlines()
    assert "_step" in lines[0] and "loss" in lines[0]
    assert set(lines[1]) <= {"-", " "}  # the rule under the header
    assert len(lines) == 5  # header, rule, three rows


def test_history_json_round_trips(runner, run_dir):
    rows = json.loads(
        invoke(runner, "history", run_dir, "-n", "-1", "--format", "json")
    )
    assert [r["_step"] for r in rows] == list(range(10))
    assert rows[0]["lr"] == 0.1


def test_history_csv_has_a_header_and_one_line_per_step(runner, run_dir):
    output = invoke(runner, "history", run_dir, "-n", "4", "--format", "csv")
    lines = output.strip().splitlines()
    assert lines[0].startswith("_step,")
    assert len(lines) == 5


def test_history_can_select_metrics(runner, run_dir):
    output = invoke(
        runner, "history", run_dir, "-n", "-1", "--format", "csv", "--metrics", "loss"
    )
    header = output.strip().splitlines()[0]
    assert header == "_step,_time,loss"
    assert "lr" not in output


def test_history_accepts_several_metrics(runner, run_dir):
    output = invoke(
        runner, "history", run_dir, "--format", "csv", "--metrics", "loss,lr"
    )
    assert output.strip().splitlines()[0] == "_step,_time,loss,lr"


def test_history_step_range_is_end_exclusive(runner, run_dir):
    rows = json.loads(
        invoke(runner, "history", run_dir, "--step-range", "2:5", "--format", "json")
    )
    assert [r["_step"] for r in rows] == [2, 3, 4]


@pytest.mark.parametrize(
    ("spec", "expected"),
    [(":3", [0, 1, 2]), ("7:", [7, 8, 9]), (":", list(range(10)))],
)
def test_history_open_ended_step_ranges(runner, run_dir, spec, expected):
    rows = json.loads(
        invoke(runner, "history", run_dir, "--step-range", spec, "--format", "json")
    )
    assert [r["_step"] for r in rows] == expected


def test_history_reads_a_file_as_well_as_a_directory(runner, run_dir):
    from pathlib import Path

    path = str(Path(run_dir) / "metrics.jsonl")
    assert json.loads(invoke(runner, "history", path, "--format", "json"))


def test_history_handles_sparse_metrics(runner, run_dir):
    output = invoke(runner, "history", run_dir, "-n", "-1", "--format", "csv")
    header, *rows = output.strip().splitlines()
    assert "eval/acc" in header
    assert rows[1].endswith(",")  # step 1 has no eval/acc, so the cell is empty


def test_history_of_an_empty_selection_is_not_an_error(runner, run_dir):
    output = invoke(runner, "history", run_dir, "-n", "0", "--format", "json")
    assert json.loads(output) == []


@pytest.mark.parametrize("spec", ["abc", "1:2:3", "x:y", "1-2"])
def test_history_rejects_a_malformed_step_range(runner, run_dir, spec):
    result = runner.invoke(cli.main, ["history", run_dir, "--step-range", spec])
    assert result.exit_code != 0


def test_history_rejects_a_missing_run(runner, tmp_path):
    result = runner.invoke(cli.main, ["history", str(tmp_path / "nope")])
    assert result.exit_code != 0
    assert "does not exist" in result.output.lower()


def test_history_rejects_an_unknown_format(runner, run_dir):
    result = runner.invoke(cli.main, ["history", run_dir, "--format", "xml"])
    assert result.exit_code != 0


def test_history_of_a_directory_without_metrics(runner, tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    result = runner.invoke(cli.main, ["history", str(empty)])
    assert result.exit_code != 0


# ------------------------------------------------------------------ alert


@pytest.fixture
def channel(monkeypatch):
    """Route the process-wide dispatcher into a list."""
    from expr_tracker.alerts import configure_alert, reset_alert_config

    received: list = []
    configure_alert(
        channels=[
            {
                "type": "callable",
                "name": "c",
                "options": {"handler": received.append},
                "policy": {
                    "async_send": False,
                    "dedup_window": 0,
                    "rate_limit_per_minute": None,
                },
            }
        ]
    )
    yield received
    reset_alert_config()


def test_alert_sends_a_message(runner, channel):
    invoke(runner, "alert", "training diverged")
    assert len(channel) == 1
    assert channel[0].text == "training diverged"
    assert channel[0].title == "Alert"
    assert channel[0].level.value == "info"


def test_alert_accepts_a_title_and_level(runner, channel):
    invoke(runner, "alert", "gpu on fire", "--title", "Node 3", "--level", "critical")
    assert channel[0].title == "Node 3"
    assert channel[0].level.value == "critical"


def test_alert_can_target_named_channels(runner, channel):
    invoke(runner, "alert", "hello", "--channel", "c")
    assert len(channel) == 1
    invoke(runner, "alert", "hello", "--channel", "does-not-exist")
    assert len(channel) == 1  # unknown channel, nothing sent, still exit 0


def test_alert_rejects_an_unknown_level(runner, channel):
    result = runner.invoke(cli.main, ["alert", "x", "--level", "nonsense"])
    assert result.exit_code != 0


def test_alert_without_a_message_fails(runner, channel):
    assert runner.invoke(cli.main, ["alert"]).exit_code != 0


def test_alert_loads_dotenv_before_resolving_channels(runner, monkeypatch, tmp_path):
    from expr_tracker.alerts import load_config

    monkeypatch.delenv("ET_LARK_WEBHOOK_URL", raising=False)
    monkeypatch.delenv("ET_ALERT_CONFIG", raising=False)
    (tmp_path / ".env").write_text(
        '# Alert settings\nexport ET_LARK_WEBHOOK_URL="https://example.test/hook"\n',
        encoding="utf-8",
    )
    configs = []
    monkeypatch.setattr(
        cli, "send_alert", lambda **kwargs: configs.append(load_config())
    )

    invoke(runner, "alert", "hello")

    assert any(
        c.type == "lark" and c.resolve_url() == "https://example.test/hook"
        for c in configs[0].channels
    )


@pytest.mark.parametrize("existing", ["from-shell", ""])
def test_alert_dotenv_preserves_existing_environment(
    runner, channel, monkeypatch, tmp_path, existing
):
    monkeypatch.setenv("ET_TEST_DOTENV", existing)
    (tmp_path / ".env").write_text("ET_TEST_DOTENV=from-file\n", encoding="utf-8")

    invoke(runner, "alert", "hello")

    assert os.environ["ET_TEST_DOTENV"] == existing
    assert len(channel) == 1


def test_alert_does_not_search_parent_dotenv(runner, channel, monkeypatch, tmp_path):
    monkeypatch.delenv("ET_TEST_DOTENV", raising=False)
    (tmp_path / ".env").write_text("ET_TEST_DOTENV=parent\n", encoding="utf-8")
    child = tmp_path / "child"
    child.mkdir()
    monkeypatch.chdir(child)

    invoke(runner, "alert", "hello")

    assert "ET_TEST_DOTENV" not in os.environ
    assert len(channel) == 1


def test_alert_can_skip_dotenv(runner, channel, monkeypatch, tmp_path):
    monkeypatch.delenv("ET_TEST_DOTENV", raising=False)
    (tmp_path / ".env").write_text("ET_TEST_DOTENV=from-file\n", encoding="utf-8")

    invoke(runner, "alert", "hello", "--no-dotenv")

    assert "ET_TEST_DOTENV" not in os.environ
    assert len(channel) == 1


def test_alert_reports_unreadable_dotenv(runner, channel, tmp_path):
    (tmp_path / ".env").mkdir()

    result = runner.invoke(cli.main, ["alert", "hello"])

    assert result.exit_code != 0
    assert "Could not read .env" in result.output
    assert not channel


def test_other_commands_do_not_load_dotenv(runner, monkeypatch, tmp_path):
    monkeypatch.delenv("ET_TEST_DOTENV", raising=False)
    (tmp_path / ".env").write_text("ET_TEST_DOTENV=from-file\n", encoding="utf-8")

    invoke(runner, "rules", "explain", "loss > 1")

    assert "ET_TEST_DOTENV" not in os.environ


# ------------------------------------------------------------------ rules


def test_rules_explain_shows_the_parse(runner):
    output = invoke(runner, "rules", "explain", "mean(loss[20]) > 1 => error: high")
    assert "condition : mean(loss[20]) > 1" in output
    assert "level     : error" in output
    assert "message   : high" in output
    assert "metrics   : loss" in output
    assert "functions : mean" in output


def test_rules_explain_normalises_the_legacy_comma_form(runner):
    output = invoke(runner, "rules", "explain", "diff(m1)>50 | m1 > 5, warn, m1 bad")
    assert "level     : warning" in output
    assert "message   : m1 bad" in output
    assert "m1" in output


def test_rules_explain_reports_no_functions(runner):
    output = invoke(runner, "rules", "explain", "loss > 1")
    assert "functions : -" in output


@pytest.mark.parametrize(
    "expression", ["loss >", "((", "unknown_fn(loss) > 1", "loss[abc] > 1"]
)
def test_rules_explain_rejects_bad_expressions(runner, expression):
    result = runner.invoke(cli.main, ["rules", "explain", expression])
    assert result.exit_code != 0


def test_rules_test_replays_history(runner, run_dir):
    output = invoke(
        runner, "rules", "test", "loss > 0.3 => warning: high", "--run", run_dir
    )
    assert "replayed 10 steps" in output
    assert "alert(s)" in output
    assert "step=" in output


def test_rules_test_reports_no_alerts(runner, run_dir):
    output = invoke(
        runner, "rules", "test", "loss > 1000 => warning: never", "--run", run_dir
    )
    assert "replayed 10 steps, 0 alert(s)" in output


def test_rules_test_can_limit_the_replay(runner, run_dir):
    output = invoke(
        runner, "rules", "test", "loss > 0 => warning: x", "--run", run_dir, "-n", "3"
    )
    assert "replayed 3 steps" in output


def test_rules_test_supports_window_functions(runner, run_dir):
    output = invoke(
        runner,
        "rules",
        "test",
        "diff(loss[2]) < 0 => warning: falling",
        "--run",
        run_dir,
    )
    assert "replayed 10 steps" in output


def test_rules_test_requires_a_run(runner):
    assert runner.invoke(cli.main, ["rules", "test", "loss > 1"]).exit_code != 0


def test_rules_test_rejects_a_missing_run(runner, tmp_path):
    result = runner.invoke(
        cli.main, ["rules", "test", "loss > 1", "--run", str(tmp_path / "nope")]
    )
    assert result.exit_code != 0


# ------------------------------------------------------------------ shell


def test_help_lists_every_command(runner):
    output = invoke(runner, "--help")
    for command in ("alert", "history", "rules"):
        assert command in output


def test_rules_help_lists_subcommands(runner):
    output = invoke(runner, "rules", "--help")
    assert "explain" in output and "test" in output


def test_an_unknown_command_fails(runner):
    assert runner.invoke(cli.main, ["nope"]).exit_code != 0


# ------------------------------------------------------------------ trace ranges


@pytest.mark.parametrize(
    ("option", "spec"),
    [
        ("--time-range", "abc"),
        ("--time-range", "1"),
        ("--time-range", "1:2:3"),
        ("--time-range", "nan:2"),
        ("--time-range", ":inf"),
        ("--time-range", "-inf:"),
        ("--time-range", "1e999:"),
        ("--step-range", "1"),
        ("--step-range", "1.5:2"),
        ("--step-range", "x:y"),
        ("--step-range", "1:2:3"),
    ],
)
def test_trace_range_errors_are_actionable(runner, tmp_path, option, spec):
    output = tmp_path / "out.json"
    result = runner.invoke(
        cli.main, ["trace", str(tmp_path), "-o", str(output), option, spec]
    )
    assert result.exit_code == 2
    assert option in result.output and "start:end" in result.output
    assert not output.exists()


@pytest.mark.parametrize(
    ("spec", "expected"),
    [
        ("100.5:102", 2),
        (":100.5", 1),
        ("102:", 2),
        (":", 3),
        ("102:102", 0),
        ("103:102", 0),
    ],
)
def test_trace_accepts_epoch_time_ranges_and_combines_step_filter(
    runner, tmp_path, spec, expected
):
    source = tmp_path / "spans.jsonl"
    records = [
        {"start": 100, "dur_ms": 1000, "_step": 0},
        {"start": 101, "dur_ms": 2000, "_step": 0},
        {"start": 103, "dur_ms": 500, "_step": 1},
        {"start": 104, "dur_ms": 500, "_step": 0},
    ]
    source.write_text("".join(json.dumps(record) + "\n" for record in records))
    output = tmp_path / "out.json"
    result = invoke(
        runner,
        "trace",
        str(source),
        "-o",
        str(output),
        "--time-range",
        spec,
        "--step-range",
        "0:1",
    )
    assert f"wrote {expected} span(s)" in result
    assert (
        len(
            [
                event
                for event in json.loads(output.read_text())["traceEvents"]
                if event["ph"] == "X"
            ]
        )
        == expected
    )


def test_trace_help_describes_absolute_overlap_filter(runner):
    output = invoke(runner, "trace", "--help")
    assert "--time-range" in output
    assert "epoch seconds" in output
    assert "overlapping spans" in " ".join(output.split())
    assert "--temp-dir" in output


def test_trace_forwards_the_spool_directory(runner, tmp_path, monkeypatch):
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    seen = []

    def export(*args, **kwargs):
        seen.append(kwargs["temp_dir"])
        return 0

    monkeypatch.setattr(cli, "write_trace", export)
    assert "wrote 0 span(s)" in invoke(
        runner, "trace", str(tmp_path), "--temp-dir", str(scratch)
    )
    assert seen == [scratch]


@pytest.mark.parametrize("exists_as_file", [False, True])
def test_trace_rejects_invalid_spool_directories(runner, tmp_path, exists_as_file):
    scratch = tmp_path / "scratch"
    if exists_as_file:
        scratch.write_text("not a directory")
    result = runner.invoke(
        cli.main, ["trace", str(tmp_path), "--temp-dir", str(scratch)]
    )
    assert result.exit_code == 2
    assert "--temp-dir" in result.output


@pytest.mark.parametrize("failure", [OSError("permission denied"), ValueError("bad timestamps")])
def test_trace_export_errors_are_actionable(runner, tmp_path, monkeypatch, failure):
    def export(*args, **kwargs):
        raise failure

    monkeypatch.setattr(cli, "write_trace", export)
    result = runner.invoke(cli.main, ["trace", str(tmp_path)])
    assert result.exit_code == 1
    assert "Trace export failed" in result.output
    assert str(failure) in result.output


def test_trace_sqlite_storage_failure_is_actionable(runner, tmp_path, monkeypatch):
    import sqlite3

    def export(*args, **kwargs):
        raise sqlite3.OperationalError("database or disk is full")

    monkeypatch.setattr(cli, "write_trace", export)
    result = runner.invoke(cli.main, ["trace", str(tmp_path)])
    assert result.exit_code == 1
    assert "database or disk is full" in result.output
