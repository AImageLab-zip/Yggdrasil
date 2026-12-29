/**
 * How many people the public sign-up brought (spec §13): one line on the Overview, and above the
 * list of demo accounts the figures with the new ones per week and per month.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { buttonClasses, Stat, ToggleButton, ToggleButtonGroup } from "@yggdrasil/ui";
import { ArrowRight } from "lucide-react";
import { useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import type { Schemas } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { DailyColumns } from "./charts.tsx";
import { demoAccountsQuery } from "./data.ts";

type DemoAccounts = Schemas["DemoAccounts"];

const messages = defineMessages({
  title: { id: "admin.demo.title", defaultMessage: "Demo accounts" },
  seeAll: { id: "admin.demo.seeAll", defaultMessage: "See demo accounts" },
  total: { id: "admin.demo.total", defaultMessage: "In all" },
  visited: { id: "admin.demo.visited", defaultMessage: "Opened a demo project" },
  returned: { id: "admin.demo.returned", defaultMessage: "Came back on a later day" },
  every: { id: "admin.demo.every", defaultMessage: "New accounts per" },
  week: { id: "admin.demo.week", defaultMessage: "Week" },
  month: { id: "admin.demo.month", defaultMessage: "Month" },
  weeks: { id: "admin.demo.weeks", defaultMessage: "New accounts, last 12 weeks" },
  months: { id: "admin.demo.months", defaultMessage: "New accounts, last 12 months" },
  notCounted: {
    id: "admin.demo.notCounted",
    defaultMessage: "Deleted accounts and projects are not counted.",
  },
});

const lineMessage = defineMessage<{
  total: number;
  week: number;
  visited: number;
  returned: number;
}>({
  id: "admin.demo.line",
  defaultMessage:
    "{total, number} in all · {week, number} new this week · {visited, number} opened a demo · {returned, number} came back",
});

const sinceMessage = defineMessage<{ when: string }>({
  id: "admin.demo.since",
  defaultMessage: "Visits are counted since {when}.",
});

/** Since when visits are counted, and who is not. */
function note(intl: IntlShape, demo: DemoAccounts): string {
  const since =
    demo.visitsSince &&
    intl.formatMessage(sinceMessage, {
      when: formatDateTime(intl, demo.visitsSince, "date"),
    });
  return [since, intl.formatMessage(messages.notCounted)].filter(Boolean).join(" ");
}

/** The Overview's line; nothing where nobody can sign up on their own and nobody did. */
export function DemoStrip() {
  const intl = useIntl();
  const signUp = useQuery(instanceQuery).data?.publicSignUp ?? false;
  const { data } = useQuery(demoAccountsQuery);
  if (!data || (!signUp && data.total === 0)) return null;
  return (
    <section
      aria-labelledby="overview-demo"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-panel border border-line bg-surface px-4 py-3 lg:col-span-3"
      data-guide="console-overview-demo"
    >
      <h2 id="overview-demo" className="text-sm font-semibold">
        <FormattedMessage {...messages.title} />
      </h2>
      <p className="min-w-0 flex-1 text-sm text-fg-muted">
        {intl.formatMessage(lineMessage, {
          total: data.total,
          week: data.weeks.at(-1)?.accounts ?? 0,
          visited: data.visited,
          returned: data.returned,
        })}
      </p>
      <Link
        to="/admin/users"
        search={{ tier: "demo" }}
        className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
        data-guide="console-overview-demo-accounts"
      >
        <FormattedMessage {...messages.seeAll} />
        <ArrowRight aria-hidden className="rtl:-scale-x-100" />
      </Link>
    </section>
  );
}

/** The figures above the list of demo accounts. */
export function DemoFigures() {
  const intl = useIntl();
  const demo = useQuery(demoAccountsQuery);
  const [unit, setUnit] = useState<"week" | "month">("week");
  if (demo.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, demo.error)}
      </p>
    );
  }
  if (!demo.data) return null;
  const { total, visited, returned, weeks, months } = demo.data;
  const series = (unit === "week" ? weeks : months).map(({ start, accounts }) => ({
    date: start,
    value: accounts,
  }));
  return (
    <section
      aria-label={intl.formatMessage(messages.title)}
      className="flex shrink-0 flex-col gap-3 rounded-panel border border-line bg-surface p-3"
      data-guide="console-demo-figures"
    >
      <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-3 gap-2 lg:grid-cols-1 xl:grid-cols-3">
            <Stat
              label={<FormattedMessage {...messages.total} />}
              value={intl.formatNumber(total)}
              data-guide="console-demo-total"
            />
            <Stat
              label={<FormattedMessage {...messages.visited} />}
              value={intl.formatNumber(visited)}
              data-guide="console-demo-visited"
            />
            <Stat
              label={<FormattedMessage {...messages.returned} />}
              value={intl.formatNumber(returned)}
              data-guide="console-demo-returned"
            />
          </div>
          <ToggleButtonGroup
            label={intl.formatMessage(messages.every)}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[unit]}
            onSelectionChange={(keys) => setUnit(keys.has("month") ? "month" : "week")}
            data-guide="console-demo-unit"
          >
            <ToggleButton id="week">{intl.formatMessage(messages.week)}</ToggleButton>
            <ToggleButton id="month">{intl.formatMessage(messages.month)}</ToggleButton>
          </ToggleButtonGroup>
          <p className="text-xs text-fg-muted" data-guide="console-demo-note">
            {note(intl, demo.data)}
          </p>
        </div>
        <DailyColumns
          title={intl.formatMessage(unit === "week" ? messages.weeks : messages.months)}
          series={series}
          unit={unit}
          guide="console-demo-chart"
        />
      </div>
    </section>
  );
}
