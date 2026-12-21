# TotalSegmentator processor

The MVP's reference processor (architecture §15, deviation 5). It runs a [TotalSegmentator](https://github.com/wasserth/TotalSegmentator) task on CT series and posts one labelmap proposal per series. The task follows from the descriptor the processor runs with:

| Descriptor | TotalSegmentator task | Structures |
| --- | --- | --- |
| `descriptor.json` (`ygg.totalsegmentator`) | `total` | 117 classes of the whole body (`liver`, `spleen`, `vertebrae_L1`…) |
| `descriptor-craniofacial.json` (`ygg.totalsegmentator.craniofacial`) | `craniofacial_structures` | `mandible`, `teeth_lower`, `teeth_upper`, `skull`, `head`, `sinus_maxillary`, `sinus_frontal` (also on CBCT) |

Each descriptor is registered on its own (its own manifest entry, keys and token); the image runs either, with `YGG_PROCESSOR_DESCRIPTOR=/app/<file>`.

- **Labels.** The labelmap holds the structures that the bound task defines as labels, named as TotalSegmentator's classes (`liver`, `spleen`, `kidney_left`, `vertebrae_L1`…). Other structures are left out.
- **Parameters.**
  - `fast` (`total` only, default `true`) selects the 3 mm model, which is enough on a CPU; `false` runs the 1.5 mm model. With `total`, only the bound labels are predicted (`roi_subset`).
  - `device` (`gpu` by default) falls back to the CPU when no GPU is present.
- **Image.** `Dockerfile` installs CPU PyTorch, TotalSegmentator 2.18.0 and the SDK. The weights of `total` (1.5 and 3 mm) and `craniofacial_structures` are in the image (about 6.6 GB), and TotalSegmentator's usage statistics are switched off.
- **Data.** Inputs are decrypted only inside the container's `/work`, while their job runs.

## Build

From the repository root:

```bash
docker build -f sdk/python-processor/examples/totalsegmentator/Dockerfile -t ygg-totalseg .
```

- **Smaller image:** `--build-arg TASKS=total_fast` keeps only the `fast` weights of `total`.
- **GPU image:** `--build-arg TORCH_INDEX=https://download.pytorch.org/whl/cu126` builds with CUDA PyTorch; run it with `--gpus all`.

## Manual test (CPU, `--fast`)

On the development stack (`make dev-up`, `make seed`, and the API on :8000 with `make dev-api`). Commands run from the repository root unless noted.

1. **Keys.** Generate the processor's keys:

   ```bash
   uv run ygg-processor keygen --keys /tmp/totalseg-keys.json > /tmp/totalseg-public.json
   ```

2. **Registration.** Register the processor on `seed-demo` as its admin. This publishes a manifest version with a `totalsegmentator-structures` labelmap task for these labels, signs the registration and saves the token:

   ```bash
   node scripts/processor.ts register \
     --descriptor sdk/python-processor/examples/totalsegmentator/descriptor.json \
     --keys /tmp/totalseg-public.json \
     --labels liver,spleen,kidney_left,kidney_right,aorta,vertebrae_L1 \
     --token-out /tmp/totalseg.token
   ```

3. **Data.** For a meaningful result, upload a real CT through the web app (Upload page, CT modality). A public CT works too, for example a TotalSegmentator sample CT. The seed's synthetic CT phantom also runs, but it has no anatomy to find. List the series with:

   ```bash
   node scripts/processor.ts series
   ```

4. **Job.** Create a manual run on one series:

   ```bash
   node scripts/processor.ts job --processor <registration ID> --series <series ID> \
     --parameters '{"fast": true, "device": "cpu"}'
   ```

5. **Run.** Process one job, then exit. `--network host` reaches the API and RustFS on 127.0.0.1:

   ```bash
   docker run --rm --network host --user "$(id -u):$(id -g)" \
     -e YGG_PROCESSOR_URL=http://127.0.0.1:8000 \
     -e YGG_PROCESSOR_ID=<registration ID> \
     -e YGG_PROCESSOR_TOKEN="$(cat /tmp/totalseg.token)" \
     -e YGG_PROCESSOR_ROOT=<root printed by register> \
     -v /tmp/totalseg-keys.json:/secrets/processor-keys.json:ro \
     -v ygg-totalseg-state:/state \
     ygg-totalseg --once
   ```

6. **Check.** Show the decrypted log lines and the proposal:

   ```bash
   node scripts/processor.ts status --job <job ID>
   ```

   - The job is `succeeded`.
   - The log reads `series 1 of 1: N of 6 structures found`.
   - The result is a `totalsegmentator-structures` proposal whose segments name the structures found.
   - In the web app, the series' task panel shows the proposal, and Show draws it on the viewer.

Without Docker, the same function runs with `ygg-processor run totalseg_processor:process` in this directory, after `pip install torch torchvision TotalSegmentator` and the SDK with its `volumes` extra.

## Check on a real CT (end to end)

`apps/web/e2e/totalsegmentator.spec.ts` (opt-in) runs the whole path on a CT volume of public data: the CT uploaded through the real ingest, the processor registered with the exact descriptor file of the image, a job created as a member's client does, the image run once (`docker run --network host … --once`) against the E2E stack's API, and the proposal shown and accepted in the workspace. It prints and attaches the timing, the segments and the voxels per label.

```bash
docker build -f sdk/python-processor/examples/totalsegmentator/Dockerfile -t ygg-totalseg .
YGG_TOTALSEG_CT=/data/ct.nii.gz \
YGG_TOTALSEG_DESCRIPTOR=descriptor-craniofacial.json \
  pnpm --filter @yggdrasil/web exec playwright test e2e/totalsegmentator.spec.ts --retries 0
```

`YGG_TOTALSEG_LABELS` (comma-separated class names), `YGG_TOTALSEG_PARAMETERS` (JSON, default `{"device": "cpu"}`), `YGG_TOTALSEG_IMAGE` and `YGG_TOTALSEG_GPU=1` (`--gpus all`) change the run.

### Results (8 October 2026)

- **Data:** `ToothFairy3S_0048_0000.nii.gz` from [ToothFairy 3](https://ditto.ing.unimore.it/toothfairy3/) (maxillofacial CBCT, de-identified, CC BY-NC-SA 4.0): 370 × 311 × 171 voxels of 0.3 mm, float64.
- **Machine:** 22 CPU cores, 30 GB of RAM, no GPU (a GPU run was not possible). Image built with the default `TASKS` (`total_fast total craniofacial_structures`): 6.6 GB, built in about 4 minutes.
- **`craniofacial_structures`** (`descriptor-craniofacial.json`, CPU): the job ran in 75 s (container start, model load and prediction included; upload through the ingest 13–17 s). It found 5 of 7 structures: mandible (1,102,101 voxels), teeth_lower (420,473), skull (859,948), head (13,997,641) and teeth_upper (465,671); no sinus in this field of view. The voxels are identical to a direct `TotalSegmentator -ta craniofacial_structures` run on the same file, and the mask lies on the anatomy in the viewer. The proposal was shown and accepted in the workspace.
- **`total`, 1.5 mm** (`descriptor.json`, `{"fast": false, "device": "cpu"}`, labels skull, brain, spinal_cord, vertebrae_C1–C3): the job ran in 57 s and found skull (3,249,401 voxels) and 500 voxels of "brain" (a spurious finding: this field of view holds no brain); no cervical vertebra. `total` is trained on CT, not CBCT, and the jaw-only field of view suits it poorly; the craniofacial task is the one to use on such data. The proposal was accepted in the workspace.
