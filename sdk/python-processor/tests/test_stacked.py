"""Stacked processors (contracts 1.34.0): a job's inputs by ID, of the task the manifest binds,
an input labelmap opened on its series' geometry, and the `classify-from-segmentation` example.
"""

from __future__ import annotations

import importlib.util
import threading
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from yggdrasil_processor import InputLabelmap, Job
from yggdrasil_processor.job import Annotation, Asset, Entity
from yggdrasil_processor.labelmap import Geometry, write_labelmap

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "classify-from-segmentation"
GEOMETRY = {
    "dimensions": [4, 3, 2],
    "spacing": [1.0, 1.0, 2.0],
    "origin": [0.0, 0.0, 0.0],
    "direction": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
}
DESCRIPTOR: dict[str, Any] = {
    "inputs": {
        "level": "series",
        "modalities": ["ygg.volume@1"],
        "annotations": [{"id": "segmentation", "type": "ygg.segmentation.labelmap@1"}],
    },
    "outputs": [{"id": "burden", "type": "ygg.classification.single@1"}],
}


def example() -> ModuleType:
    spec = importlib.util.spec_from_file_location("classify_example", EXAMPLE / "classify.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def mask(values: dict[int, int]) -> bytes:
    """A labelmap on ``GEOMETRY``: the first voxels hold each value as many times as given."""
    geometry = Geometry.from_json(GEOMETRY)
    voxels = bytearray(24)
    at = 0
    for value, count in values.items():
        voxels[at : at + count] = bytes([value]) * count
        at += count
    return write_labelmap(geometry, bytes(voxels), "uint8")


def labelmap(
    annotation_id: str, task: str, status: str, asset: str, segments: dict[int, str]
) -> Annotation:
    return Annotation(
        {
            "id": annotation_id,
            "task": f"{task}@1",
            "type": "ygg.segmentation.labelmap@1",
            "target": {"kind": "series", "id": "s"},
            "status": status,
        },
        {
            "body": {
                "mask": {"asset": asset, "encoding": "nifti+gzip"},
                "segments": [{"value": v, "label": label} for v, label in segments.items()],
            },
            "selector": {"space": "voxel", "frameOfReference": "series"},
        },
    )


def job(
    tmp_path: Path,
    values: dict[int, int],
    *,
    bound: dict[str, str] | None = None,
    parameters: dict[str, Any] | None = None,
) -> Job:
    series = Entity("series", "s", "st", {"kind": "series", "geometry": GEOMETRY})
    assets = {
        name: Asset(name, "s", tmp_path / f"{name}.nii.gz", None, data=mask(values))
        for name in ("m1", "m2", "m3")
    }
    segments = {1: "tooth", 2: "root"}
    return Job(
        id="j",
        project="p",
        targets=[series.target],
        parameters=parameters or {"largeMl": 1.0},
        parameters_hash="",
        outputs={"burden": "caries@1"},
        descriptor=DESCRIPTOR,
        manifest={"tasks": [{"id": "caries", "type": "ygg.classification.single@1"}]},
        entities={"s": series},
        assets=assets,
        annotations=[
            labelmap("a1", "teeth", "submitted", "m1", segments),
            labelmap("a2", "other", "submitted", "m2", segments),
            labelmap("a3", "teeth", "proposal", "m3", segments),
        ],
        work_dir=tmp_path,
        cancelled=threading.Event(),
        logger=lambda entry: None,
        input_tasks={"segmentation": "teeth"} if bound is None else bound,
    )


def test_inputs_by_id_read_the_bound_task(tmp_path: Path) -> None:
    bound = job(tmp_path, {1: 3, 2: 2})
    assert [a.id for a in bound.inputs("segmentation")] == ["a1"]
    assert [a.id for a in bound.inputs("segmentation", {"kind": "series", "id": "s"})] == ["a1"]
    assert bound.inputs("segmentation", {"kind": "series", "id": "elsewhere"}) == []
    # Unbound: every task of the input's type, in its statuses (submitted by default).
    unbound = job(tmp_path, {1: 3}, bound={})
    assert [a.id for a in unbound.inputs("segmentation")] == ["a1", "a2"]
    with pytest.raises(KeyError):
        bound.inputs("nope")


def test_an_optional_input_without_annotations_is_empty(tmp_path: Path) -> None:
    current = job(tmp_path, {}, bound={"segmentation": "empty"})
    [read] = DESCRIPTOR["inputs"]["annotations"]
    inputs = {**DESCRIPTOR["inputs"], "annotations": [{**read, "optional": True}]}
    current.descriptor = {**DESCRIPTOR, "inputs": inputs}
    assert current.inputs("segmentation") == []


@pytest.mark.parametrize(
    ("status", "found"),
    [
        (["accepted"], ["a1"]),
        (["submitted"], ["a1"]),
        (["accepted", "proposal"], ["a1", "a3"]),
        (["rejected"], []),
    ],
)
def test_accepted_means_submitted(tmp_path: Path, status: list[str], found: list[str]) -> None:
    """As the server reads a descriptor's statuses (`ygg_api.processors.inputs.statuses`)."""
    current = job(tmp_path, {1: 3})
    [needed] = DESCRIPTOR["inputs"]["annotations"]
    inputs = {**DESCRIPTOR["inputs"], "annotations": [{**needed, "status": status}]}
    current.descriptor = {**DESCRIPTOR, "inputs": inputs}
    assert [a.id for a in current.inputs("segmentation")] == found


def test_an_input_labelmap_opens_on_its_series(tmp_path: Path) -> None:
    current = job(tmp_path, {1: 3, 2: 2})
    [annotation] = current.inputs("segmentation")
    opened = current.read_labelmap(annotation)
    assert isinstance(opened, InputLabelmap)
    assert opened.labels == {1: "tooth", 2: "root"}
    assert opened.counts() == {"tooth": 3, "root": 2}
    # 1 x 1 x 2 mm voxels: 2 µL each.
    assert opened.volumes_ml() == {"tooth": 0.006, "root": 0.004}
    del current.assets["m1"]
    with pytest.raises(ValueError, match="not among the inputs"):
        current.read_labelmap(annotation)


@pytest.mark.parametrize(
    ("values", "large_ml", "choice"),
    [({1: 3, 2: 2}, 1.0, "small"), ({1: 3, 2: 2}, 0.01, "large"), ({}, 1.0, "none")],
)
def test_classify_example(
    tmp_path: Path, values: dict[int, int], large_ml: float, choice: str
) -> None:
    current = job(tmp_path, values, parameters={"largeMl": large_ml})
    example().process(current)
    [output] = current.output_annotations
    assert (output.output, output.target, output.payload) == (
        "burden",
        {"kind": "series", "id": "s"},
        {"body": {"choice": choice}},
    )
    assert output.derived_from == ["a1"]


def test_a_video_frames_mask_opens_on_the_videos_pixel_grid(tmp_path: Path) -> None:
    """A mask of one video frame (an asset-level labelmap) opens on the video's pixel grid,
    from the video asset's metadata: how a propagation reads the frame it starts from."""
    grid = Geometry.pixel(4, 3)
    voxels = bytes([0, 1, 1, 0] * 3)
    video_meta = {"kind": "asset", "format": "mp4", "video": {"width": 4, "height": 3}}
    assets = {
        "v": Asset("v", "s", tmp_path / "v.mp4", video_meta, data=b"mp4"),
        "m": Asset("m", "s", tmp_path / "m.nii.gz", None, data=write_labelmap(grid, voxels)),
    }
    framed = Annotation(
        {
            "id": "a",
            "task": "organs@1",
            "type": "ygg.segmentation.labelmap@1",
            "target": {"kind": "asset", "id": "v"},
            "status": "draft",
            "frame": 5,
        },
        {
            "body": {
                "mask": {"asset": "m", "encoding": "nifti+gzip"},
                "segments": [{"value": 1, "label": "gallbladder"}],
            },
            "selector": {"space": "pixel", "frame": 5},
        },
    )
    current = Job(
        id="j",
        project="p",
        targets=[{"kind": "series", "id": "s"}],
        parameters={},
        parameters_hash="",
        outputs={},
        descriptor=DESCRIPTOR,
        manifest={"tasks": []},
        entities={"s": Entity("series", "s", "st", {"kind": "series"})},
        assets=assets,
        annotations=[framed],
        work_dir=tmp_path,
        cancelled=threading.Event(),
        logger=lambda entry: None,
    )
    opened = current.read_labelmap(framed)
    assert framed.frame == 5
    assert opened.labelmap.geometry.dimensions == (4, 3, 1)
    assert opened.counts() == {"gallbladder": 6}
    assets["v"].meta = {"kind": "asset", "format": "mp4"}
    with pytest.raises(ValueError, match="unknown size"):
        current.read_labelmap(framed)
