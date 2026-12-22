"""Shared helpers of the replay asset scripts: reading a `ygg.agent-replay@1` file and its masks.

The replays and the public scans they were made on are not in the repository: the scripts take the
folder that holds them (`sel/` with the replay files, `data/` with the scans and clips).
"""

import gzip
import json
from base64 import b64decode
from pathlib import Path

import numpy as np

# The label palette of the design tokens (`--ygg-label-1..3`), in the order objects are coloured.
LABELS = [
    (0xE5, 0x48, 0x4D),
    (0x00, 0x91, 0xFF),
    (0xFF, 0xB2, 0x24),
    (0x8E, 0x4E, 0xC6),
    (0x30, 0xA4, 0x6C),
    (0xF7, 0x68, 0x08),
    (0xE9, 0x3D, 0x82),
    (0x12, 0xA5, 0x94),
]


def require(condition: bool, message: str) -> None:
    """Stop with `message` unless the input is what the script was written for."""
    if not condition:
        raise SystemExit(message)


def load_replay(path: Path) -> dict:
    with gzip.open(path) as f:
        replay = json.load(f)
    if replay["format"] != "ygg.agent-replay@1":
        raise SystemExit(f"{path}: not a ygg.agent-replay@1 file ({replay['format']})")
    return replay


def say_text(step: dict) -> str:
    """The agent's words of a `say` step. A few were stored as (nested) JSON content blocks."""
    text = step["text"]
    while text.lstrip().startswith("[{"):
        text = "".join(block.get("text", "") for block in json.loads(text))
    return text.strip()


def mask_plane(mask: dict | None, a0: int, shape12: tuple[int, int]) -> np.ndarray:
    """The mask on plane `a0` of axis 0, as a [axis1, axis2] bool array."""
    out = np.zeros(shape12, bool)
    if not mask or not mask.get("bbox"):
        return out
    (l0, h0), (l1, h1), (l2, h2) = mask["bbox"]
    if not l0 <= a0 < h0:
        return out
    n = (h0 - l0) * (h1 - l1) * (h2 - l2)
    bits = np.unpackbits(np.frombuffer(b64decode(mask["bits"]), np.uint8), count=n)
    out[l1:h1, l2:h2] = bits.reshape(h0 - l0, h1 - l1, h2 - l2)[a0 - l0].astype(bool)
    return out


def windowed(plane: np.ndarray, window: tuple[float, float]) -> np.ndarray:
    """A plane of intensities as 0..1 greys through a display window (low, high)."""
    lo, hi = window
    return np.clip((plane.astype(np.float32) - lo) / (hi - lo), 0, 1)


def quote(real: str, shown: str) -> str:
    """`shown` must be the agent's text, trimmed: parts of `real` in order, joined by "…"."""
    real_n = " ".join(real.split())
    pos = 0
    for part in [p.strip() for p in shown.split("…") if p.strip()]:
        at = real_n.find(part, pos)
        if at < 0:
            raise SystemExit(
                f"caption is not the agent's text:\n  shown: {part!r}\n  real:  {real_n!r}"
            )
        pos = at + len(part)
    return shown
