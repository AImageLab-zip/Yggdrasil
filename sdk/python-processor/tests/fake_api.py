"""An in-memory processor API and object store behind ``httpx2.MockTransport``, for testing the
runner on every supported Python without the server. It signs a real log (genesis, epoch 1, the
processor's registration) and seals real inputs, so the runner's checks run unchanged."""

from __future__ import annotations

import base64
import hashlib
import json
import os
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx2
from nacl.public import PrivateKey
from nacl.signing import SigningKey

from yggdrasil_processor.crypto import (
    HEADER_BYTES,
    BoundContext,
    EpochKey,
    JobStatement,
    Output,
    Record,
    StatementGrant,
    StatementTarget,
    Ygg1Error,
    decrypt_asset,
    derive_object_key,
    encode_record,
    encrypt_asset,
    epoch_secret,
    grants_digest,
    open_bound_object,
    open_key,
    random_object_key,
    record_hash,
    seal_bound_object,
    seal_key,
    seal_small_object,
    sign_job_statement,
    statement_hash,
    statement_parameters,
    uuid7,
    verify_output_signature,
)
from yggdrasil_processor.keys import ProcessorKeys

DESCRIPTOR: dict[str, Any] = {
    "id": "org.example.copy",
    "version": "1.2.0",
    "name": "Copy",
    "inputs": {"level": "series", "modalities": ["ygg.volume@1"]},
    "outputs": [
        {"id": "mask", "type": "ygg.segmentation.labelmap@1", "labels": ["foreground"]},
        {"id": "note", "type": "ygg.value.text@1"},
    ],
    "parameters": {
        "type": "object",
        "properties": {"gain": {"type": "number", "default": 2}},
        "additionalProperties": False,
    },
    "triggers": ["manual"],
    "access": "per-job",
}
DESCRIPTOR_BYTES = json.dumps(DESCRIPTOR).encode()
TASKS: list[dict[str, Any]] = [
    {
        "id": "mask",
        "name": "Mask",
        "type": "ygg.segmentation.labelmap@1",
        "level": "series",
        "modality": "ct",
        "config": {"labels": [{"id": "foreground", "name": "Foreground", "color": "#30A46C"}]},
    },
    {"id": "note", "name": "Note", "type": "ygg.value.text@1", "level": "series", "modality": "ct"},
]
STORAGE = "https://storage.test"


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def problem(status: int, slug: str) -> httpx2.Response:
    return httpx2.Response(
        status,
        json={"type": f"urn:ygg:problem:{slug}", "title": slug, "status": status},
        headers={"Content-Type": "application/problem+json"},
    )


@dataclass
class FakeApi:
    keys: ProcessorKeys = field(default_factory=ProcessorKeys.generate)
    project: str = field(default_factory=uuid7)
    processor_id: str = field(default_factory=uuid7)
    token: str = "yggp_test"  # noqa: S105 (a test token)
    admin: SigningKey = field(default_factory=SigningKey.generate)
    admin_id: str = field(default_factory=uuid7)
    epochs: dict[int, PrivateKey] = field(default_factory=dict)
    log: list[dict[str, Any]] = field(default_factory=list)
    queue: list[dict[str, Any]] = field(default_factory=list)
    objects: dict[str, bytes] = field(default_factory=dict)
    calls: list[str] = field(default_factory=list)
    lines: list[dict[str, Any]] = field(default_factory=list)
    uploaded: dict[str, dict[str, Any]] = field(default_factory=dict)
    results: list[dict[str, Any]] = field(default_factory=list)
    series: dict[str, dict[str, Any]] = field(default_factory=dict)
    """Derived series the processor created (contracts 1.28.0), by ID."""
    status: dict[str, str] = field(default_factory=dict)
    errors: dict[str, dict[str, Any]] = field(default_factory=dict)
    parameters_keys: dict[str, bytes] = field(default_factory=dict)
    """The parameters key of each job that has parameters."""
    descriptor: bytes = DESCRIPTOR_BYTES
    entry_id: str = "copy"
    """The manifest entry the registration names (``export`` for an export worker)."""
    access: str = "per-job"
    multipart: bool = False
    failing_downloads: int = 0
    """Storage GETs to answer 503 before serving them."""
    cuts: list[int] = field(default_factory=list)
    """Storage GETs to drop after this many bytes of their body, one per GET, in order."""
    ranges: list[str | None] = field(default_factory=list)
    """The Range header of each storage GET (None without one)."""
    ignore_ranges: bool = False
    """Answer Range requests with the whole object (200), as some servers do."""
    parts: dict[str, dict[int, bytes]] = field(default_factory=dict)
    bound: dict[str, str] = field(default_factory=dict)
    """The SHA-256 (base64) each single-PUT URL signs, as the server binds them."""
    put_headers: dict[str, dict[str, str]] = field(default_factory=dict)
    """The headers of the last PUT to each storage URL."""
    hooks: dict[str, Callable[[dict[str, Any]], httpx2.Response | None]] = field(
        default_factory=dict
    )
    """Per route (``uploads``, ``results``, ``heartbeat``…): may answer instead of the fake."""
    statements: dict[str, bytes] = field(default_factory=dict)
    """The hash of each job's signed statement (YGG1 1.3 §6.3), which outputs bind (§6.2)."""
    jobs_of: dict[str, str] = field(default_factory=dict)
    """The job of each log line and failure details the processor wrote, by object ID."""
    manifest_versions: int = 3
    """Manifest versions the log publishes (signed at the first request); the last is current."""
    step_outputs: list[dict[str, Any]] = field(
        default_factory=lambda: [
            {"output": "mask", "task": "mask"},
            {"output": "note", "task": "note"},
        ]
    )
    """The output bindings of the processor's step in the current manifest, as leases name them
    (set before the first request, which signs the manifests)."""
    manifests_signed: int = 0

    def __post_init__(self) -> None:
        self.sign(
            "genesis",
            x25519=bytes(PrivateKey.generate().public_key),
            ed25519=bytes(self.admin.verify_key),
        )
        self.rotate()
        self.sign(
            "processor",
            processorId=self.processor_id,
            entryId=self.entry_id,
            descriptorSha256=hashlib.sha256(self.descriptor).digest(),
            x25519=self.keys.x25519,
            ed25519=self.keys.ed25519,
            access=self.access,
        )

    # --- The log ------------------------------------------------------------------------------

    def sign(self, type_: str, **fields: Any) -> dict[str, str]:
        previous = (
            record_hash(base64.b64decode(self.log[-1]["signed"]["record"]))
            if self.log
            else bytes(32)
        )
        record = encode_record(
            Record(type_, self.project, len(self.log) + 1, previous, self.admin_id, fields)
        )
        signed = {
            "record": b64(record),
            "signature": b64(self.admin.sign(record).signature),
            "signer": self.admin_id,
        }
        self.log.append(
            {
                "seq": len(self.log) + 1,
                "type": type_,
                "signed": signed,
                "created": "2026-01-01T00:00:00Z",
            }
        )
        return signed

    def manifest_document(self, version: int) -> dict[str, Any]:
        """Manifest ``version`` as the admin published it."""
        if version != self.manifest_versions:
            return {"manifestVersion": version, "tasks": []}
        step = {
            "id": self.entry_id,
            "trigger": "manual",
            "access": self.access,
            "outputs": self.step_outputs,
        }
        return {"manifestVersion": version, "tasks": TASKS, "processors": [step]}

    def manifest_text(self, version: int) -> str:
        """Its exact text, whose SHA-256 the log's ``manifest`` record carries."""
        return json.dumps(self.manifest_document(version))

    def publish_manifests(self) -> None:
        """Signs the ``manifest`` records not signed yet (on the first request, so a test can
        set the manifest up after constructing the fake)."""
        while self.manifests_signed < self.manifest_versions:
            self.manifests_signed += 1
            version = self.manifests_signed
            self.sign(
                "manifest",
                version=version,
                sha256=hashlib.sha256(self.manifest_text(version).encode()).digest(),
            )

    def served_manifest(self, version: int) -> dict[str, Any]:
        return {
            "version": version,
            "document": self.manifest_document(version),
            "text": self.manifest_text(version),
        }

    @property
    def epoch(self) -> int:
        return len(self.epochs)

    def rotate(self) -> None:
        key = PrivateKey.generate()
        self.epochs[self.epoch + 1] = key
        self.epoch_record = self.sign("epoch", epoch=self.epoch, publicKey=bytes(key.public_key))

    @property
    def root(self) -> bytes:
        """The project's root: the genesis record's hash, the anchor an admin hands out."""
        return record_hash(base64.b64decode(self.log[0]["signed"]["record"]))

    def context(self) -> dict[str, Any]:
        descriptor = json.loads(self.descriptor)
        context: dict[str, Any] = {
            "processor": {
                "id": self.processor_id,
                "project": self.project,
                "processor": self.entry_id,
                "descriptor": {"id": descriptor["id"], "version": descriptor["version"]},
                "access": self.access,
                "status": "active",
                "created": "2026-01-01T00:00:00Z",
            },
            "manifest": self.served_manifest(self.manifest_versions),
            "epoch": {
                "epoch": self.epoch,
                "publicKey": b64(bytes(self.epochs[self.epoch].public_key)),
                "signed": self.epoch_record,
            },
        }
        if self.access == "full-project":
            context["wrap"] = self.wrap()
        return context

    def wrap(self) -> dict[str, Any]:
        """The newest epoch key sealed to the processor, earlier ones chained, newest first."""
        e = self.epoch
        chain = [
            {
                "epoch": n,
                "key": b64(
                    seal_key(
                        bytes(self.epochs[n + 1].public_key),
                        bytes(self.epochs[n]),
                        purpose="epoch-chain",
                        subject_id=self.project,
                        epoch=n,
                    )
                ),
            }
            for n in range(e - 1, 0, -1)
        ]
        key = seal_key(
            self.keys.x25519,
            bytes(self.epochs[e]),
            purpose="bound-epoch-key",
            subject_id=self.project,
            epoch=e,
            root=self.root,
        )
        return {"epoch": e, "key": b64(key), "chain": chain}

    # --- Jobs ---------------------------------------------------------------------------------

    def grant(self, object_id: str, key: bytes) -> dict[str, Any]:
        """A member's grant (YGG1 1.1): bound to this project's root."""
        sealed = seal_key(
            self.keys.x25519,
            key,
            purpose="bound-object-key-grant",
            subject_id=object_id,
            epoch=1,
            root=self.root,
        )
        return {"epoch": 1, "grant": b64(sealed)}

    def object_key(self, object_id: str, mode: str) -> tuple[bytes, dict[str, Any]]:
        """An epoch-1 object key and how the lease lists it, for this processor's access."""
        if self.access == "per-job":
            key = random_object_key()
            return key, self.grant(object_id, key)
        epoch_key = self.epochs[1]
        if mode == "derived":
            public, private = bytes(epoch_key.public_key), bytes(epoch_key)
            secret = epoch_secret(self.project, EpochKey(1, public, private))
            return derive_object_key(secret, object_id), {"epoch": 1, "mode": "derived"}
        key = random_object_key()
        sealed = seal_key(
            bytes(epoch_key.public_key), key, purpose="object-key", subject_id=object_id, epoch=1
        )
        return key, {"epoch": 1, "mode": "sealed", "sealedKey": b64(sealed)}

    def add_job(
        self,
        content: bytes,
        parameters: bytes | None = b'{"gain":3}',
        *,
        parameters_of: str | None = None,
        legacy_parameters: bool = False,
        signed: bool = True,
    ) -> str:
        """A queued series job reading one asset holding ``content``. Its parameters are bound to
        the job (YGG1 1.2), or to the job ``parameters_of`` (a server swapping them, G2-L3), or a
        version 1 ``job-parameters`` object with ``legacy_parameters``. A member (the log's
        admin) signs its statement (YGG1 1.3), unless ``signed`` is False."""
        job, study, series, asset = uuid7(), uuid7(), uuid7(), uuid7()
        series_key, series_access = self.object_key(series, "derived")
        # A source asset, written by a member: `derived`, never `sealed` (YGG1 §2.3).
        asset_key, asset_access = self.object_key(asset, "derived")
        # Metadata as members write it (YGG1 1.1): bound to the parent row and the revision.
        series_meta = seal_bound_object(
            series_key,
            json.dumps({"kind": "series", "sequence": "T1"}).encode(),
            BoundContext.entity_meta(self.project, "series", study),
            object_id=series,
            revision=1,
        )
        asset_meta = seal_bound_object(
            asset_key,
            json.dumps(
                {"kind": "asset", "format": "nifti", "mediaType": "application/gzip"}
            ).encode(),
            BoundContext.entity_meta(self.project, "asset", series),
            object_id=asset,
        )
        container = b"".join(
            encrypt_asset(
                asset_key,
                asset,
                epoch=1,
                key_mode="derived",
                plaintext_length=len(content),
                source=[content],
            )
        )
        self.objects[f"{STORAGE}/{asset}"] = container
        lease: dict[str, Any] = {
            "job": job,
            "lease": uuid7(),
            "expires": "2030-01-01T00:00:00Z",
            "heartbeatSeconds": 1,
            "epoch": self.epoch,
            "manifestVersion": 3,
            "targets": [{"kind": "series", "id": series}],
            "outputs": [{"output": "mask", "task": "mask@3"}, {"output": "note", "task": "note@3"}],
            "objects": [
                {
                    "kind": "series",
                    "id": series,
                    "parent": study,
                    "modality": "ygg.volume@1",
                    "meta": b64(series_meta),
                    "metaRevision": 1,
                    "key": series_access,
                },
                {
                    "kind": "asset",
                    "id": asset,
                    "parent": series,
                    "size": len(container),
                    "sha256": hashlib.sha256(container).hexdigest(),
                    "chunkSize": 65536,
                    "url": f"{STORAGE}/{asset}",
                    "urlExpires": "2030-01-01T00:00:00Z",
                    "meta": b64(asset_meta),
                    "metaRevision": 0,
                    "key": asset_access,
                },
            ],
        }
        if parameters is not None:
            parameters_id, key = uuid7(), random_object_key()
            self.parameters_keys[job] = key
            lease["parameters"] = {
                "id": parameters_id,
                "epoch": 1,
                "key": self.grant(parameters_id, key)["grant"],
                "ciphertext": b64(
                    seal_small_object(
                        key, parameters, object_type="job-parameters", object_id=parameters_id
                    )
                    if legacy_parameters
                    else seal_bound_object(
                        key,
                        parameters,
                        BoundContext.job_parameters(self.project, parameters_of or job),
                        object_id=parameters_id,
                    )
                ),
            }
        if signed:
            lease["statement"] = self.job_statement(lease)
        self.queue.append(lease)
        self.status[job] = "queued"
        return job

    def job_statement(
        self, lease: dict[str, Any], *, seed: bytes | None = None, signer: str | None = None
    ) -> dict[str, str]:
        """The statement a member signs for ``lease`` as its client created the job (YGG1 1.3
        §6.3): the job, this processor, the targets, the parameters and the grants."""
        granted = lease.get("parameters")
        grants = (
            grants_digest(
                StatementGrant(
                    obj["envelope"]["id"] if obj["kind"] == "annotation" else obj["id"],
                    int(obj["key"]["epoch"]),
                    base64.b64decode(obj["key"]["grant"]),
                )
                for obj in lease["objects"]
                if "grant" in obj["key"]
            )
            if self.access == "per-job"
            else None
        )
        data, signature = sign_job_statement(
            seed or bytes(self.admin),
            JobStatement(
                self.root,
                lease["job"],
                signer or self.admin_id,
                self.processor_id,
                tuple(StatementTarget(t["kind"], t["id"]) for t in lease["targets"]),
                None
                if granted is None
                else statement_parameters(
                    granted["id"], int(granted["epoch"]), base64.b64decode(granted["ciphertext"])
                ),
                grants,
            ),
        )
        self.statements[lease["job"]] = statement_hash(data)
        return {"statement": b64(data), "signature": b64(signature)}

    # --- Reading what the processor wrote -----------------------------------------------------

    def verify(
        self,
        object_type: str,
        object_id: str,
        sealed: dict[str, Any],
        content: bytes,
        revision: int = 0,
    ) -> None:
        """Checks the output signature (YGG1 1.1 §6.2) as a member's client does: under the
        processor's registered Ed25519 key, for this project's root."""
        signature = sealed.get("signature")
        assert signature is not None, f"the {object_type} {object_id} is not signed"
        # Version 2 (YGG1 1.3): bound to the statement of the job that wrote it; version 1 only
        # for the failure details of a job refused before its statement verified, which a
        # reader that takes the hash from the job (not the row) tries next.
        job = self.jobs_of.get(object_id)
        statement = self.statements.get(job) if job is not None else None
        for hashed in [statement, None] if statement is not None else [None]:
            try:
                verify_output_signature(
                    self.keys.ed25519,
                    self.root,
                    Output(
                        processor_id=self.processor_id,
                        type=object_type,
                        object_id=object_id,
                        epoch=int(sealed["epoch"]),
                        sealed_key=base64.b64decode(sealed["sealedKey"]),
                        content=content,
                        revision=revision,
                        statement_hash=hashed,
                    ),
                    base64.b64decode(signature),
                )
            except Ygg1Error:
                if hashed is None or object_type != "job-log":
                    raise
                continue
            return

    def opened(
        self, object_id: str, sealed: dict[str, Any], object_type: str, revision: int = 0
    ) -> Any:
        """A processor-written small object read as a member reads it: signed, version 2 and
        bound to its job (log lines, failure details) or its target and task (payloads)."""
        epoch = int(sealed["epoch"])
        ciphertext = base64.b64decode(sealed["ciphertext"])
        self.verify(object_type, object_id, sealed, ciphertext, revision)
        key = open_key(
            bytes(self.epochs[epoch]),
            base64.b64decode(sealed["sealedKey"]),
            purpose="object-key",
            subject_id=object_id,
            epoch=epoch,
        )
        if object_type == "job-log":
            context = BoundContext.job_log(self.project, self.jobs_of[object_id])
        else:
            result = next(r for r in self.results if r["id"] == object_id)
            target = result["target"]
            context = BoundContext.annotation_payload(
                self.project, target["kind"], target["id"], result["task"]
            )
        return json.loads(
            open_bound_object(key, ciphertext, context, object_id=object_id, revision=revision)
        )

    def asset_plaintext(self, asset_id: str) -> bytes:
        entry = self.uploaded[asset_id]
        epoch = int(entry["epoch"])
        container = self.objects[f"{STORAGE}/upload/{asset_id}"]
        self.verify("asset", asset_id, entry, container[:HEADER_BYTES])
        key = open_key(
            bytes(self.epochs[epoch]),
            base64.b64decode(entry["sealedKey"]),
            purpose="object-key",
            subject_id=asset_id,
            epoch=epoch,
        )
        return decrypt_asset(key, asset_id, container)

    def messages(self) -> list[str]:
        return [
            self.opened(line["id"], line["content"], "job-log")["message"]
            for line in sorted(self.lines, key=lambda line: line["seq"])
        ]

    # --- HTTP -----------------------------------------------------------------------------------

    def transport(self) -> httpx2.MockTransport:
        return httpx2.MockTransport(self.handle)

    def handle(self, request: httpx2.Request) -> httpx2.Response:
        url = str(request.url)
        if url.startswith(STORAGE):
            return self.storage(request)
        if request.headers.get("Authorization") != f"Bearer {self.token}":
            return problem(401, "invalid-token")
        prefix = f"/v1/processors/{self.processor_id}"
        path = request.url.path
        if not path.startswith(prefix):
            return problem(403, "forbidden")
        route = path[len(prefix) :]
        self.publish_manifests()
        body = json.loads(request.content) if request.content else {}
        name = route.rsplit(":", 1)[-1] if ":" in route else route.rsplit("/", 1)[-1]
        if route.endswith("/uploads:complete"):
            name = "uploads-complete"
        self.calls.append(name)
        hook = self.hooks.get(name)
        if hook is not None:
            answer = hook(body)
            if answer is not None:
                return answer
        if route == "/context":
            return httpx2.Response(200, json=self.context())
        if route == "/log":
            after = int(request.url.params.get("after", "0"))
            return httpx2.Response(200, json={"entries": self.log[after:]})
        if route == "/jobs:claim":
            # Sessions go to a claim for sessions only, other jobs to the others.
            wanted = bool(body.get("session"))
            found = [lease for lease in self.queue if bool(lease.get("session")) == wanted]
            if not found:
                return httpx2.Response(204)
            lease = found[0]
            self.queue.remove(lease)
            self.status[lease["job"]] = "claimed"
            return httpx2.Response(200, json=lease)
        job = route.split("/")[2].split(":")[0]
        if self.status.get(job) == "cancelled" and name == "heartbeat":
            return httpx2.Response(
                200, json={"status": "cancelled", "expires": "2030-01-01T00:00:00Z"}
            )
        if self.status.get(job) in ("cancelled", "succeeded", "failed"):
            return problem(409, "lease-lost")
        if name == "heartbeat":
            if body.get("status"):
                self.status[job] = body["status"]
            return httpx2.Response(
                200, json={"status": self.status[job], "expires": "2030-01-01T00:00:00Z"}
            )
        if name == "logs":
            for entry in body["entries"]:
                if entry["content"]["epoch"] != self.epoch:
                    return problem(409, "epoch-mismatch")
            known = {line["seq"] for line in self.lines}
            for e in body["entries"]:
                if e["seq"] not in known:
                    self.lines.append(e)
                    self.jobs_of[e["id"]] = job
            return httpx2.Response(204)
        if name == "uploads":
            slots = []
            for asset in body["assets"]:
                if asset["epoch"] != self.epoch:
                    return problem(409, "epoch-mismatch")
            for asset in body["assets"]:
                self.uploaded[asset["id"]] = asset
                self.jobs_of[asset["id"]] = job
                url = f"{STORAGE}/upload/{asset['id']}"
                if self.multipart:
                    count = max(1, -(-asset["size"] // 100))
                    parts = [{"number": n, "url": f"{url}?part={n}"} for n in range(1, count + 1)]
                    slots.append(
                        {
                            "asset": asset["id"],
                            "mode": "multipart",
                            "partSize": 100,
                            "parts": parts,
                            "expires": "2030-01-01T00:00:00Z",
                        }
                    )
                else:
                    checksum = base64.b64encode(bytes.fromhex(asset["sha256"])).decode()
                    self.bound[url] = checksum
                    slots.append(
                        {
                            "asset": asset["id"],
                            "mode": "put",
                            "url": url,
                            "headers": {
                                "Content-Type": "application/octet-stream",
                                "x-amz-checksum-sha256": checksum,
                            },
                            "expires": "2030-01-01T00:00:00Z",
                        }
                    )
            self.status[job] = "uploading"
            return httpx2.Response(200, json={"slots": slots})
        if name == "series":
            for item in body["series"]:
                if item["epoch"] != self.epoch:
                    return problem(409, "epoch-mismatch")
            created = []
            for item in body["series"]:
                self.series[item["id"]] = item
                self.jobs_of[item["id"]] = job
                created.append(
                    {
                        "id": item["id"],
                        "study": uuid7(),
                        "modality": "pano",
                        "plugin": "ygg.image2d@1",
                    }
                )
            self.status[job] = "uploading"
            return httpx2.Response(200, json={"series": created})
        if name == "uploads-complete":
            for asset_id in body["assets"]:
                container = self.objects.get(f"{STORAGE}/upload/{asset_id}", b"")
                if hashlib.sha256(container).hexdigest() != self.uploaded[asset_id]["sha256"]:
                    return problem(409, "upload-incomplete")
            return httpx2.Response(204)
        if name == "results":
            for annotation in body["annotations"]:
                if annotation["payload"]["epoch"] != self.epoch:
                    return problem(409, "epoch-mismatch")
            self.results.extend(body["annotations"])
            for annotation in body["annotations"]:
                self.jobs_of[annotation["id"]] = job
            return httpx2.Response(
                200, json={"annotations": [{"id": a["id"]} for a in body["annotations"]]}
            )
        if name == "complete":
            if self.status[job] == "claimed":
                return problem(409, "job-status")
            self.status[job] = "succeeded"
            return httpx2.Response(200, json={"id": job, "status": "succeeded"})
        if name == "fail":
            self.status[job] = "failed"
            if "error" in body:
                self.errors[job] = body["error"]
                self.jobs_of[body["error"]["id"]] = job
            return httpx2.Response(200, json={"id": job, "status": "failed"})
        return problem(404, "not-found")

    def storage(self, request: httpx2.Request) -> httpx2.Response:
        url = str(request.url)
        if request.method == "GET":
            if self.failing_downloads:
                self.failing_downloads -= 1
                return httpx2.Response(503)
            data = self.objects.get(url)
            if data is None:
                return httpx2.Response(404)
            wanted = request.headers.get("Range")
            self.ranges.append(wanted)
            status, headers, start = 200, {}, 0
            if wanted is not None and not self.ignore_ranges:
                start = int(wanted.removeprefix("bytes=").removesuffix("-"))
                status = 206
                headers = {"Content-Range": f"bytes {start}-{len(data) - 1}/{len(data)}"}
            body = data[start:]
            if self.cuts:
                return httpx2.Response(status, headers=headers, stream=_Cut(body, self.cuts.pop(0)))
            return httpx2.Response(status, headers=headers, content=body)
        self.put_headers[url] = dict(request.headers)
        base, _, part = url.partition("?part=")
        checksum = self.bound.get(url)
        if checksum is not None and (
            request.headers.get("x-amz-checksum-sha256") != checksum
            or base64.b64encode(hashlib.sha256(request.content).digest()).decode() != checksum
        ):
            # Storage checks the signed checksum against the header and the body.
            return httpx2.Response(400)
        if part and "content-type" in request.headers:
            # A part URL signs no Content-Type, and Ceph RGW refuses an unsigned one.
            return httpx2.Response(403)
        if part:
            # Parts may arrive in any order (the runner uploads them in parallel).
            self.parts.setdefault(base, {})[int(part)] = request.content
            received = self.parts[base]
            self.objects[base] = b"".join(received[n] for n in sorted(received))
        else:
            self.objects[url] = request.content
        return httpx2.Response(200)


class _Cut(httpx2.AsyncByteStream):
    """A body whose connection drops after ``at`` bytes."""

    def __init__(self, body: bytes, at: int) -> None:
        self.body = body
        self.at = at

    async def __aiter__(self) -> AsyncIterator[bytes]:
        sent = self.body[: self.at]
        for start in range(0, len(sent), 1000):
            yield sent[start : start + 1000]
        raise httpx2.ReadError("connection reset by peer")


def random_bytes(n: int) -> bytes:
    return os.urandom(n)
