import { defineMessages } from "react-intl";

/**
 * Page names in the document title (WCAG 2.4.2), set on routes as `staticData.title`; the rail's
 * words. A nested route's title comes first: "Profile · Account · Yggdrasil".
 */
export const titles = defineMessages({
  signIn: { id: "title.signIn", defaultMessage: "Sign in" },
  signUp: { id: "title.signUp", defaultMessage: "Try the demo" },
  removeAdmin: { id: "title.removeAdmin", defaultMessage: "New admin" },
  unsubscribe: { id: "title.unsubscribe", defaultMessage: "Stop emails" },
  newBrowser: { id: "title.newBrowser", defaultMessage: "New browser" },
  request: { id: "title.request", defaultMessage: "Request a project" },
  download: { id: "title.download", defaultMessage: "Release download" },
  projects: { id: "title.projects", defaultMessage: "Projects" },
  overview: { id: "title.overview", defaultMessage: "Overview" },
  people: { id: "title.people", defaultMessage: "People" },
  processors: { id: "title.processors", defaultMessage: "Processors" },
  releases: { id: "title.releases", defaultMessage: "Releases" },
  statistics: { id: "title.statistics", defaultMessage: "Statistics" },
  data: { id: "title.data", defaultMessage: "Data" },
  workspace: { id: "title.workspace", defaultMessage: "Workspace" },
  upload: { id: "title.upload", defaultMessage: "Upload" },
  settings: { id: "title.settings", defaultMessage: "Settings" },
  account: { id: "title.account", defaultMessage: "Account" },
  profile: { id: "title.profile", defaultMessage: "Profile" },
  devices: { id: "title.devices", defaultMessage: "Devices" },
  security: { id: "title.security", defaultMessage: "Security" },
  console: { id: "title.console", defaultMessage: "Console" },
  consoleOverview: { id: "title.consoleOverview", defaultMessage: "Overview" },
  consoleProjects: { id: "title.consoleProjects", defaultMessage: "All projects" },
  consoleProject: { id: "title.consoleProject", defaultMessage: "Project" },
  requests: { id: "title.requests", defaultMessage: "Requests" },
  requestDetail: { id: "title.requestDetail", defaultMessage: "Request" },
  feedback: { id: "title.feedback", defaultMessage: "Feedback" },
  users: { id: "title.users", defaultMessage: "Users" },
  updateEmails: { id: "title.updateEmails", defaultMessage: "Emails about updates" },
  user: { id: "title.user", defaultMessage: "User" },
  catalogProcessors: { id: "title.catalogProcessors", defaultMessage: "Processors" },
  plugins: { id: "title.plugins", defaultMessage: "Plugins" },
  status: { id: "title.status", defaultMessage: "Status" },
  notFound: { id: "title.notFound", defaultMessage: "Page not found" },
  error: { id: "title.error", defaultMessage: "Page failed to load" },
});

/** A route's `staticData.title`: a key of `titles`. */
export type TitleKey = keyof typeof titles;
