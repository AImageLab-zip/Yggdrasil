# Segmentation burden (stacked processors)

The example of **stacked processors** (contracts 1.34.0, spec §10): a processor that reads another processor's output. It reads volume series (`ygg.volume@1`), one job per series, and the series' submitted segmentation (its input `segmentation`, a `ygg.segmentation.labelmap@1`), and answers a single-choice classification (`burden`): `none` (nothing segmented), `small`, or `large` from `largeMl` millilitres of segmented volume (1 by default).

## The project's manifest

The manifest binds the input to the task whose annotations it reads, here the one a segmenter writes (the threshold example, or TotalSegmentator), and the output to a task with the options `none`, `small` and `large`:

```json
{
  "processors": [
    { "id": "segmenter", "trigger": "on-upload", "access": "per-job", "outputs": [{ "output": "mask", "task": "teeth" }] },
    {
      "id": "burden",
      "trigger": "on-upload",
      "access": "per-job",
      "inputs": [{ "input": "segmentation", "task": "teeth" }],
      "outputs": [{ "output": "burden", "task": "caries" }]
    }
  ]
}
```

The setup wizard's Processors step makes the input binding itself when the manifest has one task of the input's type (or makes one). With the `on-upload` trigger it waits: once a reviewer accepts the segmentation of a series (or the segmenter's task accepts results automatically), the browser of a member allowed to run processors starts it on that series, once. Run it by hand after a later change to the segmentation.

## Run it

As any SDK processor (see the SDK's README): generate keys, register it from the project's Processors page with `descriptor.json`, then

```bash
uv run ygg-processor run classify:process --descriptor descriptor.json --root <project root>
```

`job.inputs("segmentation", series)` returns the bound task's submitted segmentations of the series, and `job.read_labelmap(annotation).volumes_ml()` their segmented volume per label. The end-to-end test `apps/web/e2e/stacked-processors.spec.ts` runs it after the threshold example.
