# Agent reader

An AI agent as an annotator: given an image and a task's named targets (with their guidelines), an
unmodified agent (Claude Code) finds each structure, prompts nnInteractive, checks the 3D result,
corrects it, and commits one mask per target with a confidence from 1 to 5. Every run leaves a
trace: tool calls, views, prompts, tokens, cost and time.

It builds on DKFZ's [nninteractive-agent](https://github.com/MIC-DKFZ/nninteractive-agent)
(Apache-2.0, see [NOTICE](NOTICE)), installed unmodified. What this package changes:

| Change | Why |
|---|---|
| `commit` requires `confidence` (1–5), recorded per object | the same self-rating human readers give (`confidenceOf`) |
| The `python` tool is off by default (`--mode parity`) | the agent has what a reader has in the viewer: views and prompts |
| The request is built from the task's target names and guidelines | agents read what readers read |
| A spending cap over a batch (`--budget`), and a cap per run | cost control without a provider-side limit |
| `trace.json` per run, with effort per target | cost and effort beside the annotations |

## As a processor of a project

`descriptor.json` describes it: series of volumes in; `structures`, a labelmap proposal on the
bound task (one segment per label the agent segmented); and, where bound, `trace`, an attachment on
the series with the run's trace (`agent-trace.json`) and its replay (`agent-replay.json.gz`, below).
A member starts it by hand (trigger `manual`).

- **Targets are the task's labels**, in the task's order, with each label's name and guideline.
  The `labels` parameter keeps only the label IDs it lists. The agent is told a structure may be
  absent and then leaves it out.
- **Consent to send views.** The run is refused, before anything is decrypted, unless its
  `sendViews` parameter is confirmed. This check is the processor's own: the platform does not
  yet enforce it.
- **One voxel, one label.** Where the agent's masks overlap, the smaller structure keeps the
  voxel (a tumour inside the liver).
- **Spending.** `budgetUsd` caps one scan; `YGG_AGENT_BUDGET_USD` caps the machine, over all
  projects, in `/state/ledger.jsonl`. A job that finds the cap reached fails with that message.
- **Runs are kept** under `/state/runs/<job>/<series>` (request, transcript, tool log, masks,
  trace), whether or not `trace` is bound.

`compose.yaml` runs it on a GPU machine beside the processors of yggdrasil4models: keys from
`ygg-processor keygen`, the provider's API key in a file, and `--claim`, so that it collects its
registrations itself once a superadmin has put its public keys on the catalog entry.

## Replays

A replay is the run step by step, for viewers to play over the images: the agent's narration,
every view, every prompt with the mask after it, and each commit with its confidence and notes.
Its format is `ygg.agent-replay@1` ([specs/replay/agent-v1.md](../../specs/replay/agent-v1.md)),
gzipped JSON with the media type `application/vnd.yggdrasil.agent-replay+gzip`.

- **New runs** attach it beside `agent-trace.json` when `trace` is bound. A run whose folder cannot
  be replayed (its transcript and tool log disagree, it never loaded the image) gets no replay; the
  job says why in its log and carries on.
- **Past runs** are converted from their folders, for attaching by hand:

  ```bash
  python -m ygg_agent_reader.replay /state/runs/<job>/<series> --series <series> --job <job> \
      -o <series>.agent-replay.json.gz
  ```

  It reads the tool server's log (`ws/log.jsonl`, the timeline), its actions and mask snapshots
  (`ws/actions.jsonl`, `ws/snapshots/`), the transcript (Claude Code's stream-json or Codex's JSON
  lines) and `trace.json`. Transcript calls are matched to the log by sequence (parallel calls,
  calls the host rejected, a transcript cut short by the time limit); a folder whose masks cannot
  be matched exactly to the log is refused rather than replayed wrong.

  Then attach them with `ygg annotate` (an admin, on the project's attachment task). Written as
  `-o /state/runs/<job>/<series>/agent-replay.json.gz`, the name the format gives the file, the
  run folders themselves are the import's folder, and each series' replays (one per job) go into
  one attachment of the dataset:

  ```bash
  ygg annotate /state/runs --project <slug> --plan replays.json
  ```

  ```json
  {"dataset": "Agent runs", "outputs": [{"task": "trace", "files": "*/{seriesId}/agent-replay.json.gz",
    "mediaType": "application/vnd.yggdrasil.agent-replay+gzip"}]}
  ```

## What leaves the machine

Rendered views of the image (slices, montages, projections, 3D renderings of masks) and the
request text go to the agent's model provider. Use it only on data that may be sent there.

## Running on files

```bash
ygg-agent-reader run --cases cases.json --out runs/pilot --budget 50 --per-run 4 \
    --model opus --key-file /secrets/anthropic-key
```

`cases.json`: `[{"id", "image", "description"?, "targets": [{"id", "name", "guideline"?, "hint"?}]}]`.
Each case gets a folder under `--out`: `request.txt`, `transcript.jsonl`, `ws/` (the tool server's
log, actions and snapshots), `masks/<target>.nii.gz` (each target as it was when last committed)
and `trace.json`. A case that has a `trace.json` is skipped, so a batch continues where it stopped.

**Budget.** `ledger.jsonl` in `--out` holds what each run cost, as the agent reports it (Claude
Code prices its own tokens). A run starts only while at least 0.50 USD is left, with a cap of
`--per-run` or what is left, whichever is smaller; a run that ends without a cost report is
counted at its cap. The total can pass `--budget` by nothing: the last run's cap is what was left.

## Container

```bash
docker build --build-arg BASE=yggdrasil4models-nninteractive-segmentation:latest -t ygg-agent-reader .
docker run --rm --entrypoint ygg-agent-reader --gpus device=<GPU UUID> -v <state>:/state -v <data>:/data:ro \
    -v <secrets>:/secrets:ro ygg-agent-reader run --cases /data/cases.json --out /state/runs/pilot --budget 50 --key-file /secrets/anthropic-key
```

The reference masks of a study must not be mounted: the agent's tools read files it is given paths to.

## Tests

```bash
uv venv && uv pip install -e ".[dev]" && .venv/bin/pytest -q
```
