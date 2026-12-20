/**
 * Sample series for the wizard's workspace preview (spec §11): what each modality plugin
 * declares with `previewSamples`, as viewer data. Plugins make their samples in the page;
 * no project data is read and nothing here comes from a patient. The bytes stay in memory, as the
 * viewers expect of every plaintext (never a Blob or an object URL).
 */
import type { ModalityPlugin, PreviewSequence, ViewerData } from "@yggdrasil/plugin-api";

/** A sample series for an entry: its viewer data, and the sequence it stands for. */
export interface SampleSeries {
  readonly id: string;
  /** The entry's sequence it stands for, when the entry has sequences. */
  readonly sequence?: string;
  readonly data: ViewerData;
}

const ids = new Map<string, string>();
/** A stable UUID per sample, for the `ygg:` loader's image IDs. */
function sampleId(key: string): string {
  let id = ids.get(key);
  if (!id) {
    id = crypto.randomUUID();
    ids.set(key, id);
  }
  return id;
}

/** Sample bytes by plugin and asset key, made once per page. */
const cache = new Map<string, Uint8Array<ArrayBuffer>>();

function bytesOf(key: string, make: () => Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  let bytes = cache.get(key);
  if (!bytes) {
    bytes = make();
    cache.set(key, bytes);
  }
  return bytes;
}

/**
 * The sample series of a modality entry of `plugin` (its ID `pluginId`), as the plugin declares
 * them; none when it declares none.
 */
export function sampleSeries(
  pluginId: string,
  plugin: ModalityPlugin | undefined,
  sequences: readonly PreviewSequence[],
): SampleSeries[] {
  return (plugin?.previewSamples?.(sequences) ?? []).map((series) => {
    // Made now: viewers that read by range (videos, slides) need the size first.
    const assets = series.assets.map((asset) => ({
      ...asset,
      id: sampleId(`${pluginId}|asset|${asset.key}`),
      size: bytesOf(`${pluginId}|${asset.key}`, asset.bytes).length,
    }));
    return {
      id: sampleId(`${pluginId}|series|${series.key}`),
      ...(series.sequence !== undefined && { sequence: series.sequence }),
      data: {
        assets: assets.map(({ id, meta, size }) => ({ id, meta, size })),
        read: (assetId, start, end) => {
          const asset = assets.find(({ id }) => id === assetId);
          if (!asset) return Promise.reject(new Error(`no sample asset ${assetId}`));
          const all = bytesOf(`${pluginId}|${asset.key}`, asset.bytes);
          return Promise.resolve(all.slice(start ?? 0, end ?? all.length));
        },
      },
    };
  });
}
