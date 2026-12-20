/** @jsxImportSource @yggdrasil/plugin-api */
/**
 * The photo set's viewer (layout `single`): one photo of the series at a time, turned upright by
 * its EXIF orientation, with previous and next buttons when the series holds several.
 *
 * The built-in 2D image viewer is the app's (`@yggdrasil/cornerstone`), which the host does not
 * give catalog plugins, so this viewer is the plugin's own. Plaintext never becomes a Blob or a
 * URL (`<img>` and `createImageBitmap` would need one): WebCodecs' `ImageDecoder` decodes the
 * bytes the host read, and the frame is drawn on a canvas.
 */
import type { ViewerAsset, ViewerProps } from "@yggdrasil/plugin-api";
import { host } from "@yggdrasil/plugin-api/author";
import { useT } from "../i18n.ts";
import { messages } from "../messages.ts";
import { orientationTransform } from "./orientation.ts";

export { orientationTransform } from "./orientation.ts";

type Status = "decoding" | "shown" | "no-decoder" | "failed";

/** Decodes `asset` and draws it on `canvas`. */
async function draw(
  canvas: HTMLCanvasElement,
  asset: ViewerAsset,
  read: ViewerProps["read"],
): Promise<Status> {
  if (typeof ImageDecoder === "undefined") return "no-decoder";
  const bytes = await read(asset.id);
  const decoder = new ImageDecoder({ data: bytes, type: asset.meta.mediaType });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      const { matrix, width, height } = orientationTransform(
        asset.meta.image?.orientation ?? 1,
        image.displayWidth,
        image.displayHeight,
      );
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return "failed";
      context.setTransform(...matrix);
      context.drawImage(image, 0, 0);
      return "shown";
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

export function PhotoViewer({ assets, read }: ViewerProps) {
  const { react, ui } = host();
  const { t } = useT();
  const [index, setIndex] = react.useState(0);
  const [status, setStatus] = react.useState<Status>("decoding");
  const canvas = react.useRef<HTMLCanvasElement>(null);
  const asset = assets[Math.min(index, assets.length - 1)];

  react.useEffect(() => {
    const target = canvas.current;
    if (!asset || !target) return;
    let current = true;
    setStatus("decoding");
    draw(target, asset, read).then(
      (next) => current && setStatus(next),
      () => current && setStatus("failed"),
    );
    return () => {
      current = false;
    };
  }, [asset, read]);

  if (!asset) {
    return <p style={{ padding: "1rem", color: "var(--ygg-fg-muted)" }}>{t(messages.empty)}</p>;
  }
  const notice =
    status === "decoding"
      ? messages.decoding
      : status === "no-decoder"
        ? messages.noDecoder
        : status === "failed"
          ? messages.decodeFailed
          : undefined;
  return (
    <div
      data-guide="dental-photo-viewer"
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "0.5rem",
        blockSize: "100%",
        inlineSize: "100%",
        background: "var(--ygg-ink-950)",
        color: "#e6ebea",
      }}
    >
      <canvas
        ref={canvas}
        role="img"
        aria-label={t(messages.photo, { index: index + 1, count: assets.length })}
        style={{
          maxInlineSize: "100%",
          maxBlockSize: assets.length > 1 ? "calc(100% - 3rem)" : "100%",
          objectFit: "contain",
          visibility: status === "shown" ? "visible" : "hidden",
        }}
      />
      {notice && (
        <p role="status" style={{ position: "absolute", padding: "1rem", textAlign: "center" }}>
          {t(notice)}
        </p>
      )}
      {assets.length > 1 && (
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <ui.Button isDisabled={index === 0} onPress={() => setIndex(index - 1)}>
            {t(messages.previous)}
          </ui.Button>
          <span>
            {index + 1} / {assets.length}
          </span>
          <ui.Button isDisabled={index >= assets.length - 1} onPress={() => setIndex(index + 1)}>
            {t(messages.next)}
          </ui.Button>
        </div>
      )}
    </div>
  );
}
