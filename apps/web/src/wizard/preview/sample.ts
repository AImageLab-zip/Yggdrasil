/**
 * Sample series for the wizard's workspace preview (spec §11): what each modality plugin
 * declares with `previewSamples`, as viewer data. Built-in plugins ship real images from public
 * datasets, credited with each series (`PreviewCredit`); a plugin may also make its own in the
 * page. No project data is read and nothing here comes from a project's patients. The bytes are
 * loaded once per page, when a preview first shows the series, and stay in memory, as the viewers
 * expect of every plaintext (never a Blob or an object URL).
 */
import type {
  ModalityPlugin,
  PreviewCredit,
  PreviewEntry,
  PreviewSequence,
  PreviewSeries,
  ViewerData,
} from "@yggdrasil/plugin-api";

/** A sample series for an entry, described: what it stands for, without its bytes. */
export interface SampleSource {
  readonly id: string;
  /** The entry's sequence it stands for, when the entry has sequences. */
  readonly sequence?: string;
  /** Where its images come from; none for images the plugin made. */
  readonly credit?: PreviewCredit;
  readonly series: PreviewSeries;
}

/** A sample series for an entry, loaded: its viewer data, and the sequence it stands for. */
export interface SampleSeries {
  readonly id: string;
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

/** Sample bytes by plugin and asset key, loaded once per page (again after a failure). */
const cache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();

function bytesOf(
  key: string,
  make: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>,
): Promise<Uint8Array<ArrayBuffer>> {
  let bytes = cache.get(key);
  if (!bytes) {
    bytes = Promise.resolve().then(make);
    cache.set(key, bytes);
    bytes.catch(() => cache.delete(key));
  }
  return bytes;
}

/**
 * The sample series of a modality entry of `plugin` (its ID `pluginId`), as the plugin declares
 * them, without loading them; none when it declares none.
 */
export function sampleSources(
  pluginId: string,
  plugin: ModalityPlugin | undefined,
  sequences: readonly PreviewSequence[],
  entry: PreviewEntry,
): SampleSource[] {
  return (plugin?.previewSamples?.(sequences, entry) ?? []).map((series) => ({
    id: sampleId(`${pluginId}|series|${series.key}`),
    ...(series.sequence !== undefined && { sequence: series.sequence }),
    ...(series.credit && { credit: series.credit }),
    series,
  }));
}

/** The different credits of an entry's samples, in order (four sequences of one study: one). */
export function sampleCredits(sources: readonly SampleSource[]): PreviewCredit[] {
  const seen = new Map<string, PreviewCredit>();
  for (const { credit } of sources) {
    if (credit && !seen.has(credit.url)) seen.set(credit.url, credit);
  }
  return [...seen.values()];
}

/** The samples' bytes, loaded (from memory after the first time), as viewer data. */
export async function loadSamples(
  pluginId: string,
  sources: readonly SampleSource[],
): Promise<SampleSeries[]> {
  return Promise.all(
    sources.map(async ({ id, sequence, series }) => {
      // All of each asset now: viewers that read by range (videos, slides) need the size first.
      const assets = await Promise.all(
        series.assets.map(async (asset) => {
          const bytes = await bytesOf(`${pluginId}|${asset.key}`, asset.bytes);
          return { id: sampleId(`${pluginId}|asset|${asset.key}`), meta: asset.meta, bytes };
        }),
      );
      const data: ViewerData = {
        assets: assets.map(({ id, meta, bytes }) => ({ id, meta, size: bytes.length })),
        read: (assetId, start, end) => {
          const asset = assets.find((candidate) => candidate.id === assetId);
          if (!asset) return Promise.reject(new Error(`no sample asset ${assetId}`));
          return Promise.resolve(asset.bytes.slice(start ?? 0, end ?? asset.bytes.length));
        },
      };
      return { id, ...(sequence !== undefined && { sequence }), data };
    }),
  );
}
