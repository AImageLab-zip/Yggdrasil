"""An in-memory export worker API (specs/export/api-v1.md) behind ``httpx2.MockTransport``.

It extends the processor fake (`fake_api.py`): the same signed log and context, with the
export worker registered under entry ``export`` with the descriptor the SDK ships. A test builds
a small project (patients, studies, series, encrypted assets, annotations and their masks), each
object's key granted to the worker under the project's root as an admin's client would, queues
exports over it, and reads back the archive parts the worker uploaded or wrote."""

from __future__ import annotations

import base64
import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any

import httpx2
from fake_api import STORAGE, FakeApi, b64, problem

from yggdrasil_processor.crypto import (
    AnnotationSignature,
    BoundContext,
    ExportStatement,
    encrypt_asset,
    random_object_key,
    seal_bound_object,
    seal_key,
    sign_annotation,
    sign_export_statement,
    statement_hash,
    statement_parameters,
    uuid7,
)
from yggdrasil_processor.export import DESCRIPTOR

EXPORT_DESCRIPTOR = DESCRIPTOR.read_bytes()
"""The descriptor the SDK ships: the `worker` destination only (review finding R1-H1)."""
HOST_DESCRIPTOR = (
    json.dumps({**json.loads(EXPORT_DESCRIPTOR), "destinations": ["host", "worker"]}, indent=2)
    + "\n"
).encode()
"""An institution's descriptor that also allows `host`, as most tests here use it."""
KINDS = ("patient", "study", "series", "annotation", "asset")
_EXPORT = re.compile(r"^/exports/([0-9a-f-]{36})(.*)$")


@dataclass
class FakeExportApi(FakeApi):
    descriptor: bytes = HOST_DESCRIPTOR
    entry_id: str = "export"
    inputs: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    """Each export's input objects, as pages list them."""
    plaintexts: dict[str, bytes] = field(default_factory=dict)
    """Each asset's plaintext."""
    exports: dict[str, dict[str, Any]] = field(default_factory=dict)
    export_queue: list[str] = field(default_factory=list)
    chunks: dict[tuple[str, int], dict[int, bytes]] = field(default_factory=dict)
    """Chunks stored per (export, part) under the current upload."""
    parts: dict[str, dict[int, bytes]] = field(default_factory=dict)
    """Completed archive parts per export."""
    aborted: list[tuple[str, int]] = field(default_factory=list)
    manifests: dict[int, dict[str, Any]] = field(default_factory=dict)
    """Older manifest versions served to the worker."""
    part_limits: dict[str, int] = field(
        default_factory=lambda: {"partMaxBytes": 50 << 30, "partMaxEntries": 100_000}
    )
    sites: list[dict[str, str]] = field(default_factory=list)
    """The project's sites, as leases name them."""
    folders: list[dict[str, Any]] = field(default_factory=list)
    """Its folders of patients, as leases name them."""
    current_manifest: dict[str, Any] | None = None
    """The current manifest (version 3), in place of the processor fake's."""

    def manifest_document(self, version: int) -> dict[str, Any]:
        if version == self.manifest_versions and self.current_manifest is not None:
            return self.current_manifest
        if version in self.manifests:
            return self.manifests[version]
        return super().manifest_document(version)

    # --- A project ----------------------------------------------------------------------------

    def granted(self, object_id: str, key: bytes, root: bytes | None = None) -> dict[str, Any]:
        """An object's key, to be granted when an export takes it (`add_export`): grants are
        bound to the export (YGG1 1.2), whose ID the admin's client picks first."""
        return {"epoch": 1, "_key": key, "_root": root}

    def export_grant(
        self,
        object_id: str,
        key: bytes,
        export: str,
        *,
        root: bytes | None = None,
        purpose: str = "export-key-grant",
    ) -> str:
        """``key`` granted to the worker for ``export`` under ``root`` (the project's by default),
        as an admin's client does; another ``purpose`` (a job's grant) is what a server could
        try instead."""
        sealed = seal_key(
            self.keys.x25519,
            key,
            purpose=purpose,
            subject_id=object_id,
            epoch=1,
            root=root or self.root,
            **({"export_id": export} if purpose == "export-key-grant" else {}),
        )
        return b64(sealed)

    def for_export(self, obj: dict[str, Any], export: str, purpose: str) -> dict[str, Any]:
        """``obj`` as the lease lists it for ``export``: its key granted for that export."""
        clean = {k: v for k, v in obj.items() if not k.startswith("_")}
        access = obj["key"]
        if "_key" in access:
            object_id = obj["envelope"]["id"] if obj["kind"] == "annotation" else obj["id"]
            clean["key"] = {
                "epoch": access["epoch"],
                "grant": self.export_grant(
                    object_id, access["_key"], export, root=access["_root"], purpose=purpose
                ),
            }
        return clean

    def entity(
        self, kind: str, parent: str | None, meta: dict[str, Any], **extra: Any
    ) -> dict[str, Any]:
        object_id, key = uuid7(), random_object_key()
        sealed = seal_bound_object(
            key,
            json.dumps({"kind": kind, **meta}).encode(),
            BoundContext.entity_meta(self.project, kind, parent),
            object_id=object_id,
        )
        obj: dict[str, Any] = {"kind": kind, "id": object_id, "meta": b64(sealed), **extra}
        if parent is not None:
            obj["parent"] = parent
        obj["metaRevision"] = 0
        obj["key"] = self.granted(object_id, key)
        obj["_key"] = key
        return obj

    def asset(
        self, series: str, content: bytes, meta: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        asset, key = uuid7(), random_object_key()
        container = b"".join(
            encrypt_asset(
                key,
                asset,
                epoch=1,
                key_mode="derived",
                plaintext_length=len(content),
                source=[content],
            )
        )
        url = f"{STORAGE}/{asset}"
        self.objects[url] = container
        self.plaintexts[asset] = content
        obj: dict[str, Any] = {
            "kind": "asset",
            "id": asset,
            "parent": series,
            "size": len(container),
            "sha256": hashlib.sha256(container).hexdigest(),
            "chunkSize": 65536,
            "url": url,
            "urlExpires": "2030-01-01T00:00:00Z",
        }
        if meta is not None:
            obj["meta"] = b64(
                seal_bound_object(
                    key,
                    json.dumps(meta).encode(),
                    BoundContext.entity_meta(self.project, "asset", series),
                    object_id=asset,
                )
            )
            obj["metaRevision"] = 0
        obj["key"] = self.granted(asset, key)
        return obj

    def annotation(
        self,
        task: str,
        target: dict[str, str],
        payload: dict[str, Any],
        *,
        status: str = "accepted",
        type_: str = "ygg.segmentation.labelmap@1",
    ) -> dict[str, Any]:
        annotation, key = uuid7(), random_object_key()
        envelope = {
            "id": annotation,
            "task": task,
            "type": type_,
            "target": target,
            "provenance": {"actor": {"kind": "user", "id": self.admin_id}, "method": "manual"},
            "status": status,
            "revision": 1,
            "created": "2026-10-08T10:00:00.000Z",
            "modified": "2026-10-08T10:00:00.000Z",
        }
        sealed = seal_bound_object(
            key,
            json.dumps(payload).encode(),
            BoundContext.annotation_payload(self.project, target["kind"], target["id"], task),
            object_id=annotation,
            revision=1,
        )
        # The admin wrote it and signs it (YGG1 1.7 §6.5), as a member's client does.
        signature = sign_annotation(
            bytes(self.admin),
            AnnotationSignature(
                self.root,
                self.admin_id,
                self.admin_id,
                annotation,
                1,
                1,
                BoundContext.annotation_payload(self.project, target["kind"], target["id"], task),
                None,
                (),
                sealed,
            ),
        )
        return {
            "kind": "annotation",
            "envelope": envelope,
            "payload": b64(sealed),
            "key": self.granted(annotation, key),
            "signedBy": {"user": self.admin_id, "signature": b64(signature)},
        }

    def series_with(
        self, pseudonym: str, contents: list[bytes], receipt: dict[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        """A patient, its study and series, and one DICOM asset per content."""
        patient = self.entity("patient", None, {"pseudonym": pseudonym})
        study = self.entity("study", patient["id"], {"label": "baseline"})
        extra: dict[str, Any] = {"modality": "ygg.volume@1"}
        if receipt is not None:
            extra["deidReceipt"] = receipt
        series = self.entity("series", study["id"], {"description": "CT"}, **extra)
        assets = [
            self.asset(
                series["id"],
                content,
                {"kind": "asset", "format": "dicom", "mediaType": "application/dicom"},
            )
            for content in contents
        ]
        return [patient, study, series, *assets]

    def add_export(
        self,
        objects: list[dict[str, Any]],
        parameters: dict[str, Any] | None = None,
        *,
        destination: str = "host",
        parameters_root: bytes | None = None,
        legacy_parameters: bool = False,
        purpose: str = "export-key-grant",
        signed: bool = True,
        days: int = 7,
    ) -> str:
        """Queues an export of ``objects`` as an admin's client creates it (YGG1 1.2, 1.3): its
        ID chosen first, the parameters bound to it and to ``destination``, every key granted
        for it, and the admin's signed statement of it. ``legacy_parameters`` seals 1.1
        `export-parameters` instead, ``purpose`` grants with another purpose, and ``signed``
        False leaves the statement out, as for an export created before 1.3."""
        export, parameters_id, key = uuid7(), uuid7(), random_object_key()
        plaintext = json.dumps(parameters or {"formats": ["ygg-native"]}).encode()
        context = (
            BoundContext.project_text("export-parameters", self.project)
            if legacy_parameters
            else BoundContext.export_parameters(self.project, export, destination)
        )
        sealed = seal_bound_object(key, plaintext, context, object_id=parameters_id)
        grant = self.export_grant(parameters_id, key, export, root=parameters_root, purpose=purpose)
        clean = [self.for_export(obj, export, purpose) for obj in objects]
        self.inputs[export] = clean
        self.exports[export] = {
            "status": "queued",
            "destination": destination,
            "days": days,
            "lease": None,
            "progress": {"objects": 0, "bytes": 0},
            "parameters": {
                "id": parameters_id,
                "epoch": 1,
                "key": grant,
                "ciphertext": b64(sealed),
            },
            "statement": (
                self.export_statement(export, destination, days, parameters_id, 1, sealed)
                if signed
                else None
            ),
            "totals": {
                "objects": len(clean),
                "bytes": sum(o["size"] for o in clean if o["kind"] == "asset"),
            },
            "error": None,
            "location": None,
            "completed": None,
        }
        self.export_queue.append(export)
        return export

    def export_statement(
        self,
        export: str,
        destination: str,
        days: int,
        parameters_id: str,
        epoch: int,
        ciphertext: bytes,
        *,
        seed: bytes | None = None,
        signer: str | None = None,
    ) -> dict[str, str]:
        """The statement the admin signs (YGG1 1.3 §6.3), as the lease carries it."""
        data, signature = sign_export_statement(
            seed or bytes(self.admin),
            ExportStatement(
                self.root,
                export,
                signer or self.admin_id,
                self.processor_id,
                destination,
                days,
                statement_parameters(parameters_id, epoch, ciphertext),
            ),
        )
        if seed is None:
            self.statements[export] = statement_hash(data)
        return {"statement": b64(data), "signature": b64(signature)}

    def replay(self, export: str, *, destination: str | None = None, same_id: bool = False) -> str:
        """What a malicious server can do with a stored export (review finding G2-H2): queue
        its parameters and grants again, as a new export or as this one, with another
        destination. Returns the export ID the worker is leased."""
        state = self.exports[export]
        target = export if same_id else uuid7()
        self.inputs[target] = [dict(obj) for obj in self.inputs[export]]
        self.exports[target] = {
            **state,
            "status": "queued",
            "destination": destination or state["destination"],
            "lease": None,
            "progress": {"objects": 0, "bytes": 0},
            "error": None,
            "location": None,
            "completed": None,
        }
        self.export_queue.append(target)
        return target

    def lease(self, export: str) -> dict[str, Any]:
        state = self.exports[export]
        state["lease"] = uuid7()
        state["status"] = "claimed"
        lease = {
            "export": export,
            "lease": state["lease"],
            "expires": "2030-01-01T00:00:00Z",
            "heartbeatSeconds": 1,
            "epoch": self.epoch,
            "destination": state["destination"],
            "days": state["days"],
            "parameters": state["parameters"],
            "totals": state["totals"],
            "progress": state["progress"],
            "limits": dict(self.part_limits),
            "project": {
                "slug": "fake",
                "title": "Fake project",
                "sites": self.sites,
                **({"folders": self.folders} if self.folders else {}),
            },
        }
        if state["statement"] is not None:
            lease["statement"] = state["statement"]
        stored = self.parts.get(export, {})
        if stored and state["destination"] == "host":
            lease["parts"] = [
                {"number": n, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                for n, data in sorted(stored.items())
            ]
        return lease

    def requeue(self, export: str) -> None:
        """The lease expired: the export returns to the queue, its completed parts kept."""
        state = self.exports[export]
        state["status"] = "queued"
        state["lease"] = None
        for key in [k for k in self.chunks if k[0] == export]:
            del self.chunks[key]
        self.export_queue.append(export)

    # --- HTTP ---------------------------------------------------------------------------------

    def handle(self, request: httpx2.Request) -> httpx2.Response:
        url = str(request.url)
        if url.startswith(STORAGE):
            return self.storage(request)
        prefix = f"/v1/processors/{self.processor_id}"
        path = request.url.path
        if not path.startswith(prefix + "/exports"):
            return super().handle(request)
        if request.headers.get("Authorization") != f"Bearer {self.token}":
            return problem(401, "invalid-token")
        route = path[len(prefix) :]
        body = json.loads(request.content) if request.content else {}
        if route == "/exports:claim":
            self.calls.append("claim")
            if not self.export_queue:
                return httpx2.Response(204)
            return httpx2.Response(200, json=self.lease(self.export_queue.pop(0)))
        if route == "/exports/purges":
            self.calls.append("purges")
            listed = [
                {"export": e, "reason": s["status"]}
                for e, s in self.exports.items()
                if s["status"] in ("expired", "revoked", "failed", "cancelled")
                and s["destination"] == "worker"
            ]
            return httpx2.Response(200, json={"exports": listed})
        match = _EXPORT.match(route)
        if match is None:
            return problem(404, "not-found")
        export, rest = match.groups()
        state = self.exports.get(export)
        if state is None:
            return problem(404, "not-found")
        name = rest.lstrip(":/").split("/")[0] or "export"
        if rest.startswith("/parts/"):
            name = "part-" + rest.rsplit(":", 1)[-1]
        self.calls.append(name)
        hook = self.hooks.get(name)
        if hook is not None:
            answer = hook(body)
            if answer is not None:
                return answer
        if rest == ":purged":
            state["status"] = "purged"
            return httpx2.Response(204)
        lease = body.get("lease") or request.url.params.get("lease")
        if state["status"] == "cancelled" and rest == ":heartbeat":
            return httpx2.Response(
                200, json={"status": "cancelled", "expires": "2030-01-01T00:00:00Z"}
            )
        leased = ("claimed", "running", "uploading")
        if lease != state["lease"] or state["status"] not in leased:
            if rest == ":fail" and state["status"] == "failed" and lease == state["lease"]:
                return httpx2.Response(200, json=self.state_of(export))
            return problem(409, "lease-lost")
        if rest == "/inputs":
            params = request.url.params
            kind, after = params.get("kind"), params.get("after")
            limit = int(params.get("limit", "1000"))

            def object_id(obj: dict[str, Any]) -> str:
                return str(obj["envelope"]["id"] if obj["kind"] == "annotation" else obj["id"])

            found = sorted(
                (o for o in self.inputs[export] if kind is None or o["kind"] == kind),
                key=object_id,
            )
            if after is not None:
                found = [o for o in found if object_id(o) > after]
            page: dict[str, Any] = {"objects": found[:limit]}
            if len(found) > limit:
                page["next"] = object_id(found[limit - 1])
            return httpx2.Response(200, json=page)
        if rest.startswith("/manifests/"):
            version = int(rest.rsplit("/", 1)[-1])
            if not 1 <= version <= self.manifests_signed:
                return problem(404, "not-found")
            return httpx2.Response(200, json=self.served_manifest(version))
        if rest == ":heartbeat":
            if body.get("status"):
                state["status"] = body["status"]
            if "progress" in body:
                state["progress"] = body["progress"]
            return httpx2.Response(
                200, json={"status": state["status"], "expires": "2030-01-01T00:00:00Z"}
            )
        if rest == ":fail":
            state["status"] = "failed"
            state["error"] = body.get("error")
            if body.get("error"):
                self.jobs_of[body["error"]["id"]] = export
            return httpx2.Response(200, json=self.state_of(export))
        if state["destination"] == "worker" and rest.startswith("/parts"):
            return problem(409, "export-destination")
        if rest == "/parts":
            number, chunk = int(body["part"]), int(body["chunk"])
            if number in self.parts.get(export, {}):
                return problem(409, "part-complete")
            state["status"] = "uploading"
            self.chunks.setdefault((export, number), {})
            target = f"{STORAGE}/x/{export}/{number}/{chunk}"
            checksum = base64.b64encode(bytes.fromhex(body["sha256"])).decode()
            self.bound[target] = checksum
            return httpx2.Response(
                200,
                json={
                    "url": target,
                    "headers": {
                        "Content-Length": str(body["size"]),
                        "x-amz-checksum-sha256": checksum,
                    },
                    "expires": "2030-01-01T00:00:00Z",
                },
            )
        if rest.startswith("/parts/") and rest.endswith(":complete"):
            number = int(rest.split("/")[2].split(":")[0])
            stored = self.chunks.get((export, number), {})
            numbers = [int(c["chunk"]) for c in body["chunks"]]
            if sorted(stored) != sorted(numbers):
                return problem(409, "upload-incomplete")
            data = b"".join(stored[n] for n in sorted(stored))
            if len(data) != body["size"] or hashlib.sha256(data).hexdigest() != body["sha256"]:
                return problem(422, "size-mismatch")
            self.parts.setdefault(export, {})[number] = data
            del self.chunks[(export, number)]
            return httpx2.Response(204)
        if rest.startswith("/parts/") and rest.endswith(":abort"):
            number = int(rest.split("/")[2].split(":")[0])
            self.chunks.pop((export, number), None)
            self.aborted.append((export, number))
            return httpx2.Response(204)
        if rest == ":complete":
            listed = body["parts"]
            if state["destination"] == "host":
                stored = self.parts.get(export, {})
                if sorted(stored) != [p["number"] for p in listed]:
                    return problem(409, "parts-incomplete")
            elif "location" not in body:
                return problem(422, "location-required")
            state["status"] = "ready"
            state["completed"] = listed
            state["location"] = body.get("location")
            if body.get("location"):
                self.jobs_of[body["location"]["id"]] = export
            return httpx2.Response(200, json=self.state_of(export))
        return problem(404, "not-found")

    def state_of(self, export: str) -> dict[str, Any]:
        state = self.exports[export]
        return {
            "id": export,
            "worker": self.processor_id,
            "status": state["status"],
            "destination": state["destination"],
            "created": "2026-10-08T10:00:00Z",
            "updated": "2026-10-08T10:00:00Z",
        }

    def storage(self, request: httpx2.Request) -> httpx2.Response:
        url = str(request.url)
        if request.method == "GET" and "range" in request.headers:
            if self.failing_downloads:
                self.failing_downloads -= 1
                return httpx2.Response(503)
            data = self.objects.get(url)
            if data is None:
                return httpx2.Response(404)
            first, last = (int(v) for v in request.headers["range"][6:].split("-"))
            return httpx2.Response(206, content=data[first : last + 1])
        if request.method == "PUT" and url.startswith(f"{STORAGE}/x/"):
            checksum = self.bound.get(url)
            digest = base64.b64encode(hashlib.sha256(request.content).digest()).decode()
            if request.headers.get("x-amz-checksum-sha256") != checksum or digest != checksum:
                return httpx2.Response(400)
            export, number, chunk = url[len(f"{STORAGE}/x/") :].split("/")
            stored = self.chunks.get((export, int(number)))
            if stored is None:
                return httpx2.Response(404)
            stored[int(chunk)] = request.content
            return httpx2.Response(200)
        return super().storage(request)

    def note(self, export: str, note: dict[str, Any]) -> Any:
        """Failure details or a location, read as an admin's client does: signed and bound to
        the export."""
        self.jobs_of[note["id"]] = export
        return self.opened(note["id"], note["content"], "job-log")
