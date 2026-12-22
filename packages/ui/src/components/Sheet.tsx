import type { ReactNode } from "react";
import { ModalOverlay, type ModalOverlayProps, Modal as RACModal } from "react-aria-components";
import { cn, type GuideProps } from "../cn.ts";

export interface SheetProps extends Omit<ModalOverlayProps, "className" | "children">, GuideProps {
  className?: string;
  children: ReactNode;
}

/**
 * A blocking overlay anchored to the bottom edge, for panels on phones. Put a `Dialog` inside it;
 * it is dismissable by default.
 */
export function Sheet({
  className,
  children,
  "data-guide": guide,
  isDismissable = true,
  ...props
}: SheetProps) {
  return (
    <ModalOverlay
      {...props}
      isDismissable={isDismissable}
      className="fixed inset-0 z-50 flex items-end bg-ink-950/60"
    >
      <RACModal
        data-guide={guide}
        className={cn(
          "flex max-h-[85dvh] w-full flex-col overflow-auto rounded-t-panel border-t border-line bg-surface text-fg shadow-overlay outline-none",
          className,
        )}
      >
        {children}
      </RACModal>
    </ModalOverlay>
  );
}
