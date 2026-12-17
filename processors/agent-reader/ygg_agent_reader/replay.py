"""A run's replay: the agent's narration, views, prompts and masks step by step, for viewers.

    doc = build_replay(run_dir, series=series_id, job=job_id)
    data = replay_bytes(doc)   # agent-replay.json.gz, application/vnd.yggdrasil.agent-replay+gzip

The document is `ygg.agent-replay@1` (specs/replay/agent-v1.md). It is made from the run folder:
the tool server's log (the timeline), its actions and their mask snapshots, the agent's transcript
(its narration, matched to the log call by call) and trace.json (the agent and its settings). A
folder whose files disagree (a call missing from the log, an action no call made) is refused with
ReplayError rather than replayed wrongly.

Past runs are converted from the command line:

    python -m ygg_agent_reader.replay RUN_DIR --series UUID [--job UUID] -o out.agent-replay.json.gz
"""

from __future__ import annotations

import argparse
import base64
import gzip
import json
import re
import sys
from pathlib import Path
from typing import Any

import numpy as np

FORMAT = "ygg.agent-replay@1"
MEDIA_TYPE = "application/vnd.yggdrasil.agent-replay+gzip"
FILE_NAME = "agent-replay.json.gz"

# The tool server's calls that change a mask when they succeed, and the action each records.
MASK_TOOLS = {
    "new_object": "new_object",
    "point": "point",
    "scribble": "scribble",
    "bbox": "bbox",
    "lasso": "lasso",
    "undo": "undo",
    "discard": "discard",
    "commit": "commit",
    "edit_object": "edit_object",
    "delete_object": "delete_object",
}
PROMPTS = {"point": "point", "scribble": "scribble", "bbox": "box", "lasso": "lasso"}
LOOK_TEXT, ERROR_TEXT = 2000, 500


class ReplayError(ValueError):
    """The run folder cannot be replayed as it is."""


def _jsonl(path: Path) -> list[dict]:
    out = []
    for line in path.read_text().splitlines() if path.exists() else []:
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue  # a host's stray output line ("Reading additional input from stdin...")
        if isinstance(rec, dict):
            out.append(rec)
    return out


def _tool_name(name: str) -> str | None:
    """The tool server's tool of a Claude Code tool name (`mcp__…nninteractive__view` -> `view`)."""
    if name.startswith("mcp__") and "nninteractive" in name:
        return name.rsplit("__", 1)[-1]
    return None


def read_transcript(path: Path) -> tuple[str | None, list[tuple[str, str]]]:
    """(the host, [("say", text) or ("call", tool), …] in order) from a Claude Code stream-json or
    a Codex JSON lines transcript."""
    events: list[tuple[str, str]] = []
    host = None
    for m in _jsonl(path):
        if m.get("type") == "assistant":
            host = "claude-code"
            for block in (m.get("message") or {}).get("content") or []:
                if block.get("type") == "text" and str(block.get("text", "")).strip():
                    events.append(("say", block["text"].strip()))
                elif block.get("type") == "tool_use":
                    tool = _tool_name(str(block.get("name", "")))
                    if tool is not None:
                        events.append(("call", tool))
        elif m.get("type") == "item.completed":
            host = "codex"
            item = m.get("item") or {}
            if item.get("type") == "agent_message" and str(item.get("text", "")).strip():
                events.append(("say", item["text"].strip()))
            elif item.get("type") == "mcp_tool_call" and "nninteractive" in str(item.get("server")):
                events.append(("call", str(item.get("tool"))))
        elif m.get("type") in ("system", "thread.started") and host is None:
            host = "claude-code" if m.get("type") == "system" else "codex"
    return host, events


def mask_of(snapshot: Path) -> dict:
    """A snapshot (bbox, shape, packed bits of the box) as a Mask: the same encoding, in base64."""
    try:
        with np.load(snapshot) as z:
            bbox = [[int(lo), int(hi)] for lo, hi in z["bbox"].tolist()]
            shape = [int(s) for s in z["shape"]]
            bits = np.asarray(z["bits"], np.uint8)
    except (OSError, KeyError, ValueError) as e:
        raise ReplayError(f"snapshot {snapshot.name} cannot be read: {e}") from None
    size = int(np.prod(shape))
    if [hi - lo for lo, hi in bbox] != shape or bits.size != (size + 7) // 8:
        raise ReplayError(f"snapshot {snapshot.name}: its box, shape and bits disagree")
    voxels = int(np.unpackbits(bits, count=size).sum()) if size else 0
    if voxels == 0:
        return {"voxels": 0, "bbox": None, "bits": ""}
    return {"voxels": voxels, "bbox": bbox, "bits": base64.b64encode(bits.tobytes()).decode()}


def _changes_mask(entry: dict) -> bool:
    if entry.get("error") or entry.get("tool") not in MASK_TOOLS:
        return False
    if (entry.get("args") or {}).get("preview"):
        return False  # drawn over the image, not sent to the model
    return not (
        entry["tool"] == "undo" and str(entry.get("text", "")).startswith("nothing to undo")
    )


def _seconds_of_day(hms: Any) -> int:
    m = re.fullmatch(r"([0-9]{1,2}):([0-9]{2}):([0-9]{2})", str(hms))
    if not m:
        raise ReplayError(f"a log entry's time {hms!r} is not HH:MM:SS")
    h, mi, s = (int(x) for x in m.groups())
    return h * 3600 + mi * 60 + s


def _log_times(log: list[dict]) -> list[int]:
    """Each entry's seconds since the first, a day added at each midnight."""
    out, day, last = [], 0, None
    for e in log:
        sod = _seconds_of_day(e.get("time"))
        if last is not None and sod < last:
            day += 86400
        last = sod
        out.append(sod + day - _seconds_of_day(log[0].get("time")))
    return out


def _grid(log: list[dict]) -> tuple[dict, list[float] | None]:
    for e in log:
        if e.get("tool") != "load_image" or e.get("error"):
            continue
        text = str(e.get("text", ""))
        shape = re.search(r"shape \[axis0, axis1, axis2\] = \[([0-9]+), ([0-9]+), ([0-9]+)\]", text)
        if not shape:
            raise ReplayError("the load_image answer gives no shape [axis0, axis1, axis2]")
        window = re.search(r"default display window = \[([-+0-9.eE]+), ([-+0-9.eE]+)\]", text)
        kind = "video" if "video clip:" in text else "volume"
        return (
            {"kind": kind, "shape": [int(x) for x in shape.groups()]},
            [_number(x) for x in window.groups()] if window else None,
        )
    raise ReplayError("the run never loaded its image (no load_image call succeeded)")


def _number(x: str) -> float | int:
    v = float(x)
    return int(v) if v.is_integer() else v


def _position(p: Any) -> list | None:
    if isinstance(p, (list, tuple)) and len(p) == 3 and all(isinstance(c, (int, float)) for c in p):
        return [c for c in p]
    return None


def _window(w: Any) -> list | None:
    if isinstance(w, (list, tuple)) and len(w) == 2 and all(isinstance(c, (int, float)) for c in w):
        return list(w)
    return None


def _points(action: dict) -> list[list]:
    points = [_position(p) for p in action.get("points") or []]
    if not points or any(p is None for p in points):
        raise ReplayError(
            f"action {action.get('seq')} ({action.get('action')}) has no [a0, a1, a2] points"
        )
    return points


def _view(entry: dict, grid: dict) -> dict:
    a = entry.get("args") or {}
    # The tool says where it looked ("slices through [92, 210, 200]"), also when `center` was left
    # to its default (the open object's middle).
    said = re.search(r"slices through \[([-0-9.]+), ([-0-9.]+), ([-0-9.]+)\]", str(entry["text"]))
    center = (
        [_number(x) for x in said.groups()]
        if said
        else _position(a.get("center")) or [n // 2 for n in grid["shape"]]
    )
    axes = a.get("axes")
    if not (
        isinstance(axes, list)
        and 1 <= len(axes) <= 3
        and len(set(axes)) == len(axes)
        and all(x in (0, 1, 2) and not isinstance(x, bool) for x in axes)
    ):
        axes = None
    size = a.get("size")
    if isinstance(size, bool) or not (
        (isinstance(size, (int, float)) and size > 0)
        or (
            isinstance(size, list)
            and len(size) == 3
            and all(isinstance(s, (int, float)) and s > 0 for s in size)
        )
    ):
        size = None
    return {
        "kind": "view",
        "center": center,
        "axes": axes,
        "size": size,
        "window": _window(a.get("window")),
    }


def _look(entry: dict) -> dict:
    return {
        "kind": "look",
        "tool": str(entry["tool"]),
        "args": entry.get("args") if isinstance(entry.get("args"), dict) else {},
        "text": str(entry.get("text", ""))[:LOOK_TEXT],
    }


class _Objects:
    """The document's `objects` and which one is open."""

    def __init__(self) -> None:
        self.list: list[dict] = []
        self.open: int | None = None

    def start(self, name: str) -> int:
        self.list.append({"id": None, "name": name or "object"})
        self.open = len(self.list) - 1
        return self.open

    def by_id(self, oid: Any, name: Any) -> int:
        for i in range(len(self.list) - 1, -1, -1):
            if self.list[i]["id"] == oid:
                return i
        # An object the replay never saw committed (imported): it joins the list here.
        self.list.append({"id": oid, "name": str(name or f"#{oid}")})
        return len(self.list) - 1

    def current(self, action: dict) -> int:
        if self.open is None:
            raise ReplayError(
                f"action {action.get('seq')} ({action.get('action')}) has no open object"
            )
        return self.open


def _step(action: dict, entry: dict | None, ws: Path, objects: _Objects) -> dict:
    """The step of one action; `entry` is the log entry of the call that made it (None for the
    interpreter's code)."""
    kind = action.get("action")

    def mask() -> dict:
        if not action.get("snapshot"):
            raise ReplayError(
                f"action {action.get('seq')} ({kind}) has no snapshot: the run kept no masks"
            )
        return mask_of(ws / str(action["snapshot"]))

    if kind == "new_object":
        return {"kind": "new-object", "object": objects.start(str(action.get("object") or ""))}
    if kind in PROMPTS:
        return {
            "kind": "prompt",
            "object": objects.current(action),
            "tool": PROMPTS[kind],
            "positive": bool(action.get("positive", True)),
            "points": _points(action),
            "mask": mask(),
        }
    if kind == "undo":
        return {"kind": "undo", "object": objects.current(action), "mask": mask()}
    if kind == "discard":
        index = objects.current(action)
        objects.open = None
        return {"kind": "discard", "object": index, "mask": None}
    if kind == "commit":
        index = objects.current(action)
        objects.open = None
        oid = int(action["id"])
        objects.list[index]["id"] = oid
        confidence = (entry.get("args") or {}).get("confidence") if entry else None
        if (
            isinstance(confidence, bool)
            or not isinstance(confidence, int)
            or not 1 <= confidence <= 5
        ):
            confidence = None
        return {
            "kind": "commit",
            "object": index,
            "id": oid,
            "confidence": confidence,
            "notes": str(action.get("notes")) if action.get("notes") else None,
            "mask": mask(),
        }
    if kind == "edit_object":
        oid = int(action["id"])
        index = objects.by_id(oid, action.get("object"))
        objects.open = index
        return {"kind": "edit", "object": index, "id": oid, "mask": mask()}
    if kind == "delete_object":
        oid = int(action["id"])
        return {"kind": "delete", "object": objects.by_id(oid, action.get("object")), "id": oid}
    raise ReplayError(f"action {action.get('seq')} ({kind}) has no step in {FORMAT}")


def _trace(run_dir: Path) -> dict:
    path = run_dir / "trace.json"
    try:
        trace = json.loads(path.read_text()) if path.exists() else {}
    except ValueError:  # not JSON (a run that stopped while writing it)
        return {}
    return trace if isinstance(trace, dict) else {}


def build_replay(run_dir: Path, *, series: str, job: str | None) -> dict:
    """The `ygg.agent-replay@1` document of a run folder. Raises ReplayError when the folder's
    files disagree or lack what a replay needs."""
    run_dir = Path(run_dir)
    ws = run_dir / "ws"
    log = _jsonl(ws / "log.jsonl")
    if not log:
        raise ReplayError(f"{ws / 'log.jsonl'} is missing or empty")
    actions = _jsonl(ws / "actions.jsonl")
    host, events = read_transcript(run_dir / "transcript.jsonl")
    calls = [tool for what, tool in events if what == "call"]
    if len(calls) != len(log):
        raise ReplayError(
            f"the transcript has {len(calls)} tool-server calls and the log {len(log)} entries"
        )
    for k, (tool, entry) in enumerate(zip(calls, log, strict=True)):
        if tool != entry.get("tool"):
            raise ReplayError(
                f"call {k + 1} is {tool!r} in the transcript, {entry.get('tool')!r} in the log"
            )

    grid, window = _grid(log)
    rel = _log_times(log)

    # Each mask-changing call takes the next action made through a tool; the interpreter's
    # actions belong to the python call they happened in.
    owner: list[list[dict]] = [[] for _ in log]
    a = 0
    for k, entry in enumerate(log):
        if entry.get("tool") == "python":
            while a < len(actions) and actions[a].get("via") == "python":
                owner[k].append(actions[a])
                a += 1
        elif _changes_mask(entry):
            if a >= len(actions):
                raise ReplayError(
                    f"log entry {k + 1} ({entry['tool']}) changed a mask but no action is left"
                )
            action = actions[a]
            if (
                action.get("via", "tool") != "tool"
                or action.get("action") != MASK_TOOLS[entry["tool"]]
            ):
                raise ReplayError(
                    f"log entry {k + 1} ({entry['tool']}) meets action {action.get('seq')} "
                    f"({action.get('action')}, via {action.get('via')})"
                )
            owner[k].append(action)
            a += 1
    if a != len(actions):
        raise ReplayError(
            f"{len(actions) - a} actions match no call of the log "
            f"(from action {actions[a].get('seq')})"
        )

    # Times: the log's whole seconds since its first entry. A tool's action is recorded as its call
    # ends, in the second the log then writes, so (action time - log offset) is the Unix time of
    # the first entry's second plus a fraction: rounded down (the median, against outliers), it
    # puts the actions' times on the log's clock.
    timed = [
        (k, float(act["time"]))
        for k in range(len(log))
        for act in owner[k]
        if act.get("via", "tool") == "tool" and isinstance(act.get("time"), (int, float))
    ]
    base = float(np.floor(np.median([u - rel[k] for k, u in timed]))) if timed else None
    for k, u in timed:
        lag = rel[k] - (u - base)
        if not -2 <= lag <= float(log[k].get("seconds") or 0) + 2:
            raise ReplayError(
                f"log entry {k + 1} ({log[k]['tool']}) was logged at {rel[k]} s and its action "
                f"made at {u - base:.2f} s: the log and the actions disagree"
            )

    def when(k: int, action: dict | None = None) -> float:
        if base is not None and action is not None and isinstance(action.get("time"), (int, float)):
            return round(float(action["time"]) - base, 2)
        return float(rel[k])

    objects = _Objects()
    steps: list[dict] = []
    pending: list[str] = []
    k = -1
    for what, value in events:
        if what == "say":
            pending.append(value)
            continue
        k += 1
        entry = log[k]
        made = [
            (
                _step(act, entry if act.get("via", "tool") == "tool" else None, ws, objects),
                when(k, act),
            )
            for act in owner[k]
        ]
        t = made[0][1] if made else when(k)
        steps += [{"kind": "say", "t": t, "text": text} for text in pending]
        pending = []
        # The interpreter's actions stand even when its code failed afterwards.
        steps += [{**step, "t": at} for step, at in made]
        if entry.get("error"):
            text = str(entry.get("text", ""))[:ERROR_TEXT]
            steps.append({"kind": "error", "t": when(k), "tool": str(entry["tool"]), "text": text})
        elif entry.get("tool") == "view":
            steps.append({**_view(entry, grid), "t": t})
        elif not made or entry.get("tool") == "python":
            steps.append({**_look(entry), "t": when(k)})
    end = steps[-1]["t"] if steps else 0.0
    steps += [{"kind": "say", "t": end, "text": text} for text in pending]

    # Never backwards (a call logged in the second an earlier action's fraction already passed).
    latest = 0.0
    for step in steps:
        step["t"] = latest = max(float(step["t"]), latest)
        step["t"] = int(step["t"]) if float(step["t"]).is_integer() else step["t"]
    ordered = [
        {"kind": s["kind"], "t": s["t"], **{k: v for k, v in s.items() if k not in ("kind", "t")}}
        for s in steps
    ]

    trace = _trace(run_dir)
    versions = trace.get("versions") if isinstance(trace.get("versions"), dict) else {}
    harness = str(trace.get("agent") or host or "unknown")
    model = str(versions.get("model") or trace.get("model") or "unknown")
    return {
        "format": FORMAT,
        "series": series,
        "job": job,
        "agent": {
            "harness": harness,
            "model": model,
            "effort": str(trace["effort"]) if trace.get("effort") else None,
            "mode": str(trace["mode"]) if trace.get("mode") else None,
        },
        "grid": grid,
        "window": window,
        "duration": ordered[-1]["t"] if ordered else 0,
        "objects": objects.list,
        "steps": ordered,
    }


def replay_bytes(doc: dict) -> bytes:
    """The file: gzip of the document as compact UTF-8 JSON, without a time stamp (the same
    document gives the same bytes)."""
    data = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode()
    return gzip.compress(data, compresslevel=9, mtime=0)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m ygg_agent_reader.replay",
        description="Write the agent replay (ygg.agent-replay@1, gzipped) of an agent-reader "
        "run folder.",
    )
    parser.add_argument(
        "run_dir", type=Path, help="the run folder (request.txt, transcript.jsonl, ws/, trace.json)"
    )
    parser.add_argument("--series", required=True, help="UUID of the series the run annotated")
    parser.add_argument("--job", default=None, help="UUID of the processor job, if any")
    parser.add_argument(
        "-o", "--out", type=Path, required=True, help="the file to write (.agent-replay.json.gz)"
    )
    args = parser.parse_args(argv)
    try:
        doc = build_replay(args.run_dir, series=args.series, job=args.job)
    except ReplayError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 1
    data = replay_bytes(doc)
    args.out.write_bytes(data)
    kinds: dict[str, int] = {}
    for step in doc["steps"]:
        kinds[step["kind"]] = kinds.get(step["kind"], 0) + 1
    print(
        f"{args.out}: {len(data):,} bytes, {len(doc['steps'])} steps "
        f"({', '.join(f'{k} {n}' for k, n in sorted(kinds.items()))}), {doc['duration']} s"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
