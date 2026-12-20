/**
 * Active accounts by weekday and hour, in the viewer's time zone: one sequential ash ramp (the
 * console's chart hue from 3:1 against the surface; zero is the neutral subtle fill), darker (in dark mode, brighter) for
 * busier, a legend, a hover and keyboard readout, and a table view (dataviz rules, as charts.tsx).
 */
import { Button, Cell, Column, Row, Table, TableBody, TableHeader } from "@yggdrasil/ui";
import { Table2 } from "lucide-react";
import { type KeyboardEvent, useId, useMemo, useState } from "react";
import { useLocale } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { step, type WeeklyPattern, weekdayOrder } from "./activity.ts";

const messages = defineMessages({
  showTable: { id: "admin.chart.showTable", defaultMessage: "Show as table" },
  hideTable: { id: "admin.chart.hideTable", defaultMessage: "Hide table" },
  day: { id: "admin.heatmap.day", defaultMessage: "Weekday" },
  hour: { id: "admin.heatmap.hour", defaultMessage: "Hour" },
  average: { id: "admin.heatmap.average", defaultMessage: "Accounts on average" },
  none: { id: "admin.heatmap.none", defaultMessage: "No activity recorded yet." },
  sparseNote: {
    id: "admin.heatmap.sparseNote",
    defaultMessage: "Hours without activity are left out.",
  },
  fewer: { id: "admin.heatmap.fewer", defaultMessage: "Fewer" },
  more: { id: "admin.heatmap.more", defaultMessage: "More" },
});

const summaryMessage = defineMessage<{ weeks: number; zone: string }>({
  id: "admin.heatmap.summary",
  defaultMessage:
    "Average active accounts per hour, {weeks, plural, one {# week} other {# weeks}} ({zone}).",
});

const readoutMessage = defineMessage<{ day: string; from: string; to: string; average: string }>({
  id: "admin.heatmap.readout",
  defaultMessage: "{day} {from}–{to}: {average} accounts on average",
});

const busiestMessage = defineMessage<{ slot: string }>({
  id: "admin.heatmap.busiest",
  defaultMessage: "Busiest: {slot}.",
});

const maxMessage = defineMessage<{ max: string }>({
  id: "admin.heatmap.max",
  defaultMessage: "{max} accounts",
});

/**
 * Fill of each step: 0 (none), then the ash ramp away from the surface. The lowest step, signal-400,
 * is 3:1 against the surface in both themes, so it never reads as an empty hour.
 */
const FILLS = [
  "bg-subtle",
  "bg-signal-400",
  "bg-signal-500",
  "bg-signal-600",
  "bg-signal-700",
  "bg-signal-800",
];

/** A day of the week (`Date.getDay()`), named in the locale. */
function weekdayName(intl: IntlShape, day: number, weekday: "long" | "short"): string {
  // 4 January 2026 was a Sunday.
  // date: own format (the heat map's axes: weekdays and hours)
  return intl.formatDate(new Date(2026, 0, 4 + day, 12), { weekday });
}

/** An hour on the axis: "6 AM", "18". */
function axisLabel(intl: IntlShape, hour: number): string {
  // date: own format (an axis hour)
  return intl.formatTime(new Date(2026, 0, 4, hour), { hour: "numeric" });
}

function hourLabel(intl: IntlShape, hour: number): string {
  // date: own format (an hour of the heat map)
  return intl.formatTime(new Date(2026, 0, 4, hour), { hour: "2-digit", minute: "2-digit" });
}

export function slotText(intl: IntlShape, day: number, hour: number, average: number): string {
  return intl.formatMessage(readoutMessage, {
    day: weekdayName(intl, day, "long"),
    from: hourLabel(intl, hour),
    to: hourLabel(intl, (hour + 1) % 24),
    average: intl.formatNumber(average, { maximumFractionDigits: 1 }),
  });
}

export function WeeklyHeatmap({
  title,
  pattern,
  guide,
  hideTitle = false,
}: {
  title: string;
  pattern: WeeklyPattern;
  guide: string;
  /** The title for screen readers only (a panel's heading already shows it). */
  hideTitle?: boolean;
}) {
  const intl = useIntl();
  const { direction } = useLocale();
  const titleId = useId();
  const summaryId = useId();
  const days = useMemo(() => weekdayOrder(intl.locale), [intl.locale]);
  const [active, setActive] = useState<{ row: number; hour: number } | null>(null);
  const [table, setTable] = useState(false);
  const value = (row: number, hour: number) => pattern.average[days[row] ?? 0]?.[hour] ?? 0;
  const max = Math.max(0, ...pattern.average.flat());
  const busiest = useMemo(() => {
    let best: { row: number; hour: number; value: number } | null = null;
    days.forEach((day, row) => {
      for (let hour = 0; hour < 24; hour++) {
        const v = pattern.average[day]?.[hour] ?? 0;
        if (v > 0 && (!best || v > best.value)) best = { row, hour, value: v };
      }
    });
    return best as { row: number; hour: number; value: number } | null;
  }, [days, pattern]);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const text = (cell: { row: number; hour: number }) =>
    slotText(intl, days[cell.row] ?? 0, cell.hour, value(cell.row, cell.hour));
  const current =
    active ?? (busiest ? { row: busiest.row, hour: busiest.hour } : { row: 0, hour: 0 });

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const { row, hour } = current;
    const forward = direction === "rtl" ? "ArrowLeft" : "ArrowRight";
    const back = direction === "rtl" ? "ArrowRight" : "ArrowLeft";
    const next =
      event.key === forward
        ? { row, hour: Math.min(23, hour + 1) }
        : event.key === back
          ? { row, hour: Math.max(0, hour - 1) }
          : event.key === "ArrowDown"
            ? { row: Math.min(6, row + 1), hour }
            : event.key === "ArrowUp"
              ? { row: Math.max(0, row - 1), hour }
              : event.key === "Home"
                ? { row, hour: 0 }
                : event.key === "End"
                  ? { row, hour: 23 }
                  : null;
    if (!next) return;
    event.preventDefault();
    setActive(next);
  };

  return (
    <figure className="flex min-w-0 flex-col gap-2" aria-labelledby={titleId} data-guide={guide}>
      <figcaption className="flex flex-col">
        <span id={titleId} className={hideTitle ? "sr-only" : "text-sm font-medium"}>
          {title}
        </span>
        <span id={summaryId} className="text-xs text-fg-muted">
          {pattern.empty ? (
            <FormattedMessage {...messages.none} />
          ) : (
            <FormattedMessage {...summaryMessage} values={{ weeks: pattern.weeks, zone }} />
          )}
        </span>
      </figcaption>
      <p aria-hidden className="min-h-5 text-sm" data-guide="console-activity-readout">
        {active
          ? text(active)
          : busiest && intl.formatMessage(busiestMessage, { slot: text(busiest) })}
      </p>
      <div
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-describedby={summaryId}
        aria-valuemin={0}
        aria-valuemax={7 * 24 - 1}
        aria-valuenow={current.row * 24 + current.hour}
        aria-valuetext={text(current)}
        className="grid max-w-3xl gap-[2px] rounded-control p-1 outline-none focus-visible:focus-ring"
        style={{ gridTemplateColumns: "auto repeat(24, minmax(0, 1fr))" }}
        onKeyDown={onKey}
        onFocus={() => setActive((cell) => cell ?? current)}
        onBlur={() => setActive(null)}
        onPointerLeave={() => setActive(null)}
      >
        {days.map((day, row) => (
          <div key={day} className="contents">
            <span aria-hidden className="pe-1 text-xs leading-4 text-fg-muted sm:leading-5">
              {weekdayName(intl, day, "short")}
            </span>
            {Array.from({ length: 24 }, (_, hour) => {
              const selected = active?.row === row && active.hour === hour;
              return (
                <span
                  key={hour}
                  aria-hidden
                  className={`h-4 rounded-[2px] sm:h-5 ${FILLS[step(value(row, hour), max)]} ${selected ? "outline-2 outline-offset-1 outline-fg" : ""}`}
                  onPointerEnter={() => setActive({ row, hour })}
                />
              );
            })}
          </div>
        ))}
        <span aria-hidden />
        {[0, 6, 12, 18].map((hour) => (
          <span key={hour} aria-hidden className="col-span-6 font-mono text-xs text-fg-muted">
            {axisLabel(intl, hour)}
          </span>
        ))}
      </div>
      <div aria-hidden className="flex items-center gap-1 text-xs text-fg-muted">
        <span className="me-1">
          <FormattedMessage {...messages.fewer} />
        </span>
        {FILLS.map((fill) => (
          <span key={fill} className={`size-3 rounded-[2px] ${fill}`} />
        ))}
        <span className="ms-1">
          <FormattedMessage {...messages.more} />
        </span>
        {max > 0 && (
          <span className="ms-2 font-mono">
            {intl.formatMessage(maxMessage, {
              max: intl.formatNumber(max, { maximumFractionDigits: 1 }),
            })}
          </span>
        )}
      </div>
      <Button variant="ghost" className="self-start" onPress={() => setTable((open) => !open)}>
        <Table2 aria-hidden />
        <FormattedMessage {...(table ? messages.hideTable : messages.showTable)} />
      </Button>
      {table && <SlotsTable title={title} days={days} pattern={pattern} />}
    </figure>
  );
}

function SlotsTable({
  title,
  days,
  pattern,
}: {
  title: string;
  days: readonly number[];
  pattern: WeeklyPattern;
}) {
  const intl = useIntl();
  const rows = days.flatMap((day) =>
    Array.from({ length: 24 }, (_, hour) => ({
      id: `${day}-${hour}`,
      day,
      hour,
      average: pattern.average[day]?.[hour] ?? 0,
    })).filter((row) => row.average > 0),
  );
  return (
    <div className="flex flex-col gap-1">
      <Table aria-label={title} className="max-w-sm">
        <TableHeader>
          <Column isRowHeader>{intl.formatMessage(messages.day)}</Column>
          <Column>{intl.formatMessage(messages.hour)}</Column>
          <Column className="text-end">{intl.formatMessage(messages.average)}</Column>
        </TableHeader>
        <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.none)}>
          {(row) => (
            <Row id={row.id}>
              <Cell>{weekdayName(intl, row.day, "long")}</Cell>
              <Cell className="font-mono whitespace-nowrap">
                {hourLabel(intl, row.hour)}–{hourLabel(intl, (row.hour + 1) % 24)}
              </Cell>
              <Cell className="text-end font-mono tabular-nums">
                {intl.formatNumber(row.average, { maximumFractionDigits: 1 })}
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.sparseNote} />
      </p>
    </div>
  );
}
