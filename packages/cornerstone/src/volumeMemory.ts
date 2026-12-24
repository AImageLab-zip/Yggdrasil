/**
 * How much memory the open volumes take, and what Cornerstone's cache may hold beside them.
 *
 * Cornerstone counts a volume's slices as images of one cache and refuses a volume larger than that
 * cache, whatever the machine has free. A volume on screen cannot be evicted, so it does not share
 * the images' limit: the cache grows by each volume held (`holdVolume`) and shrinks when it goes
 * (`letGoVolume`), and the images of series no viewer holds stay within `CACHE_BYTES`. The held
 * volumes have a limit of their own, past which another is refused with a sentence rather than
 * the tab ending. Masks are the host's buffers and the texture is the graphics card's: neither is
 * in the cache, and the limit leaves room for them.
 */
import { cache } from "@cornerstonejs/core";
import { CACHE_BYTES } from "./largeImage.ts";

const GIB = 2 ** 30;

/** What the volumes on screen may take together: three of 801³ voxels of 16 bits. */
export const MAX_HELD_BYTES = 3 * GIB;

/**
 * {@link MAX_HELD_BYTES}, less on a device with little memory (`navigator.deviceMemory`, in GiB,
 * which Chromium alone tells): a tablet's tab ends well before 3 GiB.
 */
export function heldLimit(
  deviceMemory = (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory,
): number {
  return Math.min(MAX_HELD_BYTES, deviceMemory ? (deviceMemory * GIB * 3) / 8 : MAX_HELD_BYTES);
}

const held = new Map<string, number>();

const total = () => [...held.values()].reduce((sum, bytes) => sum + bytes, 0);

const resizeCache = () => cache.setMaxCacheSize(CACHE_BYTES + total());

/**
 * Makes room for volume `id`'s `bytes` (again with another size once it is known). False, and
 * nothing held for it, when the volumes on screen leave no room.
 */
export function holdVolume(id: string, bytes: number): boolean {
  held.delete(id);
  const fits = total() + bytes <= heldLimit();
  if (fits) held.set(id, bytes);
  resizeCache();
  return fits;
}

/** Volume `id` is out of the cache: its room goes. */
export function letGoVolume(id: string): void {
  if (held.delete(id)) resizeCache();
}

let volumeSide: number | undefined;

/** The most voxels along one side the graphics card draws; WebGL shows a larger volume black. */
export function maxVolumeSide(): number {
  if (volumeSide === undefined) {
    const gl = document.createElement("canvas").getContext("webgl2");
    volumeSide =
      (gl && Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE))) || Number.POSITIVE_INFINITY;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return volumeSide;
}

/** A volume's texture: the parts of vtk.js' used here. */
interface VolumeTexture {
  get(...names: string[]): {
    context?: WebGL2RenderingContext | null;
    handle?: WebGLTexture | 0 | null;
    _openGLRenderWindow?: unknown;
  };
  releaseGraphicsResources(window: unknown): void;
}

const textureOf = (volumeId: string) =>
  (cache.getVolume(volumeId) as { vtkOpenGLTexture?: VolumeTexture } | undefined)?.vtkOpenGLTexture;

/**
 * Why a volume just drawn is not on the graphics card, where the views would show it black or one
 * grey: no `memory` for it (WebGL's error flag says, or the context is lost), or a texture larger
 * than the `graphics` card or the browser takes. Chromium refuses one of more than 1 GiB, whatever
 * its sides, with an error any other mistake may leave: the texture itself tells, by having no
 * storage. Undefined when it is there.
 */
export function textureFailure(volumeId: string): "memory" | "graphics" | undefined {
  const { context: gl, handle } = textureOf(volumeId)?.get("context", "handle") ?? {};
  if (!gl) return undefined;
  if (gl.isContextLost()) return "memory";
  let refused = false;
  // Each kind of error is told once, in any order; there are at most five.
  for (let n = 0; n < 8; n++) {
    const error = gl.getError();
    if (error === gl.OUT_OF_MEMORY) return "memory";
    if (error === gl.NO_ERROR) break;
    refused ||= error === gl.INVALID_OPERATION || error === gl.INVALID_VALUE;
  }
  if (!refused || !handle) return undefined;
  const bound = gl.getParameter(gl.TEXTURE_BINDING_3D) as WebGLTexture | null;
  gl.bindTexture(gl.TEXTURE_3D, handle);
  const stored = gl.getTexParameter(gl.TEXTURE_3D, gl.TEXTURE_IMMUTABLE_FORMAT);
  gl.bindTexture(gl.TEXTURE_3D, bound);
  return stored ? undefined : "graphics";
}

/**
 * The call that frees a volume's texture, once no view draws it. Cornerstone leaves that to garbage
 * collection, which does not see how large a texture is: the last patients' would add up.
 */
export function textureRelease(volumeId: string): () => void {
  const texture = textureOf(volumeId);
  return () => {
    const window = texture?.get("_openGLRenderWindow")._openGLRenderWindow;
    if (window) texture.releaseGraphicsResources(window);
  };
}
