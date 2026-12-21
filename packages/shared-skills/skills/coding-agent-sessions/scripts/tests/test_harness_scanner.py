# /// script
# requires-python = ">=3.11"
# dependencies = ["pytest"]
# ///
# --- How to run ---
# uv run --with pytest pytest scripts/tests/test_harness_scanner.py -v
# pyright: reportImplicitRelativeImport=false, reportMissingImports=false
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent_sessions import scanners
from agent_sessions.jsonio import as_map, parse_json_text
from agent_sessions.transcript import existing
from agent_sessions.types import JsonMap

SKILL_ROOT = Path(__file__).resolve().parents[2]
HARNESS = frozenset({"omo-harness"})


def _write_thread(state: Path, thread: str, message: str, harness: str = "codex") -> None:
    folder = state / "threads" / thread
    turn = folder / "turns" / "t0001"
    turn.mkdir(parents=True)
    _ = (folder / "thread.json").write_text(
        json.dumps({"thread": thread, "harness": harness, "surface": "exec", "cwd": "/tmp/work", "created_at": "2026-12-01T00:00:00Z"})
    )
    _ = (turn / "request.json").write_text(json.dumps({"message": message}))
    _ = (turn / "result.json").write_text(json.dumps({"usage": {"input_tokens": 7}, "cost_usd": 0.5}))


def _isolate(monkeypatch: pytest.MonkeyPatch, home: Path) -> None:
    monkeypatch.setattr(Path, "home", lambda: home)
    monkeypatch.delenv("FAP_DRIVERS_STATE", raising=False)
    monkeypatch.delenv("OMO_HARNESS_STATE", raising=False)


def _state(home: Path, name: str) -> Path:
    return home / ".local" / "state" / name


def _ids(roots: tuple[Path, ...] = ()) -> list[str]:
    return sorted(item.id for item in scanners.scan(HARNESS, roots, 2))


def test_harness_aliases_resolve_to_the_registered_source() -> None:
    assert "omo-harness" in scanners.DEFAULT_PLATFORMS
    assert scanners.PLATFORM_ALIASES["harness"] == "omo-harness"
    assert scanners.PLATFORM_ALIASES["fap-drivers"] == "omo-harness"


def test_thread_in_the_old_folder_alone_is_found_through_the_fap_drivers_alias(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate(monkeypatch, tmp_path)
    _write_thread(_state(tmp_path, "omo-harness"), "th-old", "old layout")

    found = scanners.scan(frozenset({"fap-drivers"}), (), 2)

    assert [(item.platform, item.id) for item in found] == [("omo-harness", "th-old")]
    assert found[0].first_user_message == "old layout"
    assert found[0].agent == "codex/exec"
    assert found[0].usage == {"turn_count": 1, "input_tokens": 7, "cost_total": 0.5}


def test_renamed_folder_and_old_omo_agy_folder_are_both_read(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate(monkeypatch, tmp_path)
    _write_thread(_state(tmp_path, "fap-drivers"), "th-new", "new layout")
    _write_thread(_state(tmp_path, "omo-agy"), "th-agy", "oldest layout")

    assert _ids() == ["th-agy", "th-new"]


def test_old_path_symlinked_to_the_renamed_folder_is_scanned_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate(monkeypatch, tmp_path)
    renamed = _state(tmp_path, "fap-drivers")
    old = _state(tmp_path, "omo-harness")
    _write_thread(renamed, "th-new", "new layout")
    try:
        old.symlink_to(renamed, target_is_directory=True)
    except OSError as error:
        pytest.skip(f"symlinks unavailable: {error}")

    assert existing([renamed, old]) == [renamed]
    assert [item.id for item in scanners.scan(HARNESS, (), 2)] == ["th-new"]


def test_variable_naming_a_default_folder_is_scanned_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate(monkeypatch, tmp_path)
    renamed = _state(tmp_path, "fap-drivers")
    _write_thread(renamed, "th-new", "new layout")
    monkeypatch.setenv("FAP_DRIVERS_STATE", str(renamed))
    monkeypatch.setenv("OMO_HARNESS_STATE", str(renamed))

    assert _ids() == ["th-new"]


def test_both_variables_read_both_folders_and_root_accepts_state_dir_or_parent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate(monkeypatch, tmp_path / "home")
    fap = tmp_path / "fap-state"
    legacy = tmp_path / "legacy-state"
    _write_thread(fap, "th-fap", "fap")
    _write_thread(legacy, "th-legacy", "legacy")
    _write_thread(tmp_path / "parent" / "omo-harness", "th-root", "root child")
    monkeypatch.setenv("FAP_DRIVERS_STATE", str(fap))

    assert _ids() == ["th-fap"]

    monkeypatch.setenv("OMO_HARNESS_STATE", str(legacy))

    assert _ids() == ["th-fap", "th-legacy"]
    assert _ids((tmp_path / "parent",)) == ["th-fap", "th-legacy", "th-root"]


def test_cli_lists_and_reads_old_and_new_folders_with_one_row_per_thread(tmp_path: Path) -> None:
    home = tmp_path / "home"
    renamed = _state(home, "fap-drivers")
    _write_thread(renamed, "th-new", "new layout prompt")
    _write_thread(_state(home, "omo-agy"), "th-agy", "agy layout prompt")
    old = _state(home, "omo-harness")
    try:
        old.symlink_to(renamed, target_is_directory=True)
    except OSError as error:
        pytest.skip(f"symlinks unavailable: {error}")
    env = {key: value for key, value in os.environ.items() if key not in {"FAP_DRIVERS_STATE", "OMO_HARNESS_STATE"}}
    env.update(HOME=str(home), USERPROFILE=str(home), XDG_DATA_HOME=str(tmp_path / "xdg"), APPDATA=str(tmp_path / "appdata"))

    def run(*args: str) -> JsonMap:
        proc = subprocess.run(
            [sys.executable, "-B", "scripts/find-agent-sessions.py", *args, "--platform", "fap-drivers"],
            cwd=SKILL_ROOT, env=env, check=True, capture_output=True, text=True,
        )
        payload = as_map(parse_json_text(proc.stdout))
        assert payload is not None
        return payload

    listed = run("list")
    rows = listed["results"]
    assert isinstance(rows, list)
    assert sorted(str(as_map(row)["id"]) for row in rows if isinstance(row, dict)) == ["th-agy", "th-new"]

    read = run("read", "th-new")
    assert read["count"] == 1
    results = read["results"]
    assert isinstance(results, list) and isinstance(results[0], dict)
    prompts = as_map(results[0]["prompts"])
    assert prompts is not None and prompts["first_user_message"] == "new layout prompt"
