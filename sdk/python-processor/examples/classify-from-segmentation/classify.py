"""Segmentation burden: classifies a series by the volume its submitted segmentation covers.

The example of **stacked processors** (contracts 1.34.0): its descriptor's input
``segmentation`` reads a labelmap that is already there, which the manifest binds to a task,
typically the one another processor's output writes (a tooth segmenter's, the threshold
example's). With the ``on-upload`` trigger it waits until each series has that segmentation
submitted, then runs once on it. It writes one ``ygg.classification.single@1`` answer per series
to the ``burden`` output: ``none`` (nothing segmented), ``small`` or ``large`` (at least
``largeMl`` millilitres), option IDs the bound task must define.

    ygg-processor run classify:process --descriptor descriptor.json
"""

from __future__ import annotations

from yggdrasil_processor import Job


def classify(volume_ml: float, large_ml: float) -> str:
    """The option for a segmented volume."""
    if volume_ml <= 0:
        return "none"
    return "large" if volume_ml >= large_ml else "small"


def process(job: Job) -> None:
    large_ml = float(job.parameters["largeMl"])
    targets = job.targets_as("series")
    for done, series in enumerate(targets, start=1):
        job.check()
        # The bound task's submitted segmentations of this series: usually exactly one.
        total = 0.0
        found = job.inputs("segmentation", series)
        for annotation in found:
            total += sum(job.read_labelmap(annotation).volumes_ml().values())
        choice = classify(total, large_ml)
        job.log(
            f"series {done} of {len(targets)}: {len(found)} segmentation(s), "
            f"{total:.3f} mL: {choice}",
            progress=done / len(targets),
        )
        job.add_annotation("burden", series, {"choice": choice}, derived_from=[a.id for a in found])
