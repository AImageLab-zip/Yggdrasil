"""The agent reader as a Yggdrasil processor: a job's series in, the agent's masks out.

    ygg-processor run ygg_agent_reader.processor:process --descriptor descriptor.json

For each target series it writes the volume as NIfTI in the job's work directory, asks the agent
for the labels of the task the `structures` output is bound to (their names and guidelines, as
readers see them), and posts one labelmap proposal. Where the `trace` output is bound, the run's
trace (cost, minutes, tool calls, effort and confidence per label) is attached to the series, with
its replay (agent-replay.json.gz, specs/replay/agent-v1.md) as a second file of the attachment.

Settings of the machine (environment): YGG_AGENT_KEY_FILE (the provider's API key),
YGG_AGENT_BUDGET_USD and YGG_AGENT_STATE (the spending cap over all jobs and where its ledger and
the runs are kept; default /state), YGG_AGENT_SERVER ('local' or an nninteractive-server URL).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import numpy as np

from . import replay
from .budget import Ledger
from .run import annotate

STRUCTURES, TRACE = "structures", "trace"


def label_volume(
    masks: dict[str, np.ndarray], order: list[str], shape: tuple[int, ...]
) -> tuple[np.ndarray, dict[int, str]]:
    """One volume of label values from the targets' masks, and {value: label id}.

    Values follow the task's label order (1, 2, …) and only labels with a mask get one. A voxel
    holds one value, so where masks overlap the smaller structure keeps the voxel (a tumour
    inside the liver, a canal inside the jawbone)."""
    volume = np.zeros(shape, np.uint16)
    values = {
        label: i for i, label in enumerate(order, start=1) if label in masks and masks[label].any()
    }
    for label in sorted(values, key=lambda k: -int(masks[k].sum())):
        volume[masks[label]] = values[label]
    return volume, {value: label for label, value in values.items() if (volume == value).any()}


def targets_of(task: dict[str, Any], only: list[str] | None) -> list[dict[str, str]]:
    """The task's labels as the agent's targets, in the task's order; `only` keeps those label
    IDs."""
    labels = task.get("config", {}).get("labels", [])
    unknown = sorted(set(only or []) - {label["id"] for label in labels})
    if unknown:
        raise ValueError(f"task {task.get('id')!r} has no labels {unknown}")
    return [
        {
            "id": label["id"],
            "name": str(label["name"]),
            "guideline": str(label.get("guideline") or ""),
        }
        for label in labels
        if not only or label["id"] in only
    ]


REPLAY_FILE = {"name": replay.FILE_NAME, "mediaType": replay.MEDIA_TYPE}


def replay_file(run_dir: Path, series: str, job: str) -> bytes | str:
    """The run's replay (agent-replay.json.gz), or why there is none: a replay that cannot be
    built must not fail the job, whose masks and trace are made."""
    try:
        return replay.replay_bytes(replay.build_replay(run_dir, series=series, job=job))
    except Exception as e:  # any failure: the job goes on without the replay
        return f"{type(e).__name__}: {e}"


def process(job: Any) -> None:
    p = job.parameters
    if p.get("sendViews") is not True:
        # Nothing is decrypted before this: load_series below is the first read of an input.
        raise ValueError(
            "this processor sends rendered views of the images to the agent's model provider: "
            "run it with 'sendViews' confirmed, and only on data that may be sent there"
        )
    import nibabel as nib

    from yggdrasil_processor.volumes import aligned, labelmap_bytes, load_series, to_nifti

    targets = targets_of(job.task(STRUCTURES), p.get("labels") or None)
    state = Path(os.environ.get("YGG_AGENT_STATE", "/state"))
    ledger = Ledger(state / "ledger.jsonl", float(os.environ.get("YGG_AGENT_BUDGET_USD", "0")))
    key_file = os.environ.get("YGG_AGENT_KEY_FILE")
    try:
        job.task(TRACE)
        with_trace = True
    except KeyError:
        with_trace = False

    series_list = job.targets_as("series")
    for done, series in enumerate(series_list, start=1):
        job.check()
        allowance = ledger.allowance(float(p.get("budgetUsd", 4)))
        if allowance is None:
            raise RuntimeError(
                f"the machine's spending cap is reached ({ledger.spent():.2f} of "
                f"{ledger.cap:.2f} USD)"
            )
        volume = load_series(series, job)
        source = to_nifti(volume, job.work_dir / f"{series.id}.nii.gz")
        run_dir = state / "runs" / str(job.id) / str(series.id)
        job.log(
            f"series {done} of {len(series_list)}: the agent is annotating {len(targets)} "
            f"structures",
            progress=(done - 1) / len(series_list),
        )
        trace = annotate(
            source,
            targets,
            run_dir,
            model=str(p.get("model", "opus")),
            effort=str(p.get("effort", "medium")),
            mode=str(p.get("mode", "parity")),
            views3d=bool(p.get("views3d", True)),
            guidelines=bool(p.get("guidelines", True)),
            budget_usd=allowance,
            max_minutes=float(p.get("maxMinutes", 45)),
            may_be_absent=True,
            server=os.environ.get("YGG_AGENT_SERVER", "local"),
            key_file=Path(key_file) if key_file else None,
        )
        ledger.add(f"{job.id}/{series.id}", trace["cost_usd"], trace["cost_estimated"])

        masks = {}
        for t in targets:
            path = run_dir / "masks" / f"{t['id']}.nii.gz"
            if path.exists():
                masks[t["id"]] = aligned(nib.load(path), volume.geometry) > 0
        mask, segments = label_volume(masks, [t["id"] for t in targets], volume.geometry.dimensions)
        job.log(
            f"series {done} of {len(series_list)}: {len(segments)} of {len(targets)} structures, "
            f"{trace['wall_s'] / 60:.1f} min, {trace['cost_usd']:.2f} USD",
            progress=done / len(series_list),
        )
        if segments:
            job.add_labelmap(STRUCTURES, series, labelmap_bytes(volume.geometry, mask), segments)
        if with_trace:
            data = json.dumps(trace, indent=2).encode()
            asset = job.add_asset(series, data)
            files = [
                {
                    "asset": asset,
                    "name": "agent-trace.json",
                    "mediaType": "application/json",
                    "size": len(data),
                }
            ]
            made = replay_file(run_dir, str(series.id), str(job.id))
            if isinstance(made, str):
                job.log(f"series {done} of {len(series_list)}: no replay ({made})", "warning")
            else:
                asset = job.add_asset(series, made)
                files.append({"asset": asset, **REPLAY_FILE, "size": len(made)})
            job.add_annotation(TRACE, series, {"files": files}, assets=[f["asset"] for f in files])
