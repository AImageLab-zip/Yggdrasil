/**
 * Plain names for the instance chain's action codes in the console (the codes stay in the
 * chain's exports), and the groups its filter offers. A code with no name here (a project
 * chain's own actions) shows as it is.
 */
import { defineMessages, type IntlShape, type MessageDescriptor } from "react-intl";

const labels = defineMessages({
  "project.create": { id: "admin.auditAction.projectCreate", defaultMessage: "Project created" },
  "project.update": { id: "admin.auditAction.projectUpdate", defaultMessage: "Project changed" },
  "project.delete": { id: "admin.auditAction.projectDelete", defaultMessage: "Project deleted" },
  "project.purge": { id: "admin.auditAction.projectPurge", defaultMessage: "Project data erased" },
  "project.quotas": { id: "admin.auditAction.projectQuotas", defaultMessage: "Quotas changed" },
  "project.end-notice": {
    id: "admin.auditAction.projectEndNotice",
    defaultMessage: "End notice sent",
  },
  "project.active": { id: "admin.auditAction.projectActive", defaultMessage: "Project active" },
  "project.read-only": {
    id: "admin.auditAction.projectReadOnly",
    defaultMessage: "Project made read-only",
  },
  "project.archived": {
    id: "admin.auditAction.projectArchived",
    defaultMessage: "Project archived",
  },
  "project.suspended": {
    id: "admin.auditAction.projectSuspended",
    defaultMessage: "Project suspended",
  },
  "member.appoint": {
    id: "admin.auditAction.memberAppoint",
    defaultMessage: "Admin added to a project",
  },
  "member.appoint-undo": {
    id: "admin.auditAction.memberAppointUndo",
    defaultMessage: "New admin of a project taken back",
  },
  "member.confirm": {
    id: "admin.auditAction.memberConfirm",
    defaultMessage: "Admin let back in to a project",
  },
  "project-request.approve": {
    id: "admin.auditAction.requestApprove",
    defaultMessage: "Request approved",
  },
  "project-request.decline": {
    id: "admin.auditAction.requestDecline",
    defaultMessage: "Request declined",
  },
  "project-request.ask": {
    id: "admin.auditAction.requestAsk",
    defaultMessage: "Details asked for",
  },
  "project-request.purge": {
    id: "admin.auditAction.requestPurge",
    defaultMessage: "Request erased",
  },
  "user.identity-reset": {
    id: "admin.auditAction.userReset",
    defaultMessage: "Account reset",
  },
  "user.keys-restore": {
    id: "admin.auditAction.userRestore",
    defaultMessage: "Account reset undone",
  },
  "user.suspend": { id: "admin.auditAction.userSuspend", defaultMessage: "Account suspended" },
  "user.reinstate": {
    id: "admin.auditAction.userReinstate",
    defaultMessage: "Account reinstated",
  },
  "user.superadmin-grant": {
    id: "admin.auditAction.superadminGrant",
    defaultMessage: "Made superadmin",
  },
  "user.superadmin-revoke": {
    id: "admin.auditAction.superadminRevoke",
    defaultMessage: "No longer superadmin",
  },
  "user.sessions-revoke": {
    id: "admin.auditAction.sessionsRevoke",
    defaultMessage: "Sessions ended",
  },
  "user.passkey-remove": {
    id: "admin.auditAction.passkeyRemove",
    defaultMessage: "Passkey removed",
  },
  "user.purge": { id: "admin.auditAction.userPurge", defaultMessage: "Unused account deleted" },
  "user.purge-warning": {
    id: "admin.auditAction.userPurgeWarning",
    defaultMessage: "Unused account warned by email",
  },
  "user.delete": { id: "admin.auditAction.userDelete", defaultMessage: "Account deleted" },
  "processor-catalog.add": {
    id: "admin.auditAction.catalogAdd",
    defaultMessage: "Processor added to the catalog",
  },
  "processor-catalog.update": {
    id: "admin.auditAction.catalogUpdate",
    defaultMessage: "Catalog processor changed",
  },
  "processor-catalog.withdraw": {
    id: "admin.auditAction.catalogWithdraw",
    defaultMessage: "Catalog processor withdrawn",
  },
  "processor-catalog.delete": {
    id: "admin.auditAction.catalogDelete",
    defaultMessage: "Catalog processor deleted",
  },
  "plugin.add": { id: "admin.auditAction.pluginAdd", defaultMessage: "Plugin added" },
  "plugin.enable": { id: "admin.auditAction.pluginEnable", defaultMessage: "Plugin enabled" },
  "plugin.disable": { id: "admin.auditAction.pluginDisable", defaultMessage: "Plugin disabled" },
  "plugin.remove": { id: "admin.auditAction.pluginRemove", defaultMessage: "Plugin removed" },
  "instance.terms-notice": {
    id: "admin.auditAction.termsNotice",
    defaultMessage: "Terms change announced",
  },
  "instance.update-email": {
    id: "admin.auditAction.updateEmail",
    defaultMessage: "Email about updates sent",
  },
  "instance.backup": { id: "admin.auditAction.backup", defaultMessage: "Backup made" },
  "maintenance.schedule": {
    id: "admin.auditAction.maintenanceSchedule",
    defaultMessage: "Maintenance scheduled",
  },
  "maintenance.reschedule": {
    id: "admin.auditAction.maintenanceReschedule",
    defaultMessage: "Maintenance moved",
  },
  "maintenance.cancel": {
    id: "admin.auditAction.maintenanceCancel",
    defaultMessage: "Maintenance cancelled",
  },
  "maintenance.end": {
    id: "admin.auditAction.maintenanceEnd",
    defaultMessage: "Maintenance ended",
  },
  "maintenance.missed": {
    id: "admin.auditAction.maintenanceMissed",
    defaultMessage: "Maintenance missed",
  },
  "feedback.close": { id: "admin.auditAction.feedbackClose", defaultMessage: "Feedback closed" },
  "feedback.reopen": {
    id: "admin.auditAction.feedbackReopen",
    defaultMessage: "Feedback reopened",
  },
  "setting.apply": { id: "admin.auditAction.settingApply", defaultMessage: "Setting changed" },
  "setting.reset": {
    id: "admin.auditAction.settingReset",
    defaultMessage: "Setting back to the environment's",
  },
  "setting.undo": { id: "admin.auditAction.settingUndo", defaultMessage: "Setting change undone" },
  "export-worker.keys": {
    id: "admin.auditAction.exportWorker",
    defaultMessage: "Export worker renewed",
  },
} satisfies Record<string, MessageDescriptor>);

const LABELS: Readonly<Record<string, MessageDescriptor>> = labels;

/** The plain name of `action`, or null when it has none (shown as the code). */
export function actionLabel(intl: IntlShape, action: string): string | null {
  const label = LABELS[action];
  return label ? intl.formatMessage(label) : null;
}

const groupNames = defineMessages({
  projects: { id: "admin.auditGroup.projects", defaultMessage: "Projects" },
  requests: { id: "admin.auditGroup.requests", defaultMessage: "Project requests" },
  accounts: { id: "admin.auditGroup.accounts", defaultMessage: "Accounts" },
  catalog: { id: "admin.auditGroup.catalog", defaultMessage: "Processor catalog" },
  plugins: { id: "admin.auditGroup.plugins", defaultMessage: "Plugins" },
  maintenance: { id: "admin.auditGroup.maintenance", defaultMessage: "Maintenance and notices" },
  feedback: { id: "admin.auditGroup.feedback", defaultMessage: "Feedback" },
  settings: { id: "admin.auditGroup.settings", defaultMessage: "Settings" },
});

export type ActionGroup = keyof typeof groupNames;

/** The code prefixes of each group (an action is `<prefix>.<verb>`). */
const GROUP_PREFIXES: Readonly<Record<ActionGroup, readonly string[]>> = {
  projects: ["project", "member"],
  requests: ["project-request"],
  accounts: ["user"],
  catalog: ["processor-catalog"],
  plugins: ["plugin"],
  maintenance: ["maintenance", "instance", "export-worker"],
  feedback: ["feedback"],
  settings: ["setting"],
};

export const ACTION_GROUPS = Object.keys(GROUP_PREFIXES) as readonly ActionGroup[];

export function groupName(intl: IntlShape, group: ActionGroup): string {
  return intl.formatMessage(groupNames[group]);
}

/** The actions the server filters a group by: every named code under its prefixes. */
export function actionsOf(group: ActionGroup): string[] {
  const prefixes = GROUP_PREFIXES[group];
  return Object.keys(LABELS).filter((action) => prefixes.includes(action.split(".")[0] ?? ""));
}
