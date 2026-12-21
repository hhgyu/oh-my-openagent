from __future__ import annotations

# Threads started through the fap-drivers skill (formerly omo-harness). Each `<state>/threads/<id>/` holds `thread.json`
# (the record) and `turns/tNNNN/{request,result}.json`. Adapted from the upstream TypeScript omo-harness source
# (code-yeongyu/oh-my-openagent, #16624, commit 8cf119da33a).
from pathlib import Path

from .jsonio import as_map, read_json, text
from .timeparse import file_time
from .transcript import env_path, existing, flat_parallel, recent
from .types import JsonMap, Session

USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "thinking_tokens", "total_tokens")

__all__ = ["scan_omo_harness"]


def scan_omo_harness(extra_roots: tuple[Path, ...], workers: int) -> list[Session]:
    state = Path.home() / ".local" / "state"
    candidates = [
        env_path("FAP_DRIVERS_STATE"),
        env_path("OMO_HARNESS_STATE"),
        state / "fap-drivers",
        state / "omo-harness",
        state / "omo-agy",
    ]
    for root in extra_roots:
        candidates.extend((root, root / "omo-harness"))
    roots = existing([path for path in candidates if path is not None])
    records = [path for root in roots for path in (root / "threads").glob("*/thread.json")]
    return flat_parallel(recent(records), workers, _thread_sessions)


def _thread_sessions(path: Path) -> list[Session]:
    thread = as_map(read_json(path))
    thread_id = text(thread.get("thread")) if thread is not None else None
    if thread is None or not thread_id:
        return []
    turns = sorted(turn for turn in (path.parent / "turns").glob("t*") if turn.is_dir())
    prompts: list[str] = []
    usage: JsonMap = {}
    cost = 0.0
    cost_seen = False
    for turn in turns:
        message = text((as_map(read_json(turn / "request.json")) or {}).get("message"))
        if message:
            prompts.append(message)
        result = as_map(read_json(turn / "result.json")) or {}
        turn_usage = as_map(result.get("usage")) or {}
        for key in USAGE_KEYS:
            amount = _number(turn_usage.get(key))
            if amount is not None:
                usage[key] = (_number(usage.get(key)) or 0) + amount
        turn_cost = _number(result.get("cost_usd"))
        if turn_cost is not None:
            cost += turn_cost
            cost_seen = True
    if cost_seen:
        usage["cost_total"] = cost
    harness = text(thread.get("harness")) or ""
    surface = text(thread.get("surface"))
    created = text(thread.get("created_at")) or file_time(path)
    return [
        Session(
            "omo-harness",
            thread_id,
            str(path),
            text(thread.get("cwd")),
            created,
            text(thread.get("updated_at")) or created,
            None,
            text(thread.get("model")) or None,
            prompts[0] if prompts else "",
            {"turn_count": len(turns), **usage},
            text(thread.get("parent_thread")) or None,
            f"{harness}/{surface}" if surface else harness or None,
            prompts[-1] if prompts else "",
            tuple(prompts),
        )
    ]


def _number(value: object) -> int | float | None:
    return value if isinstance(value, int | float) and not isinstance(value, bool) else None
