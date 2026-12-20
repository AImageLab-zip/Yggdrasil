import { IconButton, Kbd, Modal } from "@yggdrasil/ui";
import { X } from "lucide-react";
import { Fragment } from "react";
import { Heading, Dialog as RACDialog } from "react-aria-components";
import { defineMessages, FormattedMessage, type IntlShape, useIntl } from "react-intl";
import { useShell, useShortcutList } from "./context.ts";
import { type NamedKey, parseKeys, type Shortcut } from "./shortcuts.ts";

const messages = defineMessages({
  title: { id: "viewerShell.cheatSheet.title", defaultMessage: "Keyboard shortcuts" },
  close: { id: "viewerShell.cheatSheet.close", defaultMessage: "Close" },
  none: { id: "viewerShell.cheatSheet.none", defaultMessage: "No shortcuts." },
  plus: { id: "viewerShell.cheatSheet.plus", defaultMessage: "+" },
  ctrl: { id: "viewerShell.key.ctrl", defaultMessage: "Ctrl" },
  cmd: { id: "viewerShell.key.cmd", defaultMessage: "⌘" },
  alt: { id: "viewerShell.key.alt", defaultMessage: "Alt" },
  option: { id: "viewerShell.key.option", defaultMessage: "⌥" },
  shift: { id: "viewerShell.key.shift", defaultMessage: "Shift" },
});

const named = defineMessages<NamedKey>({
  escape: { id: "viewerShell.key.escape", defaultMessage: "Esc" },
  enter: { id: "viewerShell.key.enter", defaultMessage: "Enter" },
  space: { id: "viewerShell.key.space", defaultMessage: "Space" },
  tab: { id: "viewerShell.key.tab", defaultMessage: "Tab" },
  backspace: { id: "viewerShell.key.backspace", defaultMessage: "Backspace" },
  delete: { id: "viewerShell.key.delete", defaultMessage: "Delete" },
  home: { id: "viewerShell.key.home", defaultMessage: "Home" },
  end: { id: "viewerShell.key.end", defaultMessage: "End" },
  pageup: { id: "viewerShell.key.pageUp", defaultMessage: "Page Up" },
  pagedown: { id: "viewerShell.key.pageDown", defaultMessage: "Page Down" },
  arrowup: { id: "viewerShell.key.arrowUp", defaultMessage: "↑" },
  arrowdown: { id: "viewerShell.key.arrowDown", defaultMessage: "↓" },
  arrowleft: { id: "viewerShell.key.arrowLeft", defaultMessage: "←" },
  arrowright: { id: "viewerShell.key.arrowRight", defaultMessage: "→" },
});

/** The keys of a shortcut as the platform names them: `["Ctrl", "Shift", "Z"]`. */
export function keyLabels(intl: IntlShape, keys: string, apple: boolean): string[] {
  const { modifiers, key } = parseKeys(keys);
  const modifierNames = {
    mod: apple ? messages.cmd : messages.ctrl,
    alt: apple ? messages.option : messages.alt,
    shift: messages.shift,
  };
  const keyName = key in named ? intl.formatMessage(named[key as NamedKey]) : key.toUpperCase();
  return [...modifiers.map((m) => intl.formatMessage(modifierNames[m])), keyName];
}

function groups(shortcuts: readonly Shortcut[]): [string, Shortcut[]][] {
  const byGroup = new Map<string, Shortcut[]>();
  for (const shortcut of shortcuts) {
    byGroup.set(shortcut.group, [...(byGroup.get(shortcut.group) ?? []), shortcut]);
  }
  return [...byGroup];
}

/** The `?` cheat sheet: every registered shortcut, by group in columns, in registration order. */
export function CheatSheet({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const intl = useIntl();
  const { shortcuts } = useShell();
  const list = useShortcutList();
  const title = intl.formatMessage(messages.title);
  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className="max-w-[58rem]"
      data-guide="shortcut-cheat-sheet"
    >
      <RACDialog aria-label={title} className="flex flex-col gap-2 px-5 pt-4 pb-5 outline-none">
        {({ close }) => (
          <>
            <div className="flex items-center gap-3">
              <Heading slot="title" className="min-w-0 flex-1 truncate text-base font-semibold">
                {title}
              </Heading>
              <Kbd aria-hidden>{intl.formatMessage(named.escape)}</Kbd>
              <IconButton icon={X} label={intl.formatMessage(messages.close)} onPress={close} />
            </div>
            {list.length === 0 && (
              <p className="text-sm text-fg-muted">
                <FormattedMessage {...messages.none} />
              </p>
            )}
            {/* A long list scrolls; keyboard users scroll it once it has the focus. */}
            <section
              aria-label={title}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be focusable.
              tabIndex={0}
              className="max-h-[70dvh] columns-1 gap-7 overflow-auto rounded-control outline-none focus-visible:focus-ring sm:columns-2 lg:columns-3"
            >
              {groups(list).map(([group, items]) => (
                <section key={group} className="break-inside-avoid pb-3">
                  <h3 className="flex h-8 items-end truncate pb-1.5 text-xs font-semibold tracking-wider text-fg-muted uppercase">
                    {group}
                  </h3>
                  <dl className="flex flex-col">
                    {items.map((shortcut) => (
                      <div
                        key={shortcut.id}
                        className="flex h-7 items-center justify-between gap-3 border-b border-line text-dense"
                        data-guide={`shortcut-${shortcut.id}`}
                      >
                        <dt className="min-w-0 truncate text-fg-muted" title={shortcut.label}>
                          {shortcut.label}
                        </dt>
                        <dd className="flex shrink-0 items-center gap-0.5 text-xs text-fg-muted">
                          {keyLabels(intl, shortcut.keys, shortcuts.apple).map((label, i) => (
                            <Fragment key={label}>
                              {i > 0 && (
                                <span className="sr-only">
                                  <FormattedMessage {...messages.plus} />
                                </span>
                              )}
                              <Kbd className="h-[1.125rem] min-w-[1.125rem] text-xs">{label}</Kbd>
                            </Fragment>
                          ))}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </section>
          </>
        )}
      </RACDialog>
    </Modal>
  );
}
