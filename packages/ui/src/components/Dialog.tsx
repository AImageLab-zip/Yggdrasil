import type { ReactNode } from "react";
import {
  Heading,
  ModalOverlay,
  type ModalOverlayProps,
  Dialog as RACDialog,
  type DialogProps as RACDialogProps,
  Modal as RACModal,
} from "react-aria-components";
import { cn, type GuideProps } from "../cn.ts";
import { overlayClasses } from "./fields.ts";

export { DialogTrigger } from "react-aria-components";

export interface ModalProps extends Omit<ModalOverlayProps, "className" | "children">, GuideProps {
  className?: string;
  children: ReactNode;
}

/** A centred, blocking overlay. Put a `Dialog` inside it. */
export function Modal({ className, children, "data-guide": guide, ...props }: ModalProps) {
  return (
    <ModalOverlay
      {...props}
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-950/60 p-4"
    >
      <RACModal data-guide={guide} className={cn(overlayClasses, "w-full max-w-md", className)}>
        {children}
      </RACModal>
    </ModalOverlay>
  );
}

export interface DialogProps extends Omit<RACDialogProps, "className" | "children">, GuideProps {
  title: string;
  className?: string;
  children: ReactNode | ((opts: { close: () => void }) => ReactNode);
}

export function Dialog({ title, className, children, ...props }: DialogProps) {
  return (
    <RACDialog {...props} className={cn("flex flex-col gap-4 p-4 outline-none", className)}>
      {(opts) => (
        <>
          <Heading slot="title" className="text-base font-semibold">
            {title}
          </Heading>
          {typeof children === "function" ? children(opts) : children}
        </>
      )}
    </RACDialog>
  );
}
