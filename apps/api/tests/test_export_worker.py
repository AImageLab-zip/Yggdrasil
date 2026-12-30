"""The export worker against the real API, storage and database.

An admin's client (played here with the SDK's Python crypto, as the web app's would) writes
encrypted patients, studies, series, DICOM-like assets, boxes and labelmaps, registers the
worker the SDK ships (`ygg-export-worker descriptor`) and starts exports whose inputs it grants
with the bound purpose under the project's root. The SDK's `ExportWorker` then claims and packages
them in process (or, for the memory budget, as a subprocess against the app on a real port), and
the tests read the archive back through its link, as anyone holding the link would.
"""

# ruff: noqa: F811 - fixtures imported from other test modules are parameters here

import asyncio
import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import uuid
import zipfile
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx2
import pytest
from conftest import ClientFactory
from fastapi import FastAPI
from otel_capture import capture
from signing import b64, export_statement
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from test_annotations import TASKS, Lab, lab  # noqa: F401
from test_data import data  # noqa: F401
from test_export_links import new_token, run_jobs, served
from test_exports import valid
from test_unused_accounts import idle, row, rule, sweep, warn

from ygg_api import contracts
from ygg_api.auth.models import User
from ygg_api.exports.expiry import expire_leases
from ygg_api.exports.models import Destination, Export, ExportPart, ExportStatus
from ygg_api.settings import Settings
from ygg_api.storage import Storage
from yggdrasil_processor.client import ApiError
from yggdrasil_processor.crypto import (
    BoundContext,
    EpochKey,
    Output,
    Ygg1Error,
    derive_object_key,
    encrypt_asset,
    epoch_secret,
    open_bound_object,
    open_key,
    record_hash,
    seal_bound_object,
    seal_key,
    verify_output_signature,
)
from yggdrasil_processor.export import DESCRIPTOR, ExportWorker, WorkerSettings
from yggdrasil_processor.export.api import ExportApi
from yggdrasil_processor.keys import ProcessorKeys

MIB = 2**20
DESCRIPTOR_BYTES = (
    json.dumps({**json.loads(DESCRIPTOR.read_bytes()), "destinations": ["host", "worker"]}) + "\n"
).encode()
"""The shipped descriptor allowing `host` too, as an institution may register it (the SDK ships
`worker` only, review finding R1-H1)."""
LABELS = [
    {"id": "tumour", "name": "Tumour", "color": "#E5484D"},
    {"id": "edema", "name": "Edema", "color": "#3E63DD"},
    {"id": "cyst", "name": "Cyst", "color": "#30A46C"},
]
VERSION = 3
DICOM = {"kind": "asset", "format": "dicom", "mediaType": "application/dicom"}
NIFTI_GZ = {"kind": "asset", "format": "nifti", "mediaType": "application/gzip"}
RECEIPT = {
    "profile": {"id": "ps3.15-basic", "version": 1},
    "options": ["retain-long-modified-dates"],
    "tool": {"name": "@yggdrasil/deid", "version": "0.1.0"},
    "standard": {"name": "DICOM", "edition": "2026c"},
    "riskFlags": [],
}


def export_tasks() -> list[dict[str, Any]]:
    """The lab's tasks, with three labels on the box and labelmap tasks."""
    return [
        {**task, "config": {"labels": LABELS}} if task["id"] in ("lesion", "mask") else task
        for task in TASKS
    ]


def schema_check(schema: str, document: Any) -> None:
    check = contracts.validator(f"urn:ygg:schema:{schema}")
    errors = [f"{list(e.absolute_path)}: {e.message}" for e in check.iter_errors(document)]
    assert errors == [], errors


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@dataclass
class Archive:
    """An export as downloaded through its link: each part's bytes and every file's content."""

    parts: list[bytes]
    files: dict[str, bytes] = field(default_factory=dict)
    part_of: dict[str, int] = field(default_factory=dict)

    @property
    def manifest(self) -> dict[str, Any]:
        found: dict[str, Any] = json.loads(self.files["manifest.json"])
        return found

    def json(self, path: str) -> Any:
        return json.loads(self.files[path])


def check_zip(data: bytes, tmp: Path) -> dict[str, bytes]:
    """Python's zipfile and unzip (or 7z) accept the part; returns its files."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        assert archive.testzip() is None
        names = archive.namelist()
        assert len(names) == len(set(names)), "a name is listed twice"
        files = {name: archive.read(name) for name in names}
    tester = shutil.which("unzip") or shutil.which("7z")
    if tester is None:
        pytest.skip("needs unzip or 7z")
    path = tmp / f"check-{uuid.uuid4().hex}.zip"
    path.write_bytes(data)
    try:
        command = (
            [tester, "-t", str(path)] if tester.endswith("unzip") else [tester, "t", str(path)]
        )
        tested = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
        assert tested.returncode == 0, tested.stdout + tested.stderr
    finally:
        path.unlink()
    return files


@dataclass
class Rig:
    """The admin's client and the export worker's registration."""

    lab: Lab
    app: FastAPI
    make_client: ClientFactory
    sessionmaker: async_sessionmaker[AsyncSession]
    storage: Storage
    stack: AsyncExitStack
    tmp: Path
    keys: ProcessorKeys = field(default_factory=ProcessorKeys.generate)
    worker_id: str = ""
    token: str = ""
    statements: dict[str, bytes] = field(default_factory=dict)
    """The hash of each export's statement the admin signed (YGG1 1.3), by export ID."""

    @property
    def url(self) -> str:
        return self.lab.url

    @property
    def admin(self) -> httpx2.AsyncClient:
        return self.lab.admin

    @property
    def project(self) -> str:
        return str(self.lab.data.ring.setup.id)

    @property
    def epoch(self) -> int:
        return self.lab.data.ring.epoch

    def key(self, object_id: str, epoch: int = 1) -> bytes:
        """A member-written object's key: derived from the epoch secret (YGG1 §2.3)."""
        private = self.lab.data.ring.epochs[epoch]
        secret = epoch_secret(
            self.project, EpochKey(epoch, bytes(private.public_key), bytes(private))
        )
        return derive_object_key(secret, object_id)

    async def root(self) -> bytes:
        entries = (await self.admin.get(f"{self.url}/log")).json()
        return record_hash(base64.b64decode(entries[0]["record"]))

    def meta(self, object_id: str, document: dict[str, Any], parent: str | None) -> dict[str, Any]:
        context = BoundContext.entity_meta(self.project, document["kind"], parent)
        sealed = seal_bound_object(
            self.key(object_id), json.dumps(document).encode(), context, object_id=object_id
        )
        return {"enc": b64(sealed), "epoch": 1, "revision": 0}

    async def post(self, path: str, body: dict[str, Any], http: Any = None) -> dict[str, Any]:
        response = await (http or self.admin).post(f"{self.url}{path}", json=body)
        assert response.status_code == 201, response.text
        result: dict[str, Any] = response.json()
        return result

    async def register(self) -> None:
        """The admin registers the worker the SDK ships, with its exact descriptor bytes."""
        worker_id = str(uuid.uuid7())
        body = {
            "descriptor": json.loads(DESCRIPTOR_BYTES),
            "descriptorBytes": b64(DESCRIPTOR_BYTES),
            "publicKeys": self.keys.public_keys(),
            "signed": self.lab.data.ring.sign(
                "processor",
                processorId=worker_id,
                entryId="export",
                descriptorSha256=hashlib.sha256(DESCRIPTOR_BYTES).digest(),
                x25519=self.keys.x25519,
                ed25519=self.keys.ed25519,
                access="per-job",
            ),
        }
        valid("registration-request", body)
        created = await self.post("/export-workers", body)
        self.worker_id, self.token = worker_id, str(created["token"])

    # --- Data ---------------------------------------------------------------------------------

    async def patient(self, pseudonym: str) -> str:
        patient = str(uuid.uuid7())
        meta = self.meta(patient, {"kind": "patient", "pseudonym": pseudonym}, None)
        await self.post(
            "/patients", {"id": patient, "siteId": self.lab.data.sites[0], "encMeta": meta}
        )
        return patient

    async def study(self, patient: str, label: str) -> str:
        study = str(uuid.uuid7())
        meta = self.meta(study, {"kind": "study", "label": label}, patient)
        await self.post(
            "/studies", {"id": study, "patientId": patient, "ordinal": 0, "encMeta": meta}
        )
        return study

    async def series(self, study: str, description: str) -> str:
        series = str(uuid.uuid7())
        meta = self.meta(series, {"kind": "series", "description": description}, study)
        await self.post(
            "/series",
            {
                "id": series,
                "studyId": study,
                "modality": "ct",
                "plugin": "ygg.volume@1",
                "encMeta": meta,
                "deidReceipt": RECEIPT,
            },
        )
        return series

    def container(self, asset: str, plaintext: bytes) -> bytes:
        return b"".join(
            encrypt_asset(
                self.key(asset),
                asset,
                epoch=1,
                key_mode="derived",
                plaintext_length=len(plaintext),
                source=[plaintext],
            )
        )

    async def asset(
        self,
        series: str,
        plaintext: bytes,
        meta: dict[str, Any] = DICOM,
        *,
        role: str = "source",
        corrupt: bool = False,
    ) -> str:
        """An encrypted asset; ``corrupt`` flips a byte of its second chunk before upload (its
        stated SHA-256 is the damaged container's, so storage takes it)."""
        asset = str(uuid.uuid7())
        container = self.container(asset, plaintext)
        if corrupt:
            damaged = bytearray(container)
            damaged[37 + 65536 + 16 + 100] ^= 0x01
            container = bytes(damaged)
        body = {
            "id": asset,
            "seriesId": series,
            "size": len(container),
            "sha256": b64(hashlib.sha256(container).digest()),
            "encMeta": self.meta(asset, meta, series),
            "role": role,
        }
        slots = await self.post("/assets", {"assets": [body]})
        upload = slots["slots"][0]["upload"]
        async with httpx2.AsyncClient(timeout=120) as http:
            if upload["method"] == "put":
                put = await http.put(upload["url"], content=container, headers=upload["headers"])
                assert put.status_code == 200, put.text
            else:
                size = upload["partSize"]
                for part in upload["parts"]:
                    start = (part["number"] - 1) * size
                    put = await http.put(part["url"], content=container[start : start + size])
                    assert put.status_code == 200, put.text
        done = await self.admin.post(f"{self.url}/assets/{asset}/complete")
        assert done.status_code == 200, done.text
        return asset

    async def annotate(
        self,
        task: str,
        kind: str,
        target: str,
        body: dict[str, Any],
        *,
        status: str = "submitted",
        assets: list[str] | None = None,
        author: Any = None,
    ) -> dict[str, Any]:
        """An annotator's annotation with a real sealed payload, of ``status``."""
        annotation = str(uuid.uuid7())
        ref = f"{task}@{VERSION}"
        payload = {"body": body}
        if task == "lesion":
            payload["selector"] = {
                "space": "voxel",
                "frameOfReference": "series",
                "geometry": {"type": "Box", "coordinates": [[1, 2, 3], [4, 5, 6]]},
            }
        sealed = seal_bound_object(
            self.key(annotation),
            json.dumps(payload).encode(),
            BoundContext.annotation_payload(self.project, kind, target, ref),
            object_id=annotation,
            revision=1,
        )
        http = (author or self.lab.annotator).http
        created = await self.post(
            "/annotations",
            self.lab.signed_body(
                http,
                {
                    "id": annotation,
                    "task": ref,
                    "type": next(t["type"] for t in TASKS if t["id"] == task),
                    "target": {"kind": kind, "id": target},
                    "status": status,
                    "payload": {"enc": b64(sealed), "epoch": 1},
                    "assets": assets or [],
                },
            ),
            http=http,
        )
        created["payload_plain"] = payload
        return created

    # --- Exports ------------------------------------------------------------------------------

    def grant(self, kind: str, object_id: str, root: bytes, **extra: Any) -> dict[str, Any]:
        """An input of an export; `start` grants its key for the export, under ``root``."""
        return {"kind": kind, "id": object_id, "epoch": 1, "_root": root, **extra}

    def export_grant(self, object_id: str, epoch: int, root: bytes, export_id: str) -> str:
        """An object's key granted to the worker for one export (YGG1 1.2 `export-key-grant`)."""
        sealed = seal_key(
            self.keys.x25519,
            self.key(object_id, epoch),
            purpose="export-key-grant",
            subject_id=object_id,
            epoch=epoch,
            root=root,
            export_id=export_id,
        )
        return b64(sealed)

    async def start(
        self,
        items: list[dict[str, Any]],
        parameters: dict[str, Any],
        *,
        destination: str = "host",
    ) -> str:
        root = await self.root()
        # The ID and destination come first: the parameters and every grant are bound to them.
        export_id = str(uuid.uuid7())
        parameters_id = str(uuid.uuid7())
        key = self.key(parameters_id, self.epoch)
        sealed_parameters = {
            "id": parameters_id,
            "epoch": self.epoch,
            "key": self.export_grant(parameters_id, self.epoch, root, export_id),
            "ciphertext": b64(
                seal_bound_object(
                    key,
                    json.dumps(parameters).encode(),
                    BoundContext.export_parameters(self.project, export_id, destination),
                    object_id=parameters_id,
                )
            ),
        }
        body: dict[str, Any] = {
            "id": export_id,
            "worker": self.worker_id,
            "destination": destination,
            "parameters": sealed_parameters,
            **(
                {"purpose": "internal"}
                if parameters.get("internal")
                else {"purpose": "sharing", "dataCheck": 1}
            ),
        }
        setup = self.lab.data.ring.setup
        body["statement"] = export_statement(setup.identity, setup.admin_id, root, body)
        self.statements[export_id] = hashlib.sha256(
            base64.b64decode(body["statement"]["statement"])
        ).digest()
        draft = await self.post("/exports", body)
        assert draft["id"] == export_id
        items = [
            {
                **{k: v for k, v in item.items() if not k.startswith("_")},
                "grant": self.export_grant(item["id"], item["epoch"], item["_root"], export_id),
            }
            for item in items
        ]
        for start in range(0, len(items), 1000):
            added = await self.admin.post(
                f"{self.url}/exports/{export_id}/inputs",
                json={"inputs": items[start : start + 1000]},
            )
            assert added.status_code == 200, added.text
        started = await self.admin.post(f"{self.url}/exports/{export_id}:start")
        assert started.status_code == 200, started.text
        return export_id

    async def worker(self, settings: WorkerSettings | None = None) -> ExportWorker:
        api = await self.stack.enter_async_context(self.make_client(origin=None))
        storage = await self.stack.enter_async_context(httpx2.AsyncClient(timeout=120))
        return ExportWorker(
            processor_id=self.worker_id,
            token=self.token,
            keys=self.keys,
            descriptor=DESCRIPTOR_BYTES,
            state_path=self.tmp / f"trust-{uuid.uuid4().hex}.json",
            api=api,
            root=await self.root(),
            storage=storage,
            wait=0,
            settings=settings or WorkerSettings(chunk_bytes=5 * MIB),
        )

    async def run(self, settings: WorkerSettings | None = None) -> ExportWorker:
        worker = await self.worker(settings)
        await worker.run(max_exports=1)
        return worker

    async def detail(self, export_id: str) -> dict[str, Any]:
        response = await self.admin.get(f"{self.url}/exports/{export_id}")
        assert response.status_code == 200, response.text
        found: dict[str, Any] = response.json()
        return found

    async def download(self, export_id: str) -> Archive:
        """Every part through the link, checked against the index and as a zip."""
        token = new_token()
        linked = await self.admin.put(
            f"{self.url}/exports/{export_id}/link",
            json={
                "token": token,
                "link": {"enc": b64(os.urandom(96)), "id": export_id, "epoch": self.epoch},
            },
        )
        assert linked.status_code == 200, linked.text
        archive = Archive([])
        async with self.make_client(origin=None) as anyone, httpx2.AsyncClient() as storage:
            index = (await anyone.get(f"/x/{token}", params={"format": "json"})).json()
            for item in index["parts"]:
                redirect = await anyone.get(item["url"])
                assert redirect.status_code == 303, redirect.text
                data = (await storage.get(redirect.headers["location"])).content
                assert (len(data), sha(data)) == (item["size"], item["sha256"])
                archive.parts.append(data)
        for number, data in enumerate(archive.parts, 1):
            files = check_zip(data, self.tmp)
            for name, content in files.items():
                assert name not in archive.files, f"{name} is in two parts"
                archive.files[name] = content
                archive.part_of[name] = number
        return archive

    def opened_note(self, export_id: str, note: dict[str, Any]) -> dict[str, Any]:
        """A failure or location note: signed by the worker and bound to the export."""
        content = note["content"]
        epoch = int(content["epoch"])
        sealed_key = base64.b64decode(content["sealedKey"])
        ciphertext = base64.b64decode(content.get("ciphertext") or content["enc"])
        # Version 2, bound to the export's statement (YGG1 1.3); version 1 only for the failure
        # of an export refused before its statement verified.
        statement = self.statements.get(export_id)
        for hashed in [statement, None] if statement else [None]:
            try:
                verify_output_signature(
                    self.keys.ed25519,
                    self.root_bytes,
                    Output(
                        self.worker_id,
                        "job-log",
                        note["id"],
                        epoch,
                        sealed_key,
                        ciphertext,
                        0,
                        hashed,
                    ),
                    base64.b64decode(content["signature"]),
                )
                break
            except Ygg1Error:
                if hashed is None:
                    raise
        key = open_key(
            bytes(self.lab.data.ring.epochs[epoch]),
            sealed_key,
            purpose="object-key",
            subject_id=note["id"],
            epoch=epoch,
        )
        opened: dict[str, Any] = json.loads(
            open_bound_object(
                key, ciphertext, BoundContext.job_log(self.project, export_id), object_id=note["id"]
            )
        )
        return opened

    root_bytes: bytes = b""
    """The project's root, read once the rig is set up."""

    async def keys_under(self, export_id: str) -> list[str]:
        return await self.storage.list_keys(f"exports/{self.project}/{export_id}/")


@pytest.fixture
def part_limits(app: FastAPI) -> Iterator[Callable[..., None]]:
    """Sets the part limits leases carry (as `YGG_EXPORT_PART_MAX_*` would)."""
    original = app.state.settings

    def apply(**update: Any) -> None:
        app.state.settings = original.model_copy(update=update)

    yield apply
    app.state.settings = original


@pytest.fixture
async def rig(
    lab: Lab,
    app: FastAPI,
    make_client: ClientFactory,
    sessionmaker: async_sessionmaker[AsyncSession],
    storage: Storage,
    tmp_path: Path,
) -> AsyncIterator[Rig]:
    published = await lab.publish(VERSION, export_tasks())
    assert published.status_code == 201, published.text
    async with AsyncExitStack() as stack:
        setup = Rig(lab, app, make_client, sessionmaker, storage, stack, tmp_path)
        await setup.register()
        setup.root_bytes = await setup.root()
        try:
            yield setup
        finally:
            prefix = f"exports/{setup.project}/"
            for upload in await storage.list_multipart_uploads(prefix):
                await storage.abort_multipart_upload(upload["Key"], upload["UploadId"])
            await storage.delete_prefix(prefix)


# --- The project the tests export --------------------------------------------------------------


@dataclass
class Series:
    patient: str
    pseudonym: str
    study: str
    series: str
    assets: dict[str, bytes]
    """Source assets: their plaintext."""
    masks: dict[str, bytes] = field(default_factory=dict)
    """Derived assets: their plaintext."""
    annotations: list[dict[str, Any]] = field(default_factory=list)


async def patient_with(rig: Rig, pseudonym: str, *, assets: int = 2, size: int = 70_000) -> Series:
    patient = await rig.patient(pseudonym)
    study = await rig.study(patient, "baseline")
    series = await rig.series(study, "T1 axial")
    made = Series(patient, pseudonym, study, series, {})
    for _ in range(assets):
        plaintext = os.urandom(size)
        made.assets[await rig.asset(series, plaintext)] = plaintext
    return made


async def mask(rig: Rig, item: Series, label: str, status: str, author: Any) -> dict[str, Any]:
    plaintext = os.urandom(3000)
    asset = await rig.asset(item.series, plaintext, NIFTI_GZ, role="derived")
    item.masks[asset] = plaintext
    body = {
        "mask": {"asset": asset, "encoding": "nifti+gzip"},
        "segments": [{"value": 1, "label": label}],
    }
    annotation = await rig.annotate(
        "mask", "series", item.series, body, status=status, assets=[asset], author=author
    )
    item.annotations.append(annotation)
    return annotation


def entity_items(rig: Rig, root: bytes, item: Series) -> list[dict[str, Any]]:
    return [
        rig.grant("patient", item.patient, root),
        rig.grant("study", item.study, root),
        rig.grant("series", item.series, root),
        *(rig.grant("asset", asset, root) for asset in item.assets),
    ]


def annotation_items(rig: Rig, root: bytes, annotation: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        rig.grant("annotation", annotation["id"], root, revision=annotation["revision"]),
        *(rig.grant("asset", asset, root) for asset in annotation["assets"]),
    ]


# --- Tests ------------------------------------------------------------------------------------


async def test_selective_export(rig: Rig) -> None:
    """Four patients, two tasks with three labels each; an export of two patients, the mask task,
    the tumour label and submitted annotations only: the archive holds exactly those patients'
    originals and the matching annotations with their masks, and its manifest says so."""
    lab = rig.lab
    world = [await patient_with(rig, f"P-00{n}") for n in range(1, 5)]
    for item in world:
        for label, status in (("tumour", "submitted"), ("edema", "submitted"), ("cyst", "draft")):
            item.annotations.append(
                await rig.annotate("lesion", "series", item.series, {"label": label}, status=status)
            )
        await mask(rig, item, "tumour", "submitted", lab.annotator)
        await mask(rig, item, "edema", "submitted", lab.other)
        await mask(rig, item, "tumour", "draft", lab.third)

    # The admin's client filters by task, label and status (labels live in encrypted bodies).
    chosen = world[:2]
    selected = [
        a
        for item in chosen
        for a in item.annotations
        if a["task"] == f"mask@{VERSION}"
        and a["status"] == "submitted"
        and a["payload_plain"]["body"]["segments"][0]["label"] == "tumour"
    ]
    assert len(selected) == 2
    # One of the two is in a folder that the annotator reads; the client opened its name.
    folder = str(uuid.uuid7())
    named = rig.meta(folder, {"kind": "folder", "name": "Batch 1"}, None)
    await rig.post("/folders", {"id": folder, "encMeta": named})
    readers = await rig.admin.put(
        f"{rig.url}/folders/{folder}/readers", json={"userIds": [str(lab.annotator.id)]}
    )
    assert readers.is_success, readers.text
    moved = await rig.admin.post(
        f"{rig.url}/folders/move", json={"folderId": folder, "patientIds": [chosen[0].patient]}
    )
    assert moved.is_success, moved.text
    root = await rig.root()
    items = [i for item in chosen for i in entity_items(rig, root, item)]
    items += [i for a in selected for i in annotation_items(rig, root, a)]
    parameters = {
        "formats": ["ygg-native"],
        "names": "pseudonyms",
        "tasks": [{"task": "mask", "labels": ["tumour"]}],
        "statuses": ["submitted"],
        "licence": {"name": "Creative Commons Attribution 4.0", "spdx": "CC-BY-4.0"},
        "card": {"title": "Selective test", "protocol": "Outline every tumour."},
        "texts": {folder: "Batch 1"},
    }
    schema_check("export:parameters:1", parameters)
    export_id = await rig.start(items, parameters)
    await rig.run()

    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    assert detail["progress"] == detail["totals"]
    archive = await rig.download(export_id)
    assert "internal" not in archive.manifest
    assert len(archive.parts) == 1

    expected: dict[str, bytes | None] = {}
    for item in chosen:
        series_folder = f"data/{item.pseudonym}/baseline/T1 axial"
        expected[f"data/{item.pseudonym}/patient.json"] = None
        expected[f"data/{item.pseudonym}/baseline/study.json"] = None
        expected[f"{series_folder}/series.json"] = None
        for asset, plaintext in item.assets.items():
            expected[f"{series_folder}/{asset}.dcm"] = plaintext
            expected[f"{series_folder}/{asset}.json"] = None
    for annotation in selected:
        expected[f"annotations/mask/{annotation['id']}.json"] = None
        (asset,) = annotation["assets"]
        plaintext = next(item.masks[asset] for item in chosen if asset in item.masks)
        expected[f"annotations/assets/{asset}.nii.gz"] = plaintext
        expected[f"annotations/assets/{asset}.json"] = None
    expected[f"project/manifest-v{VERSION}.json"] = None
    expected["dataset-card.md"] = None
    expected["dataset-card.json"] = None
    expected["project/folders.json"] = None

    # The zip's central directory and the export manifest name exactly those files.
    assert set(archive.files) == {*expected, "manifest.json"}
    manifest = archive.manifest
    schema_check("export:manifest:1", manifest)
    listed = {entry["path"]: entry for entry in manifest["files"]}
    assert set(listed) == set(expected)
    for path, entry in listed.items():
        content = archive.files[path]
        assert (entry["part"], entry["size"], entry["sha256"]) == (1, len(content), sha(content))
        if expected[path] is not None:
            assert content == expected[path], path
    roles = {entry["path"]: entry["role"] for entry in manifest["files"]}
    assert roles[f"data/P-001/baseline/T1 axial/{next(iter(world[0].assets))}.dcm"] == "original"
    assert {
        roles[p] for p in roles if p.startswith("annotations/assets/") and p.endswith(".gz")
    } == {"derived"}
    assert manifest["export"] == export_id
    assert manifest["project"]["slug"] and manifest["project"]["id"] == rig.project
    assert manifest["manifestVersions"] == [VERSION]
    assert manifest["selection"]["counts"] == {
        "patients": 2,
        "studies": 2,
        "series": 2,
        "assets": 4,
        "annotations": 2,
        "derivedAssets": 2,
    }
    assert manifest["selection"]["tasks"] == [{"task": "mask", "labels": ["tumour"]}]
    assert manifest["parts"] == 1

    # Metadata next to the files; W3C Web Annotation-shaped annotations.
    patient_doc = archive.json("data/P-001/patient.json")
    assert patient_doc["meta"] == {"kind": "patient", "pseudonym": "P-001"}
    series_doc = archive.json("data/P-001/baseline/T1 axial/series.json")
    assert series_doc["deidReceipt"] == RECEIPT and series_doc["modality"] == "ygg.volume@1"
    annotation = selected[0]
    document = archive.json(f"annotations/mask/{annotation['id']}.json")
    (mask_id,) = annotation["assets"]
    assert document["@context"] == "http://www.w3.org/ns/anno.jsonld"
    assert document["type"] == "Annotation"
    assert document["id"] == f"urn:uuid:{annotation['id']}"
    assert document["body"]["value"] == annotation["payload_plain"]["body"]
    assert document["body"]["conformsTo"] == "ygg.segmentation.labelmap@1"
    assert document["target"]["source"] == "data/P-001/baseline/T1 axial"
    assert document["target"]["id"] == f"urn:uuid:{world[0].series}"
    assert document["creator"] == {"id": f"urn:uuid:{lab.annotator.id}", "type": "Person"}
    assert (document["status"], document["revision"]) == ("submitted", annotation["revision"])
    assert document["provenance"] == annotation["provenance"]
    assert document["assets"] == [{"id": mask_id, "path": f"annotations/assets/{mask_id}.nii.gz"}]

    assert archive.json("project/folders.json") == {
        "folders": [
            {
                "id": folder,
                "name": "Batch 1",
                "readers": [{"id": f"urn:uuid:{lab.annotator.id}", "type": "Person"}],
                "patients": [chosen[0].patient],
            }
        ]
    }

    # The dataset card: counts, modality, de-identification, protocol, licence, attribution.
    card = archive.json("dataset-card.json")
    schema_check("export:dataset-card:1", card)
    assert card["title"] == "Selective test"
    assert card["counts"] == manifest["selection"]["counts"]
    assert card["modalities"] == [{"plugin": "ygg.volume@1", "series": 2}]
    # Sites by name: the lease names the project's sites, the inputs each row's.
    (site,) = card["sites"]
    assert site["patients"] == 2 and site["name"] != "unknown"
    assert card["excluded"]["labels"] and card["citation"].endswith("Yggdrasil by AImageLab.")
    assert card["deidentification"] == [
        {**{k: v for k, v in RECEIPT.items() if k != "riskFlags"}, "series": 2}
    ]
    tasks = card["annotationProtocol"]["tasks"]
    assert [(t["task"], t["annotations"]) for t in tasks] == [("mask", 2)]
    assert tasks[0]["labels"] == [{"id": "tumour", "name": "Tumour"}]
    assert card["annotationProtocol"]["statuses"] == ["submitted"]
    assert card["annotationProtocol"]["text"] == "Outline every tumour."
    assert card["licence"]["spdx"] == "CC-BY-4.0"
    assert card["attribution"] == "Yggdrasil by AImageLab"
    markdown = archive.files["dataset-card.md"].decode()
    assert "Yggdrasil by AImageLab" in markdown and "Outline every tumour." in markdown
    assert archive.json(f"project/manifest-v{VERSION}.json")["manifestVersion"] == VERSION


def layout(part: bytes) -> list[tuple[str, int, int, int, int, bytes]]:
    """A zip's entries: name, CRC, sizes, offset and content."""
    with zipfile.ZipFile(io.BytesIO(part)) as archive:
        return [
            (i.filename, i.CRC, i.file_size, i.compress_size, i.header_offset, archive.read(i))
            for i in archive.infolist()
        ]


async def test_parts_recovery_after_a_lost_lease(
    rig: Rig, part_limits: Callable[..., None]
) -> None:
    """A three-part export (16 entries per part) whose worker dies once its first part is
    stored: the next lease keeps that part (written again only to check it and recover its
    digests), and the archive comes out complete and identical in content to an uninterrupted
    export of the same inputs. Part 1, which lists every file, is written last."""
    part_limits(export_part_max_entries=16)
    world = [await patient_with(rig, f"R-{n}", assets=7) for n in range(2)]
    for item in world:
        await mask(rig, item, "tumour", "submitted", rig.lab.annotator)
    root = await rig.root()
    items = [i for item in world for i in entity_items(rig, root, item)]
    items += [i for item in world for a in item.annotations for i in annotation_items(rig, root, a)]
    parameters = {"formats": ["ygg-native"]}

    reference_id = await rig.start(items, parameters)
    await rig.run()
    reference = await rig.download(reference_id)
    assert len(reference.parts) == 3

    class Killed(BaseException):
        pass

    export_id = await rig.start(items, parameters)
    worker = await rig.worker()
    complete_part = worker.api.complete_part
    completed: list[int] = []

    async def then_die(*args: Any, **kwargs: Any) -> None:
        await complete_part(*args, **kwargs)
        completed.append(args[2])
        raise Killed

    worker.api.complete_part = then_die  # type: ignore[method-assign]
    with pytest.raises(Killed):
        await worker.run(max_exports=1)
    assert completed == [2]
    async with rig.sessionmaker() as db:
        kept = await db.scalar(
            select(ExportPart).where(
                ExportPart.export_id == uuid.UUID(export_id), ExportPart.number == 2
            )
        )
        assert kept is not None and kept.completed_at is not None
        kept_key, kept_sha = kept.object_key, kept.sha256
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(export_id))
            .values(lease_expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await db.commit()
        await expire_leases(db)
        await db.commit()
        assert (await db.get_one(Export, uuid.UUID(export_id))).status is ExportStatus.QUEUED

    claims: list[dict[str, Any]] = []
    resumed = await rig.worker()
    claim = resumed.api.claim_export

    async def recorded(wait: int) -> dict[str, Any] | None:
        lease = await claim(wait)
        if lease is not None:
            claims.append(lease)
        return lease

    resumed.api.claim_export = recorded  # type: ignore[method-assign]
    await resumed.run(max_exports=1)
    assert [part["number"] for part in claims[0]["parts"]] == [2]
    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    assert [part["number"] for part in detail["parts"]] == [1, 2, 3]
    async with rig.sessionmaker() as db:
        again = await db.scalar(
            select(ExportPart).where(
                ExportPart.export_id == uuid.UUID(export_id), ExportPart.number == 2
            )
        )
        assert again is not None and (again.object_key, again.sha256) == (kept_key, kept_sha)

    archive = await rig.download(export_id)
    assert len(archive.parts) == 3
    # The same entries at the same offsets with the same bytes. Not byte for byte: every entry's
    # time is its export's creation time, in DOS's two-second steps, and the two exports may be
    # created on either side of a step (the worker's own check compares a kept part with what it
    # writes again for the same export, byte for byte).
    for n in (1, 2):
        assert len(archive.parts[n]) == len(reference.parts[n])
        assert layout(archive.parts[n]) == layout(reference.parts[n])
    ids = {export_id: "<export>", reference_id: "<export>"}

    def neutral(content: bytes) -> bytes:
        text = content.decode("utf-8", "replace")
        for value, name in ids.items():
            text = text.replace(value, name)
        return text.encode()

    assert set(archive.files) == set(reference.files)
    for path, content in archive.files.items():
        if path in ("manifest.json", "dataset-card.json", "dataset-card.md"):
            assert neutral(content) != b"" and path in reference.files
            continue
        assert content == reference.files[path], path
        assert archive.part_of[path] == reference.part_of[path]
    listed = {entry["path"]: entry for entry in archive.manifest["files"]}
    assert archive.manifest["parts"] == 3
    for path, entry in listed.items():
        assert entry["part"] == archive.part_of[path]
        assert entry["sha256"] == sha(archive.files[path])
    assert {"manifest.json", "dataset-card.md", "dataset-card.json"} <= {
        name for name, part in archive.part_of.items() if part == 1
    }
    assert sorted(set(archive.part_of.values())) == [1, 2, 3]


async def test_cancellation_mid_part_leaves_nothing(rig: Rig) -> None:
    """The admin cancels while the worker uploads a part: the worker stops, aborts its upload,
    and once the server's deletion ran nothing is left under the export's prefix."""
    item = await patient_with(rig, "C-1", assets=3, size=6 * MIB)
    root = await rig.root()
    export_id = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    worker = await rig.worker(WorkerSettings(chunk_bytes=5 * MIB))
    part_url = worker.api.part_url
    asked: list[int] = []

    async def cancel_after_first(*args: Any, **kwargs: Any) -> dict[str, Any]:
        answer = await part_url(*args, **kwargs)
        asked.append(args[3])
        if len(asked) == 1:
            cancelled = await rig.admin.post(f"{rig.url}/exports/{export_id}:cancel")
            assert cancelled.status_code == 200, cancelled.text
        return answer

    worker.api.part_url = cancel_after_first  # type: ignore[method-assign]
    await worker.run(max_exports=1)
    assert asked[0] == 1
    detail = await rig.detail(export_id)
    assert detail["status"] == "cancelled" and detail["error"] is None
    await run_jobs()
    assert await rig.keys_under(export_id) == []
    prefix = f"exports/{rig.project}/{export_id}/"
    assert await rig.storage.list_multipart_uploads(prefix) == []


async def test_damaged_ciphertext_fails_with_signed_details(rig: Rig) -> None:
    item = await patient_with(rig, "D-1", assets=1, size=100_000)
    damaged = await rig.asset(item.series, os.urandom(100_000), corrupt=True)
    item.assets[damaged] = b""
    root = await rig.root()
    export_id = await rig.start(entity_items(rig, root, item), {"formats": ["ygg-native"]})
    await rig.run()
    detail = await rig.detail(export_id)
    assert detail["status"] == "failed"
    note = rig.opened_note(export_id, detail["error"])
    assert note["level"] == "error"
    assert f"asset {damaged} does not decrypt" in note["message"]
    await run_jobs()
    assert await rig.keys_under(export_id) == []


EXPORT_SPAN_KEYS = {
    "ygg.export.id",
    "ygg.export.destination",
    "ygg.export.outcome",
    "ygg.export.objects",
    "ygg.export.input_bytes",
    "ygg.export.parts",
    "ygg.export.part",
    "ygg.export.part.bytes",
    "error.type",
}


async def test_telemetry_names_counts_and_outcomes_only(rig: Rig) -> None:
    """The export worker's spans and metrics carry the export's ID, destination,
    outcome, counts and sizes, never names, card text, content or error messages."""
    pseudonym, title = "TEL-Rossi-1961", "Telemetry card Bianchi"
    item = await patient_with(rig, pseudonym, assets=1)
    broken = await patient_with(rig, "TEL-2", assets=1, size=100_000)
    damaged = await rig.asset(broken.series, os.urandom(100_000), corrupt=True)
    broken.assets[damaged] = b""
    root = await rig.root()
    with capture() as captured:
        ready = await rig.start(
            entity_items(rig, root, item), {"formats": ["ygg-native"], "card": {"title": title}}
        )
        await rig.run()
        failed = await rig.start(entity_items(rig, root, broken), {"formats": ["ygg-native"]})
        await rig.run()
    assert (await rig.detail(ready))["status"] == "ready"
    assert (await rig.detail(failed))["status"] == "failed"

    dump = captured.dump()
    plaintext = next(iter(item.assets.values()))
    for secret in (pseudonym, title, "does not decrypt", damaged, plaintext[:16].hex()):
        assert secret not in dump
    exports = {span.attributes["ygg.export.id"]: span for span in captured.named("export")}  # type: ignore[index]
    assert set(exports) == {ready, failed}
    for span in captured.spans:
        if span.name.startswith("export"):
            assert set(span.attributes or {}) <= EXPORT_SPAN_KEYS, span.attributes
            assert not span.events and span.status.description is None
    done = exports[ready].attributes or {}
    assert (done["ygg.export.outcome"], done["ygg.export.destination"]) == ("ready", "host")
    assert int(str(done["ygg.export.objects"])) > 0 and int(str(done["ygg.export.input_bytes"])) > 0
    assert captured.named("export plan") and captured.named("export part")
    broke = exports[failed].attributes or {}
    assert broke["ygg.export.outcome"] == "failed"
    assert str(broke["error.type"]).endswith("ExportFailure")
    outcomes = {
        keys.get("ygg.export.outcome")
        for name, keys in captured.points
        if name == "ygg.exports.duration"
    }
    for name, keys in captured.points:
        if name.startswith("ygg.exports."):
            assert set(keys) <= {"ygg.export.destination", "ygg.export.outcome"}, (name, keys)
    assert {"ready", "failed"} <= outcomes


async def test_a_grant_under_another_root_fails_before_any_upload(rig: Rig) -> None:
    item = await patient_with(rig, "W-1", assets=2)
    root = await rig.root()
    items = entity_items(rig, root, item)
    forged = os.urandom(32)
    items[-1] = rig.grant("asset", items[-1]["id"], forged)
    export_id = await rig.start(items, {"formats": ["ygg-native"]})
    await rig.run()
    detail = await rig.detail(export_id)
    assert detail["status"] == "failed"
    message = rig.opened_note(export_id, detail["error"])["message"]
    assert f"does not open for export {export_id} under this project's root" in message
    assert detail["parts"] == []
    async with rig.sessionmaker() as db:
        rows = await db.scalars(
            select(ExportPart).where(ExportPart.export_id == uuid.UUID(export_id))
        )
        assert list(rows) == []
    assert await rig.keys_under(export_id) == []


async def test_a_destination_changed_by_the_server_fails_unread(rig: Rig) -> None:
    """Review findings G2-H2 and R1-H1: the operator turns an export to the institution's own
    storage (`worker`) into one it can read (`host`) in the database. The admin's signed
    statement names `worker` (YGG1 1.3), so the worker reads nothing and uploads nothing."""
    item = await patient_with(rig, "H-1")
    root = await rig.root()
    export_id = await rig.start(
        entity_items(rig, root, item), {"formats": ["ygg-native"]}, destination="worker"
    )
    async with rig.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(export_id))
            .values(destination=Destination.HOST)
        )
        await db.commit()
    await rig.run()
    detail = await rig.detail(export_id)
    assert detail["status"] == "failed"
    message = rig.opened_note(export_id, detail["error"])["message"]
    assert f"the statement of export {export_id} does not verify" in message
    assert detail["parts"] == []
    assert await rig.keys_under(export_id) == []


async def test_worker_destination_and_purge(rig: Rig) -> None:
    """`worker`: the archive goes under --output-dir, the host keeps sizes, digests and a sealed
    note of where; once the export expires the worker deletes its copy and confirms it."""
    item = await patient_with(rig, "L-1")
    root = await rig.root()
    parameters = {"formats": ["ygg-native"], "internal": True}
    schema_check("export:parameters:1", parameters)
    export_id = await rig.start(entity_items(rig, root, item), parameters, destination="worker")
    output = rig.tmp / "archives"
    output.mkdir()
    worker = await rig.run(WorkerSettings(output_dir=output))
    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    stored = output / export_id / "part-0001.zip"
    data = stored.read_bytes()
    assert detail["parts"] == [{"number": 1, "size": len(data), "sha256": sha(data)}]
    files = check_zip(data, rig.tmp)
    assert {f"data/{item.patient}/patient.json", "manifest.json", "dataset-card.md"} <= set(files)
    # An internal release says so in its archive.
    manifest = json.loads(files["manifest.json"])
    schema_check("export:manifest:1", manifest)
    assert manifest["internal"] == "Internal, not checked: may contain personal data"
    note = rig.opened_note(export_id, detail["location"])
    assert note["message"].endswith(str((output / export_id).resolve()))
    assert not list(output.glob(f"{export_id}/*.partial"))

    async with rig.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(export_id))
            .values(status=ExportStatus.EXPIRED)
        )
        await db.commit()
    assert await worker.purge() == [export_id]
    assert not (output / export_id).exists()
    assert (await rig.detail(export_id))["purged"] is not None
    assert await worker.purge() == []


async def test_older_manifest_versions_are_archived(rig: Rig) -> None:
    """An annotation made under manifest version 3, exported once version 4 is current: the
    worker reads version 3 through its lease-fenced route, and the archive holds both."""
    item = await patient_with(rig, "V-1", assets=1)
    annotation = await rig.annotate("lesion", "series", item.series, {"label": "tumour"})
    published = await rig.lab.publish(VERSION + 1, export_tasks())
    assert published.status_code == 201, published.text
    root = await rig.root()
    items = entity_items(rig, root, item) + annotation_items(rig, root, annotation)
    export_id = await rig.start(items, {"formats": ["ygg-native"]})

    async with rig.make_client(origin=None) as http:
        api = ExportApi(http, rig.worker_id, rig.token)
        lease = await api.claim_export(0)
        assert lease is not None
        valid("lease", lease)
        assert lease["limits"] == {"partMaxBytes": 50 * 2**30, "partMaxEntries": 100_000}
        assert lease["project"]["slug"]
        answer = await api.manifest_version(export_id, lease["lease"], VERSION)
        valid("manifest-version", answer)
        assert answer["version"] == VERSION and answer["document"]["manifestVersion"] == VERSION
        assert json.loads(answer["text"]) == answer["document"]
        with pytest.raises(ApiError) as missing:
            await api.manifest_version(export_id, lease["lease"], 99)
        assert (missing.value.status, missing.value.slug) == (404, "not-found")
        with pytest.raises(ApiError) as fenced:
            await api.manifest_version(export_id, str(uuid.uuid7()), VERSION)
        assert (fenced.value.status, fenced.value.slug) == (409, "lease-lost")
        page = await api.inputs(export_id, lease["lease"], "series", None)
        assert page["objects"][0]["deidReceipt"] == RECEIPT
    async with rig.sessionmaker() as db:
        await db.execute(
            update(Export)
            .where(Export.id == uuid.UUID(export_id))
            .values(lease_expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await db.commit()
        await expire_leases(db)
        await db.commit()

    await rig.run()
    archive = await rig.download(export_id)
    assert archive.manifest["manifestVersions"] == [VERSION, VERSION + 1]
    assert archive.json(f"project/manifest-v{VERSION}.json")["manifestVersion"] == VERSION
    assert archive.json(f"project/manifest-v{VERSION + 1}.json")["manifestVersion"] == VERSION + 1
    (task,) = archive.json("dataset-card.json")["annotationProtocol"]["tasks"]
    assert (task["task"], task["manifestVersions"]) == ("lesion", [VERSION])
    document = archive.json(f"annotations/lesion/{annotation['id']}.json")
    assert document["task"] == f"lesion@{VERSION}"
    assert document["target"]["selector"]["geometry"]["type"] == "Box"


# --- Memory -----------------------------------------------------------------------------------

WORKER_SCRIPT = """
import sys, time
from yggdrasil_processor.export.cli import main
started = time.monotonic()
code = main(sys.argv[1:])
# VmHWM, the peak RSS of this process image: ru_maxrss would count the forked test process.
with open("/proc/self/status") as status:
    peak = next(int(line.split()[1]) for line in status if line.startswith("VmHWM:"))
print(f"PEAK_RSS_KIB={peak} SECONDS={time.monotonic() - started:.1f}", file=sys.stderr)
sys.exit(code)
"""


async def memory_run(
    rig: Rig, app: FastAPI, *, assets: int, size: int, chunk_mib: int
) -> tuple[int, float, dict[str, Any]]:
    """Exports ``assets`` assets of ``size`` bytes with the worker as a subprocess; returns its
    peak RSS (bytes), its run time and the export."""
    patient = await rig.patient("M-1")
    study = await rig.study(patient, "baseline")
    series = await rig.series(study, "volume")
    block = os.urandom(MIB)
    ids = []
    for n in range(assets):
        ids.append(await rig.asset(series, block * (size // MIB) + n.to_bytes(4, "big")))
    root = await rig.root()
    items = [
        rig.grant("patient", patient, root),
        rig.grant("study", study, root),
        rig.grant("series", series, root),
        *(rig.grant("asset", asset, root) for asset in ids),
    ]
    export_id = await rig.start(items, {"formats": ["ygg-native"]})
    keys = rig.tmp / "worker-keys.json"
    rig.keys.save(keys)
    descriptor = rig.tmp / "export-worker.json"
    descriptor.write_bytes(DESCRIPTOR_BYTES)
    async with served(app) as origin:
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-c",
            WORKER_SCRIPT,
            "run",
            "--url",
            origin,
            "--processor",
            rig.worker_id,
            "--keys",
            str(keys),
            "--descriptor",
            str(descriptor),
            "--root",
            rig.root_bytes.hex(),
            "--chunk-mib",
            str(chunk_mib),
            "--wait",
            "5",
            "--once",
            env={**os.environ, "YGG_EXPORT_WORKER_TOKEN": rig.token},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, err = await process.communicate()
    text = err.decode()
    assert process.returncode == 0, text
    line = next(line for line in text.splitlines() if line.startswith("PEAK_RSS_KIB="))
    peak = int(line.split()[0].split("=")[1]) * 1024
    seconds = float(line.split()[1].split("=")[1])
    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", text
    return peak, seconds, detail


async def test_bounded_memory(rig: Rig, app: FastAPI) -> None:
    """256 MiB through the worker as its own process, with 8 MiB chunks (an eighth of the 64 MiB
    default): its peak RSS stays within the proportional budget. ``YGG_PERF=1`` runs the 4 GiB
    version with the defaults and the 512 MiB budget of the acceptance."""
    peak, seconds, detail = await memory_run(rig, app, assets=4, size=64 * MIB, chunk_mib=8)
    print(f"export of 256 MiB: peak RSS {peak / MIB:.0f} MiB in {seconds:.1f} s")
    assert detail["totals"]["bytes"] >= 256 * MIB
    assert detail["size"] >= 256 * MIB
    assert peak < 192 * MIB, f"peak RSS {peak / MIB:.0f} MiB"


@pytest.mark.skipif(os.environ.get("YGG_PERF") != "1", reason="opt-in: YGG_PERF=1")
async def test_bounded_memory_at_4_gib(rig: Rig, app: FastAPI) -> None:
    peak, seconds, detail = await memory_run(rig, app, assets=16, size=256 * MIB, chunk_mib=64)
    print(f"export of 4 GiB: peak RSS {peak / MIB:.0f} MiB in {seconds:.1f} s")
    assert detail["size"] >= 4 * 2**30
    assert peak < 512 * MIB, f"peak RSS {peak / MIB:.0f} MiB"


async def test_the_process_log(rig: Rig) -> None:
    """A session's log batches (contracts 1.37.0) granted with the export: part 1 holds
    `annotation_log.jsonl`, the events of exported items and those of none, by session and
    place, and the log's schema (native-v1 §12)."""
    kept = await patient_with(rig, "L-1", assets=1, size=1000)
    elsewhere = await patient_with(rig, "L-2", assets=1, size=1000)
    http = rig.lab.annotator.http
    session = str(uuid.uuid7())
    started = await http.post(f"{rig.url}/annotation-sessions", json={"id": session})
    assert started.status_code == 201, started.text
    at = "2026-10-25T09:00:00.000Z"
    batches = [
        [
            {"at": at, "type": "device", "input": "fine", "hover": True},
            {"at": at, "type": "item-open", "item": {"patient": kept.patient}},
            {"at": at, "type": "item-open", "item": {"patient": elsewhere.patient}},
        ],
        [{"at": at, "type": "undo"}],
    ]
    ids = [str(uuid.uuid7()) for _ in batches]
    # The second batch is stored first: the archive orders them by place.
    for seq in (1, 0):
        document = {"session": session, "seq": seq, "level": "full", "events": batches[seq]}
        schema_check("annotation-log:1", document)
        sealed = seal_bound_object(
            rig.key(ids[seq]),
            json.dumps(document).encode(),
            BoundContext.annotation_log(rig.project, session, seq),
            object_id=ids[seq],
        )
        stored = await http.put(
            f"{rig.url}/annotation-sessions/{session}/log/{seq}",
            json={"id": ids[seq], "epoch": 1, "ciphertext": b64(sealed)},
        )
        assert stored.status_code == 201, stored.text
    root = await rig.root()
    items = entity_items(rig, root, kept)
    items += [rig.grant("annotation-log", batch_id, root) for batch_id in ids]
    export_id = await rig.start(items, {"formats": ["ygg-native"]})
    await rig.run()

    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    assert detail["progress"] == detail["totals"]
    archive = await rig.download(export_id)
    lines = [json.loads(line) for line in archive.files["annotation_log.jsonl"].splitlines()]
    assert [(line["seq"], line["event"]["type"]) for line in lines] == [
        (0, "device"),
        (0, "item-open"),
        (1, "undo"),
    ]
    assert lines[1]["event"]["item"] == {"patient": kept.patient}
    assert {(line["session"], line["reader"], line["discarded"]) for line in lines} == {
        (session, str(rig.lab.annotator.id), False)
    }
    schema = Path(__file__).parents[3] / "specs/annotation-log/v1.schema.json"
    assert archive.files["annotation_log.schema.json"] == schema.read_bytes()
    roles = {entry["path"]: entry["role"] for entry in archive.manifest["files"]}
    assert roles["annotation_log.jsonl"] == roles["annotation_log.schema.json"] == "process-log"


async def test_an_export_after_an_authors_account_was_deleted(rig: Rig, settings: Settings) -> None:
    """The worker still verifies the deleted author's signature, against the signed log, and the
    archive names them by ID as it does everybody, with nothing of the person in it."""
    lab, ring = rig.lab, rig.lab.data.ring
    author = lab.annotator
    item = await patient_with(rig, "P-001", assets=1)
    theirs = await mask(rig, item, "tumour", "submitted", author)
    async with rig.sessionmaker() as db:
        await db.execute(
            update(User)
            .where(User.id == author.id)
            .values(given_name="Ada", family_name="Lovelace", institution="An institute")
        )
        await db.commit()

    del ring.recipients[author.id]
    removal = {
        "record": ring.sign("removal", subjectId=str(author.id)),
        "rotation": ring.rotation(),
    }
    removed = await ring.admin.post(f"{ring.url}/removals", json=removal)
    assert removed.status_code == 200, removed.text
    await idle(rig.sessionmaker, author.id, 400)
    await warn(rig.sessionmaker, author.id, 31)
    assert (await sweep(rig.sessionmaker, rule(settings))).accounts == 1
    left = await row(rig.sessionmaker, author.id)
    assert left is not None and left.deleted_at is not None

    root = await rig.root()
    export_id = await rig.start(
        [*entity_items(rig, root, item), *annotation_items(rig, root, theirs)],
        {
            "formats": ["ygg-native"],
            "names": "pseudonyms",
            "tasks": [{"task": "mask", "labels": ["tumour"]}],
            "statuses": ["submitted"],
        },
    )
    await rig.run()
    detail = await rig.detail(export_id)
    assert detail["status"] == "ready", detail
    archive = await rig.download(export_id)
    document = archive.json(f"annotations/mask/{theirs['id']}.json")
    assert document["creator"] == {"id": f"urn:uuid:{author.id}", "type": "Person"}
    assert archive.files[f"annotations/assets/{theirs['assets'][0]}.nii.gz"] in item.masks.values()
    everything = b"".join(archive.files.values())
    for personal in (author.email, "Lovelace", "An institute", "deleted:"):
        assert personal.encode() not in everything
