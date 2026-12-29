/**
 * The console's charts (dataviz rules): one series per chart in ink (`ink-600`, over 3:1 against
 * the light and dark surfaces; the bar under the readout in `fg`), thin square marks with 2 px
 * gaps, hairline grid, a hover and keyboard readout, and a table view for every value. The accent stays
 * for what is selected or current (DESIGN.md, the One Job Rule).
 */
import { Button, Cell, Column, Row, Stat, Table, TableBody, TableHeader } from "@yggdrasil/ui";
import { Table2 } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";

const messages = defineMessages({
  showTable: { id: "admin.chart.showTable", defaultMessage: "Show as table" },
  hideTable: { id: "admin.chart.hideTable", defaultMessage: "Hide table" },
  day: { id: "admin.chart.day", defaultMessage: "Day" },
  week: { id: "admin.chart.week", defaultMessage: "Week from" },
  month: { id: "admin.chart.month", defaultMessage: "Month" },
  count: { id: "admin.chart.count", defaultMessage: "Count" },
  noActivity: { id: "admin.chart.noActivity", defaultMessage: "No activity in this period." },
  sparseNote: {
    id: "admin.chart.sparseNote",
    defaultMessage: "Days without activity are left out.",
  },
});

const periodSummary = defineMessage<{ total: number; peak: number; unit: string }>({
  id: "admin.chart.periodSummary",
  defaultMessage:
    "{total, number} in total; at most {peak, number} in one {unit, select, month {month} other {week}}.",
});

const weekOf = defineMessage<{ day: string }>({
  id: "admin.chart.weekOf",
  defaultMessage: "Week of {day}",
});

const summaryMessage = defineMessage<{ total: number; peak: number; day: string }>({
  id: "admin.chart.summary",
  defaultMessage: "{total, number} in total; at most {peak, number} on {day}.",
});

const emptySummary = defineMessage<{ days: number }>({
  id: "admin.chart.emptySummary",
  defaultMessage: "None in the last {days, plural, one {day} other {# days}}.",
});

export interface DayValue {
  /** ISO date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly value: number;
}

/** The `days` dates ending today (UTC, as the server counts them), oldest first. */
export function lastDays(days: number, today = new Date()): string[] {
  const end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Array.from({ length: days }, (_, i) =>
    new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}

/** A complete daily series from sparse rows: missing days count zero. */
export function fillDays<T extends { date: string }>(
  dates: readonly string[],
  rows: readonly T[],
  value: (row: T) => number,
): DayValue[] {
  const byDate = new Map(rows.map((row) => [row.date, value(row)]));
  return dates.map((date) => ({ date, value: byDate.get(date) ?? 0 }));
}

/** A clean axis maximum for counts: 1, 2 or 5 times a power of ten, at least `max`. */
export function niceMax(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 5, 10]) {
    if (step * power >= max) return Math.max(1, step * power);
  }
  return 10 * power;
}

/** What each column of a chart counts: a day, the week from that Monday, or the month from its 1st. */
export type ChartUnit = "day" | "week" | "month";

function formatDay(
  intl: ReturnType<typeof useIntl>,
  date: string,
  unit: ChartUnit = "day",
): string {
  if (unit === "month") {
    // date: own format (a chart axis: the month only, of a UTC day key)
    return intl.formatDate(`${date}T00:00:00Z`, {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
  }
  // date: own format (a chart axis: the day only, of a UTC day key)
  return intl.formatDate(`${date}T00:00:00Z`, { day: "numeric", month: "short", timeZone: "UTC" });
}

const PLOT_HEIGHT = 128;

/**
 * Daily counts as columns. The plot is one focusable image: the pointer or the arrow keys pick a
 * day, whose value shows above its column and is announced.
 */
export function DailyColumns({
  title,
  series,
  guide,
  unit = "day",
}: {
  title: string;
  series: readonly DayValue[];
  guide: string;
  unit?: ChartUnit;
}) {
  const intl = useIntl();
  const titleId = useId();
  const summaryId = useId();
  const plot = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const max = niceMax(Math.max(0, ...series.map((day) => day.value)));
  const total = series.reduce((sum, day) => sum + day.value, 0);
  const peak = series.reduce<DayValue | undefined>(
    (best, day) => (!best || day.value > best.value ? day : best),
    undefined,
  );
  const summary =
    unit !== "day"
      ? intl.formatMessage(periodSummary, { total, peak: peak?.value ?? 0, unit })
      : total > 0 && peak
        ? intl.formatMessage(summaryMessage, {
            total,
            peak: peak.value,
            day: formatDay(intl, peak.date),
          })
        : intl.formatMessage(emptySummary, { days: series.length });
  const shown = active === null ? undefined : series[active];
  const named = (date: string) => {
    const day = formatDay(intl, date, unit);
    return unit === "week" ? intl.formatMessage(weekOf, { day }) : day;
  };
  const readout = (day: DayValue | undefined) =>
    day ? `${named(day.date)}: ${intl.formatNumber(day.value)}` : "";

  const pick = (event: PointerEvent<HTMLDivElement>) => {
    const box = plot.current?.getBoundingClientRect();
    if (!box || series.length === 0) return;
    const share = (event.clientX - box.left) / box.width;
    const index = Math.floor(share * series.length);
    setActive(Math.min(series.length - 1, Math.max(0, index)));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = series.length - 1;
    const current = active ?? last;
    const next =
      event.key === "ArrowLeft"
        ? current - 1
        : event.key === "ArrowRight"
          ? current + 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    setActive(Math.min(last, Math.max(0, next)));
  };
  const ticks = [max, max / 2, 0];
  // Each day's slot less the 2 px surface gap, capped at 24 px; at least a hairline when a year
  // of days leaves no room for gaps.
  const barWidth = `clamp(1px, calc(100% / ${Math.max(1, series.length)} - 2px), 24px)`;
  const middle = series[Math.floor((series.length - 1) / 2)];

  return (
    <figure className="flex min-w-0 flex-col gap-2" aria-labelledby={titleId} data-guide={guide}>
      <figcaption className="flex flex-col">
        <span id={titleId} className="text-sm font-medium">
          {title}
        </span>
        <span id={summaryId} className="text-xs text-fg-muted">
          {summary}
        </span>
      </figcaption>
      <div className="grid grid-cols-[auto_1fr] gap-x-2">
        <div
          aria-hidden
          className="relative font-mono text-xs text-fg-muted tabular-nums"
          style={{ height: PLOT_HEIGHT }}
        >
          {ticks.map((tick, i) => (
            <span
              key={tick}
              className="absolute end-0 block -translate-y-1/2 leading-none"
              style={{ top: `${(i / (ticks.length - 1)) * 100}%` }}
            >
              {Number.isInteger(tick) ? intl.formatNumber(tick) : ""}
            </span>
          ))}
          <span className="invisible block">{intl.formatNumber(max)}</span>
        </div>
        <div
          ref={plot}
          role="slider"
          tabIndex={0}
          aria-label={title}
          aria-describedby={summaryId}
          aria-valuemin={0}
          aria-valuemax={Math.max(0, series.length - 1)}
          aria-valuenow={active ?? Math.max(0, series.length - 1)}
          aria-valuetext={readout(series[active ?? series.length - 1])}
          className="relative rounded-control outline-none focus-visible:focus-ring"
          style={{ height: PLOT_HEIGHT }}
          onPointerMove={pick}
          onPointerLeave={() => setActive(null)}
          onKeyDown={onKey}
          onFocus={() => setActive((current) => current ?? series.length - 1)}
          onBlur={() => setActive(null)}
        >
          {ticks.map((tick, i) => (
            <div
              key={tick}
              aria-hidden
              className="absolute inset-x-0 h-px bg-line"
              style={{ top: `${(i / (ticks.length - 1)) * 100}%` }}
            />
          ))}
          <div aria-hidden className="absolute inset-0">
            {series.map((day, i) =>
              day.value > 0 ? (
                <div
                  key={day.date}
                  className={`absolute bottom-0 ${i === active ? "bg-fg" : "bg-ink-600"}`}
                  style={{
                    insetInlineStart: `calc(${((i + 0.5) / series.length) * 100}% - ${barWidth} / 2)`,
                    width: barWidth,
                    height: `${(day.value / max) * 100}%`,
                  }}
                />
              ) : null,
            )}
          </div>
          {shown && active !== null && (
            <div
              aria-hidden
              className="pointer-events-none absolute -top-1 z-10 flex -translate-x-1/2 -translate-y-full flex-col items-center rounded-control border border-line bg-surface px-1.5 py-0.5 text-xs whitespace-nowrap shadow-overlay rtl:translate-x-1/2"
              style={{
                // Kept inside the plot near its edges.
                insetInlineStart: `clamp(2.25rem, ${((active + 0.5) / series.length) * 100}%, calc(100% - 2.25rem))`,
              }}
            >
              <span className="font-semibold">{intl.formatNumber(shown.value)}</span>
              <span className="text-fg-muted">{named(shown.date)}</span>
            </div>
          )}
        </div>
        <div />
        <div
          aria-hidden
          className="mt-1 flex justify-between gap-2 font-mono text-xs text-fg-muted"
        >
          <span>{series[0] && formatDay(intl, series[0].date, unit)}</span>
          <span>{middle && formatDay(intl, middle.date, unit)}</span>
          <span>{series.at(-1) && formatDay(intl, series.at(-1)?.date ?? "", unit)}</span>
        </div>
      </div>
      <Button variant="ghost" className="self-start" onPress={() => setTable((open) => !open)}>
        <Table2 aria-hidden />
        <FormattedMessage {...(table ? messages.hideTable : messages.showTable)} />
      </Button>
      {table && <DaysTable title={title} series={series} unit={unit} />}
    </figure>
  );
}

function DaysTable({
  title,
  series,
  unit,
}: {
  title: string;
  series: readonly DayValue[];
  unit: ChartUnit;
}) {
  const intl = useIntl();
  // Days are many and mostly empty; weeks and months are listed whole.
  const named = (date: string) =>
    unit === "month"
      ? formatDay(intl, date, unit)
      : // date: own format (a UTC day key, never shifted to the local zone)
        intl.formatDate(`${date}T00:00:00Z`, { dateStyle: "medium", timeZone: "UTC" });
  const rows = unit === "day" ? series.filter((day) => day.value > 0) : series;
  return (
    <div className="flex flex-col gap-1">
      <Table aria-label={title} className="max-w-xs">
        <TableHeader>
          <Column isRowHeader>{intl.formatMessage(messages[unit])}</Column>
          <Column className="text-end">{intl.formatMessage(messages.count)}</Column>
        </TableHeader>
        <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.noActivity)}>
          {(day) => (
            <Row id={day.date}>
              <Cell className="whitespace-nowrap">{named(day.date)}</Cell>
              <Cell className="text-end font-mono tabular-nums">
                {intl.formatNumber(day.value)}
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
      {unit === "day" && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.sparseNote} />
        </p>
      )}
    </div>
  );
}

export interface BarItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly value: number;
  readonly valueLabel: string;
}

/**
 * Magnitudes as horizontal bars, each labelled with its value at the tip, so every value is
 * readable without hovering; the list itself is the table view.
 */
export function BarList({
  label,
  items,
  guide,
}: {
  label: string;
  items: readonly BarItem[];
  guide: string;
}) {
  const max = Math.max(0, ...items.map((item) => item.value));
  return (
    <ul aria-label={label} className="flex flex-col gap-[2px]" data-guide={guide}>
      {items.map((item) => (
        <li
          key={item.key}
          className="grid grid-cols-[minmax(6rem,12rem)_1fr] items-center gap-2 text-xs"
        >
          {/* The whole name on hover when the column cuts it. */}
          <span
            className="wrap-break-word"
            title={typeof item.label === "string" ? item.label : undefined}
          >
            {item.label}
          </span>
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className="h-4 shrink-0 bg-ink-600"
              style={{ width: `calc((100% - 7rem) * ${max > 0 ? item.value / max : 0})` }}
            />
            <span className="font-mono whitespace-nowrap text-fg-muted">{item.valueLabel}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A labelled headline number: the design system's `Stat`. */
export function StatTile({
  label,
  value,
  guide,
}: {
  label: string;
  value: string;
  guide?: string;
}) {
  return <Stat label={label} value={value} data-guide={guide} />;
}
