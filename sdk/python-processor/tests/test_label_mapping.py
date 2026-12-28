"""Label mappings of a project's pipeline (contracts 1.63.0, YGG1 1.14): a processor keeps
reading and writing its own label IDs, and the SDK translates them to and from the bound tasks',
under the bindings of its signed step (lease checks, contracts 1.64.0).
"""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path
from typing import Any

import pytest
from fake_api import FakeApi
from test_runner import copy, run, runner, stand_in  # noqa: F401 (the fixture)
from test_stacked import GEOMETRY, labelmap, mask

from yggdrasil_processor import Job
from yggdrasil_processor.crypto import LogState
from yggdrasil_processor.job import COVERS_REF, Asset, Entity, missing_labels
from yggdrasil_processor.labelmap import Geometry, read_labelmap
from yggdrasil_processor.runner import check_bindings
from yggdrasil_processor.trust import TrustError, check_pipeline

DESCRIPTOR: dict[str, Any] = {
    "inputs": {
        "level": "series",
        "modalities": ["ygg.volume@1"],
        "annotations": [
            {"id": "teeth", "type": "ygg.segmentation.labelmap@1", "labels": ["t", "r"]}
        ],
    },
    "outputs": [
        {"id": "structures", "type": "ygg.segmentation.labelmap@1", "labels": ["a", "b", "c"]}
    ],
}
MANIFEST: dict[str, Any] = {
    "tasks": [
        {
            "id": "anatomy",
            "type": "ygg.segmentation.labelmap@1",
            "config": {"labels": [{"id": "jaw"}, {"id": "skull"}]},
        }
    ]
}


def job(tmp_path: Path, **mappings: Any) -> Job:
    series = Entity("series", "s", "st", {"kind": "series", "geometry": GEOMETRY})
    return Job(
        id="j",
        project="p",
        targets=[series.target],
        parameters={},
        parameters_hash="",
        outputs={"structures": "anatomy@1"},
        descriptor=DESCRIPTOR,
        manifest=MANIFEST,
        entities={"s": series},
        assets={"m": Asset("m", "s", tmp_path / "m.nii.gz", None, data=mask({1: 3, 2: 2}))},
        annotations=[labelmap("a1", "teeth", "submitted", "m", {1: "tooth", 2: "root"})],
        work_dir=tmp_path,
        cancelled=threading.Event(),
        logger=lambda entry: None,
        input_tasks={"teeth": "teeth"},
        **mappings,
    )


def test_an_input_reads_the_processors_labels(tmp_path: Path) -> None:
    current = job(tmp_path, input_labels={"teeth": {"tooth": "t"}})
    [annotation] = current.inputs("teeth")
    opened = current.read_labelmap(annotation)
    # `root` is not mapped: left out of what the processor reads.
    assert opened.labels == {1: "t"}
    assert opened.counts() == {"t": 3}
    # Two task labels onto one: their voxels add up.
    merged = job(tmp_path, input_labels={"teeth": {"tooth": "t", "root": "t"}})
    assert merged.read_labelmap(annotation).counts() == {"t": 5}
    # Without a mapping, the task's labels pass as they are.
    assert job(tmp_path).read_labelmap(annotation).labels == {1: "tooth", 2: "root"}


def test_an_output_writes_the_tasks_labels(tmp_path: Path) -> None:
    current = job(tmp_path, output_labels={"structures": {"a": "jaw", "b": "jaw", "c": None}})
    series = current.entities["s"]
    current.add_labelmap("structures", series, mask({1: 3, 2: 2, 3: 1}), {1: "a", 2: "b", 3: "c"})
    [annotation] = current.output_annotations
    assert annotation.payload["body"]["segments"] == [{"value": 1, "label": "jaw", "voxels": 5}]
    [asset] = current.output_assets
    assert isinstance(asset.source, bytes)
    written = read_labelmap(asset.source, Geometry.from_json(GEOMETRY))
    # `b` joined `a`'s value and `c` was erased: values and labels stay unique.
    assert written.counts() == {1: 5}


def test_a_renaming_keeps_the_mask(tmp_path: Path) -> None:
    current = job(tmp_path, output_labels={"structures": {"a": "jaw", "b": "skull"}})
    source = mask({1: 3, 2: 2})
    current.add_labelmap("structures", current.entities["s"], source, {1: "a", 2: "b"})
    [annotation] = current.output_annotations
    assert [(s["value"], s["label"]) for s in annotation.payload["body"]["segments"]] == [
        (1, "jaw"),
        (2, "skull"),
    ]
    assert current.output_assets[0].source == source


def test_an_unmapped_label_the_task_lacks_is_refused(tmp_path: Path) -> None:
    current = job(tmp_path, output_labels={"structures": {"a": "jaw"}})
    with pytest.raises(ValueError, match="has no labels"):
        current.add_labelmap(
            "structures", current.entities["s"], mask({1: 1, 2: 1}), {1: "a", 2: "b"}
        )


def test_missing_labels_follow_the_mapping() -> None:
    bound = {"structures": "anatomy@1"}
    assert missing_labels(DESCRIPTOR, MANIFEST, bound) == {
        "structures": ("anatomy", ["a", "b", "c"])
    }
    mapped = {"structures": {"a": "jaw", "b": "skull", "c": None}}
    assert missing_labels(DESCRIPTOR, MANIFEST, bound, mapped) == {}
    assert missing_labels(DESCRIPTOR, MANIFEST, bound, {"structures": {"a": "jaw"}}) == {
        "structures": ("anatomy", ["b", "c"])
    }


def _state(text: str) -> LogState:
    return LogState(
        "p",
        bytes(32),
        1,
        bytes(32),
        pipeline=(1, hashlib.sha256(text.encode()).digest()),
        pipelines={1: hashlib.sha256(text.encode()).digest()},
    )


def test_the_pipeline_is_checked_against_the_signed_log() -> None:
    text = json.dumps({"pipelineVersion": 1, "steps": []})
    assert check_pipeline(_state(text), 1, {"version": 1, "text": text}) == {
        "pipelineVersion": 1,
        "steps": [],
    }
    with pytest.raises(TrustError, match="SHA-256"):
        check_pipeline(_state(text), 1, {"version": 1, "text": text + " "})
    with pytest.raises(TrustError, match="current version"):
        check_pipeline(_state(text), 1, None)


# --- Labels outside masks: shapes, temporal and signal bodies -------------------------------

TOOLS: dict[str, Any] = {
    "outputs": [
        {"id": "boxes", "type": "ygg.geometry.box@1", "labels": ["tools-camera", "liver", "fat"]},
        {
            "id": "phases",
            "type": "ygg.temporal.interval@1",
            "labels": ["tools-camera", "liver", "fat"],
        },
        {"id": "anatomy", "type": "ygg.segmentation.labelmap@1", "labels": ["liver"]},
    ]
}
SURGERY: dict[str, Any] = {
    "tasks": [
        {
            "id": task,
            "type": kind,
            "config": {"labels": [{"id": "grabber"}, {"id": "liver"}]},
        }
        for task, kind in (
            ("tools", "ygg.geometry.box@1"),
            ("steps", "ygg.temporal.interval@1"),
            ("organs", "ygg.segmentation.labelmap@1"),
        )
    ]
}
CAMERA_TO_GRABBER = {"tools-camera": "grabber", "fat": None}


def surgery(tmp_path: Path, **mappings: Any) -> Job:
    video = Asset("v", "s", tmp_path / "v.mp4", {"video": {}})
    return Job(
        id="j",
        project="p",
        targets=[{"kind": "asset", "id": "v"}],
        parameters={},
        parameters_hash="",
        outputs={"boxes": "tools@1", "phases": "steps@1", "anatomy": "organs@1"},
        descriptor=TOOLS,
        manifest=SURGERY,
        entities={},
        assets={"v": video},
        annotations=[],
        work_dir=tmp_path,
        cancelled=threading.Event(),
        logger=lambda entry: None,
        **mappings,
    )


BOX = {"space": "pixel", "geometry": {"type": "Box", "min": [0, 0], "max": [2, 2]}}


def test_a_shape_carries_the_tasks_label(tmp_path: Path) -> None:
    current = surgery(tmp_path, output_labels={"boxes": CAMERA_TO_GRABBER})
    video = current.assets["v"]
    camera = current.add_annotation("boxes", video, {"label": "tools-camera"}, selector=BOX)
    liver = current.add_annotation("boxes", video, {"label": "liver"}, selector=BOX)
    # Mapped onto the task's ID; an unmapped label keeps its own.
    assert [a.payload["body"]["label"] for a in current.output_annotations] == [
        "grabber",
        "liver",
    ]
    assert [a.id for a in current.output_annotations] == [camera, liver]
    # A label the mapping leaves out is not written.
    assert current.add_annotation("boxes", video, {"label": "fat"}, selector=BOX) is None
    assert len(current.output_annotations) == 2


def test_without_a_mapping_a_shape_keeps_its_label(tmp_path: Path) -> None:
    current = surgery(tmp_path)
    current.add_annotation("boxes", current.assets["v"], {"label": "liver"}, selector=BOX)
    assert current.output_annotations[0].payload["body"] == {"label": "liver"}
    # The task must define it, mapped or not.
    with pytest.raises(ValueError, match="has no labels"):
        current.add_annotation(
            "boxes", current.assets["v"], {"label": "tools-camera"}, selector=BOX
        )


def test_a_suggestion_to_cover_keeps_whatever_label_it_has(tmp_path: Path) -> None:
    current = surgery(tmp_path)
    current.output_tasks["boxes"] = COVERS_REF
    # No manifest defines the reserved task, so no label of it can lack.
    current.add_annotation("boxes", current.assets["v"], {"label": "fat"}, selector=BOX)
    assert current.output_annotations[0].payload["body"] == {"label": "fat"}


def test_temporal_items_carry_the_tasks_labels(tmp_path: Path) -> None:
    current = surgery(tmp_path, output_labels={"phases": CAMERA_TO_GRABBER})
    video = current.assets["v"]
    intervals = [
        {"start": 0, "end": 1, "startTime": 0, "endTime": 0.04, "label": "tools-camera"},
        {"start": 1, "end": 2, "startTime": 0.04, "endTime": 0.08, "label": "fat"},
        {"start": 2, "end": 3, "startTime": 0.08, "endTime": 0.12, "label": "liver"},
    ]
    current.add_annotation("phases", video, {"intervals": intervals})
    [annotation] = current.output_annotations
    # Renamed, left out, kept: the other members stay as they were.
    assert annotation.payload["body"]["intervals"] == [
        {"start": 0, "end": 1, "startTime": 0, "endTime": 0.04, "label": "grabber"},
        {"start": 2, "end": 3, "startTime": 0.08, "endTime": 0.12, "label": "liver"},
    ]
    # A body whose every item is left out is not written.
    only_fat = {"intervals": [{**intervals[1], "label": "fat"}]}
    assert current.add_annotation("phases", video, only_fat) is None
    assert len(current.output_annotations) == 1


def test_a_mapped_mask_goes_through_add_labelmap(tmp_path: Path) -> None:
    current = surgery(tmp_path, output_labels={"anatomy": {"liver": "grabber"}})
    body = {
        "mask": {"asset": "a", "encoding": "nifti+gzip"},
        "segments": [{"value": 1, "label": "liver"}],
    }
    with pytest.raises(ValueError, match="add_labelmap"):
        current.add_annotation("anatomy", current.assets["v"], body)


def test_the_lease_binds_outputs_as_the_signed_step() -> None:
    step = {
        "id": "s",
        "outputs": [
            {"output": "boxes", "task": "tools", "labels": CAMERA_TO_GRABBER},
            {"output": "pano", "modality": "pano"},
        ],
    }
    leased = [
        {"output": "boxes", "task": "tools@4"},
        {"output": "pano", "modality": "pano", "plugin": "ygg.image2d@1"},
    ]
    check_bindings(leased, step)
    check_bindings(leased[:1], step)
    # The server cannot point an output, and so its signed mapping, at another task.
    with pytest.raises(TrustError, match="otherwise than"):
        check_bindings([{"output": "boxes", "task": "steps@4"}], step)
    with pytest.raises(TrustError, match="otherwise than"):
        check_bindings([{"output": "phases", "task": "steps@4"}], step)
    with pytest.raises(TrustError, match="otherwise than"):
        check_bindings([{"output": "pano", "modality": "other", "plugin": "x"}], step)


def test_an_output_bound_to_several_tasks_leases_any_of_them() -> None:
    # The dictation processor's caption goes into two text tasks: a lease for either is the
    # signed step's, a lease for a third is not.
    step = {
        "outputs": [
            {"output": "caption", "task": "finding"},
            {"output": "caption", "task": "report"},
        ]
    }
    check_bindings([{"output": "caption", "task": "finding@1"}], step)
    check_bindings([{"output": "caption", "task": "report@1"}], step)
    check_bindings(
        [{"output": "caption", "task": "finding@1"}, {"output": "caption", "task": "report@1"}],
        step,
    )
    with pytest.raises(TrustError, match="otherwise than"):
        check_bindings([{"output": "caption", "task": "summary@1"}], step)


def test_a_lease_that_rebinds_an_output_fails_its_job(tmp_path: Path) -> None:
    fake = FakeApi()
    job_id = fake.add_job(b"abc")
    fake.queue[-1]["outputs"][0]["task"] = "note@3"
    run(runner(fake, copy, tmp_path).run(max_jobs=1))
    # Nothing is written under a binding the signed step does not have.
    assert fake.status[job_id] == "failed"
    assert "results" not in fake.calls and "uploads" not in fake.calls


def test_a_lease_of_another_pipeline_version_reloads_the_context(tmp_path: Path) -> None:
    fake = FakeApi()
    fake.add_job(b"abc")
    run(runner(fake, copy, tmp_path).run(max_jobs=1))
    assert fake.calls.count("context") == 1
    again = FakeApi()
    job_id = again.add_job(b"abc")
    again.queue[-1]["pipelineVersion"] = 2
    (tmp_path / "again").mkdir()
    run(runner(again, copy, tmp_path / "again").run(max_jobs=1))
    # The context is read again before the job, which then runs as usual.
    assert again.calls.count("context") == 2
    assert again.status[job_id] == "succeeded"
