# Agent replay v1

Status: v1, added in contracts 1.71.0. Schema: [`agent-v1.schema.json`](agent-v1.schema.json) (`urn:ygg:schema:replay:agent:1`).

An **agent replay** is the step-by-step record of one AI agent run on one series: what the agent said, every view it looked at, every prompt it gave the segmentation model, the mask after each prompt, and each commit with its confidence and notes. Viewers replay it over the series' images. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Storage

- A replay is a file of an `ygg.attachment.file@1` annotation on the series it records: the same annotation as the run's `agent-trace.json` (the agent reader's `trace` output, `processors/agent-reader`).
- The file is named `agent-replay.json.gz` and has the media type `application/vnd.yggdrasil.agent-replay+gzip`. Its bytes are the gzip (RFC 1952) of the UTF-8 JSON document of §2.
- Clients find replays by that media type on any attachment of the series. Nothing is project-specific: a client MUST NOT rely on the task, the file name or the processor to recognise one.
- The file is an encrypted derived asset like every attachment (spec §6); this format adds nothing server-visible.
- Exports (`export/native-v1.md`) write it as `annotations/assets/{asset id}.json.gz`; its name stays in the attachment's body.

## 2. Document

```jsonc
{
  "format": "ygg.agent-replay@1",
  "series": "<UUID of the series the run annotated>",
  "job": "<UUID of the processor job>" | null,
  "agent": { "harness": "claude-code" | "codex" | string, "model": string, "effort": string | null, "mode": string | null },
  "grid": { "kind": "volume" | "video", "shape": [n0, n1, n2] },
  "window": [lo, hi] | null,
  "duration": number,
  "objects": [ { "id": integer | null, "name": string } ],
  "steps": [ Step, … ]
}
```

- `job` is null for a run made outside a processor job and attached afterwards.
- `agent`: `harness` is the agent's host program, `model` the model as its provider names it, `effort` the reasoning effort the run asked for, `mode` the tool set (`parity`: views and prompts only, what a reader has in the viewer; `python`: also an interpreter on the image). The last two are null when unknown.
- `grid` describes the agent's array, whose indices are `[a0, a1, a2]` (§6). `shape` is its size.
- `window` is the display window the agent's tool server used by default, in the image's values; null when unknown. Viewers SHOULD show views without a window of their own with it.
- `duration` is the `t` of the last step, so the time from the first step to the last.
- `objects` lists the objects the agent started, in order of creation. Steps name an object by its zero-based **index** in this list, never by name: an agent may start several objects of the same name (and discard all but one). `id` is the object's ID once committed (the tool server's `#id`), null if it never was.

Every step has `kind` and `t`, the seconds since the run's first tool call (wall clock, may be fractional). Steps are in the order they happened and `t` never decreases.

## 3. Steps

| `kind` | Fields | Meaning |
| --- | --- | --- |
| `say` | `text` | The agent's narration (its text to the user), placed just before the tool call that followed it. |
| `view` | `center` `[a0, a1, a2]`; `axes` (integers) or null; `size`: a number, `[n0, n1, n2]` or null; `window` `[lo, hi]` or null | The agent looked at slices through `center`. Each axis in `axes` names a plane by the axis it holds fixed (`[0]`: the a0 slice); null is the tool's default (all three for a volume, the frame for a video). `size` is the edge of the shown box in voxels, one for all axes or one per axis; null is the tool's default. |
| `look` | `tool`, `args` (object), `text` (at most 2,000 characters) | Any other tool call that changed no mask: a montage, a 3D rendering, a projection, statistics, loading the image, saving, a prompt previewed but not sent (`args.preview` true). Shown as a label; `text` is the tool's answer, trimmed. |
| `new-object` | `object` | Starts an object. It is the open object, empty, until its commit or discard. |
| `prompt` | `object`, `tool`, `positive`, `points`, `mask` | A prompt to the segmentation model, and the open object's mask after it. `tool` is `point`, `scribble`, `box`, `lasso` or another prompt of the tool server. `points`: a point's position, a scribble's or lasso's polyline, a box's two opposite corners. |
| `undo` | `object`, `mask` | The open object's last prompt was undone; `mask` is its mask after the undo. |
| `discard` | `object`, `mask` (null) | The open object is dropped. A re-opened object (`edit`) goes back to its last commit. |
| `commit` | `object`, `id`, `confidence` (1 to 5) or null, `notes` or null, `mask` | The open object is kept with this mask under `id`. `confidence` is the agent's own rating: 1 very unsure, 5 very sure. |
| `edit` | `object`, `id`, `mask` | A committed object is re-opened to be corrected; `mask` (its committed mask) is where its prompts start. |
| `delete` | `object`, `id` | A committed object is removed. |
| `error` | `tool`, `text` (at most 500 characters) | A tool call that failed. It changed nothing. |

`look.args` is the only open object of the document: each tool has its own arguments, kept as the agent gave them.

## 4. Masks

A `Mask` is an object's whole mask after its step:

```json
{ "voxels": 1725867, "bbox": [[8, 164], [61, 330], [13, 354]], "bits": "<base64>" }
```

- `bbox` is the half-open bounding box `[[lo, hi], [lo, hi], [lo, hi]]` along a0, a1 and a2.
- `bits` holds the box's voxels in C order (a0 slowest, a2 fastest), 1 inside the mask, packed 8 per byte with the most significant bit first (numpy `packbits`), in standard base64 with padding. The last byte is padded with zeros. Its length is `ceil(Π(hi − lo) / 8)` bytes before base64.
- `voxels` is the number of 1 bits.
- An empty mask is `{ "voxels": 0, "bbox": null, "bits": "" }`.

## 5. Display state

The display state at step n is computed from steps 0 to n:

- A committed object shows the mask of its latest `commit`, until a later `delete` of its `id`, or an `edit` of it (then it is the open object).
- The open object (after `new-object` or `edit`, until `commit` or `discard`) shows the mask of its latest step that has one; after `new-object` it is empty.
- `discard` removes the open object; a re-opened one shows its last commit mask again.

Committed masks are as they were committed. A later commit that took voxels from them (the tool server's overlap `replace`: a canal inside the jawbone) does not change them in the replay; a viewer that draws one label per voxel SHOULD draw later commits over earlier ones.

## 6. Coordinates

`[a0, a1, a2]` are indices of the agent's array; integer values are voxel (pixel) centres, as in `geometry/volume-v1.md` §1.

- **Volume** (`grid.kind` `volume`): the agent's array is the series' canonical voxel grid (`geometry/volume-v1.md` §2) in C order, so `a0 = k`, `a1 = j`, `a2 = i`: voxel index `[i, j, k] = [a2, a1, a0]`, and `shape` is `[dimensions[2], dimensions[1], dimensions[0]]`. Bit `(c0, c1, c2)` of a mask's box is voxel `[bbox[2][0] + c2, bbox[1][0] + c1, bbox[0][0] + c0]`. A view's plane held at a0 is an axial plane of a typical CT; its direction is the geometry's, not assumed.
- **Video** (`grid.kind` `video`): `a0` is the frame, numbered from 0 in presentation order as in `data/entity-meta-v1` (the envelope's `frame` of masks of video frames), `a1` the row and `a2` the column of the decoded frame, so the `pixel` selector point `[x, y]` on frame `f` is `[a0, a1, a2] = [f, y, x]`. `shape` is `[frames, height, width]` of the frames the agent was given, which start at frame 0. A view of a video shows frames (planes held at a0).

## 7. Rules beyond JSON Schema

Readers SHOULD check these and refuse a document that breaks one:

1. Every step's `object` is an index of `objects`; `new-object` steps name the objects in order (the k-th `new-object` names object k).
2. `t` never decreases, and `duration` is the last step's `t` (0 without steps).
3. A mask's box lies within `grid.shape`, `lo < hi` on every axis, its bits have the length of §4, and `voxels` is their number of 1 bits.
4. A `commit`, `edit` or `delete` names the `id` of its object in `objects`.

## 8. Making a replay from an agent-reader run (informative)

The agent reader (`processors/agent-reader`, `ygg_agent_reader.replay`) builds the document from its run folder (`/state/runs/<job>/<series>/`) and attaches it to new runs; its command line converts the folders of past runs.

- `ws/log.jsonl`: every tool call of the agent's tool server in order: `time` (`HH:MM:SS`, local, logged when the call ended, wrapping at midnight), `tool`, `args`, `seconds`, `error`, `text`.
- `ws/actions.jsonl`: every mask-changing action in order: `time` (Unix, two decimals), `via` (`tool`, or `python` for the interpreter's code), `action` (`new_object`, `point`, `scribble`, `bbox`, `undo`, `discard`, `commit`, `edit_object`, `delete_object`, …), `object` (its name), `positive`, `points`, `id` (commit), `notes` (commit), `voxels`, `snapshot` (`snapshots/NNNNN.npz`). A commit's confidence is in the matching log entry's `args.confidence` (also `ws/confidence.jsonl`).
- `ws/snapshots/NNNNN.npz`: `bbox` (3 × 2), `shape` (3) and `bits` (packbits of the box), the encoding of §4 (an empty mask has the box `[[0, 0], [0, 0], [0, 0]]`).
- `transcript.jsonl`: the agent host's own log, in order but without usable times. Claude Code's stream-json: `assistant` messages with `text` and `tool_use` blocks, the tool server's tools named `mcp__…nninteractive__<tool>`. Codex's JSON lines: `item.completed` items of type `agent_message` (`text`) and `mcp_tool_call` (`server` `nninteractive`, `tool`, `arguments`).
- `trace.json`: the host, model, effort and mode.
- The grid and the default window come from the answer of the `load_image` call (`shape [axis0, axis1, axis2] = […]`, `default display window = [lo, hi]`; a video clip says `video clip:`).

Merge:

1. The log is the timeline. The transcript's tool-server calls are matched to log entries by sequence, not by position: each entry, in order, takes the earliest unmatched call near where the transcript has got to with the same tool and arguments, or else the same tool. Both orders can differ a little: a host runs parallel calls that the server logs in another order, a call the host rejects never reaches the server, and a run killed at its time limit can lose the transcript's last call. A log entry without a call keeps its step, without narration. A call without an entry is an `error` step with the host's error text, half-way between the entries around it; Codex's reads of the server's MCP resources (`list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`) are `look` steps there. A call the host saw succeed that changes a mask MUST have an entry, or the conversion is refused.
2. A log entry that changed a mask (a `new_object`, prompt, `undo`, `discard`, `commit`, `edit_object` or `delete_object` without error, not a preview, and not an `undo` with nothing to undo) is matched, in order, to the next action made through a tool; actions made by the interpreter's code belong to the `python` call they happened in. The kinds MUST agree and every action MUST be matched, or the conversion is refused.
3. `t` is the log time since the first entry's, plus a day at each midnight; an entry with an action takes the action's own time on the same clock (the log's whole second plus the action's fraction).
4. The agent's text takes the `t` of the tool call that follows it; text after the last call takes the last call's `t`.
