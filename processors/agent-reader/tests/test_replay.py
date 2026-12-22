import base64
import gzip
import json
from pathlib import Path

import numpy as np
import pytest
from ygg_agent_reader import replay
from ygg_agent_reader.replay import ReplayError, build_replay, replay_bytes

SERIES = "01936b2a-5c1e-7a00-8000-0000000000a1"
JOB = "01936b2a-5c1e-7a00-8000-0000000000b2"
SPECS = Path(__file__).resolve().parents[3] / "specs"
LOAD_TEXT = (
    "image: scan.nii.gz\nshape [axis0, axis1, axis2] = [4, 5, 6]\nspacing = [1, 1, 1]\n"
    "default display window = [-160, 240]\n"
)


def _snapshot(ws: Path, seq: int, mask: np.ndarray) -> str:
    """A snapshot as the tool server writes one: the mask's box, its shape and packed bits."""
    nz = np.nonzero(mask)
    bbox = [[int(a.min()), int(a.max()) + 1] for a in nz] if mask.any() else [[0, 0]] * 3
    crop = mask[tuple(slice(lo, hi) for lo, hi in bbox)]
    rel = f"snapshots/{seq:05d}.npz"
    (ws / "snapshots").mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        ws / rel, bbox=np.array(bbox), shape=np.array(crop.shape), bits=np.packbits(crop)
    )
    return rel


def _mask(*voxels: tuple[int, int, int]) -> np.ndarray:
    m = np.zeros((4, 5, 6), bool)
    for v in voxels:
        m[v] = True
    return m


# One run: (log entry, actions it made, the agent's text before the call). Actions are
# (action, fields, mask or None).
LIVER = _mask((1, 1, 0), (1, 1, 1), (1, 2, 0), (1, 2, 1))
LESS = _mask((1, 1, 1), (1, 2, 0), (1, 2, 1))
# fmt: off
RUN = [
    ({"time": "23:59:58", "tool": "load_image", "args": {"path": "scan.nii.gz"}, "text": LOAD_TEXT},
     [], "I load the scan."),
    ({"time": "23:59:59", "tool": "view", "args": {"axes": [0], "size": [], "window": [0, 80]},
      "text": "view of image: slices through [2, 2, 3]; shown region …"}, [], None),
    ({"time": "00:00:01", "tool": "new_object", "args": {"name": "liver"}, "text": "new object"},
     [("new_object", {"object": "liver"}, _mask())], "The liver first."),
    ({"time": "00:00:02", "tool": "scribble",
      "args": {"points": [[1, 1, 0], [1, 2, 1]], "preview": True}, "text": "PREVIEW, not sent"},
     [], None),
    ({"time": "00:00:03", "tool": "scribble", "args": {"points": [[1, 1, 0], [1, 2, 1]]},
      "text": "prompt #1"},
     [("scribble", {"object": "liver", "positive": True, "points": [[1, 1, 0], [1, 2, 1]]},
       LIVER)], None),
    ({"time": "00:00:05", "tool": "point", "args": {"position": [1, 1, 0], "positive": False},
      "text": "prompt #2"},
     [("point", {"object": "liver", "positive": False, "points": [[1, 1, 0]]}, LESS)], None),
    ({"time": "00:00:06", "tool": "undo", "args": {}, "text": "undid prompt #2"},
     [("undo", {"object": "liver"}, LIVER)], None),
    ({"time": "00:00:07", "tool": "undo", "args": {}, "text": "nothing to undo (only …)"},
     [], None),
    ({"time": "00:00:08", "tool": "commit", "args": {}, "text": "AgentError: commit needs",
      "error": True}, [], "Committing."),
    ({"time": "00:00:09", "tool": "commit", "args": {"confidence": 4, "notes": "Whole organ."},
      "text": "committed #1"},
     [("commit", {"object": "liver", "id": 1, "notes": "Whole organ."}, LIVER)], None),
    ({"time": "00:00:10", "tool": "new_object", "args": {"name": "tumour"}, "text": "new object"},
     [("new_object", {"object": "tumour"}, _mask())], None),
    ({"time": "00:00:11", "tool": "bbox", "args": {"corner1": [2, 0, 0], "corner2": [2, 2, 2]},
      "text": "prompt #1"},
     [("bbox", {"object": "tumour", "positive": True, "points": [[2, 0, 0], [2, 2, 2]]},
       _mask((2, 1, 1)))], None),
    ({"time": "00:00:12", "tool": "discard", "args": {}, "text": "discarded 'tumour'"},
     [("discard", {"object": "tumour"}, _mask((2, 1, 1)))], None),
    ({"time": "00:00:13", "tool": "edit_object", "args": {"object": 1}, "text": "re-opened #1"},
     [("edit_object", {"object": "liver", "id": 1}, LIVER)], None),
    ({"time": "00:00:14", "tool": "commit", "args": {"confidence": 5}, "text": "committed #1"},
     [("commit", {"object": "liver", "id": 1, "notes": ""}, LIVER)], None),
    ({"time": "00:00:15", "tool": "delete_object", "args": {"object": 1}, "text": "deleted #1"},
     [("delete_object", {"object": "liver", "id": 1}, _mask((0, 0, 0)) & False)], None),
    ({"time": "00:00:16", "tool": "save", "args": {}, "text": "saved 0 objects"}, [], None),
]
# fmt: on
FINAL = "Done: nothing kept."
# Unix time of 23:59:58 UTC on some day, and the fraction each action adds to its log second.
T0, FRACTION = 1_794_441_598.0, 0.25


def make_run(tmp: Path, host: str, run=RUN, final=FINAL) -> Path:
    ws = tmp / "ws"
    ws.mkdir(parents=True)
    seq, day0 = 0, replay._seconds_of_day(run[0][0]["time"])
    log, actions, transcript = [], [], []
    for entry, made, said in run:
        entry = {"seconds": 0.1, "error": False, **entry}
        log.append(entry)
        sod = replay._seconds_of_day(entry["time"])
        unix = T0 + (sod - day0) % 86400
        for action, fields, mask in made:
            seq += 1
            rec = {"seq": seq, "time": round(unix + FRACTION, 2), "via": "tool", "action": action}
            rec.update(fields, voxels=int(mask.sum()), snapshot=_snapshot(ws, seq, mask))
            actions.append(rec)
        if said:
            transcript.append(("say", said))
        transcript.append(("call", (entry["tool"], entry["args"])))
    if final:
        transcript.append(("say", final))
    (ws / "log.jsonl").write_text("".join(json.dumps(e) + "\n" for e in log))
    (ws / "actions.jsonl").write_text("".join(json.dumps(a) + "\n" for a in actions))
    lines = []
    if host == "claude-code":
        lines.append({"type": "system", "subtype": "init", "model": "claude-opus-5-5"})
        lines.append({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "Skill", "input": {}}]}})  # fmt: skip
        for i, (kind, value) in enumerate(transcript):
            block = (
                {"type": "text", "text": value}
                if kind == "say"
                else {
                    "type": "tool_use",
                    "id": f"t{i}",
                    "input": value[1],
                    "name": f"mcp__plugin_nninteractive_nninteractive__{value[0]}",
                }
            )
            lines.append(
                {"type": "assistant", "message": {"content": [{"type": "thinking"}, block]}}
            )
        lines.append({"type": "result", "subtype": "success"})
        text = "".join(json.dumps(m) + "\n" for m in lines)
    else:
        lines.append({"type": "thread.started"})
        lines.append({"type": "item.completed", "item": {"type": "agent_message", "text": "\n\n"}})
        for i, (kind, value) in enumerate(transcript):
            item = (
                {"id": f"item_{i}", "type": "agent_message", "text": value}
                if kind == "say"
                else {
                    "id": f"item_{i}",
                    "type": "mcp_tool_call",
                    "server": "nninteractive",
                    "tool": value[0],
                    "arguments": value[1],
                    "status": "completed",
                }
            )
            if kind == "call":
                lines.append({"type": "item.started", "item": {**item, "status": "in_progress"}})
            lines.append({"type": "item.completed", "item": item})
        text = "Reading additional input from stdin...\n" + "".join(
            json.dumps(m) + "\n" for m in lines
        )
    (tmp / "transcript.jsonl").write_text(text)
    resolved = "claude-opus-5-5" if host == "claude-code" else None
    trace = {"agent": host, "model": "opus", "effort": "medium", "mode": "parity"}
    trace["versions"] = {"model": resolved}
    (tmp / "trace.json").write_text(json.dumps(trace))
    return tmp


def _schema_check(doc: dict) -> None:
    """The document against specs/replay/agent-v1.schema.json, where the repository is at hand."""
    jsonschema = pytest.importorskip("jsonschema")
    referencing = pytest.importorskip("referencing")
    if not (SPECS / "replay" / "agent-v1.schema.json").exists():
        pytest.skip("the specs folder is not beside this package")
    schemas = [
        json.loads(p.read_text())
        for p in (SPECS / "common" / "v1.schema.json", SPECS / "replay" / "agent-v1.schema.json")
    ]
    registry = referencing.Registry().with_resources(
        (s["$id"], referencing.Resource.from_contents(s)) for s in schemas
    )
    validator = jsonschema.Draft202012Validator(schemas[1], registry=registry)
    errors = [f"{list(e.absolute_path)}: {e.message}" for e in validator.iter_errors(doc)]
    assert errors == []


def _unpack(mask: dict, shape) -> np.ndarray:
    out = np.zeros(shape, bool)
    if mask["voxels"]:
        box = tuple(slice(lo, hi) for lo, hi in mask["bbox"])
        size = int(np.prod([hi - lo for lo, hi in mask["bbox"]]))
        bits = np.frombuffer(base64.b64decode(mask["bits"]), np.uint8)
        out[box] = np.unpackbits(bits, count=size).reshape(out[box].shape).astype(bool)
    return out


@pytest.mark.parametrize("host", ["claude-code", "codex"])
def test_a_run_becomes_its_replay(tmp_path, host):
    doc = build_replay(make_run(tmp_path, host), series=SERIES, job=JOB)
    _schema_check(doc)
    assert doc["format"] == "ygg.agent-replay@1" and (doc["series"], doc["job"]) == (SERIES, JOB)
    assert doc["agent"] == {
        "harness": host,
        "model": "claude-opus-5-5" if host == "claude-code" else "opus",
        "effort": "medium",
        "mode": "parity",
    }
    assert doc["grid"] == {"kind": "volume", "shape": [4, 5, 6]} and doc["window"] == [-160, 240]
    assert doc["objects"] == [
        {"id": 1, "name": "liver"},
        {"id": None, "name": "tumour"},
    ]
    kinds = [s["kind"] for s in doc["steps"]]
    assert kinds == [
        "say", "look", "view", "say", "new-object", "look", "prompt", "prompt", "undo", "look",
        "say", "error", "commit", "new-object", "prompt", "discard", "edit", "commit", "delete",
        "look", "say",
    ]  # fmt: skip
    steps = doc["steps"]
    # Times: the log's seconds across midnight, an action's fraction where one was made.
    assert [s["t"] for s in steps[:5]] == [0, 0, 1, 3.25, 3.25]
    assert steps[9]["t"] == 9 and steps[-1]["t"] == doc["duration"] == 18
    assert steps[0]["text"] == "I load the scan." and steps[-1]["text"] == FINAL
    assert steps[2] == {
        "kind": "view", "t": 1, "center": [2, 2, 3], "axes": [0], "size": None, "window": [0, 80],
    }  # fmt: skip
    assert steps[5]["tool"] == "scribble" and steps[5]["args"]["preview"] is True
    prompt = steps[6]
    assert prompt["tool"] == "scribble" and prompt["positive"] is True and prompt["object"] == 0
    assert prompt["points"] == [[1, 1, 0], [1, 2, 1]]
    assert prompt["mask"]["voxels"] == 4 and prompt["mask"]["bbox"] == [[1, 2], [1, 3], [0, 2]]
    assert (_unpack(prompt["mask"], (4, 5, 6)) == LIVER).all()
    assert (_unpack(steps[7]["mask"], (4, 5, 6)) == LESS).all() and steps[7]["positive"] is False
    assert steps[9] == {
        "kind": "look", "t": 9, "tool": "undo", "args": {}, "text": "nothing to undo (only …)",
    }  # fmt: skip
    assert steps[11]["tool"] == "commit" and steps[11]["text"].startswith("AgentError")
    commit = steps[12]
    assert (commit["id"], commit["confidence"], commit["notes"]) == (1, 4, "Whole organ.")
    assert steps[14]["tool"] == "box" and steps[14]["object"] == 1
    assert steps[15] == {"kind": "discard", "t": 14.25, "object": 1, "mask": None}
    assert steps[16]["id"] == 1 and steps[16]["object"] == 0 and steps[16]["mask"]["voxels"] == 4
    assert (steps[17]["confidence"], steps[17]["notes"]) == (5, None)
    assert steps[18] == {"kind": "delete", "t": 17.25, "object": 0, "id": 1}


def test_bytes_are_gzip_of_compact_json_and_stable(tmp_path):
    doc = build_replay(make_run(tmp_path, "claude-code"), series=SERIES, job=None)
    data = replay_bytes(doc)
    assert data == replay_bytes(doc) and data[:2] == b"\x1f\x8b"
    text = gzip.decompress(data).decode()
    assert json.loads(text) == doc and ", " not in text[:200]


def _variant(tmp_path, host="claude-code", **change):
    run = [list(step) for step in RUN]
    for index, step in change.items():
        run[int(index.lstrip("_"))] = step
    return make_run(tmp_path, host, [tuple(s) for s in run])


def _transcript(run_dir: Path) -> list:
    lines = (run_dir / "transcript.jsonl").read_text().splitlines()
    return [json.loads(x) if x.startswith("{") else x for x in lines]


def _write_transcript(run_dir: Path, lines: list) -> None:
    text = "".join((json.dumps(x) if isinstance(x, dict) else x) + "\n" for x in lines)
    (run_dir / "transcript.jsonl").write_text(text)


def _codex_tool(m) -> str | None:
    return (m.get("item") or {}).get("tool") if isinstance(m, dict) else None


def test_a_logged_call_the_transcript_lacks_keeps_its_step(tmp_path):
    # A run killed at its time limit: the last call ran and was logged, the transcript stopped
    # before it.
    full = build_replay(make_run(tmp_path / "full", "codex"), series=SERIES, job=None)
    run_dir = make_run(tmp_path / "killed", "codex")
    _write_transcript(run_dir, [m for m in _transcript(run_dir) if _codex_tool(m) != "save"])
    assert build_replay(run_dir, series=SERIES, job=None) == full


def test_calls_logged_in_another_order_are_matched(tmp_path):
    # Parallel calls: the server logged the point before the scribble the transcript has first.
    full = build_replay(make_run(tmp_path / "full", "claude-code"), series=SERIES, job=None)
    run_dir = make_run(tmp_path / "swapped", "claude-code")
    lines = _transcript(run_dir)
    names = [str(m["message"]["content"][-1].get("name")) if m.get("type") == "assistant" else ""
             for m in lines]  # fmt: skip
    first = next(i for i, n in enumerate(names) if n.endswith("__point"))
    lines[first - 1], lines[first] = lines[first], lines[first - 1]
    assert names[first - 1].endswith("__scribble")
    _write_transcript(run_dir, lines)
    assert build_replay(run_dir, series=SERIES, job=None) == full


def test_calls_the_server_never_logged(tmp_path):
    run_dir = make_run(tmp_path, "codex")
    lines = _transcript(run_dir)
    resource = {"type": "item.completed", "item": {
        "type": "mcp_tool_call", "server": "nninteractive", "tool": "read_mcp_resource",
        "arguments": {"uri": "skill://segmentation"}, "status": "completed",
        "result": {"content": [{"type": "text", "text": "# How to segment"}]}}}  # fmt: skip
    rejected = {"type": "item.completed", "item": {
        "type": "mcp_tool_call", "server": "nninteractive", "tool": "view",
        "arguments": {"size": "large"}, "status": "failed",
        "error": {"message": "invalid arguments: size must be a number"}}}  # fmt: skip
    view = next(i for i, m in enumerate(lines) if _codex_tool(m) == "view")
    lines[view:view] = [rejected]
    lines[3:3] = [resource]  # before the agent's first words
    _write_transcript(run_dir, lines)
    doc = build_replay(run_dir, series=SERIES, job=None)
    _schema_check(doc)
    head = [(s["kind"], s["t"], s.get("tool")) for s in doc["steps"][:6]]
    assert head == [
        ("look", 0, "read_mcp_resource"),
        ("say", 0, None),
        ("look", 0, "load_image"),
        ("error", 0.5, "view"),
        ("view", 1, None),
        ("say", 3.25, None),
    ]
    assert doc["steps"][0]["text"] == "# How to segment"
    assert doc["steps"][3]["text"] == "invalid arguments: size must be a number"

    # Claude Code: the error is the tool result's.
    run_dir = make_run(tmp_path / "cc", "claude-code")
    lines = _transcript(run_dir)
    use = {"type": "tool_use", "id": "bad", "input": {"size": "large"},
           "name": "mcp__plugin_nninteractive_nninteractive__view"}  # fmt: skip
    result = {"type": "tool_result", "tool_use_id": "bad", "is_error": True,
              "content": "InputValidationError: size must be a number"}  # fmt: skip
    view = next(i for i, m in enumerate(lines) if "__view" in json.dumps(m))
    lines[view:view] = [
        {"type": "assistant", "message": {"content": [use]}},
        {"type": "user", "message": {"content": [result]}},
    ]
    _write_transcript(run_dir, lines)
    steps = build_replay(run_dir, series=SERIES, job=None)["steps"]
    assert steps[2] == {
        "kind": "error", "t": 0.5, "tool": "view",
        "text": "InputValidationError: size must be a number",
    }  # fmt: skip


def test_a_rejected_call_retried_as_it_was(tmp_path):
    # The host rejected a point and the agent sent the same point again: the logged point is
    # the retry, which succeeded in the host as in the log.
    run_dir = make_run(tmp_path, "codex")
    lines = _transcript(run_dir)
    at = next(
        i
        for i, m in enumerate(lines)
        if _codex_tool(m) == "point" and m["type"] == "item.completed"
    )
    rejected = json.loads(json.dumps(lines[at]))
    rejected["item"].update(status="failed", error={"message": "MCP client timed out"})
    lines[at:at] = [rejected]
    _write_transcript(run_dir, lines)
    doc = build_replay(run_dir, series=SERIES, job=None)
    kinds = [(s["kind"], s.get("tool")) for s in doc["steps"][6:9]]
    assert kinds == [("prompt", "scribble"), ("error", "point"), ("prompt", "point")]
    assert doc["steps"][7]["text"] == "MCP client timed out"


def test_refuses_a_mask_change_the_log_lacks(tmp_path):
    run_dir = make_run(tmp_path, "claude-code")
    for name, drop in (("log.jsonl", 5), ("actions.jsonl", 2)):
        path = run_dir / "ws" / name
        lines = path.read_text().splitlines()
        path.write_text("\n".join(lines[:drop] + lines[drop + 1 :]) + "\n")
    with pytest.raises(
        ReplayError, match=r"transcript call 6 \(point\) changed a mask but the log"
    ):
        build_replay(run_dir, series=SERIES, job=None)


def test_refuses_actions_that_disagree_with_the_log(tmp_path):
    run_dir = make_run(tmp_path, "claude-code")
    actions = (run_dir / "ws" / "actions.jsonl").read_text().splitlines()
    path = run_dir / "ws" / "actions.jsonl"
    path.write_text("\n".join(actions[:-1]) + "\n")
    with pytest.raises(ReplayError, match="changed a mask but no action is left"):
        build_replay(run_dir, series=SERIES, job=None)
    path.write_text("\n".join([*actions, actions[-1]]) + "\n")
    with pytest.raises(ReplayError, match="1 actions match no call"):
        build_replay(run_dir, series=SERIES, job=None)
    path.write_text("\n".join(actions).replace('"action": "undo"', '"action": "point"') + "\n")
    with pytest.raises(ReplayError, match=r"log entry 7 \(undo\) meets action 4 \(point"):
        build_replay(run_dir, series=SERIES, job=None)


def test_refuses_actions_far_from_their_call(tmp_path):
    run_dir = make_run(tmp_path, "claude-code")
    path = run_dir / "ws" / "actions.jsonl"
    actions = [json.loads(x) for x in path.read_text().splitlines()]
    actions[2]["time"] += 30
    path.write_text("".join(json.dumps(a) + "\n" for a in actions))
    with pytest.raises(ReplayError, match="the log and the actions disagree"):
        build_replay(run_dir, series=SERIES, job=None)


def test_refuses_a_run_that_never_loaded_its_image(tmp_path):
    failed = dict(RUN[0][0], error=True, text="RuntimeError: the server is full")
    with pytest.raises(ReplayError, match="never loaded its image"):
        build_replay(_variant(tmp_path, _0=(failed, [], None)), series=SERIES, job=None)


def test_a_video_clip_and_the_interpreters_actions(tmp_path):
    video = LOAD_TEXT + "video clip: 4 frames of 6 x 5 pixels. axis0 = frame (0 to 3)\n"
    python = {"time": "00:00:16", "tool": "python", "args": {"code": "ws.point(...)"},
              "text": "AttributeError after the point"}  # fmt: skip
    run_dir = _variant(
        tmp_path,
        _0=(dict(RUN[0][0], text=video), [], None),
        _16=(dict(python, error=True), [("new_object", {"object": "grasper"}, _mask())], None),
    )
    path = run_dir / "ws" / "actions.jsonl"
    actions = [json.loads(x) for x in path.read_text().splitlines()]
    actions[-1]["via"] = "python"
    path.write_text("".join(json.dumps(a) + "\n" for a in actions))
    doc = build_replay(run_dir, series=SERIES, job=JOB)
    _schema_check(doc)
    assert doc["grid"]["kind"] == "video" and doc["objects"][-1] == {"id": None, "name": "grasper"}
    # The interpreter's object stands although its code failed afterwards.
    assert [s["kind"] for s in doc["steps"][-3:]] == ["new-object", "error", "say"]


def test_command_line(tmp_path, capsys):
    run_dir = make_run(tmp_path / "run", "codex")
    out = tmp_path / "out.agent-replay.json.gz"
    assert replay.main([str(run_dir), "--series", SERIES, "--job", JOB, "-o", str(out)]) == 0
    assert json.loads(gzip.decompress(out.read_bytes()))["job"] == JOB
    assert "21 steps" in capsys.readouterr().out
    (run_dir / "ws" / "log.jsonl").write_text("")
    assert replay.main([str(run_dir), "--series", SERIES, "-o", str(out)]) == 1
    assert "refused:" in capsys.readouterr().err


def test_the_processor_attaches_a_replay_or_says_why_not(tmp_path):
    from ygg_agent_reader.processor import REPLAY_FILE, replay_file

    assert REPLAY_FILE == {
        "name": "agent-replay.json.gz",
        "mediaType": "application/vnd.yggdrasil.agent-replay+gzip",
    }
    made = replay_file(make_run(tmp_path / "run", "claude-code"), SERIES, JOB)
    assert isinstance(made, bytes) and json.loads(gzip.decompress(made))["job"] == JOB
    why = replay_file(tmp_path / "missing", SERIES, JOB)
    assert isinstance(why, str) and why.startswith("ReplayError: ")
