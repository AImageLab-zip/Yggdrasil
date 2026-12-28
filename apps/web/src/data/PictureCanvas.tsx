import { useEffect, useRef, useState } from "react";
import type { Part } from "./coveredThumbnail.ts";
import { drawPicture, type Picture } from "./pictures.ts";

export interface PictureCanvasProps {
  readonly picture: Picture;
  /** The covered parts, painted black over it; `all`: a black square, and the picture not drawn. */
  readonly covers?: readonly Part[] | "all";
  /** The longest side drawn, in canvas pixels. */
  readonly maxSide?: number;
  /** The picture's text alternative; without one the canvas is decorative. */
  readonly label?: string;
  readonly className?: string;
  readonly "data-guide"?: string;
}

/**
 * A decrypted picture drawn on a canvas (`drawPicture`). `data-state` is `drawn` once it shows,
 * `failed` when this browser cannot decode it.
 */
export function PictureCanvas({
  picture,
  covers,
  maxSide,
  label,
  className,
  "data-guide": guide,
}: PictureCanvasProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"drawing" | "drawn" | "failed">("drawing");
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let live = true;
    setState("drawing");
    if (covers === "all") {
      canvas.width = 1;
      canvas.height = 1;
      canvas.getContext("2d")?.fillRect(0, 0, 1, 1);
      setState("drawn");
      return;
    }
    drawPicture(canvas, picture, maxSide).then(
      () => {
        const context = covers?.length ? canvas.getContext("2d") : null;
        if (context) context.fillStyle = "#000";
        for (const { x, y, width, height } of covers ?? []) {
          // Outward to whole pixels: a part in the middle of one covers it.
          const [left, top] = [Math.floor(x * canvas.width), Math.floor(y * canvas.height)];
          context?.fillRect(
            left,
            top,
            Math.ceil((x + width) * canvas.width) - left,
            Math.ceil((y + height) * canvas.height) - top,
          );
        }
        if (live) setState("drawn");
      },
      () => live && setState("failed"),
    );
    return () => {
      live = false;
    };
  }, [picture, covers, maxSide]);
  return (
    <canvas
      ref={ref}
      className={className}
      data-state={state}
      data-guide={guide}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
