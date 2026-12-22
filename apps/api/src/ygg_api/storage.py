"""Object storage over any S3 API.

The API never moves object bytes: browsers and processors transfer them with presigned URLs.
Two clients exist because they reach different endpoints:

- the **internal** client talks to storage from the server (HEAD, DELETE, ListParts and bucket
  configuration);
- the **presigner** signs URLs for the endpoint browsers reach. Signing is local computation.

boto3 is blocking, so every network call runs in a worker thread.
"""

import asyncio
import base64
import hashlib
import re
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Annotated, Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from fastapi import Depends, Request

from ygg_api.settings import Settings

if TYPE_CHECKING:  # boto3 type stubs are a development dependency
    from mypy_boto3_s3 import S3Client
    from mypy_boto3_s3.type_defs import (
        CompletedPartTypeDef,
        HeadObjectOutputTypeDef,
        MultipartUploadTypeDef,
        PartTypeDef,
    )

# Browsers fetch chunk ranges and upload parts; they read back the headers they need to
# resume and verify transfers.
CORS_METHODS = ["GET", "PUT", "HEAD"]
# Lowercase: browsers send preflight header names lowercased and Garage compares them
# case-sensitively (RustFS and SeaweedFS do not).
CORS_ALLOWED_HEADERS = ["range", "content-type", "x-amz-checksum-sha256"]
CORS_EXPOSED_HEADERS = ["Content-Range", "Content-Length", "ETag"]
CORS_MAX_AGE_SECONDS = 3600
ABORT_INCOMPLETE_UPLOADS_AFTER_DAYS = 1
ASSET_PREFIX = "p/"
"""Every asset's key starts here (`p/{project}/a/{asset}`)."""
EXPORT_PREFIX = "exports/"
"""Export archives, the one plaintext exception (architecture §18), live under this prefix of
the same bucket, with lifecycle rules of their own; backups must exclude it."""
EXPORT_MAX_DAYS = 30
"""The longest an export is kept once ready (spec §14)."""
OBJECT_CONTENT_TYPE = "application/octet-stream"
SAFE_FILENAME = re.compile(r"[A-Za-z0-9._-]{1,120}\.zip")
"""A download's file name: an export archive's, the only objects served under a name; the S3
host's proxy (deploy/caddy/s3.caddy) keeps exactly this shape and drops any other."""
"""The only Content-Type objects are uploaded and served with (presigned URLs sign it)."""

DELETE_BATCH = 1000
"""Keys per DeleteObjects request (the S3 maximum)."""
READ_BLOCK = 1024 * 1024
POOL_CONNECTIONS = 32
"""Connections a client keeps open (botocore's default is 10). Backups and restores copy up to
`backup.TRANSFERS` objects at once, each over up to `backup.PART_THREADS` connections; a smaller
pool makes urllib3 discard connections and log a warning for each."""
"""Bytes read at a time when the server hashes an object."""


def checksum_header(sha256: bytes) -> str:
    """The `x-amz-checksum-sha256` value of a SHA-256 digest: standard padded base64."""
    return base64.b64encode(sha256).decode("ascii")


def stored_sha256(head: HeadObjectOutputTypeDef) -> bytes | None:
    """The whole-object SHA-256 storage verified when the object was written (a single PUT
    that carried one), from its HEAD; None for a multipart object or a PUT without one."""
    value = head.get("ChecksumSHA256")
    if not value or head.get("ChecksumType", "FULL_OBJECT") != "FULL_OBJECT" or "-" in value:
        return None
    return base64.b64decode(value)


def put_headers(sha256: bytes) -> dict[str, str]:
    """The headers a presigned single PUT must carry, as upload slots list them: the URL signs
    the type and the object's SHA-256, which storage checks against the body."""
    return {"Content-Type": OBJECT_CONTENT_TYPE, "x-amz-checksum-sha256": checksum_header(sha256)}


def _client(settings: Settings, endpoint_url: str) -> S3Client:
    config = Config(
        region_name=settings.s3_region,
        signature_version="s3v4",
        s3={"addressing_style": "path"},
        # Garage and other S3 implementations reject the CRC checksums newer botocore adds
        # by default.
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
        connect_timeout=5,
        read_timeout=30,
        retries={"max_attempts": 3, "mode": "standard"},
        max_pool_connections=POOL_CONNECTIONS,
    )
    return boto3.client(
        "s3",
        endpoint_url=endpoint_url,
        aws_access_key_id=settings.s3_access_key_id,
        aws_secret_access_key=settings.s3_secret_access_key.get_secret_value(),
        config=config,
    )


def is_not_found(exc: ClientError) -> bool:
    return exc.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}


def is_no_such_upload(exc: ClientError) -> bool:
    """The multipart upload was completed, aborted, or never existed."""
    return exc.response.get("Error", {}).get("Code") in {"404", "NoSuchUpload"}


@dataclass(frozen=True)
class Storage:
    bucket: str
    client: S3Client
    presigner: S3Client
    presign_expiry_seconds: int

    @classmethod
    def from_settings(cls, settings: Settings) -> Storage:
        return cls(
            bucket=settings.s3_bucket,
            client=_client(settings, settings.s3_endpoint_url),
            presigner=_client(settings, settings.presign_endpoint_url),
            presign_expiry_seconds=settings.s3_presign_expiry_seconds,
        )

    # --- Presigned URLs (no network) ------------------------------------------------------

    # The S3 host serves inert downloads only (review finding H1): whatever an object
    # holds, it never comes back as a page the browser would render or run.
    # - A single PUT must send `Content-Type: application/octet-stream`: the type is signed into
    #   the URL, so any other (or none) fails the signature.
    # - Multipart uploads are created with that type, which the object keeps.
    # - Downloads are answered as an octet-stream attachment, whatever the stored type.
    # Caddy enforces the same on the S3 host in production (deploy/caddy/Caddyfile).
    #
    # Upload URLs store exactly the declared bytes (review finding M6):
    # - a single PUT signs its `Content-Length` and `x-amz-checksum-sha256`, so storage refuses
    #   any other length (403) or bytes (400), and the URL can only ever write the declared
    #   object again;
    # - a part signs its `Content-Length`; its bytes are checked when the upload completes
    #   (`sha256`), since neither contract gives the server the parts' digests.

    def presign_get(
        self, key: str, *, expires_in: int | None = None, filename: str | None = None
    ) -> str:
        """A presigned GET answered as an octet-stream attachment; ``filename`` (letters, digits,
        ``.``, ``_`` and ``-`` only) names the saved file, as the S3 host's proxy keeps it."""
        disposition = "attachment"
        if filename is not None:
            if not SAFE_FILENAME.fullmatch(filename):
                raise ValueError("An unsafe download file name")
            disposition = f'attachment; filename="{filename}"'
        return self._presign(
            "get_object",
            key,
            expires_in,
            ResponseContentType=OBJECT_CONTENT_TYPE,
            ResponseContentDisposition=disposition,
        )

    def presign_put(
        self, key: str, size: int, sha256: bytes, *, expires_in: int | None = None
    ) -> str:
        return self._presign(
            "put_object",
            key,
            expires_in,
            ContentType=OBJECT_CONTENT_TYPE,
            ContentLength=size,
            ChecksumSHA256=checksum_header(sha256),
        )

    def presign_checked_part(
        self,
        key: str,
        upload_id: str,
        part_number: int,
        size: int,
        sha256: bytes,
        *,
        expires_in: int | None = None,
    ) -> str:
        """A part URL that signs the part's length and SHA-256, for a multipart upload created
        with ``checksum=True``: storage refuses other lengths (403) and other bytes (400), so the
        URL can only store the declared part (export archives, architecture §18). The PUT sends
        `checked_part_headers(sha256)`."""
        return self._presign(
            "upload_part",
            key,
            expires_in,
            UploadId=upload_id,
            PartNumber=part_number,
            ContentLength=size,
            ChecksumSHA256=checksum_header(sha256),
        )

    def presign_upload_part(
        self,
        key: str,
        upload_id: str,
        part_number: int,
        size: int,
        *,
        expires_in: int | None = None,
    ) -> str:
        # A part's Content-Type is ignored: the object keeps the type its multipart upload was
        # created with (`create_multipart_upload`). It is not signed here because the frozen
        # processor contract (upload-response-v1) gives parts no headers to send; every HTTP
        # client sends the `Content-Length` it signs. Clients send no Content-Type on parts: Ceph
        # RGW refuses an unsigned one (403), and the S3 host drops it from older clients
        # (deploy/caddy/s3.caddy).
        return self._presign(
            "upload_part",
            key,
            expires_in,
            UploadId=upload_id,
            PartNumber=part_number,
            ContentLength=size,
        )

    def _presign(self, operation: str, key: str, expires_in: int | None, **params: Any) -> str:
        return self.presigner.generate_presigned_url(
            operation,
            Params={"Bucket": self.bucket, "Key": key, **params},
            ExpiresIn=expires_in or self.presign_expiry_seconds,
        )

    # --- Internal operations --------------------------------------------------------------

    async def head(self, key: str) -> HeadObjectOutputTypeDef | None:
        """Object metadata, with any checksum storage keeps for it, or ``None`` if the object
        does not exist."""
        try:
            return await asyncio.to_thread(
                self.client.head_object, Bucket=self.bucket, Key=key, ChecksumMode="ENABLED"
            )
        except ClientError as exc:
            if is_not_found(exc):
                return None
            raise

    async def sha256(self, key: str) -> bytes:
        """The SHA-256 of an object's bytes, read from storage."""

        def run() -> bytes:
            body = self.client.get_object(Bucket=self.bucket, Key=key)["Body"]
            digest = hashlib.sha256()
            for block in body.iter_chunks(READ_BLOCK):
                digest.update(block)
            return digest.digest()

        return await asyncio.to_thread(run)

    async def delete(self, key: str) -> None:
        """Delete an object. Deleting a missing object succeeds."""
        await asyncio.to_thread(self.client.delete_object, Bucket=self.bucket, Key=key)

    async def list_parts(self, key: str, upload_id: str) -> list[PartTypeDef]:
        """Every uploaded part of a multipart upload, in part-number order: one per number, the
        last stored. (SeaweedFS also lists the parts a later upload of the same number replaced;
        S3 keeps only the last.)"""

        def list_all() -> list[PartTypeDef]:
            parts: dict[int, PartTypeDef] = {}
            paginator = self.client.get_paginator("list_parts")
            for page in paginator.paginate(Bucket=self.bucket, Key=key, UploadId=upload_id):
                for part in page.get("Parts", []):
                    number = part["PartNumber"]
                    kept = parts.get(number)
                    if kept is None or part["LastModified"] >= kept["LastModified"]:
                        parts[number] = part
            return [parts[number] for number in sorted(parts)]

        return await asyncio.to_thread(list_all)

    async def create_multipart_upload(self, key: str, *, checksum: bool = False) -> str:
        """Start a multipart upload; returns its upload ID. With ``checksum``, storage verifies
        each part against the SHA-256 its PUT carries (`presign_checked_part`)."""
        if checksum:
            created = await asyncio.to_thread(
                self.client.create_multipart_upload,
                Bucket=self.bucket,
                Key=key,
                ContentType=OBJECT_CONTENT_TYPE,
                ChecksumAlgorithm="SHA256",
            )
        else:
            created = await asyncio.to_thread(
                self.client.create_multipart_upload,
                Bucket=self.bucket,
                Key=key,
                ContentType=OBJECT_CONTENT_TYPE,
            )
        return created["UploadId"]

    async def complete_multipart_upload(
        self, key: str, upload_id: str, parts: list[CompletedPartTypeDef]
    ) -> None:
        await asyncio.to_thread(
            self.client.complete_multipart_upload,
            Bucket=self.bucket,
            Key=key,
            UploadId=upload_id,
            MultipartUpload={"Parts": parts},
        )

    async def abort_multipart_upload(self, key: str, upload_id: str) -> None:
        """Abort a multipart upload and drop its parts. A missing upload is not an error."""
        try:
            await asyncio.to_thread(
                self.client.abort_multipart_upload, Bucket=self.bucket, Key=key, UploadId=upload_id
            )
        except ClientError as exc:
            if not is_no_such_upload(exc):
                raise

    async def delete_many(self, keys: list[str]) -> None:
        """Delete objects in batches; missing ones are not an error. Raises on any failure."""

        def run() -> None:
            for start in range(0, len(keys), DELETE_BATCH):
                self._delete_batch(keys[start : start + DELETE_BATCH])

        await asyncio.to_thread(run)

    def _delete_batch(self, keys: list[str]) -> None:
        if not keys:
            return
        result = self.client.delete_objects(
            Bucket=self.bucket,
            Delete={"Objects": [{"Key": key} for key in keys], "Quiet": True},
        )
        if errors := result.get("Errors"):
            raise RuntimeError(f"Storage refused to delete {len(errors)} objects: {errors[:3]}")

    async def list_keys(self, prefix: str = "") -> list[str]:
        """Every object key under ``prefix``."""

        def run() -> list[str]:
            keys: list[str] = []
            paginator = self.client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                keys.extend(item["Key"] for item in page.get("Contents", []))
            return keys

        return await asyncio.to_thread(run)

    async def list_objects(self, prefix: str) -> list[tuple[str, datetime]]:
        """Every object under ``prefix``, with the time it was last written."""

        def run() -> list[tuple[str, datetime]]:
            found: list[tuple[str, datetime]] = []
            paginator = self.client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                found.extend(
                    (item["Key"], item["LastModified"]) for item in page.get("Contents", [])
                )
            return found

        return await asyncio.to_thread(run)

    async def delete_prefix(self, prefix: str) -> int:
        """Delete every object whose key starts with ``prefix``; returns how many there were."""
        if not prefix.endswith("/"):
            raise ValueError("A prefix to delete must end with '/'")

        def run() -> int:
            deleted = 0
            paginator = self.client.get_paginator("list_objects_v2")
            for page in paginator.paginate(
                Bucket=self.bucket, Prefix=prefix, PaginationConfig={"PageSize": DELETE_BATCH}
            ):
                keys = [item["Key"] for item in page.get("Contents", [])]
                self._delete_batch(keys)
                deleted += len(keys)
            return deleted

        return await asyncio.to_thread(run)

    async def list_multipart_uploads(self, prefix: str) -> list[MultipartUploadTypeDef]:
        """The multipart uploads in progress under ``prefix``."""

        def run() -> list[MultipartUploadTypeDef]:
            uploads: list[MultipartUploadTypeDef] = []
            paginator = self.client.get_paginator("list_multipart_uploads")
            for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
                uploads.extend(page.get("Uploads", []))
            return uploads

        return await asyncio.to_thread(run)

    async def list_prefixes(self, prefix: str) -> set[str]:
        """The "directories" right below ``prefix`` (up to the next `/`) that hold objects or
        multipart uploads in progress, such as ``p/{project_id}/`` below ``p/``."""

        def run() -> set[str]:
            found: set[str] = set()
            objects = self.client.get_paginator("list_objects_v2")
            for page in objects.paginate(Bucket=self.bucket, Prefix=prefix, Delimiter="/"):
                found.update(item["Prefix"] for item in page.get("CommonPrefixes", []))
            uploads = self.client.get_paginator("list_multipart_uploads")
            for listing in uploads.paginate(Bucket=self.bucket, Prefix=prefix, Delimiter="/"):
                found.update(item["Prefix"] for item in listing.get("CommonPrefixes", []))
            return found

        return await asyncio.to_thread(run)

    async def ping(self) -> None:
        """Raise unless the bucket is reachable with the configured credentials."""
        await asyncio.to_thread(self.client.head_bucket, Bucket=self.bucket)

    async def bucket_exists(self) -> bool:
        """Whether the bucket exists; raises on any other failure (a refused key, no service)."""
        try:
            await self.ping()
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in {"404", "NoSuchBucket", "NotFound"}:
                return False
            raise
        return True

    async def create_bucket(self) -> None:
        """Create the bucket (S3 CreateBucket, in the signing region), for a store whose key may
        (the bundled RustFS: the key is its root key). Elsewhere it is created beforehand."""
        await asyncio.to_thread(self.client.create_bucket, Bucket=self.bucket)

    async def bootstrap(self, web_origins: list[str], export_build_timeout_hours: int) -> None:
        """Configure the bucket for browser transfers and its lifecycle. Idempotent.

        - CORS lets the web origins GET, PUT and HEAD with ``Range``, ``Content-Type`` and
          ``x-amz-checksum-sha256`` and read ``Content-Range``, ``Content-Length`` and ``ETag``
          (export downloads use GET and HEAD with ``Range`` of it; CORS is per bucket).
        - Assets (``p/``): multipart uploads left incomplete for a day are aborted.
        - Export archives (``exports/``, architecture §18): multipart uploads left incomplete
          longer than the build timeout are aborted, and objects older than the longest an
          export can live (build timeout plus 30 days, plus a day) expire, a backstop behind the
          export sweep. No rule covers both prefixes, so each keeps its own ages.
        """
        build_days = -(-export_build_timeout_hours // 24)

        def apply() -> None:
            self.client.put_bucket_cors(
                Bucket=self.bucket,
                CORSConfiguration={
                    "CORSRules": [
                        {
                            "AllowedOrigins": web_origins,
                            "AllowedMethods": CORS_METHODS,
                            "AllowedHeaders": CORS_ALLOWED_HEADERS,
                            "ExposeHeaders": CORS_EXPOSED_HEADERS,
                            "MaxAgeSeconds": CORS_MAX_AGE_SECONDS,
                        }
                    ]
                },
            )
            self.client.put_bucket_lifecycle_configuration(
                Bucket=self.bucket,
                LifecycleConfiguration={
                    "Rules": [
                        {
                            "ID": "abort-incomplete-multipart-uploads",
                            "Status": "Enabled",
                            "Filter": {"Prefix": ASSET_PREFIX},
                            "AbortIncompleteMultipartUpload": {
                                "DaysAfterInitiation": ABORT_INCOMPLETE_UPLOADS_AFTER_DAYS
                            },
                        },
                        {
                            "ID": "abort-incomplete-export-uploads",
                            "Status": "Enabled",
                            "Filter": {"Prefix": EXPORT_PREFIX},
                            "AbortIncompleteMultipartUpload": {
                                "DaysAfterInitiation": build_days + 1
                            },
                        },
                        {
                            "ID": "expire-export-archives",
                            "Status": "Enabled",
                            "Filter": {"Prefix": EXPORT_PREFIX},
                            "Expiration": {"Days": build_days + EXPORT_MAX_DAYS + 1},
                        },
                    ]
                },
            )

        await asyncio.to_thread(apply)


def checked_part_headers(sha256: bytes) -> dict[str, str]:
    """The headers a part PUT from `presign_checked_part` must carry."""
    return {"x-amz-checksum-sha256": checksum_header(sha256)}


def get_storage(request: Request) -> Storage:
    storage: Storage = request.app.state.storage
    return storage


AppStorage = Annotated[Storage, Depends(get_storage)]
"""The application's storage, as a route dependency."""
