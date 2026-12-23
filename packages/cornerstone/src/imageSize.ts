/** How large an image a browser shows (`largeImage.ts`). No dependencies: the decoders use it. */

/** The most pixels an image is shown with: what a browser's canvas holds, 16384 × 16384. */
export const MAX_IMAGE_PIXELS = 2 ** 28;
/** The longest side: a mask's NIfTI file states its size in signed 16 bits. */
export const MAX_IMAGE_SIDE = 2 ** 15 - 1;

/** An image no browser shows: more pixels, or a longer side, than the limits above. */
export class ImageTooLargeError extends Error {
  readonly code = "too-large";
  constructor(width: number, height: number) {
    super(`a ${width} × ${height} image is larger than a browser shows`);
    this.name = "ImageTooLargeError";
  }
}

export function checkImageSize(width: number, height: number): void {
  if (width * height > MAX_IMAGE_PIXELS || Math.max(width, height) > MAX_IMAGE_SIDE) {
    throw new ImageTooLargeError(width, height);
  }
}
