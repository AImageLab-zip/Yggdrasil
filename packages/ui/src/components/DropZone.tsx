import type { ReactNode } from "react";
import {
  type DirectoryDropItem,
  type DropItem,
  type FileDropItem,
  DropZone as RACDropZone,
  type DropZoneProps as RACDropZoneProps,
} from "react-aria-components";
import { type GuideProps, withClassName } from "../cn.ts";

/** A dropped file, with its path from the dropped folder (`folder/sub/name`) or its bare name. */
export interface DroppedFile {
  readonly file: File;
  readonly path: string;
}

/** The files of dropped items, folders walked to every file inside them. */
export async function droppedFiles(items: readonly DropItem[]): Promise<DroppedFile[]> {
  const files: DroppedFile[] = [];
  async function walk(
    item: DropItem | FileDropItem | DirectoryDropItem,
    folder: string,
  ): Promise<void> {
    if (item.kind === "file") files.push({ file: await item.getFile(), path: folder + item.name });
    else if (item.kind === "directory") {
      for await (const entry of item.getEntries()) await walk(entry, `${folder}${item.name}/`);
    }
  }
  for (const item of items) await walk(item, "");
  return files;
}

export interface DropZoneProps extends Omit<RACDropZoneProps, "onDrop" | "children">, GuideProps {
  /** The dropped files, folders included. */
  onFiles: (files: DroppedFile[]) => void;
  /** What the zone shows: a prompt and buttons that open file pickers (`FileTrigger`). */
  children: ReactNode;
}

/**
 * An area that takes dropped files and folders. Keyboard and screen-reader users drop with
 * the zone's own drop button, or use the file pickers the zone holds.
 */
export function DropZone({ onFiles, children, className, ...props }: DropZoneProps) {
  return (
    <RACDropZone
      {...props}
      onDrop={async (event) => onFiles(await droppedFiles(event.items))}
      className={withClassName(
        className,
        "flex flex-col items-center justify-center gap-3 rounded-panel border border-dashed border-line-strong bg-surface p-6 text-center text-sm text-fg-muted outline-none transition-colors data-drop-target:border-signal-600 data-drop-target:bg-subtle data-focus-visible:focus-ring",
      )}
    >
      {children}
    </RACDropZone>
  );
}
