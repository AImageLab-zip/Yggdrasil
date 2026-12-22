"""Build the replay player's data (`public/replays/`) from real agent runs on public cases.

    YGG_REPLAY_RELEASE=<released traces> python -I build.py <work dir> [<out dir>]

<work dir> holds `cases/<case>/agent-replay-*.json.gz` (the `ygg.agent-replay@1` records of the
study's runs on that case, one per model) and `data/` (the public scans and the clip the agents
read). Neither is in the repository. Needs numpy, nibabel and Pillow; ffmpeg for the clip.

What is real, and what this script leaves out:
- Every image is a slice of the public scan, or a frame of the public clip, that the agent read.
- Every prompt, mask, undo, discard and commit is a step of the run, in the run's order, at the
  run's coordinates. A mask is the run's mask after that step, voxel for voxel on the shown slice.
- Every sentence is the agent's own (`say` steps and commit notes). A caption may be cut short at a
  sentence end, and Markdown marks and file paths are removed; nothing is reworded.
- Left out: the steps in which the agent only looked (montages, 3D renderings, statistics), tool
  errors, views on coronal and sagittal planes, and window changes (each case keeps one display
  window). Their step numbers stay, so the numbering has gaps.
- A case is built only if every model's run of it is in the released public traces.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

import nibabel as nib
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import load_replay, mask_plane, require, say_text, windowed

WORK = Path(sys.argv[1]).resolve()
OUT = (
    Path(sys.argv[2]).resolve()
    if len(sys.argv) > 2
    else Path(__file__).resolve().parents[2] / "public" / "replays"
)
# The study's released public traces (`<release>/<token>/<case>/`): a case is built only if every
# model's run of it is there.
RELEASE = Path(os.environ.get("YGG_REPLAY_RELEASE", WORK / "release")).expanduser()

# File-name token -> the model as the paper names it, its maker and the agent harness it ran in.
MODELS = {
    "opus": ("Claude Opus 5.5", "Anthropic", "Claude Code"),
    "fable": ("Claude Fable 5.2", "Anthropic", "Claude Code"),
    "haiku": ("Claude Haiku 5.5", "Anthropic", "Claude Code"),
    "gpt-6.1-sol": ("GPT-6.1 Sol", "OpenAI", "Codex"),
    "gpt-6-luna": ("GPT-6 Luna", "OpenAI", "Codex"),
    "deepseek-v4.1-flash": ("DeepSeek v4.1 Flash", "DeepSeek", "Codex"),
    "glm-5.3-flash": ("GLM-5.3 Flash", "Z.ai", "Codex"),
    "qwen4-max": ("Qwen 4 Max", "Alibaba", "Codex"),
}
ORDER = list(MODELS)

CASES = [
    {
        "id": "liver",
        "case": "HCC_054",
        "release": "liver",
        "volume": "HCC_054_0000.nii.gz",
        "segmenter": "nnInteractive",
    },
    {
        "id": "dental",
        "case": "ToothFairy3S_0013",
        "release": "dental",
        "volume": "ToothFairy3S_0013_0000.nii.gz",
        # The agent's array is the file's [k, j, i] array with axes 0 and 1 reversed (checked below
        # by the intensity inside a committed mask); it is shown anterior up.
        "agent_flip": (1, 1, 0),
        "flip_y": True,
        "window": (-400, 2500),
        "segmenter": "nnInteractive",
    },
    {
        "id": "bladder",
        "case": "C4_19",
        "release": "bladder",
        "volume": "C4_19_0000.nii.gz",
        "window": (0, 900),
        "upscale": 2,
        "segmenter": "nnInteractive",
    },
    {
        "id": "video",
        "case": "V0028",
        "release": "video",
        "clip": "video52_00400.mp4",
        "segmenter": "SAM 3",
    },
]

PATHISH = re.compile(r"(/state/|/work/|ws/output|\.nii\.gz|objects\.json|[0-9a-f]{8}-[0-9a-f]{4}-)")


def caption(text: str, limit: int = 240) -> str:
    """The agent's words as shown: the first paragraph, cut at a sentence end, no Markdown marks."""
    text = text.strip().split("\n\n")[0]
    text = " ".join(line for line in text.splitlines() if not line.lstrip().startswith("|"))
    text = re.sub(r"[`*]|^#+\s*", "", text).strip()
    sentences = re.split(r"(?<=[.!?])\s+", text)
    kept: list[str] = []
    for sentence in sentences:
        if PATHISH.search(sentence) or len(" ".join([*kept, sentence])) > limit:
            break
        kept.append(sentence)
    shown = " ".join(kept)
    if not shown and sentences and not PATHISH.search(sentences[0]):
        shown = sentences[0][:limit].rsplit(" ", 1)[0]
    return shown + (" …" if shown and len(shown) < len(text) else "")


def rle(labels: np.ndarray) -> dict[str, list[int]]:
    """Runs of each label of a 2D label map: per label a list of (row, first column, length)."""
    out: dict[str, list[int]] = {}
    for value in np.unique(labels):
        if value == 0:
            continue
        runs: list[int] = []
        on = labels == value
        for y in np.flatnonzero(on.any(axis=1)):
            row = np.concatenate(([0], on[y].astype(np.int8), [0]))
            edges = np.flatnonzero(np.diff(row))
            for x0, x1 in zip(edges[::2], edges[1::2], strict=False):
                runs += [int(y), int(x0), int(x1 - x0)]
        out[str(int(value))] = runs
    return out


def targets(case: dict) -> list[dict]:
    """The structures the readers were asked for, with the study's annotation guideline."""
    request = (RELEASE / case["release"] / "fable" / case["case"] / "request.txt").read_text()
    found = []
    for line in request.splitlines():
        m = re.match(r"- ([\w-]+): (.+?)\. Annotation guideline: (.+)", line)
        if m:
            found.append({"id": m[1], "name": m[2], "guideline": m[3].strip()})
    return found


def read_clip(path: Path) -> np.ndarray:
    probe = (
        subprocess.run(  # noqa: S603 - ffprobe found on PATH, fixed arguments
            [  # noqa: S607
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
                str(path),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        .stdout.strip()
        .split(",")
    )
    w, h = int(probe[0]), int(probe[1])
    raw = subprocess.run(  # noqa: S603 - ffmpeg found on PATH, fixed arguments
        [  # noqa: S607
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-",
        ],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, h, w, 3)


def build_run(
    case: dict, token: str, path: Path, vol, names: list[str], out: Path, images: dict[int, str]
) -> dict:
    replay = load_replay(path)
    steps, objects = replay["steps"], replay["objects"]
    n0, h, w = replay["grid"]["shape"]
    flip_y = case.get("flip_y", False)

    def label_of(obj: int) -> int:
        name = objects[obj]["name"]
        return names.index(name) + 1 if name in names else len(names) + 1

    committed: dict[int, dict] = {}  # object -> mask, in commit order
    open_obj, open_mask = None, None
    cur = None  # the slice (or frame) on screen
    camera = None
    masks: list[dict] = []
    mask_index: dict[str, int] = {}
    frames: list[dict] = []

    def label_map(a0: int) -> int | None:
        labels = np.zeros((h, w), np.uint8)
        for obj, mask in committed.items():
            labels[mask_plane(mask, a0, (h, w))] = label_of(obj)
        if open_obj is not None and open_mask:
            labels[mask_plane(open_mask, a0, (h, w))] = label_of(open_obj)
        if flip_y:
            labels = labels[::-1]
        if not labels.any():
            return None
        runs = rle(labels)
        key = f"{a0}:{json.dumps(runs)}"
        if key not in mask_index:
            mask_index[key] = len(masks)
            masks.append(runs)
        return mask_index[key]

    def emit(i: int, step: dict, **extra) -> None:
        nonlocal cur
        if cur is None:
            cur = n0 // 2
        images.setdefault(cur, None)
        frame = {
            "n": i + 1,
            "t": round(step["t"], 1),
            "kind": step["kind"],
            "slice": cur,
            "mask": label_map(cur),
        }
        if camera:
            frame["view"] = camera
        frame.update({k: v for k, v in extra.items() if v is not None})
        frames.append(frame)

    for i, step in enumerate(steps):
        kind = step["kind"]
        if kind == "say":
            text = caption(say_text(step))
            if text:
                emit(i, step, text=text)
        elif kind == "view":
            axes = step.get("axes")
            if axes is not None and 0 not in axes:
                continue  # a coronal or sagittal view: not drawn
            c = step["center"]
            size = step.get("size")
            size = (
                float(size)
                if isinstance(size, (int, float))
                else float(max(size[1:]))
                if size
                else float(max(h, w))
            )
            cur = round(c[0])
            camera = [round(c[2], 1), round((h - 1 - c[1]) if flip_y else c[1], 1), round(size, 1)]
            emit(i, step)
        elif kind == "new-object":
            open_obj, open_mask = step["object"], None
        elif kind == "prompt":
            open_obj, open_mask = step["object"], step["mask"]
            pts = step["points"]
            planes = sorted({round(p[0]) for p in pts})
            cur = planes[len(planes) // 2]
            emit(
                i,
                step,
                tool=step["tool"],
                positive=bool(step["positive"]),
                object=objects[open_obj]["name"],
                points=[
                    [round(p[2], 1), round((h - 1 - p[1]) if flip_y else p[1], 1)] for p in pts
                ],
                planes=planes if len(planes) > 1 else None,
                voxels=step["mask"]["voxels"],
            )
        elif kind == "undo":
            open_obj = step["object"]
            open_mask = step["mask"] if step["mask"] and step["mask"].get("bbox") else None
            emit(
                i,
                step,
                object=objects[open_obj]["name"],
                voxels=(step["mask"] or {}).get("voxels", 0),
            )
        elif kind == "discard":
            name = objects[step["object"]]["name"]
            open_obj, open_mask = None, None
            emit(i, step, object=name)
        elif kind == "commit":
            committed.pop(step["object"], None)
            committed[step["object"]] = step["mask"]
            open_obj, open_mask = None, None
            note = caption(step["notes"]) if step.get("notes") else None
            emit(
                i,
                step,
                object=objects[step["object"]]["name"],
                confidence=step["confidence"],
                text=note,
                voxels=step["mask"]["voxels"],
            )
        elif kind == "delete":
            committed.pop(step["object"], None)
            emit(i, step, object=objects[step["object"]]["name"])
        elif kind == "edit" and step.get("mask") is not None:
            committed[step["object"]] = step["mask"]
            emit(i, step, object=objects[step["object"]]["name"], voxels=step["mask"]["voxels"])

    if vol is not None and committed:
        obj, mask = next(iter(committed.items()))
        (l0, h0), (_l1, _h1), (_l2, _h2) = mask["bbox"]
        mid = (l0 + h0) // 2
        inside = vol[mid][mask_plane(mask, mid, (h, w))]
        print(
            f"    {token}: median intensity inside '{objects[obj]['name']}'",
            f"= {np.median(inside):.0f}",
        )

    name, maker, harness = MODELS[token]
    run = {
        "format": "ygg.landing-replay@1",
        "case": case["case"],
        "model": name,
        "maker": maker,
        "harness": harness,
        "modelId": replay["agent"]["model"],
        "effort": replay["agent"]["effort"],
        "duration": round(replay["duration"]),
        "steps": len(steps),
        "shown": len(frames),
        "width": w,
        "height": h,
        "planes": n0,
        "committed": [
            {"object": objects[o]["name"], "voxels": m["voxels"]} for o, m in committed.items()
        ],
        "frames": frames,
        "masks": masks,
    }
    (out / f"{token}.json").write_text(json.dumps(run, ensure_ascii=False, separators=(",", ":")))
    return {
        "token": token,
        "model": name,
        "maker": maker,
        "harness": harness,
        "duration": run["duration"],
        "steps": run["steps"],
        "shown": run["shown"],
        "prompts": sum(f["kind"] == "prompt" for f in frames),
        "undos": sum(f["kind"] in ("undo", "discard") for f in frames),
        "committed": run["committed"],
        "bytes": (out / f"{token}.json").stat().st_size,
    }


def build_case(case: dict) -> dict:
    out = OUT / case["id"]
    out.mkdir(parents=True, exist_ok=True)
    for old in out.iterdir():
        old.unlink()
    files = {
        re.match(r"agent-replay-\w+?-(.+)-[0-9a-f]{8}-[0-9a-f]{4}\.json\.gz", p.name)[1]: p
        for p in sorted((WORK / "cases" / case["case"]).glob("agent-replay-*.json.gz"))
    }
    for token in files:
        require(
            (RELEASE / case["release"] / token / case["case"]).is_dir(),
            f"not a released case: {token} {case['case']}",
        )
    first = load_replay(next(iter(files.values())))
    video = first["grid"]["kind"] == "video"
    n0, h, w = first["grid"]["shape"]
    names = [t["id"] for t in targets(case)]
    print(case["id"], case["case"], first["grid"]["shape"], "targets", names)

    if video:
        clip = read_clip(WORK / "data" / case["clip"])
        require(list(clip.shape[:3]) == [n0, h, w], f"clip {clip.shape} is not the grid")
        vol = None
    else:
        vol = np.asarray(nib.load(WORK / "data" / case["volume"]).dataobj).transpose(2, 1, 0)
        require(list(vol.shape) == [n0, h, w], f"scan {vol.shape} is not the grid {[n0, h, w]}")
        for axis, flip in enumerate(case.get("agent_flip", (0, 0, 0))):
            if flip:
                vol = np.flip(vol, axis)

    images: dict[int, str | None] = {}
    runs = [
        build_run(case, token, files[token], vol, names, out, images)
        for token in ORDER
        if token in files
    ]

    window = tuple(case.get("window") or first["window"])
    up = case.get("upscale", 1)
    for a0 in sorted(images):
        name = f"{'f' if video else 's'}{a0:03d}.webp"
        if video:
            im = Image.fromarray(clip[a0]).resize((640, 360), Image.LANCZOS)
        else:
            plane = vol[a0][::-1] if case.get("flip_y") else vol[a0]
            im = Image.fromarray((windowed(plane, window) * 255).astype(np.uint8), "L")
            if up > 1:
                im = im.resize((w * up, h * up), Image.LANCZOS)
        im.save(out / name, quality=80 if video else 84, method=6)
        images[a0] = name
    hdr = None if video else nib.load(WORK / "data" / case["volume"]).header.get_zooms()
    meta = {
        "id": case["id"],
        "case": case["case"],
        "kind": "video" if video else "volume",
        "width": w,
        "height": h,
        "planes": n0,
        "spacing": None
        if video
        else [round(float(hdr[2]), 2), round(float(hdr[1]), 3), round(float(hdr[0]), 3)],
        "window": None if video else list(window),
        "segmenter": case["segmenter"],
        "targets": targets(case),
        "images": {str(k): v for k, v in sorted(images.items())},
        "runs": runs,
    }
    (out / "index.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    size = sum(p.stat().st_size for p in out.iterdir())
    print(f"  {len(runs)} runs, {len(images)} images, {size / 1e6:.1f} MB")
    return meta


if __name__ == "__main__":
    only = sys.argv[3:] if len(sys.argv) > 3 else None
    for c in CASES:
        if not only or c["id"] in only:
            build_case(c)
