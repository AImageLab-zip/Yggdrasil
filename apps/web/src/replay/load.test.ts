// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { OpenedAnnotation } from "../annotate/api.ts";
import { REPLAY_MEDIA_TYPE, ReplayFormatError } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";
import { decodeReplay, gunzip, replayFiles } from "./load.ts";

async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }).pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("decodeReplay", () => {
  it("gunzips and parses a replay file", async () => {
    const doc = await decodeReplay(await gzip(json(syntheticReplay())));
    expect(doc.steps).toHaveLength(15);
  });

  it("refuses what is not a gzipped replay", async () => {
    await expect(decodeReplay(json(syntheticReplay()))).rejects.toThrow(ReplayFormatError);
    await expect(decodeReplay(await gzip(new TextEncoder().encode("{")))).rejects.toThrow(/json/);
    await expect(
      decodeReplay(await gzip(json({ ...syntheticReplay(), format: "other" }))),
    ).rejects.toThrow(/format/);
  });

  it("stops at its size limit", async () => {
    const big = await gzip(new Uint8Array(4096));
    await expect(gunzip(big, 1000)).rejects.toThrow("too-large");
    expect((await gunzip(big)).length).toBe(4096);
  });
});

describe("replayFiles", () => {
  const series = "01890000-0000-7000-8000-0000000000aa";
  const file = (asset: string, mediaType: string) => ({ asset, name: "f", mediaType, size: 1 });
  const annotation = (
    id: string,
    target: { kind: string; id: string },
    files: unknown[],
    modified: string,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      row: {
        id,
        type: "ygg.attachment.file@1",
        target,
        deletedAt: null,
        modified,
        ...extra,
      },
      body: { files },
    }) as unknown as OpenedAnnotation;

  it("lists the series' replay attachments, newest first, whatever the task", () => {
    const found = replayFiles(
      [
        annotation(
          "a",
          { kind: "series", id: series },
          [file("1", REPLAY_MEDIA_TYPE), file("2", "application/json")],
          "2026-12-01T00:00:00Z",
        ),
        annotation(
          "b",
          { kind: "series", id: series },
          [file("3", REPLAY_MEDIA_TYPE)],
          "2026-12-02T00:00:00Z",
        ),
        annotation("c", { kind: "series", id: "other" }, [file("4", REPLAY_MEDIA_TYPE)], "x"),
        annotation("d", { kind: "series", id: series }, [file("5", REPLAY_MEDIA_TYPE)], "x", {
          deletedAt: "2026-12-03T00:00:00Z",
        }),
        annotation("e", { kind: "series", id: series }, [file("6", REPLAY_MEDIA_TYPE)], "x", {
          type: "ygg.value.text@1",
        }),
      ],
      series,
    );
    expect(found.map(({ annotationId, file }) => [annotationId, file.asset])).toEqual([
      ["b", "3"],
      ["a", "1"],
    ]);
    expect(replayFiles(undefined, series)).toEqual([]);
    expect(replayFiles([], undefined)).toEqual([]);
  });
});
