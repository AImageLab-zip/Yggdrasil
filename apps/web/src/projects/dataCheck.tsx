/**
 * The statement asked when a project's data leaves its members (spec §7): one checkbox beside the
 * button that shares it, for a release and for what a demo project shows its visitors. The server
 * refuses either without it, and keeps who stated which text, and when (`projects/sharing.py`).
 * A release for the project's own work is not shared: it states nothing and is marked instead.
 */
import { Badge, Button, Checkbox } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessages, FormattedMessage } from "react-intl";

/** The version of the texts below, sent with the request: a changed text is a new version. */
export const DATA_CHECK = 1;

const messages = defineMessages({
  release: {
    id: "dataCheck.release",
    defaultMessage:
      "I have checked the data in this release: no names, dates, labels or faces that identify a person, in images, reports or files.",
  },
  visitors: {
    id: "dataCheck.visitors",
    defaultMessage:
      "I have checked what visitors will see: no names, dates, labels or faces that identify a person, in images, reports or files.",
  },
  internal: {
    id: "dataCheck.internal",
    defaultMessage: "Internal, not checked: may contain personal data",
  },
  show: { id: "dataCheck.show", defaultMessage: "Show to visitors" },
  cancel: { id: "dataCheck.cancel", defaultMessage: "Cancel" },
});

export function DataCheck({
  shared,
  isSelected,
  onChange,
  isDisabled = false,
}: {
  shared: "release" | "visitors";
  isSelected: boolean;
  onChange: (stated: boolean) => void;
  isDisabled?: boolean;
}) {
  return (
    <Checkbox
      isSelected={isSelected}
      onChange={onChange}
      isDisabled={isDisabled}
      data-guide="data-check"
    >
      <FormattedMessage {...messages[shared]} />
    </Checkbox>
  );
}

/** The mark of a release made for the project's own work, wherever one is shown. */
export function InternalMark() {
  return (
    <Badge tone="warn" className="self-start" data-guide="export-internal">
      <FormattedMessage {...messages.internal} />
    </Badge>
  );
}

/** What stands between choosing to show something to a demo project's visitors and showing it. */
export function ShowToVisitors({
  onShow,
  onCancel,
  isPending,
}: {
  onShow: () => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const [stated, setStated] = useState(false);
  return (
    <div className="flex basis-full flex-col items-start gap-2" data-guide="show-to-visitors">
      <DataCheck
        shared="visitors"
        isSelected={stated}
        onChange={setStated}
        isDisabled={isPending}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          isDisabled={!stated}
          isPending={isPending}
          onPress={onShow}
          data-guide="show-to-visitors-confirm"
        >
          <FormattedMessage {...messages.show} />
        </Button>
        <Button variant="ghost" isDisabled={isPending} onPress={onCancel}>
          <FormattedMessage {...messages.cancel} />
        </Button>
      </div>
    </div>
  );
}
