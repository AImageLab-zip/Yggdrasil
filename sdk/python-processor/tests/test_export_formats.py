"""The export worker's formats beyond the native layout (``specs/export/native-v1.md``
§6 to §8), against the in-memory fake: tables of answers, shapes and the clinical form in CSV,
JSON Lines and Parquet; NIfTI labelmaps restricted to the selected labels; the full dataset card.
"""

from __future__ import annotations

import base64
import csv
import gzip
import io
import json
import math
from pathlib import Path
from typing import Any

import pytest
from fake_export_api import FakeExportApi
from test_export import RECEIPT, files_of, run_one, schema

from yggdrasil_processor.crypto import (
    Output,
    random_object_key,
    seal_key,
    sign_output,
    uuid7,
)
from yggdrasil_processor.export.labelmaps import restrict
from yggdrasil_processor.labelmap import Geometry, LabelmapError, read_labelmap, write_labelmap

SPECS = Path(__file__).resolve().parents[3] / "specs"
GEOMETRY = json.loads(
    (SPECS / "fixtures/geometry/volume-v1/valid/oblique-mri.json").read_text(encoding="utf-8")
)
"""The viewer's oblique MRI geometry fixture (``specs/fixtures/geometry``)."""
GRADE_TEXT_ID = "0192f0c4-0040-7a51-9b3e-5c2a1f0e0040"
"""The ID of an encrypted manifest name the admin's client opens for the worker."""
SITE_A, SITE_B = uuid7(), uuid7()


def label(id_: str, name: str, guideline: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {"id": id_, "name": name, "color": "#30A46C"}
    if guideline:
        out["guideline"] = guideline
    return out


MANIFEST: dict[str, Any] = {
    "manifestVersion": 3,
    "structure": {
        "clinicalForm": [
            {"id": "age", "name": "Age", "type": "ygg.value.number@1", "config": {"unit": "a"}},
            {
                "id": "sex",
                "name": "Sex",
                "type": "ygg.classification.single@1",
                "config": {"options": [{"id": "f", "name": "Female"}, {"id": "m", "name": "Male"}]},
            },
            {"id": "smoker", "name": "Smoker", "type": "ygg.classification.boolean@1"},
            {
                "id": "history",
                "name": "History",
                "type": "ygg.classification.multi@1",
                "config": {
                    "options": [
                        {"id": "dm", "name": "Diabetes"},
                        {"id": "htn", "name": "Hypertension"},
                    ]
                },
            },
            {
                "id": "stage",
                "name": "Stage",
                "type": "ygg.classification.ordinal@1",
                "config": {"scale": [{"id": "i", "name": "I"}, {"id": "ii", "name": "II"}]},
            },
            {"id": "remarks", "name": "Remarks", "type": "ygg.value.text@1"},
        ]
    },
    "tasks": [
        {
            "id": "grade",
            "name": "Grade",
            "type": "ygg.classification.single@1",
            "level": "series",
            "modality": "ct",
            "config": {
                "options": [
                    {"id": "low", "name": "Low"},
                    {"id": "high", "name": {"enc": "AAAA", "id": GRADE_TEXT_ID, "epoch": 1}},
                ]
            },
        },
        {
            "id": "findings",
            "name": "Findings",
            "type": "ygg.classification.multi@1",
            "level": "series",
            "modality": "ct",
            "readers": 2,
            "config": {
                "options": [
                    {"id": "cyst", "name": "Cyst"},
                    {"id": "nodule", "name": "Nodule"},
                    {"id": "calc", "name": "Calcification"},
                ]
            },
        },
        {
            "id": "contrast",
            "name": "Contrast",
            "type": "ygg.classification.boolean@1",
            "level": "series",
            "modality": "ct",
        },
        {
            "id": "severity",
            "name": "Severity",
            "type": "ygg.classification.ordinal@1",
            "level": "series",
            "modality": "ct",
            "correction": True,
            "config": {
                "scale": [
                    {"id": "mild", "name": "Mild"},
                    {"id": "moderate", "name": "Moderate"},
                    {"id": "severe", "name": "Severe"},
                ]
            },
        },
        {
            "id": "volume",
            "name": "Volume",
            "type": "ygg.value.number@1",
            "level": "series",
            "modality": "ct",
            "config": {"unit": "mL"},
        },
        {
            "id": "comment",
            "name": "Comment",
            "type": "ygg.value.text@1",
            "level": "series",
            "modality": "ct",
        },
        {
            "id": "centre",
            "name": "Centre",
            "type": "ygg.geometry.point@1",
            "level": "series",
            "modality": "ct",
            "config": {"labels": [label("c", "Centre")]},
        },
        {
            "id": "bbox",
            "name": "Box",
            "type": "ygg.geometry.box@1",
            "level": "series",
            "modality": "ct",
            "config": {"labels": [label("b", "Lesion box")]},
        },
        {
            "id": "outline",
            "name": "Outline",
            "type": "ygg.geometry.polygon@1",
            "level": "asset",
            "modality": "ct",
            "config": {"labels": [label("o", "Outline")]},
        },
        {
            "id": "mask",
            "name": "Mask",
            "type": "ygg.segmentation.labelmap@1",
            "level": "series",
            "modality": "ct",
            "config": {
                "labels": [
                    label("organ", "Organ"),
                    label("tumour", "Tumour", "Enhancing tumour on T1."),
                    label("oedema", "Oedema"),
                ]
            },
        },
        {"id": "unused", "name": "Unused", "type": "ygg.value.text@1", "level": "patient"},
    ],
}

ANSWERS: dict[str, tuple[str, list[dict[str, Any]]]] = {
    "grade": ("ygg.classification.single@1", [{"choice": "high"}, {"choice": "low"}]),
    "findings": ("ygg.classification.multi@1", [{"choices": ["cyst", "calc"]}, {"choices": []}]),
    "contrast": ("ygg.classification.boolean@1", [{"value": True}, {"value": False}]),
    "severity": ("ygg.classification.ordinal@1", [{"level": "moderate"}, {"level": "severe"}]),
    "volume": ("ygg.value.number@1", [{"value": 12.5}, {"value": 3}]),
    "comment": ("ygg.value.text@1", [{"text": 'Fine, "quoted", comma'}, {"text": "two\nlines"}]),
}
FORMS: list[dict[str, Any]] = [
    {
        "age": {"value": 64},
        "sex": {"choice": "f"},
        "smoker": {"value": True},
        "history": {"choices": ["htn"]},
        "stage": {"level": "ii"},
        "remarks": {"text": "none"},
    },
    {"age": {"value": 51.5}, "history": {"choices": []}},
]


def voxels(geometry: Geometry) -> bytes:
    """Labels 1-3 in stripes along i, 0 elsewhere."""
    i_size = geometry.dimensions[0]
    row = bytes((i % 4) for i in range(i_size))
    return row * (geometry.voxels // i_size)


def build(fake: FakeExportApi) -> dict[str, Any]:
    fake.current_manifest = MANIFEST
    fake.sites = [{"id": SITE_A, "name": "Modena"}, {"id": SITE_B, "name": "Bologna"}]
    objects: list[dict[str, Any]] = []
    series_ids: list[str] = []
    assets: list[str] = []
    for n, (site, form) in enumerate(((SITE_A, FORMS[0]), (SITE_B, FORMS[1])), 1):
        patient = fake.entity("patient", None, {"pseudonym": f"P-{n}", "form": form}, site=site)
        study = fake.entity("study", patient["id"], {"label": "baseline"}, site=site)
        series = fake.entity(
            "series",
            study["id"],
            {"description": "MR", "geometry": GEOMETRY},
            modality="ygg.volume@1",
            deidReceipt=RECEIPT,
            site=site,
        )
        asset = fake.asset(
            series["id"],
            f"dicom-{n}".encode(),
            {"kind": "asset", "format": "dicom", "mediaType": "application/dicom"},
        )
        objects += [patient, study, series, asset]
        series_ids.append(series["id"])
        assets.append(asset["id"])
    annotations: dict[str, list[dict[str, Any]]] = {}
    for task, (type_, bodies) in ANSWERS.items():
        for series_id, body in zip(series_ids, bodies, strict=True):
            annotation = fake.annotation(
                f"{task}@3", {"kind": "series", "id": series_id}, {"body": body}, type_=type_
            )
            annotations.setdefault(task, []).append(annotation)
            objects.append(annotation)
    shapes = [
        (
            "centre",
            "ygg.geometry.point@1",
            {"kind": "series", "id": series_ids[0]},
            {"label": "c"},
            {
                "space": "voxel",
                "frameOfReference": "series",
                "geometry": {"type": "Point", "coordinates": [10, 20, 5]},
            },
        ),
        (
            "bbox",
            "ygg.geometry.box@1",
            {"kind": "series", "id": series_ids[0]},
            {"label": "b"},
            {
                "space": "patient-LPS",
                "frameOfReference": "series",
                "geometry": {
                    "type": "Box",
                    "min": lps(Geometry.from_json(GEOMETRY), [1, 2, 3]),
                    "max": lps(Geometry.from_json(GEOMETRY), [4, 6, 3]),
                },
            },
        ),
        (
            "outline",
            "ygg.geometry.polygon@1",
            {"kind": "asset", "id": assets[1]},
            {"label": "o"},
            {
                "space": "pixel",
                "frame": 0,
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[[0, 0], [4, 0], [4, 3], [0, 0]]],
                },
            },
        ),
    ]
    for task, type_, target, body, selector in shapes:
        annotation = fake.annotation(
            f"{task}@3", target, {"body": body, "selector": selector}, type_=type_
        )
        annotations[task] = [annotation]
        objects.append(annotation)
    geometry = Geometry.from_json(GEOMETRY)
    mask = fake.asset(series_ids[0], write_labelmap(geometry, voxels(geometry)))
    labelmap = fake.annotation(
        "mask@3",
        {"kind": "series", "id": series_ids[0]},
        {
            "body": {
                "mask": {"asset": mask["id"], "encoding": "nifti+gzip"},
                "segments": [
                    {"value": 1, "label": "organ"},
                    {"value": 2, "label": "tumour"},
                    {"value": 3, "label": "oedema"},
                ],
            },
            "selector": {"space": "voxel", "frameOfReference": "series"},
        },
    )
    annotations["mask"] = [labelmap]
    objects += [mask, labelmap]
    return {
        "objects": objects,
        "series": series_ids,
        "assets": assets,
        "mask": mask,
        "annotations": annotations,
    }


def lps(geometry: Geometry, index: list[float]) -> list[float]:
    return [
        geometry.origin[r]
        + sum(index[a] * geometry.spacing[a] * geometry.direction[a][r] for a in range(3))
        for r in range(3)
    ]


PARAMETERS: dict[str, Any] = {
    "formats": ["ygg-native", "tables-csv", "tables-jsonl", "tables-parquet", "nifti-labelmaps"],
    "tasks": [
        *({"task": task} for task in [*ANSWERS, "centre", "bbox", "outline"]),
        {"task": "mask", "labels": ["tumour"]},
    ],
    "licence": {"name": "Creative Commons Attribution 4.0 International", "spdx": "CC-BY-4.0"},
    "card": {"title": "Formats test", "protocol": "Read every series."},
    "texts": {GRADE_TEXT_ID: "High grade"},
}


@pytest.fixture(scope="module")
def exported(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    fake = FakeExportApi()
    built = build(fake)
    export = fake.add_export(built["objects"], PARAMETERS)
    run_one(fake, tmp_path_factory.mktemp("formats"))
    state = fake.exports[export]
    assert state["status"] == "ready", (
        fake.note(export, state["error"]) if state["error"] else state
    )
    (data,) = fake.parts[export].values()
    return {**built, "files": files_of(data), "fake": fake}


def read_csv(data: bytes) -> list[dict[str, str]]:
    return list(csv.DictReader(io.StringIO(data.decode("utf-8"))))


def typed(rows: list[dict[str, str]], kinds: dict[str, str]) -> list[dict[str, Any]]:
    """CSV rows with their cells read back as the columns' types."""

    def cell(value: str, kind: str) -> Any:
        if value == "":
            return None
        if kind == "bool":
            return {"true": True, "false": False}[value]
        if kind == "int64":
            return int(value)
        if kind == "double":
            return float(value)
        return value

    return [{key: cell(value, kinds[key]) for key, value in row.items()} for row in rows]


def all_formats(files: dict[str, bytes], path: str) -> list[dict[str, Any]]:
    """A table's rows, checking that CSV, JSON Lines and Parquet hold the same."""
    import pyarrow.parquet as pq

    parquet = pq.read_table(io.BytesIO(files[f"{path}.parquet"]))
    kinds = {field.name: str(field.type) for field in parquet.schema}
    from_parquet = parquet.to_pylist()
    from_csv = typed(read_csv(files[f"{path}.csv"]), kinds)
    lines = files[f"{path}.jsonl"].decode().splitlines()
    from_jsonl = [json.loads(line) for line in lines]
    for row in from_jsonl:
        for key, value in row.items():
            if kinds[key] == "string" and isinstance(value, (list, dict)):
                row[key] = json.dumps(value, separators=(",", ":"))
            elif kinds[key] == "double" and value is not None:
                row[key] = float(value)
    assert list(from_parquet[0]) == list(from_csv[0]) == list(from_jsonl[0])
    assert from_parquet == from_csv == from_jsonl
    return from_csv


def test_classification_and_value_tables(exported: dict[str, Any]) -> None:
    files = exported["files"]
    series = exported["series"]
    annotations = exported["annotations"]
    common = ["annotation", "task", "manifest_version", "type", "target_kind", "target"]
    expected_answers: dict[str, list[dict[str, Any]]] = {
        "grade": [
            {"choice": "high", "choice.name": "High grade"},
            {"choice": "low", "choice.name": "Low"},
        ],
        "findings": [
            {"choice.cyst": True, "choice.nodule": False, "choice.calc": True},
            {"choice.cyst": False, "choice.nodule": False, "choice.calc": False},
        ],
        "contrast": [{"value": True}, {"value": False}],
        "severity": [
            {"level": "moderate", "level.name": "Moderate", "level.rank": 2},
            {"level": "severe", "level.name": "Severe", "level.rank": 3},
        ],
        "volume": [{"value": 12.5, "value.unit": "mL"}, {"value": 3.0, "value.unit": "mL"}],
        "comment": [{"text": 'Fine, "quoted", comma'}, {"text": "two\nlines"}],
    }
    for task, answers in expected_answers.items():
        rows = all_formats(files, f"tables/tasks/{task}")
        header = list(rows[0])
        assert header[: len(common)] == common
        assert header[-len(answers[0]) :] == list(answers[0]), task
        by_id = {row["annotation"]: row for row in rows}
        assert len(rows) == 2
        for n, annotation in enumerate(annotations[task]):
            envelope = annotation["envelope"]
            row = by_id[envelope["id"]]
            assert row["task"] == task and row["manifest_version"] == 3
            assert row["target_kind"] == "series" and row["target"] == series[n]
            assert row["series"] == series[n] and row["study"] and row["patient"]
            assert row["reader_kind"] == "user"
            assert row["reader"] == envelope["provenance"]["actor"]["id"]
            assert row["consensus"] is None and row["derived_from"] is None
            assert row["archived"] is None
            assert row["status"] == "accepted" and row["revision"] == 1
            assert {key: row[key] for key in answers[n]} == answers[n], task
    assert "tables/tasks/mask.csv" not in files  # labelmaps have files of their own


def test_clinical_form_table(exported: dict[str, Any]) -> None:
    rows = all_formats(exported["files"], "tables/clinical-form")
    assert list(rows[0]) == [
        "patient",
        "pseudonym",
        "site",
        "age",
        "age.unit",
        "sex",
        "sex.name",
        "smoker",
        "history.dm",
        "history.htn",
        "stage",
        "stage.name",
        "stage.rank",
        "remarks",
    ]
    first, second = sorted(rows, key=lambda row: str(row["pseudonym"]))
    assert first["site"] == "Modena" and second["site"] == "Bologna"
    assert {k: first[k] for k in ("age", "sex", "sex.name", "smoker", "stage.rank")} == {
        "age": 64.0,
        "sex": "f",
        "sex.name": "Female",
        "smoker": True,
        "stage.rank": 2,
    }
    assert (first["history.dm"], first["history.htn"]) == (False, True)
    assert (second["history.dm"], second["history.htn"]) == (False, False)
    assert second["sex"] is None and second["smoker"] is None and second["stage"] is None
    assert second["age"] == 51.5


def test_folders_and_who_reads_them(exported: dict[str, Any], tmp_path: Path) -> None:
    # A project without folders: nothing says so.
    assert not [path for path in exported["files"] if "folders" in path]

    fake = FakeExportApi()
    built = build(fake)
    patients = sorted(o["id"] for o in built["objects"] if o.get("kind") == "patient")
    named, empty, reader = uuid7(), uuid7(), uuid7()
    fake.folders = [{"id": empty, "readers": []}, {"id": named, "readers": [reader]}]
    for obj in built["objects"]:
        if obj.get("id") == patients[0]:
            obj["folder"] = named
    texts = {**PARAMETERS["texts"], named: "Batch 1", empty: "Batch 2"}
    fake.add_export(built["objects"], {**PARAMETERS, "texts": texts})
    run_one(fake, tmp_path)
    ((data,),) = (parts.values() for parts in fake.parts.values())
    files = files_of(data)
    assert json.loads(files["project/folders.json"]) == {
        "folders": [
            {
                "id": named,
                "name": "Batch 1",
                "readers": [{"id": f"urn:uuid:{reader}", "type": "Person"}],
                "patients": [patients[0]],
            }
        ]
    }
    first, second = sorted(all_formats(files, "tables/patient-folders"), key=lambda r: r["patient"])
    assert list(first) == ["patient", "pseudonym", "folder", "folder.name", "folder.readers"]
    assert (first["folder"], first["folder.name"]) == (named, "Batch 1")
    assert json.loads(first["folder.readers"]) == [reader]
    assert (second["patient"], second["pseudonym"] is None) == (patients[1], False)
    assert second["folder"] is second["folder.name"] is second["folder.readers"] is None
    # The other files are what they are without folders.
    assert {p for p in files if "folders" not in p and p.startswith("tables/")} == {
        p for p in exported["files"] if p.startswith("tables/")
    }


def test_geometry_tables_use_volume_coordinates(exported: dict[str, Any]) -> None:
    files = exported["files"]
    geometry = Geometry.from_json(GEOMETRY)
    (centre,) = all_formats(files, "tables/tasks/centre")
    assert (centre["label"], centre["label.name"], centre["space"]) == ("c", "Centre", "voxel")
    assert json.loads(centre["coordinates"]) == [10, 20, 5]
    assert json.loads(centre["lps"]) == pytest.approx(lps(geometry, [10, 20, 5]), abs=1e-5)
    (box,) = all_formats(files, "tables/tasks/bbox")
    assert box["space"] == "voxel" and box["shape"] == "Box"
    assert json.loads(box["coordinates"]) == [
        pytest.approx([1, 2, 3], abs=1e-5),
        pytest.approx([4, 6, 3], abs=1e-5),
    ]
    (outline,) = all_formats(files, "tables/tasks/outline")
    assert outline["space"] == "pixel" and outline["frame"] == 0
    assert outline["asset"] == exported["assets"][1] and outline["series"] == exported["series"][1]
    assert json.loads(outline["coordinates"]) == [[[0, 0], [4, 0], [4, 3], [0, 0]]]
    assert outline["lps"] is None
    lines = files["tables/tasks/centre.jsonl"].decode().splitlines()
    assert json.loads(lines[0])["coordinates"] == [10, 20, 5]  # JSON keeps them structured


def test_labelmaps_keep_only_the_selected_labels(exported: dict[str, Any]) -> None:
    nibabel = pytest.importorskip("nibabel")
    numpy = pytest.importorskip("numpy")
    files = exported["files"]
    (annotation,) = exported["annotations"]["mask"]
    annotation_id = annotation["envelope"]["id"]
    geometry = Geometry.from_json(GEOMETRY)
    data = files[f"labelmaps/mask/{annotation_id}.nii.gz"]
    image = nibabel.Nifti1Image.from_bytes(gzip.decompress(data))
    values = numpy.asarray(image.dataobj)
    assert image.shape == tuple(GEOMETRY["dimensions"])
    assert set(numpy.unique(values).tolist()) == {0, 2}
    expected = numpy.frombuffer(voxels(geometry), dtype=numpy.uint8).reshape(image.shape, order="F")
    assert numpy.array_equal(values == 2, expected == 2)
    assert numpy.allclose(image.affine, numpy.array(geometry.ras_affine()), atol=1e-4)
    assert numpy.allclose(image.get_sform(), image.get_qform(), atol=1e-4)
    sidecar = json.loads(files[f"labelmaps/mask/{annotation_id}.json"])
    assert sidecar["labels"] == [{"value": 2, "label": "tumour", "name": "Tumour"}]
    assert sidecar["task"] == "mask@3" and sidecar["target"]["id"] == exported["series"][0]
    assert sidecar["target"]["source"].startswith("data/")
    assert Geometry.from_json(sidecar["geometry"]).same_as(geometry)
    # The native copy is filtered to match, and so is its annotation's list of segments.
    mask_id = exported["mask"]["id"]
    native_mask = read_labelmap(files[sidecar["mask"]], geometry)
    assert sidecar["mask"] == f"annotations/assets/{mask_id}.nii.gz"
    assert native_mask.values() == {2}
    document = json.loads(files[f"annotations/mask/{annotation_id}.json"])
    assert document["body"]["value"]["segments"] == [{"value": 2, "label": "tumour"}]
    manifest = json.loads(files["manifest.json"])
    roles = {entry["path"]: entry["role"] for entry in manifest["files"]}
    assert roles[f"labelmaps/mask/{annotation_id}.nii.gz"] == "labelmap"
    assert roles["tables/tasks/grade.csv"] == "table"


def test_the_dataset_card(exported: dict[str, Any]) -> None:
    files = exported["files"]
    card = json.loads(files["dataset-card.json"])
    assert list(schema("urn:ygg:schema:export:dataset-card:1").iter_errors(card)) == []
    manifest = json.loads(files["manifest.json"])
    assert list(schema("urn:ygg:schema:export:manifest:1").iter_errors(manifest)) == []
    assert card["counts"] == {
        "patients": 2,
        "studies": 2,
        "series": 2,
        "assets": 2,
        "annotations": 16,
        "derivedAssets": 1,
    }
    assert card["sites"] == [{"name": "Bologna", "patients": 1}, {"name": "Modena", "patients": 1}]
    assert card["modalities"] == [{"plugin": "ygg.volume@1", "series": 2}]
    assert card["deidentification"][0]["profile"]["id"] == "ps3.15-basic"
    assert card["formats"] == PARAMETERS["formats"]
    tasks = {task["task"]: task for task in card["annotationProtocol"]["tasks"]}
    assert tasks["mask"]["labels"] == [
        {"id": "tumour", "name": "Tumour", "guideline": "Enhancing tumour on T1."}
    ]
    assert tasks["grade"]["options"][1] == {"id": "high", "name": "High grade"}
    assert tasks["findings"]["readers"] == 2
    assert tasks["severity"]["correction"] is True
    assert "correction" not in tasks["grade"] and "review" not in tasks["severity"]
    assert tasks["volume"]["unit"] == "mL"
    assert tasks["outline"]["level"] == "asset"
    assert card["annotationProtocol"]["text"] == "Read every series."
    assert card["excluded"] == {
        "tasks": ["unused"],
        "labels": [{"task": "mask", "labels": ["organ", "oedema"]}],
        "statuses": [],
    }
    assert card["licence"]["spdx"] == "CC-BY-4.0"
    assert card["attribution"] == "Yggdrasil by AImageLab"
    assert card["citation"].endswith("Made with Yggdrasil by AImageLab.")
    text = files["dataset-card.md"].decode()
    facts = [
        card["title"],
        "| Patients | 2 |",
        "| Annotations | 16 |",
        "Modena: 1 patients",
        "Bologna: 1 patients",
        "`ygg.volume@1`: 2 series",
        "Profile `ps3.15-basic`",
        "Grade (`grade`)",
        "High grade (`high`)",
        "Tumour (`tumour`): Enhancing tumour on T1.",
        "a correction stage",
        "unit `mL`",
        "Read every series.",
        "Tasks not exported: `unused`",
        "Labels of `mask` not selected: `organ`, `oedema`",
        "(`CC-BY-4.0`)",
        card["citation"],
        "Yggdrasil by AImageLab",
        "`tables-parquet`",
    ]
    for fact in facts:
        assert fact in text, fact


def test_tables_come_only_when_asked(tmp_path: Path) -> None:
    fake = FakeExportApi()
    built = build(fake)
    export = fake.add_export(built["objects"], {"formats": ["ygg-native", "tables-csv"]})
    run_one(fake, tmp_path)
    (data,) = fake.parts[export].values()
    files = files_of(data)
    assert "tables/tasks/grade.csv" in files and "tables/clinical-form.csv" in files
    assert not [name for name in files if name.endswith((".jsonl", ".parquet"))]
    assert not [name for name in files if name.startswith("labelmaps/")]
    # Without a label selection the native mask is the stored one, byte for byte.
    mask = built["mask"]
    assert files[f"annotations/assets/{mask['id']}.nii.gz"] == fake.plaintexts[mask["id"]]
    card = json.loads(files["dataset-card.json"])
    assert card["excluded"]["labels"] == []
    # The grade's encrypted option name was not opened for the worker: its ID stands in.
    (high,) = [r for r in read_csv(files["tables/tasks/grade.csv"]) if r["choice"] == "high"]
    assert high["choice.name"] == "high"


def test_formats_must_include_native_and_be_offered(tmp_path: Path) -> None:
    fake = FakeExportApi()
    built = build(fake)
    for formats in (["tables-csv"], ["ygg-native", "made-up-format"]):
        export = fake.add_export(built["objects"], {"formats": formats})
        run_one(fake, tmp_path)
        state = fake.exports[export]
        assert state["status"] == "failed"
        message = fake.note(export, state["error"])["message"]
        assert "ygg-native" in message or "does not write" in message


def test_restrict_checks_the_geometry() -> None:
    geometry = Geometry.from_json(GEOMETRY)
    data = write_labelmap(geometry, voxels(geometry))
    other = Geometry(geometry.dimensions, geometry.spacing, (0.0, 0.0, 0.0), geometry.direction)
    with pytest.raises(LabelmapError):
        restrict(data, {2}, other)
    with pytest.raises(LabelmapError):
        restrict(b"not gzip", {2}, geometry)
    # A uint16 mask, in windows, same result as filtering the whole volume at once.
    small = Geometry((70, 50, 3), (1.0, 1.0, 2.0), (0.0, 0.0, 0.0), geometry.direction)
    words = [((i * 7919) % 5) * 300 for i in range(small.voxels)]
    import struct

    data16 = write_labelmap(small, struct.pack(f"<{len(words)}H", *words), "uint16")
    result = restrict(data16, {600, 1200}, small)
    assert result.values == {600, 1200}
    kept = [w if w in (600, 1200) else 0 for w in words]
    assert read_labelmap(result.data, small).voxels == struct.pack(f"<{len(kept)}H", *kept)
    expected = write_labelmap(small, struct.pack(f"<{len(kept)}H", *kept), "uint16")
    assert gzip.decompress(result.data) == gzip.decompress(expected)
    # A gzip member of fixed bytes on every platform and Python: mtime 0, OS 255.
    assert result.data[:10] == b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff"
    assert not math.isnan(result.geometry.spacing[0])


def test_a_consensus_document_names_its_rule_and_inputs() -> None:
    from yggdrasil_processor.export.native import annotation_document

    inputs = [str(uuid7()), str(uuid7())]
    envelope = {
        "id": str(uuid7()),
        "task": "grade@2",
        "type": "ygg.classification.single@1",
        "target": {"kind": "patient", "id": str(uuid7())},
        "provenance": {
            "actor": {"kind": "user", "id": str(uuid7())},
            "method": "automatic",
            "derivedFrom": inputs,
        },
        "status": "submitted",
        "revision": 1,
        "created": "2026-10-11T10:00:00Z",
        "consensus": "majority-vote",
    }
    document = annotation_document(
        envelope, {"body": {"choice": "high"}}, target_path=None, assets={}
    )
    assert document["consensus"] == "majority-vote"
    assert document["provenance"]["derivedFrom"] == inputs
    reader = annotation_document(
        {**envelope, "consensus": None}, {"body": {}}, target_path=None, assets={}
    )
    assert "consensus" not in reader


def test_an_archived_annotation_document_says_so() -> None:
    """Archived annotations keep their envelope's `archived`; migrated revisions their
    `provenance.migratedBy`."""
    from yggdrasil_processor.export.native import annotation_document

    admin = str(uuid7())
    envelope = {
        "id": str(uuid7()),
        "task": "grade@3",
        "type": "ygg.classification.single@1",
        "target": {"kind": "patient", "id": str(uuid7())},
        "provenance": {
            "actor": {"kind": "user", "id": str(uuid7())},
            "method": "manual",
            "migratedBy": admin,
        },
        "status": "accepted",
        "revision": 2,
        "created": "2026-10-11T10:00:00Z",
        "archived": {"at": "2026-10-13T10:00:00Z", "manifestVersion": 4},
    }
    document = annotation_document(
        envelope, {"body": {"choice": "high"}}, target_path=None, assets={}
    )
    assert document["archived"] == {"at": "2026-10-13T10:00:00Z", "manifestVersion": 4}
    assert document["provenance"]["migratedBy"] == admin
    live = annotation_document(
        {**envelope, "archived": None}, {"body": {}}, target_path=None, assets={}
    )
    assert "archived" not in live


def test_measurement_columns_and_new_shapes() -> None:
    """Measurement shapes list their geometry and the values their bodies keep."""
    from yggdrasil_processor.export import tables

    names = [c.name for c in tables.measurement_columns("ygg.geometry.line@1")]
    assert names == ["scale", "length", "length.unit"]
    assert [c.name for c in tables.measurement_columns("ygg.geometry.angle@1")] == [
        "angle",
        "angle.unit",
    ]
    assert tables.measurement_columns("ygg.geometry.point@1") == []
    assert [c.name for c in tables.measurement_columns("ygg.geometry.ellipse@1")][-1] == "samples"
    body = {
        "label": "lesion",
        "measurements": {
            "scale": "calibration",
            "area": {"value": 314.2, "unit": "mm2"},
            "mean": {"value": 41.5, "unit": "1"},
            "samples": 400,
        },
    }
    values = tables.measurement_values(body, "ygg.geometry.ellipse@1")
    assert values["scale"] == "calibration" and values["samples"] == 400
    assert (values["area"], values["area.unit"]) == (314.2, "mm2")
    assert "perimeter" not in values
    ellipse = tables.geometry_values(
        body,
        {
            "space": "pixel",
            "geometry": {"type": "Ellipse", "center": [10, 20], "axes": [[5, 0], [0, 2]]},
        },
        None,
        {"lesion": "Lesion"},
    )
    assert ellipse["shape"] == "Ellipse"
    assert ellipse["coordinates"] == [[10, 20], [15, 20], [10, 22]]
    lines = tables.geometry_values(
        {"label": "lesion"},
        {
            "space": "pixel",
            "geometry": {
                "type": "MultiLineString",
                "coordinates": [[[0, 0], [9, 0]], [[4, -2], [4, 2]]],
            },
        },
        None,
        {},
    )
    assert lines["coordinates"] == [[[0, 0], [9, 0]], [[4, -2], [4, 2]]]
    # A shape on a video frame names the object it follows; on an image without frames, none.
    assert ellipse["track"] is None
    tracked = tables.geometry_values(
        {"label": "lesion"},
        {"space": "pixel", "frame": 12, "geometry": {"type": "Point", "coordinates": [1, 2]}},
        None,
        {},
        track="0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77",
    )
    assert (tracked["frame"], tracked["track"]) == (12, "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77")


def test_mesh_shapes_in_tables() -> None:
    """Landmarks and regions of a surface mesh keep their coordinates and indices."""
    from yggdrasil_processor.export import native, tables

    landmark = tables.geometry_values(
        {"label": "nasion"},
        {"space": "mesh", "geometry": {"type": "Point", "coordinates": [1.5, -2, 30]}},
        None,
        {"nasion": "Nasion"},
    )
    assert (landmark["space"], landmark["shape"]) == ("mesh", "Point")
    assert landmark["coordinates"] == [1.5, -2, 30]
    assert landmark.get("lps") is None and landmark["frame"] is None
    region = tables.geometry_values(
        {"label": "molar"},
        {"space": "mesh", "geometry": {"type": "VertexSet", "indices": [3, 4, 90]}},
        None,
        {"molar": "Molar"},
    )
    assert (region["space"], region["shape"], region["coordinates"]) == (
        "mesh",
        "VertexSet",
        [3, 4, 90],
    )
    assert region["label.name"] == "Molar"
    assert tables.measurement_columns("ygg.geometry.mesh-region@1") == []
    for fmt in ("stl", "ply", "obj"):
        assert native.asset_suffix({"format": fmt, "mediaType": "model/stl"}) == f".{fmt}"


def test_reference_types_columns() -> None:
    """Coded terms, links and attachments in the task tables, and attachments' suffixes."""
    from yggdrasil_processor.export import native, tables

    snomed = {"system": "http://snomed.info/sct", "code": "786838002"}
    config = {
        "terms": [
            {"id": "nodule", "name": "Nodule", "code": snomed},
            {"id": "mass", "name": "Mass", "code": {"system": "http://radlex.org", "code": "R1"}},
        ]
    }
    single = tables.answer_columns(None, "ygg.ontology.term@1", config)
    assert [c.name for c in single] == ["term", "term.name", "term.system", "term.code"]
    names = {"nodule": "Nodule", "mass": "Mass"}
    values = tables.answer_values(None, "ygg.ontology.term@1", config, {"terms": ["nodule"]}, names)
    assert values == {
        "term": "nodule",
        "term.name": "Nodule",
        "term.system": "http://snomed.info/sct",
        "term.code": "786838002",
    }
    several = {**config, "multiple": True}
    columns = tables.answer_columns(None, "ygg.ontology.term@1", several)
    assert [c.name for c in columns] == ["terms", "terms.name", "terms.system", "terms.code"]
    values = tables.answer_values(
        None, "ygg.ontology.term@1", several, {"terms": ["mass", "nodule"]}, names
    )
    assert values["terms.code"] == ["R1", "786838002"]
    empty = tables.finish_values(
        tables.answer_values(None, "ygg.ontology.term@1", several, None, names), columns
    )
    assert empty == dict.fromkeys(["terms", "terms.name", "terms.system", "terms.code"])

    # Relations were withdrawn (16 October 2026): what a project still holds of them is exported
    # as any type the export knows nothing of, its body as JSON.
    relation = {"relations": [{"id": "same", "name": "Same lesion as", "code": snomed}]}
    a, b = "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77", "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d78"
    link = {"relation": "same", "from": a, "to": b}
    links = tables.answer_values(None, "ygg.relation.link@1", relation, {"links": [link]}, {})
    assert links == {"body": {"links": [link]}}
    assert [c.name for c in tables.answer_columns(None, "ygg.relation.link@1", relation)] == [
        "body"
    ]

    stored = {"asset": a, "name": "report.pdf", "mediaType": "application/pdf", "size": 9}
    files = tables.answer_values(
        None,
        "ygg.attachment.file@1",
        {},
        {"files": [stored]},
        {},
        {a: f"annotations/assets/{a}.pdf"},
    )
    assert files == {
        "files.count": 1,
        "files": [{**stored, "path": f"annotations/assets/{a}.pdf"}],
    }
    meta = {"kind": "asset", "format": "attachment", "mediaType": "application/pdf"}
    assert native.asset_suffix(meta) == ".pdf"
    assert native.asset_suffix({**meta, "mediaType": "application/x-unknown"}) == ".bin"
    replay = {**meta, "mediaType": "application/vnd.yggdrasil.agent-replay+gzip"}
    assert native.asset_suffix(replay) == ".json.gz"  # an agent replay (specs/replay/agent-v1.md)
    assert native.asset_references({"files": [stored]}) == {a: None}


def test_temporal_types_columns() -> None:
    """Intervals and frame tags in the task tables, and videos' suffixes."""
    from yggdrasil_processor.export import native, tables

    config = {"labels": [{"id": "cut", "name": "Cutting", "color": "#E5484D"}]}
    names = {"cut": "Cutting"}
    interval = {"label": "cut", "start": 10, "end": 20, "startTime": 1, "endTime": 2}
    columns = tables.answer_columns(None, "ygg.temporal.interval@1", config)
    assert [c.name for c in columns] == ["intervals.count", "intervals"]
    values = tables.answer_values(
        None, "ygg.temporal.interval@1", config, {"intervals": [interval]}, names
    )
    assert values == {"intervals.count": 1, "intervals": [{**interval, "name": "Cutting"}]}
    tag = {"label": "cut", "frame": 3, "time": 0.3}
    tags = tables.answer_values(None, "ygg.temporal.frame-tag@1", config, {"tags": [tag]}, names)
    assert tags == {"tags.count": 1, "tags": [{**tag, "name": "Cutting"}]}
    empty = tables.finish_values(
        tables.answer_values(None, "ygg.temporal.frame-tag@1", config, None, names),
        tables.answer_columns(None, "ygg.temporal.frame-tag@1", config),
    )
    assert empty == {"tags.count": None, "tags": None}
    phases = {
        "markers": [
            {"label": "cut", "time": 0.5, "frame": 5},
            {"label": "cut", "time": 1.2, "frame": 12},
        ],
        "duration": 3,
        "frames": 30,
    }
    columns = tables.answer_columns(None, "ygg.temporal.phases@1", config)
    assert [c.name for c in columns] == ["phases.count", "phases"]
    assert tables.answer_values(None, "ygg.temporal.phases@1", config, phases, names) == {
        "phases.count": 2,
        "phases": [
            {
                "label": "cut",
                "name": "Cutting",
                "start": 0.5,
                "end": 1.2,
                "startFrame": 5,
                "endFrame": 11,
            },
            {
                "label": "cut",
                "name": "Cutting",
                "start": 1.2,
                "end": 3,
                "startFrame": 12,
                "endFrame": 29,
            },
        ],
    }
    signal = {"markers": [{"label": "cut", "time": 10}], "duration": 60}
    assert tables.answer_values(None, "ygg.temporal.phases@1", config, signal, names)["phases"] == [
        {"label": "cut", "name": "Cutting", "start": 10, "end": 60}
    ]
    assert native.asset_suffix({"kind": "asset", "format": "mp4", "mediaType": "video/mp4"}) == (
        ".mp4"
    )
    assert native.asset_suffix({"kind": "asset", "format": "webm", "mediaType": "video/webm"}) == (
        ".webm"
    )


def test_signal_types_columns() -> None:
    """Signal intervals and events in the task tables, and recordings' names."""
    from yggdrasil_processor.export import native, tables

    config = {"labels": [{"id": "qrs", "name": "QRS", "color": "#E5484D"}]}
    names = {"qrs": "QRS"}
    interval = {"label": "qrs", "start": 0.23, "end": 0.33, "channels": [1]}
    columns = tables.answer_columns(None, "ygg.signal.interval@1", config)
    assert [c.name for c in columns] == ["intervals.count", "intervals"]
    values = tables.answer_values(
        None, "ygg.signal.interval@1", config, {"intervals": [interval]}, names
    )
    assert values == {"intervals.count": 1, "intervals": [{**interval, "name": "QRS"}]}
    event = {"label": "qrs", "time": 0.25}
    events = tables.answer_values(None, "ygg.signal.event@1", config, {"events": [event]}, names)
    assert events == {"events.count": 1, "events": [{**event, "name": "QRS"}]}
    header = {
        "kind": "asset",
        "format": "wfdb",
        "mediaType": "text/plain",
        "signal": {"container": "wfdb", "role": "header", "file": "record.hea"},
    }
    data = {
        "kind": "asset",
        "format": "wfdb",
        "mediaType": "application/octet-stream",
        "signal": {"container": "wfdb", "role": "data", "file": "record.dat"},
    }
    assert (native.wfdb_name(header), native.wfdb_name(data)) == ("record.hea", "record.dat")
    assert native.wfdb_name({**data, "signal": {"file": "../x.dat"}}) is None
    assert native.asset_suffix(header) == ".hea" and native.asset_suffix(data) == ".dat"
    edf = {"kind": "asset", "format": "edf", "mediaType": "application/octet-stream"}
    assert native.asset_suffix({**edf, "signal": {"container": "edf"}}) == ".edf"
    assert native.asset_suffix({**edf, "signal": {"container": "bdf"}}) == ".bdf"
    assert native.wfdb_name(edf) is None


# --- Masks of video frames as image sequences (§9) ---------------------------------------

VIDEO_MANIFEST: dict[str, Any] = {
    "manifestVersion": 3,
    "tasks": [
        {
            "id": "tools",
            "name": "Instruments",
            "type": "ygg.segmentation.labelmap@1",
            "level": "asset",
            "modality": "endoscopy",
            "frameRate": 1,
            "config": {"labels": [label("grasper", "Grasper"), label("hook", "Hook")]},
        }
    ],
}


def read_png(data: bytes) -> tuple[int, int, int, bytes]:
    """Width, height, bit depth and the samples of a greyscale PNG the worker wrote."""
    import struct
    import zlib

    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    at, idat, header = 8, b"", b""
    kinds = []
    while at < len(data):
        (length,) = struct.unpack(">I", data[at : at + 4])
        kind = data[at + 4 : at + 8]
        body = data[at + 8 : at + 8 + length]
        assert struct.unpack(">I", data[at + 8 + length : at + 12 + length])[0] == (
            zlib.crc32(kind + body) & 0xFFFFFFFF
        )
        kinds.append(kind)
        if kind == b"IHDR":
            header = body
        elif kind == b"IDAT":
            idat += body
        at += 12 + length
    assert kinds == [b"IHDR", b"IDAT", b"IEND"]
    width, height, depth, colour, _, _, interlace = struct.unpack(">IIBBBBB", header)
    assert (colour, interlace) == (0, 0)
    raw = zlib.decompress(idat)
    stride = width * depth // 8
    rows = b""
    for row in range(height):
        line = raw[row * (stride + 1) : (row + 1) * (stride + 1)]
        assert line[0] == 0
        rows += line[1:]
    return width, height, depth, rows


def test_video_frames_masks_are_image_sequences(tmp_path: Path) -> None:
    fake = FakeExportApi()
    fake.current_manifest = VIDEO_MANIFEST
    patient = fake.entity("patient", None, {"pseudonym": "P-1"})
    study = fake.entity("study", patient["id"], {"label": "baseline"})
    series = fake.entity("series", study["id"], {"description": "Scope"}, modality="ygg.video@1")
    video = fake.asset(
        series["id"],
        b"mp4 bytes",
        {
            "kind": "asset",
            "format": "mp4",
            "mediaType": "video/mp4",
            "video": {
                "width": 6,
                "height": 4,
                "codec": "avc1.64001f",
                "frames": 10,
                "duration": 10,
                "frameRate": 1,
            },
        },
    )
    grid = Geometry.pixel(6, 4)
    pixels = bytes([0, 1, 2, 0, 1, 2] * 4)
    objects = [patient, study, series, video]
    target = {"kind": "asset", "id": video["id"]}
    segments = [{"value": 1, "label": "grasper"}, {"value": 2, "label": "hook"}]
    masks = []
    for frame in (0, 3):
        mask = fake.asset(series["id"], write_labelmap(grid, pixels))
        annotation = fake.annotation(
            "tools@3",
            target,
            {
                "body": {
                    "mask": {"asset": mask["id"], "encoding": "nifti+gzip"},
                    "segments": segments,
                },
                "selector": {"space": "pixel", "frame": frame},
            },
        )
        annotation["envelope"]["frame"] = frame
        masks.append(annotation)
        objects += [mask, annotation]
    # A second reading of frame 0 (hidden repeat items): a sequence of its own.
    again = fake.asset(series["id"], write_labelmap(grid, pixels))
    repeat = fake.annotation(
        "tools@3",
        target,
        {
            "body": {
                "mask": {"asset": again["id"], "encoding": "nifti+gzip"},
                "segments": segments,
            },
            "selector": {"space": "pixel", "frame": 0},
        },
    )
    repeat["envelope"]["frame"] = 0
    repeat["envelope"]["reading"] = 2
    objects += [again, repeat]
    export = fake.add_export(
        objects,
        {
            "formats": ["ygg-native"],
            "tasks": [{"task": "tools", "labels": ["hook"]}],
            "licence": {"name": "Creative Commons Zero", "spdx": "CC0-1.0"},
            "card": {"title": "Video frames"},
        },
    )
    run_one(fake, tmp_path)
    state = fake.exports[export]
    assert state["status"] == "ready", state
    (data,) = fake.parts[export].values()
    files = files_of(data)
    reader = f"user-{masks[0]['envelope']['provenance']['actor']['id']}"
    base = f"frames/tools/{video['id']}/{reader}/000000"
    width, height, depth, samples = read_png(files[f"{base}.png"])
    # Only the selected label stays (hook, 2); the grasper's pixels are 0.
    assert (width, height, depth) == (6, 4, 8)
    assert samples == bytes([0, 0, 2, 0, 0, 2] * 4)
    sidecar = json.loads(files[f"{base}.json"])
    assert sidecar["frame"] == 0 and sidecar["width"] == 6 and sidecar["height"] == 4
    assert sidecar["labels"] == [{"value": 2, "label": "hook", "name": "Hook"}]
    assert sidecar["target"]["source"].endswith(".mp4")
    other_reader = f"user-{masks[1]['envelope']['provenance']['actor']['id']}"
    assert f"frames/tools/{video['id']}/{other_reader}/000003.png" in files
    second = f"user-{repeat['envelope']['provenance']['actor']['id']}-reading-2"
    assert f"frames/tools/{video['id']}/{second}/000000.png" in files
    sidecar = json.loads(files[f"frames/tools/{video['id']}/{second}/000000.json"])
    assert sidecar["reading"] == 2
    manifest = json.loads(files["manifest.json"])
    roles = {entry["path"]: entry["role"] for entry in manifest["files"]}
    assert roles[f"{base}.png"] == roles[f"{base}.json"] == "labelmap"
    document = json.loads(files[f"annotations/tools/{masks[0]['envelope']['id']}.json"])
    assert document["frame"] == 0 and document["target"]["selector"]["frame"] == 0
    schema("urn:ygg:schema:export:manifest:1").validate(manifest)


def test_frame_png_refuses_masks_off_the_frame() -> None:
    from yggdrasil_processor.export.labelmaps import frame_png

    data = write_labelmap(Geometry.pixel(6, 4), bytes(24))
    with pytest.raises(LabelmapError):
        frame_png(data, {1}, Geometry.pixel(5, 4))
    deep = Geometry.from_json({**Geometry.pixel(2, 2).to_json(), "dimensions": [2, 2, 2]})
    with pytest.raises(LabelmapError):
        frame_png(write_labelmap(deep, bytes(8)), {1})
    words = write_labelmap(Geometry.pixel(2, 1), b"\x01\x01\x02\x00", "uint16")
    result = frame_png(words, {257})
    assert result.datatype == "uint16" and result.values == {257}
    assert read_png(result.data) == (2, 1, 16, b"\x01\x01\x00\x00")


SLIDE_MANIFEST: dict[str, Any] = {
    "manifestVersion": 3,
    "tasks": [
        {
            "id": "tumour",
            "name": "Tumour",
            "type": "ygg.geometry.polygon@1",
            "level": "series",
            "modality": "slides",
            "config": {"labels": [label("tumour", "Tumour"), label("stroma", "Stroma")]},
        },
        {
            "id": "regions",
            "name": "Regions",
            "type": "ygg.geometry.ellipse@1",
            "level": "series",
            "modality": "slides",
            "config": {"labels": [label("region", "Region")]},
        },
    ],
}


def test_slide_shapes_are_geojson(tmp_path: Path) -> None:
    from yggdrasil_processor.export import geojson

    fake = FakeExportApi()
    fake.current_manifest = SLIDE_MANIFEST
    patient = fake.entity("patient", None, {"pseudonym": "P-1"})
    study = fake.entity("study", patient["id"], {"label": "biopsy"})
    series = fake.entity("series", study["id"], {"description": "H&E"}, modality="ygg.slide@1")
    slide = fake.asset(
        series["id"],
        b"II*\x00 tiles",
        {
            "kind": "asset",
            "format": "tiff",
            "mediaType": "image/tiff",
            "slide": {
                "width": 4000,
                "height": 3000,
                "levels": [{"width": 4000, "height": 3000, "tileWidth": 256, "tileHeight": 256}],
                "mpp": 0.5,
            },
        },
    )
    target = {"kind": "series", "id": series["id"]}
    ring = [[100, 100], [900, 120], [500, 700], [100, 100]]
    polygon = fake.annotation(
        "tumour@3",
        target,
        {
            "body": {"label": "tumour", "measurements": {"scale": "spacing"}},
            "selector": {"space": "slide", "geometry": {"type": "Polygon", "coordinates": [ring]}},
        },
        type_="ygg.geometry.polygon@1",
    )
    ellipse = fake.annotation(
        "regions@3",
        target,
        {
            "body": {"label": "region"},
            "selector": {
                "space": "slide",
                "geometry": {
                    "type": "Ellipse",
                    "center": [2000, 1500],
                    "axes": [[300, 0], [0, 100]],
                },
            },
        },
        type_="ygg.geometry.ellipse@1",
    )
    export = fake.add_export(
        [patient, study, series, slide, polygon, ellipse],
        {
            "formats": ["ygg-native", "tables-csv"],
            "tasks": [{"task": "tumour"}, {"task": "regions"}],
            "licence": {"name": "Creative Commons Zero", "spdx": "CC0-1.0"},
            "card": {"title": "Slides"},
        },
    )
    run_one(fake, tmp_path)
    state = fake.exports[export]
    assert state["status"] == "ready", state
    (data,) = fake.parts[export].values()
    files = files_of(data)
    assert [n for n in files if n.endswith(".tif")], "the slide is written as .tif"
    reader = f"user-{polygon['envelope']['provenance']['actor']['id']}"
    collection = json.loads(files[f"geojson/tumour/{series['id']}/{reader}.geojson"])
    assert collection["type"] == "FeatureCollection"
    (feature,) = collection["features"]
    # Corner-origin coordinates: the selector's plus ½.
    assert feature["geometry"] == {
        "type": "Polygon",
        "coordinates": [[[x + 0.5, y + 0.5] for x, y in ring]],
    }
    assert feature["id"] == polygon["envelope"]["id"]
    assert feature["properties"]["classification"] == {"name": "Tumour"}
    assert feature["properties"]["selector"]["space"] == "slide"
    assert feature["properties"]["measurements"] == {"scale": "spacing"}
    other = f"user-{ellipse['envelope']['provenance']['actor']['id']}"
    ellipses = json.loads(files[f"geojson/regions/{series['id']}/{other}.geojson"])
    outline = ellipses["features"][0]["geometry"]
    assert outline["type"] == "Polygon"
    assert len(outline["coordinates"][0]) == geojson.ELLIPSE_POINTS + 1
    assert outline["coordinates"][0][0] == [2300.5, 1500.5]
    manifest = json.loads(files["manifest.json"])
    roles = {entry["path"]: entry["role"] for entry in manifest["files"]}
    assert roles[f"geojson/tumour/{series['id']}/{reader}.geojson"] == "geojson"
    schema("urn:ygg:schema:export:manifest:1").validate(manifest)
    table = files["tables/tasks/tumour.csv"].decode()
    assert ",slide," in table


def test_geojson_geometries() -> None:
    from yggdrasil_processor.export.geojson import geometry

    assert geometry({"type": "Point", "coordinates": [0, 0]}) == {
        "type": "Point",
        "coordinates": [0.5, 0.5],
    }
    box = geometry({"type": "Box", "min": [0, 0], "max": [9, 4]})
    assert box == {
        "type": "Polygon",
        "coordinates": [[[0.5, 0.5], [9.5, 0.5], [9.5, 4.5], [0.5, 4.5], [0.5, 0.5]]],
    }
    rotated = geometry({"type": "OrientedBox", "center": [10, 10], "axes": [[2, 2], [-1, 1]]})
    assert rotated is not None and rotated["coordinates"][0][0] == [11.5, 13.5]
    lines = geometry(
        {"type": "MultiLineString", "coordinates": [[[0, 0], [1, 1]], [[2, 2], [3, 3]]]}
    )
    assert lines is not None and lines["coordinates"][1][1] == [3.5, 3.5]


def test_geojson_feature_names_its_plane() -> None:
    from yggdrasil_processor.export.geojson import feature

    record = {
        "id": "a1",
        "task": "cells",
        "type": "ygg.geometry.point@1",
        "status": "submitted",
        "body": {"label": "cell"},
        "selector": {
            "space": "slide",
            "plane": 4,
            "geometry": {"type": "Point", "coordinates": [3, 4]},
        },
    }
    shown = feature(record, {"cell": "Cell"})
    assert shown is not None
    assert shown["properties"]["plane"] == 4
    assert shown["properties"]["classification"] == {"name": "Cell"}
    flat = feature(
        {
            **record,
            "selector": {"space": "slide", "geometry": {"type": "Point", "coordinates": [3, 4]}},
        },
        {},
    )
    assert flat is not None and "plane" not in flat["properties"]


def test_dictated_text_columns() -> None:
    """A free-text task that keeps voices lists its recordings; recordings are `.wav`."""
    from yggdrasil_processor.export import native, tables

    names = [c.name for c in tables.answer_columns(None, "ygg.value.text@1", {})]
    assert names == ["text"]
    voiced = {"voice": "transcript-and-audio"}
    names = [c.name for c in tables.answer_columns(None, "ygg.value.text@1", voiced)]
    assert names == ["text", "text.recordings"]
    # Recordings kept before the task stopped keeping voices still get their column.
    later = tables.answer_columns(None, "ygg.value.text@1", {}, {tables.RECORDINGS_SEEN})
    assert [c.name for c in later] == ["text", "text.recordings"]
    asset = "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d79"
    body = {
        "text": "Normal study.",
        "recordings": [{"asset": asset, "mediaType": "audio/wav", "size": 32044, "duration": 1}],
    }
    values = tables.answer_values(
        None, "ygg.value.text@1", voiced, body, {}, {asset: "annotations/assets/x.wav"}
    )
    assert values == {
        "text": "Normal study.",
        "text.recordings": [
            {
                "mediaType": "audio/wav",
                "size": 32044,
                "duration": 1,
                "asset": asset,
                "path": "annotations/assets/x.wav",
            }
        ],
    }
    assert tables.answer_values(None, "ygg.value.text@1", voiced, {"text": "x"}, {}) == {
        "text": "x"
    }
    meta = {"kind": "asset", "format": "attachment", "mediaType": "audio/wav"}
    assert native.asset_suffix(meta) == ".wav"


SNAPSHOT = {
    "id": "0192f0c4-0060-7a51-9b3e-5c2a1f0e0060",
    "name": "v1.0",
    "created": "2026-10-13T09:30:00Z",
    "signer": "0192f0c4-0061-7a51-9b3e-5c2a1f0e0061",
    "manifestVersion": 3,
    "consensus": True,
    "statementSha256": "ab" * 32,
}


def test_a_snapshot_export_names_its_snapshot(tmp_path: Path) -> None:
    fake = FakeExportApi()
    built = build(fake)
    export = fake.add_export(built["objects"], {"formats": ["ygg-native"], "snapshot": SNAPSHOT})
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready"
    (data,) = fake.parts[export].values()
    files = files_of(data)
    manifest = json.loads(files["manifest.json"])
    card = json.loads(files["dataset-card.json"])
    schema("urn:ygg:schema:export:manifest:1").validate(manifest)
    schema("urn:ygg:schema:export:dataset-card:1").validate(card)
    assert manifest["snapshot"] == SNAPSHOT
    assert card["snapshot"] == SNAPSHOT
    assert "Dataset snapshot **v1.0**" in files["dataset-card.md"].decode()
    assert "consensus applied" in files["dataset-card.md"].decode()


def test_a_bad_snapshot_fails_the_export(tmp_path: Path) -> None:
    fake = FakeExportApi()
    built = build(fake)
    bad = {**SNAPSHOT, "statementSha256": "AB" * 32}
    export = fake.add_export(built["objects"], {"formats": ["ygg-native"], "snapshot": bad})
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "failed"


def test_annotation_documents_carry_their_signature(exported: dict[str, Any]) -> None:
    """A member's annotation document names who signed it, with the signature."""
    fake = exported["fake"]
    documents = [
        json.loads(data)
        for name, data in exported["files"].items()
        if name.startswith("annotations/") and name.endswith(".json")
    ]
    assert documents
    for document in documents:
        assert document["signedBy"]["id"] == f"urn:uuid:{fake.admin_id}"
        assert len(base64.b64decode(document["signedBy"]["signature"])) == 64


@pytest.mark.parametrize("forgery", ["another-author", "unsigned", "flipped"])
def test_a_forged_author_fails_the_export(tmp_path: Path, forgery: str) -> None:
    """YGG1 1.7 §6.5: the worker verifies each member's annotation signature against its
    replayed log and compares the signer with the envelope's writer."""
    fake = FakeExportApi()
    built = build(fake)
    annotation = next(o for o in built["objects"] if o["kind"] == "annotation")
    if forgery == "another-author":
        annotation["envelope"]["provenance"]["actor"]["id"] = str(uuid7())
    elif forgery == "unsigned":
        del annotation["signedBy"]
    else:
        signature = bytearray(base64.b64decode(annotation["signedBy"]["signature"]))
        signature[3] ^= 1
        annotation["signedBy"]["signature"] = base64.b64encode(bytes(signature)).decode()
    export = fake.add_export(built["objects"], {"formats": ["ygg-native"]})
    run_one(fake, tmp_path)
    state = fake.exports[export]
    assert state["status"] == "failed"
    message = fake.note(export, state["error"])["message"]
    assert str(annotation["envelope"]["id"]) in message


@pytest.mark.parametrize("case", ["unsigned", "no-sealed-key", "forged", "signed"])
def test_a_processors_annotation_needs_its_output_signature(tmp_path: Path, case: str) -> None:
    """Contracts 1.27.0: a processor's annotation among an export's inputs is granted
    to the worker, so its sealed key is replaced; ``writtenBy`` repeats it, and the worker
    verifies the output signature (YGG1 §6.2) over it and the sealed payload before it exports
    the annotation."""
    fake = FakeExportApi()
    built = build(fake)
    annotation = next(
        o
        for o in built["objects"]
        if o["kind"] == "annotation" and "labelmap" not in o["envelope"]["type"]
    )
    envelope = annotation["envelope"]
    envelope["provenance"] = {
        "actor": {"kind": "processor", "id": fake.processor_id},
        "method": "automatic",
    }
    del annotation["signedBy"]
    sealed = seal_key(
        fake.keys.x25519,
        random_object_key(),
        purpose="object-key",
        subject_id=envelope["id"],
        epoch=1,
    )
    output = Output(
        processor_id=fake.processor_id,
        type="annotation-payload",
        object_id=envelope["id"],
        epoch=1,
        sealed_key=sealed,
        content=base64.b64decode(annotation["payload"]),
        revision=int(envelope["revision"]),
    )
    seed = random_object_key() if case == "forged" else fake.keys.ed25519_seed
    if case != "unsigned":
        annotation["writtenBy"] = {
            "processor": fake.processor_id,
            "signature": base64.b64encode(sign_output(seed, fake.root, output)).decode(),
        }
        if case != "no-sealed-key":
            annotation["writtenBy"]["sealedKey"] = base64.b64encode(sealed).decode()
    export = fake.add_export(built["objects"], {"formats": ["ygg-native"]})
    run_one(fake, tmp_path)
    state = fake.exports[export]
    if case == "signed":
        assert state["status"] == "ready"
        return
    assert state["status"] == "failed"
    message = fake.note(export, state["error"])["message"]
    assert str(envelope["id"]) in message


def test_asset_level_masks_are_checked_against_the_image_grid() -> None:
    """An asset-level mask of a single-frame image is restricted on
    the image's pixel grid, so one of another size fails rather than being exported as is."""
    from yggdrasil_processor.export.worker import _pixel_grid

    assert _pixel_grid({"dicom": {"rows": 4, "columns": 6}}) == Geometry.pixel(6, 4)
    assert _pixel_grid({"image": {"width": 8, "height": 3}}) == Geometry.pixel(8, 3)
    assert _pixel_grid({"video": {"width": 2, "height": 2}}) == Geometry.pixel(2, 2)
    assert _pixel_grid({"dicom": {"rows": 4, "columns": 6, "frames": 3}}) is None
    assert _pixel_grid({"image": {"width": "x", "height": 3}}) is None
    assert _pixel_grid({"kind": "asset"}) is None


# --- Tracked shapes on video frames (§7, volume-v1 §8) -------------------------------------------

TRACK_MANIFEST: dict[str, Any] = {
    "manifestVersion": 3,
    "tasks": [
        {
            "id": "boxes",
            "name": "Instruments",
            "type": "ygg.geometry.box@1",
            "level": "asset",
            "modality": "endoscopy",
            "config": {"labels": [label("grasper", "Grasper")]},
        }
    ],
}


def test_track_frames_add_interpolated_and_held_rows(tmp_path: Path) -> None:
    fake = FakeExportApi()
    fake.current_manifest = TRACK_MANIFEST
    patient = fake.entity("patient", None, {"pseudonym": "P-1"})
    study = fake.entity("study", patient["id"], {"label": "baseline"})
    series = fake.entity("series", study["id"], {"description": "Scope"}, modality="ygg.video@1")
    video = fake.asset(
        series["id"],
        b"mp4 bytes",
        {
            "kind": "asset",
            "format": "mp4",
            "mediaType": "video/mp4",
            "video": {"width": 64, "height": 48, "codec": "avc1.64001f", "frames": 10},
        },
    )
    target = {"kind": "asset", "id": video["id"]}
    objects = [patient, study, series, video]

    def box(frame: int, x: float, track: str | None = None, *, outside: bool = False) -> str:
        payload: dict[str, Any] = {
            "body": {
                "label": "grasper",
                "measurements": {"scale": "pixels", "area": {"value": 100, "unit": "px2"}},
            },
            "selector": {
                "space": "pixel",
                "frame": frame,
                "geometry": {"type": "Box", "min": [x, 0], "max": [x + 10, 10]},
            },
        }
        if track:
            payload["track"] = track
        if outside:
            payload["outside"] = True
        annotation = fake.annotation("boxes@3", target, payload, type_="ygg.geometry.box@1")
        objects.append(annotation)
        return str(annotation["envelope"]["id"])

    # One track from frame 0 to 4, held to 5, out of view from 6; another of one keyframe.
    first = box(0, 0)
    box(4, 8, first)
    box(6, 8, first, outside=True)
    single = box(2, 30)
    parameters = {"formats": ["ygg-native", "tables-jsonl"], "trackFrames": True}
    export = fake.add_export(objects, parameters)
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready", fake.exports[export]
    (data,) = fake.parts[export].values()
    rows = [json.loads(line) for line in files_of(data)["tables/tasks/boxes.jsonl"].splitlines()]
    keyframes = [r for r in rows if not r["interpolated"]]
    assert sorted((r["frame"], r["outside"]) for r in keyframes) == [
        (0, False),
        (2, False),
        (4, False),
        (6, True),
    ]
    added = [r for r in rows if r["interpolated"]]
    assert [(r["frame"], r["track"], r["coordinates"]) for r in added] == [
        (1, first, [[2, 0], [12, 10]]),
        (2, first, [[4, 0], [14, 10]]),
        (3, first, [[6, 0], [16, 10]]),
        (5, first, [[8, 0], [18, 10]]),
    ]
    # Each added row is the keyframe before it, without its measurements; the single shape and
    # the frames out of view add none.
    assert added[0]["annotation"] == first and added[0]["area"] is None
    assert all(r["track"] != single for r in added)

    # Without the parameter: keyframes only.
    again = fake.add_export(objects, {"formats": ["ygg-native", "tables-jsonl"]})
    run_one(fake, tmp_path / "again")
    (data,) = fake.parts[again].values()
    rows = [json.loads(line) for line in files_of(data)["tables/tasks/boxes.jsonl"].splitlines()]
    assert len(rows) == 4 and not any(r["interpolated"] for r in rows)


def test_csv_cells_that_look_like_formulas_stay_text() -> None:
    """Audit SEC2-16: members' text opens as text in a spreadsheet; numbers and JSON are left."""
    from yggdrasil_processor.export.tables import _csv_cell

    for formula in ("=1+1", "+1", "-x", "@SUM(A1)", "\tx", "\rx", '  =HYPERLINK("x")', "'quoted"):
        assert _csv_cell(formula, "string") == "'" + formula
    assert _csv_cell("plain = text", "string") == "plain = text"
    assert _csv_cell(-1.5, "number") == "-1.5"
    assert _csv_cell(-3, "integer") == "-3"
    assert _csv_cell([-1, 2], "json") == "[-1,2]"


def test_an_imported_annotation_is_named_by_its_dataset() -> None:
    """Imported annotations (`ygg annotate`, specs 1.66.0) keep their envelope's `dataset`, and
    their masks go in a folder of the dataset's, not of the member who imported them."""
    from yggdrasil_processor.export.native import annotation_document
    from yggdrasil_processor.export.worker import _Export

    importer = str(uuid7())
    envelope = {
        "id": str(uuid7()),
        "task": "grade@2",
        "type": "ygg.classification.single@1",
        "target": {"kind": "patient", "id": str(uuid7())},
        "provenance": {"actor": {"kind": "user", "id": importer}, "method": "manual"},
        "status": "submitted",
        "revision": 1,
        "created": "2026-12-04T10:00:00Z",
        "dataset": "CholecSeg8k",
    }
    document = annotation_document(
        envelope, {"body": {"choice": "high"}}, target_path=None, assets={}
    )
    assert document["dataset"] == "CholecSeg8k"
    assert document["creator"]["id"] == f"urn:uuid:{importer}"
    assert _Export.reader(envelope) == "dataset-CholecSeg8k"


def test_exports_say_who_made_an_imported_annotation(tmp_path: Path) -> None:
    """The payload's `origin` (contracts 1.79.0) goes into the document and a column of the
    task's table, of imported annotations only: a reader's own payload claiming one says nothing."""
    origin = {
        "system": "Yggdrasil 3",
        "authorKind": "person",
        "author": "Federico Rizzo",
        "created": "2025-11-02T09:14:07Z",
    }
    fake = FakeExportApi()
    built = build(fake)
    target = {"kind": "series", "id": built["series"][0]}
    made = [
        fake.annotation(
            "comment@3",
            target,
            {"body": {"text": text}, "origin": origin},
            type_="ygg.value.text@1",
        )
        for text in ("imported", "claimed")
    ]
    made[0]["envelope"]["dataset"] = "Yggdrasil 3: FR"
    imported, claimed = (str(item["envelope"]["id"]) for item in made)
    export = fake.add_export([*built["objects"], *made], PARAMETERS)
    run_one(fake, tmp_path)
    assert fake.exports[export]["status"] == "ready"
    (data,) = fake.parts[export].values()
    files = files_of(data)
    documents = {
        document["id"].removeprefix("urn:uuid:"): document
        for path, content in files.items()
        if path.startswith("annotations/") and path.endswith(".json")
        for document in [json.loads(content)]
        if "id" in document
    }
    mine, theirs = documents[imported], documents[claimed]
    assert (mine["dataset"], mine["origin"]) == ("Yggdrasil 3: FR", origin)
    assert mine["signedBy"]["id"] == mine["creator"]["id"]  # The importer's, never the author's.
    assert "origin" not in theirs
    rows = {row["annotation"]: row for row in all_formats(files, "tables/tasks/comment")}
    assert json.loads(rows[imported]["origin"]) == origin
    assert rows[imported]["reader"] == "Yggdrasil 3: FR"
    assert rows[claimed]["origin"] is None
