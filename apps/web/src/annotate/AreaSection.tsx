/**
 * What a task's card says about the area to annotate (`area.ts`): that only the area counts, with
 * a zoom to it and a switch that hides it for a moment; that the image is not ready while its area
 * is not drawn; and, on the task that draws it, which tasks it limits.
 */
import type { Task } from "@yggdrasil/specs";
import { Button } from "@yggdrasil/ui";
import { ToolAction, ToolButton } from "@yggdrasil/viewer-shell";
import { Crop, Eye, EyeOff, ScanSearch } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { WorkspaceArea } from "./area.ts";
import { PanelNote, PanelSection } from "./PanelSection.tsx";

export const areaMessages = defineMessages({
  title: { id: "area.title", defaultMessage: "Area" },
  only: { id: "area.only", defaultMessage: "Annotate only inside the area." },
  zoom: { id: "area.zoom", defaultMessage: "Zoom to the area" },
  show: { id: "area.show", defaultMessage: "Show the area" },
  hidden: {
    id: "area.hidden",
    defaultMessage: "Hidden until you press again or open another image.",
  },
  notReady: {
    id: "area.notReady",
    defaultMessage: "Not ready to annotate: the area of this image is not drawn yet.",
  },
  draw: { id: "area.draw", defaultMessage: "Draw the area" },
});
const outsideMessage = defineMessage<{ count: number }>({
  id: "area.outsideCount",
  defaultMessage:
    "{count, plural, one {# shape lies outside it} other {# shapes lie outside it}}: kept, not needed.",
});
const limitsMessage = defineMessage<{ tasks: string }>({
  id: "area.limits",
  defaultMessage: "In {tasks}, only what you draw here is annotated.",
});

/** The shortcuts of the area, registered by the task panel. */
export const AREA_TOGGLE = "tasks.area";
export const AREA_ZOOM = "tasks.area-zoom";

export function AreaSection({
  area,
  drawn,
  outside,
  onDraw,
}: {
  area: Pick<WorkspaceArea, "shown" | "setShown" | "frame">;
  /** The image has its area. */
  drawn: boolean;
  /** How many of the reader's shapes lie wholly outside it. */
  outside: number;
  /** Opens the task that draws it; absent for who does not. */
  onDraw?: (() => void) | undefined;
}) {
  const intl = useIntl();
  return (
    <PanelSection
      title={intl.formatMessage(areaMessages.title)}
      icon={Crop}
      data-guide="area-section"
      actions={
        drawn && (
          <>
            <ToolAction
              icon={ScanSearch}
              label={intl.formatMessage(areaMessages.zoom)}
              shortcut={AREA_ZOOM}
              placement="start"
              className="size-6.5 [&_svg]:size-3.5"
              onPress={area.frame}
              data-guide="area-zoom"
            />
            <ToolButton
              icon={area.shown ? Eye : EyeOff}
              label={intl.formatMessage(areaMessages.show)}
              shortcut={AREA_TOGGLE}
              placement="start"
              className="size-6.5 [&_svg]:size-3.5"
              {...(!area.shown && { note: intl.formatMessage(areaMessages.hidden) })}
              isSelected={area.shown}
              onChange={area.setShown}
              data-guide="area-toggle"
            />
          </>
        )
      }
    >
      {drawn ? (
        <PanelNote data-guide="area-only">{intl.formatMessage(areaMessages.only)}</PanelNote>
      ) : (
        <PanelNote tone="warn" data-guide="area-not-ready">
          {intl.formatMessage(areaMessages.notReady)}
        </PanelNote>
      )}
      {drawn && outside > 0 && (
        <PanelNote data-guide="area-outside">
          {intl.formatMessage(outsideMessage, { count: outside })}
        </PanelNote>
      )}
      {!drawn && onDraw && (
        <div className="flex px-3 py-1">
          <Button onPress={onDraw} data-guide="area-draw">
            <FormattedMessage {...areaMessages.draw} />
          </Button>
        </div>
      )}
    </PanelSection>
  );
}

/** On the task that draws the area: which tasks are annotated only inside it. */
export function AreaLimits({
  tasks,
  taskName,
}: {
  tasks: readonly Task[];
  taskName: (task: Task) => string;
}) {
  const intl = useIntl();
  return (
    <PanelSection title={intl.formatMessage(areaMessages.title)} icon={Crop}>
      <PanelNote data-guide="area-limits">
        {intl.formatMessage(limitsMessage, {
          tasks: intl.formatList(tasks.map(taskName), { type: "conjunction" }),
        })}
      </PanelNote>
    </PanelSection>
  );
}
