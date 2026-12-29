/**
 * The built-in page tours (spec §12: tours are data, not code). Each JSON file is a
 * `urn:ygg:schema:guides:tour:1` document; `tours.test.ts` validates them and checks that every
 * anchor they name exists in the source and every message they name in `messages.ts`.
 */
import type { Tour } from "@yggdrasil/specs";
import anonymize from "./tours/anonymize.json";
import app from "./tours/app.json";
import archive from "./tours/archive.json";
import consoleFeedback from "./tours/console.feedback.json";
import consoleOverview from "./tours/console.overview.json";
import consolePlugins from "./tours/console.plugins.json";
import consoleProcessors from "./tours/console.processors.json";
import consoleProject from "./tours/console.project.json";
import consoleProjects from "./tours/console.projects.json";
import consoleRequest from "./tours/console.request.json";
import consoleRequests from "./tours/console.requests.json";
import consoleSettings from "./tours/console.settings.json";
import consoleStatus from "./tours/console.status.json";
import consoleUpdates from "./tours/console.updates.json";
import consoleUser from "./tours/console.user.json";
import consoleUsers from "./tours/console.users.json";
import data from "./tours/data.json";
import devices from "./tours/devices.json";
import download from "./tours/download.json";
import exportTour from "./tours/export.json";
import exportServer from "./tours/export.server.json";
import folders from "./tours/folders.json";
import keySetup from "./tours/key-setup.json";
import members from "./tours/members.json";
import newBrowser from "./tours/new-browser.json";
import processors from "./tours/processors.json";
import profile from "./tours/profile.json";
import project from "./tours/project.json";
import projects from "./tours/projects.json";
import removeAdmin from "./tours/remove-admin.json";
import request from "./tours/request.json";
import security from "./tours/security.json";
import setupBasics from "./tours/setup.basics.json";
import setupChange from "./tours/setup.change.json";
import setupGuided from "./tours/setup.guided.json";
import setupGuides from "./tours/setup.guides.json";
import setupMembers from "./tours/setup.members.json";
import setupModalities from "./tours/setup.modalities.json";
import setupProcessors from "./tours/setup.processors.json";
import setupReview from "./tours/setup.review.json";
import setupStructure from "./tours/setup.structure.json";
import setupTasks from "./tours/setup.tasks.json";
import setupFirst from "./tours/setup-first.json";
import signIn from "./tours/sign-in.json";
import signUp from "./tours/sign-up.json";
import snapshots from "./tours/snapshots.json";
import statistics from "./tours/statistics.json";
import statisticsServer from "./tours/statistics.server.json";
import unlock from "./tours/unlock.json";
import unsubscribe from "./tours/unsubscribe.json";
import welcome from "./tours/welcome.json";
import whatsNewCatalog from "./tours/whats-new.catalog.json";
import whatsNewCorrection from "./tours/whats-new.correction.json";
import whatsNewFolders from "./tours/whats-new.folders.json";
import whatsNewGuides from "./tours/whats-new.guides.json";
import whatsNewMigration from "./tours/whats-new.migration.json";
import whatsNewPhase1b from "./tours/whats-new.phase-1b.json";
import whatsNewReaders from "./tours/whats-new.readers.json";
import whatsNewSetupLists from "./tours/whats-new.setup-lists.json";
import whatsNewSignatures from "./tours/whats-new.signatures.json";
import whatsNewSnapshots from "./tours/whats-new.snapshots.json";
import whatsNewStatistics from "./tours/whats-new.statistics.json";

/** Every built-in tour, by ID. */
export const TOURS = {
  /** The Workspace in its Anonymize mode. */
  anonymize: anonymize as Tour,
  app: app as Tour,
  "console.feedback": consoleFeedback as Tour,
  "console.processors": consoleProcessors as Tour,
  "console.plugins": consolePlugins as Tour,
  "console.project": consoleProject as Tour,
  "console.projects": consoleProjects as Tour,
  "console.request": consoleRequest as Tour,
  "console.requests": consoleRequests as Tour,
  "console.updates": consoleUpdates as Tour,
  "console.user": consoleUser as Tour,
  "console.users": consoleUsers as Tour,
  "console.settings": consoleSettings as Tour,
  "console.status": consoleStatus as Tour,
  "console.overview": consoleOverview as Tour,
  data: data as Tour,
  devices: devices as Tour,
  download: download as Tour,
  export: exportTour as Tour,
  /** A server-encrypted project's: no export workers there. */
  "export.server": exportServer as Tour,
  folders: folders as Tour,
  "key-setup": keySetup as Tour,
  members: members as Tour,
  processors: processors as Tour,
  profile: profile as Tour,
  project: project as Tour,
  projects: projects as Tour,
  request: request as Tour,
  security: security as Tour,
  "setup-first": setupFirst as Tour,
  "setup.basics": setupBasics as Tour,
  "setup.change": setupChange as Tour,
  "setup.guided": setupGuided as Tour,
  "setup.guides": setupGuides as Tour,
  "setup.members": setupMembers as Tour,
  "setup.modalities": setupModalities as Tour,
  "setup.processors": setupProcessors as Tour,
  "setup.review": setupReview as Tour,
  "setup.structure": setupStructure as Tour,
  "setup.tasks": setupTasks as Tour,
  "sign-in": signIn as Tour,
  "new-browser": newBrowser as Tour,
  "remove-admin": removeAdmin as Tour,
  "sign-up": signUp as Tour,
  unsubscribe: unsubscribe as Tour,
  snapshots: snapshots as Tour,
  statistics: statistics as Tour,
  "statistics.server": statisticsServer as Tour,
  archive: archive as Tour,
  unlock: unlock as Tour,
  welcome: welcome as Tour,
  "whats-new.guides": whatsNewGuides as Tour,
  "whats-new.catalog": whatsNewCatalog as Tour,
  "whats-new.phase-1b": whatsNewPhase1b as Tour,
  "whats-new.folders": whatsNewFolders as Tour,
  "whats-new.setup-lists": whatsNewSetupLists as Tour,
  "whats-new.readers": whatsNewReaders as Tour,
  "whats-new.statistics": whatsNewStatistics as Tour,
  "whats-new.migration": whatsNewMigration as Tour,
  "whats-new.snapshots": whatsNewSnapshots as Tour,
  "whats-new.signatures": whatsNewSignatures as Tour,
  "whats-new.correction": whatsNewCorrection as Tour,
} as const satisfies Record<string, Tour>;

export type TourId = keyof typeof TOURS;
