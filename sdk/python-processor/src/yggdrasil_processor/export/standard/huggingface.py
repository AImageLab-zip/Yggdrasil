"""A Hugging Face dataset repository layout (``specs/export/native-v1.md`` §11.8).

``huggingface/README.md`` is a dataset card whose YAML header lists one configuration per task
(and ``clinical-form`` for the clinical form) and the licence; ``huggingface/data/<name>.jsonl``
holds its rows: the columns of the task tables (§7), JSON-valued columns as JSON text so every
row has the same types, and ``file``, where the annotated image or series lies in the native
layout (relative to the archive's root). ``datasets.load_dataset("<archive>/huggingface",
"<task>")`` reads one task; the files the rows name stay in the native layout.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any, ClassVar

from ..native import card_markdown
from ..plugins import AnnotationInfo, AssetInfo, Exporter, ExportView, Output
from ..tables import Table
from .common import Report, json_line

__all__ = ["HuggingFaceExporter"]

HF = "huggingface"


def _yaml(text: str) -> str:
    """A YAML scalar (JSON strings are YAML)."""
    return json.dumps(text, ensure_ascii=False)


class HuggingFaceExporter(Exporter):
    """One configuration per task, as JSON Lines, with a dataset card."""

    formats: ClassVar[tuple[str, ...]] = (HF,)
    tables: ClassVar[bool] = True

    def __init__(self, formats: frozenset[str]) -> None:
        super().__init__(formats)
        self.targets: set[str] = set()
        self.paths: dict[str, str] = {}
        self.report = Report(HF)

    def annotation(self, view: ExportView, annotation: AnnotationInfo) -> None:
        kind, target = annotation.target
        if kind == "asset":
            self.targets.add(target)

    def asset(self, view: ExportView, asset: AssetInfo) -> bool:
        if asset.id in self.targets:
            self.paths[asset.id] = asset.path
        return False

    def rows(self, view: ExportView, table: Table) -> Iterator[bytes]:
        json_columns = {c.name for c in table.columns if c.kind == "json"}
        names = [c.name for c in table.columns]
        for row in table.rows():
            out: dict[str, Any] = {}
            for name in names:
                value = row.get(name)
                if name in json_columns and value is not None:
                    value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
                out[name] = value
            if "patient" in names and "pseudonym" in names:
                folder = view.names.folder(str(row["patient"])) if row.get("patient") else None
            else:
                asset, series = row.get("asset"), row.get("series")
                folder = (
                    self.paths.get(str(asset))
                    if asset
                    else view.names.folder(str(series))
                    if series and view.names.kind(str(series))
                    else None
                )
            out["file"] = folder
            self.report.written += 1
            view.check()
            yield json_line(out)

    async def write(self, view: ExportView, out: Output) -> None:
        configs = []
        for table in view.tables():
            name = table.path.rsplit("/", 1)[-1]
            path = f"data/{name}.jsonl"
            await out.stream(f"{HF}/{path}", self.rows(view, table))
            configs.append((name, path))
        card = view.card()
        licence = view.params.licence or {}
        spdx = str(licence.get("spdx") or "").lower()
        header = ["---", f"license: {spdx or 'other'}"]
        if not spdx and licence.get("name"):
            header.append(f"license_name: {_yaml(str(licence['name']))}")
        header.append(f"pretty_name: {_yaml(str(card.get('title') or view.project.get('title')))}")
        if configs:
            header.append("configs:")
            for name, path in configs:
                header += [
                    f"- config_name: {_yaml(name)}",
                    "  data_files:",
                    "  - split: train",
                    f"    path: {_yaml(path)}",
                ]
        header.append("---")
        body = card_markdown(card).decode("utf-8")
        note = (
            "\n## Files\n\nEach configuration is one task's table (or the clinical form's, or the "
            "patients' folders); `file` names the annotated image or series in the archive's "
            "native layout, one folder up from this card.\n"
        )
        readme = "\n".join(header) + "\n\n" + body + note
        await out.add(f"{HF}/README.md", readme.encode("utf-8"))
        await self.report.write(out)
