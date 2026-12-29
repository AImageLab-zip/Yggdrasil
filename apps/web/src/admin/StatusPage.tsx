/**
 * The console's Status page (spec §13): the services, who is online and what a restart would
 * interrupt, maintenance windows, when the instance is quiet, and the instance audit chain
 * behind Details with its export. One page for what used to be Health, Live users, Maintenance
 * and Audit log.
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { Button, cn } from "@yggdrasil/ui";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { useNow } from "../shell/MaintenanceBanner.tsx";
import { InstanceAudit } from "./AuditLog.tsx";
import { ExportButton } from "./AuditTable.tsx";
import { weeklyPattern } from "./activity.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import { activityQuery, healthQuery } from "./data.ts";
import { NowTiles, OnlineTable } from "./LiveUsers.tsx";
import { MaintenancePanel } from "./Maintenance.tsx";
import { HealthBadge, Services } from "./Services.tsx";
import { WeeklyHeatmap } from "./WeeklyHeatmap.tsx";

const route = getRouteApi("/app/admin/status");

const messages = defineMessages({
  heading: { id: "admin.status.heading", defaultMessage: "Status" },
  refresh: { id: "admin.health.refresh", defaultMessage: "Check again" },
  services: { id: "admin.status.services", defaultMessage: "Services" },
  maintenance: { id: "admin.status.maintenance", defaultMessage: "Maintenance" },
  online: { id: "admin.status.online", defaultMessage: "Online now" },
  pattern: { id: "admin.activity.pattern", defaultMessage: "Weekly pattern" },
  audit: { id: "admin.status.audit", defaultMessage: "Audit log" },
  showAudit: { id: "admin.status.showAudit", defaultMessage: "Show the events" },
  hideAudit: { id: "admin.status.hideAudit", defaultMessage: "Hide the events" },
  loading: { id: "admin.activity.loading", defaultMessage: "Loading activity…" },
});

function Activity() {
  const intl = useIntl();
  const activity = useQuery(activityQuery);
  const now = useNow(30_000);
  const data = activity.data;
  // The pattern is recomputed when the data changes, not on every clock tick.
  const pattern = useMemo(() => data && weeklyPattern(data.hours, new Date()), [data]);

  if (activity.isError) {
    return (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, activity.error)}
      </p>
    );
  }
  if (!data || !pattern) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return (
    <>
      <div className="xl:col-span-3 xl:row-start-1">
        <NowTiles data={data} />
      </div>
      <Panel
        title={<FormattedMessage {...messages.online} />}
        labelledBy="status-online"
        className="xl:col-start-3 xl:row-start-2"
        bodyClassName="px-3 pb-2"
      >
        <OnlineTable users={data.online} now={now} />
      </Panel>
      <Panel
        title={<FormattedMessage {...messages.pattern} />}
        labelledBy="status-pattern"
        className="xl:col-start-3 xl:row-start-3"
        bodyClassName="flex flex-col gap-4 p-3"
      >
        <WeeklyHeatmap
          title={intl.formatMessage(messages.pattern)}
          pattern={pattern}
          guide="console-activity-pattern"
          hideTitle
        />
      </Panel>
    </>
  );
}

/** The instance audit chain behind Details, and its export, on the page's last row. */
function Audit({ open }: { open: boolean }) {
  const navigate = useNavigate({ from: "/admin/status" });
  const toggle = () =>
    void navigate({
      search: (search) => ({ ...search, audit: open ? undefined : true }),
      replace: true,
    });
  return (
    <section
      aria-labelledby="status-audit"
      className={cn(
        "flex min-h-0 shrink-0 flex-col rounded-panel border border-line bg-surface",
        // Open, the log takes the page: sharing the height squeezed every panel above it.
        open && "min-h-96 flex-1",
      )}
      data-guide="console-audit"
    >
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
        <h2 id="status-audit" className="me-auto text-sm font-semibold">
          <FormattedMessage {...messages.audit} />
        </h2>
        <ExportButton compact />
        <Button
          variant="ghost"
          onPress={toggle}
          aria-expanded={open}
          data-guide="console-audit-toggle"
        >
          {open ? (
            <ChevronDown aria-hidden />
          ) : (
            <ChevronRight aria-hidden className="rtl:-scale-x-100" />
          )}
          <FormattedMessage {...(open ? messages.hideAudit : messages.showAudit)} />
        </Button>
      </div>
      {open && (
        <div className="flex min-h-0 flex-1 flex-col border-t border-line pt-2">
          <InstanceAudit />
        </div>
      )}
    </section>
  );
}

export function AdminStatusPage() {
  usePageGuide(TOURS["console.status"]);
  const intl = useIntl();
  const { at, audit = false } = route.useSearch();
  const health = useQuery(healthQuery);
  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      badges={health.data && <HealthBadge health={health.data} />}
      actions={
        <Button
          variant="ghost"
          onPress={() => void health.refetch()}
          isPending={health.isFetching}
          data-guide="console-health-refresh"
        >
          <RefreshCw aria-hidden />
          {intl.formatMessage(messages.refresh)}
        </Button>
      }
      guide="console-status"
      className="overflow-auto xl:overflow-hidden"
    >
      <div
        className={cn(
          "grid min-h-0 flex-1 gap-3 xl:grid-cols-[17rem_minmax(0,1fr)_minmax(0,1fr)] xl:grid-rows-[auto_minmax(0,1fr)_minmax(0,1fr)]",
          audit && "hidden",
        )}
      >
        <Panel
          title={<FormattedMessage {...messages.services} />}
          labelledBy="status-services"
          className="xl:col-start-1 xl:row-span-2 xl:row-start-2"
          bodyClassName="px-3 pb-2"
          guide="console-status-services"
        >
          <Services />
        </Panel>
        <Panel
          title={<FormattedMessage {...messages.maintenance} />}
          labelledBy="status-maintenance"
          className="xl:col-start-2 xl:row-span-2 xl:row-start-2"
          guide="console-maintenance"
        >
          <MaintenancePanel at={at} />
        </Panel>
        <Activity />
      </div>
      <Audit open={audit} />
    </ConsolePage>
  );
}
