/**
 * The text of the in-page guides (spec §12). Tours name these messages by ID (`guides/tours/*.json`
 * and the generated tours of `generate.ts`), so every message a tour may use is declared here for
 * the catalog. `tours.test.ts` checks that each ID a tour names exists.
 */
import { defineMessages, type MessageDescriptor } from "react-intl";

/** The messages of the built-in page tours (`tours/*.json`). */
const pageTours = defineMessages({
  "guide.app.guide": {
    id: "guide.app.guide",
    defaultMessage:
      "Help: the guide to the page you are on, the assistant where the installation has one, what's new and About.",
  },
  "guide.app.feedback": {
    id: "guide.app.feedback",
    defaultMessage:
      "Feedback: tell the administrators about a problem, an idea or a question, from any page. The page's name, the version and your browser go with it; never images or patient data.",
  },
  "guide.app.account": {
    id: "guide.app.account",
    defaultMessage:
      "Your account: profile, devices, security, locking, the language, signing out and the theme (system, light or dark).",
  },
  "guide.app.about": {
    id: "guide.app.about",
    defaultMessage:
      "About: the version, the licence, the exact source of this build, the terms of use and the privacy notice.",
  },
  "guide.projects.needsYou": {
    id: "guide.projects.needsYou",
    defaultMessage:
      "What waits for you across your projects, each with the page that deals with it. Invitations wait here too.",
  },
  "guide.projects.new": {
    id: "guide.projects.new",
    defaultMessage:
      "Create a project of your own: give it a title, then set it up. A superadmin allowed this account, up to a number of projects.",
  },
  "guide.projects.limit": {
    id: "guide.projects.limit",
    defaultMessage:
      "This account has created all the projects it may. A superadmin can raise the limit.",
  },
  "guide.projects.list": {
    id: "guide.projects.list",
    defaultMessage: "The projects you are in. Open one to see its data and tasks.",
  },
  "guide.projects.search": {
    id: "guide.projects.search",
    defaultMessage: "Find a project by its title, slug or summary.",
  },
  "guide.projects.card": {
    id: "guide.projects.card",
    defaultMessage: "A project with its status, your role and, in multi-site projects, your site.",
  },
  "guide.projects.invitations": {
    id: "guide.projects.invitations",
    defaultMessage: "Invitations waiting for you.",
  },
  "guide.projects.console": {
    id: "guide.projects.console",
    defaultMessage: "The instance console: projects, requests, accounts, health and audit.",
  },
  "guide.projects.guide": {
    id: "guide.projects.guide",
    defaultMessage: "Open this guide again on any page, from Help.",
  },
  "guide.project.badges": {
    id: "guide.project.badges",
    defaultMessage: "Status, your role and your site.",
  },
  "guide.project.needs": {
    id: "guide.project.needs",
    defaultMessage:
      "What waits for you in this project: people waiting for access, items ready for consensus, releases and your drafts. Shown only when something waits.",
  },
  "guide.project.workspace": {
    id: "guide.project.workspace",
    defaultMessage: "The workspace: browse the patients, view their images and answer the tasks.",
  },
  "guide.project.progress": {
    id: "guide.project.progress",
    defaultMessage:
      "Each required task's items done, as the server counts submitted annotations within your sites.",
  },
  "guide.project.pages": {
    id: "guide.project.pages",
    defaultMessage:
      "The project's pages your role may open, in the menu: Workspace, Data, People, Processors, Statistics, Releases and Settings. The menu stays on every page of the project.",
  },
  "guide.project.figures": {
    id: "guide.project.figures",
    defaultMessage:
      "A figure per page at a glance: patients, active people, active processors, releases ready (and failed), sealed snapshots and the manifest version. Each opens its page.",
  },
  "guide.project.about": {
    id: "guide.project.about",
    defaultMessage: "The protocol and notes the admins wrote.",
  },
  "guide.project.activation": {
    id: "guide.project.activation",
    defaultMessage:
      "What setting up still needs, each with the step that does it. It goes away once the project is active and its first version is published.",
  },
  "guide.project.logAlert": {
    id: "guide.project.logAlert",
    defaultMessage:
      "This browser stopped trusting the project. Confirm only after an admin you know reads you the numbers by phone or in person.",
  },
  "guide.members.invite": {
    id: "guide.members.invite",
    defaultMessage: "Invite people by email, with a role and, in multi-site projects, a site.",
  },
  "guide.members.joinRequests": {
    id: "guide.members.joinRequests",
    defaultMessage:
      "People with a demo account who asked to join this demo project. Invite them as anyone else, or dismiss the request.",
  },
  "guide.members.table": {
    id: "guide.members.table",
    defaultMessage:
      "Everyone with access, with role, sites, permissions and where their access stands.",
  },
  "guide.members.roles": {
    id: "guide.members.roles",
    defaultMessage: "What each role may do.",
  },
  "guide.members.readersTab": {
    id: "guide.members.readersTab",
    defaultMessage: "Readers: who annotates the tasks that assign their readers.",
  },
  "guide.members.assignments": {
    id: "guide.members.assignments",
    defaultMessage:
      "Tasks that only the people assigned annotate: tick who annotates each one. Changes apply at once.",
  },
  "guide.data.views": {
    id: "guide.data.views",
    defaultMessage: "Folders: who reads which patients. Patients: every patient, with its images.",
  },
  "guide.data.list": {
    id: "guide.data.list",
    defaultMessage:
      "Every patient you may see. Search by pseudonym, and pick one to see its studies and series.",
  },
  "guide.data.patient": {
    id: "guide.data.patient",
    defaultMessage: "The picked patient's series. Pick one to open it in the workspace.",
  },
  "guide.data.upload": {
    id: "guide.data.upload",
    defaultMessage: "Adds images to the project: new patients, or more of those there are.",
  },
  "guide.data.continue": {
    id: "guide.data.continue",
    defaultMessage: "Opens the next item of your queue, ready to annotate.",
  },
  "guide.anonymize.progress": {
    id: "guide.anonymize.progress",
    defaultMessage:
      "How many pictures of this folder are checked. In a release you are looking through, how many of its pictures you have looked at.",
  },
  "guide.anonymize.draw": {
    id: "guide.anonymize.draw",
    defaultMessage:
      "Drag a box over a name, a date or a face. It turns black at once for everybody, and in every release. The uploaded file never changes.",
  },
  "guide.anonymize.covered": {
    id: "guide.anonymize.covered",
    defaultMessage:
      "The boxes on this picture and who drew them. Choose one to say how long it holds: this slice, some of them or all. You remove your own; an admin removes any.",
  },
  "guide.anonymize.suggested": {
    id: "guide.anonymize.suggested",
    defaultMessage: "Boxes a processor proposes. They cover nothing until you press Cover.",
  },
  "guide.anonymize.peek": {
    id: "guide.anonymize.peek",
    defaultMessage: "Hold it to see what the boxes hide. Only you see it, and only while you hold.",
  },
  "guide.anonymize.done": {
    id: "guide.anonymize.done",
    defaultMessage:
      "Press it once nothing else on the picture identifies the patient. It is marked as checked, by you, and the next one opens.",
  },
  "guide.anonymize.patients": {
    id: "guide.anonymize.patients",
    defaultMessage:
      "The previous and the next patient, also with Shift and the up and down arrows.",
  },
  "guide.folders.table": {
    id: "guide.folders.table",
    defaultMessage:
      "The people on a folder read every patient in it, and nobody else annotates there. A folder without people is open to every reader. The bars show how many patients each reader has finished.",
  },
  "guide.folders.divide": {
    id: "guide.folders.divide",
    defaultMessage:
      "Shares the patients in no folder evenly: one folder for each reader, or a number of folders. Some patients can go to two people, to measure agreement. You see the result before anything is made.",
  },
  "guide.folders.new": {
    id: "guide.folders.new",
    defaultMessage: "An empty folder. Move patients into it and put people on it.",
  },
  "guide.folders.readers": {
    id: "guide.folders.readers",
    defaultMessage:
      "Who reads the folder. Changing it, or moving a patient, never deletes an answer.",
  },
  "guide.folders.patients": {
    id: "guide.folders.patients",
    defaultMessage: "The patients of the folder picked in the table. Tick some to move them.",
  },
  "guide.members.confirm": {
    id: "guide.members.confirm",
    defaultMessage:
      "Someone signs in differently now: call them or meet them and compare the numbers, digit by digit, before you let them in.",
  },
  "guide.members.actions": {
    id: "guide.members.actions",
    defaultMessage:
      "Change a member's role or site, or remove them. In end-to-end encrypted projects, Numbers to compare shows what to read to a member who calls you.",
  },
  "guide.members.admins": {
    id: "guide.members.admins",
    defaultMessage:
      "Keep at least two admins: if every admin loses access, the data cannot be recovered.",
  },
  "guide.processors.views": {
    id: "guide.processors.views",
    defaultMessage:
      "Pipeline shows how the processors connect, Jobs lists what they ran, Connections holds their registrations and tokens.",
  },
  "guide.processors.pipeline": {
    id: "guide.processors.pipeline",
    defaultMessage:
      "Read it left to right: what starts each processor, the tasks and series it writes into, then the processors that read those. Arrow keys move between cards.",
  },
  "guide.processors.inspector": {
    id: "guide.processors.inspector",
    defaultMessage:
      "The selected card in words: its trigger, what it reads and writes, its settings, the proposals readers see, its recent jobs and its actions.",
  },
  "guide.processors.live": {
    id: "guide.processors.live",
    defaultMessage: "Shows each processor's open jobs and its failures of the last 7 days.",
  },
  "guide.processors.pipelineEmpty": {
    id: "guide.processors.pipelineEmpty",
    defaultMessage:
      "No processor yet: add one in Settings, from the catalog or from a descriptor file, then register it.",
  },
  "guide.processors.panel": {
    id: "guide.processors.panel",
    defaultMessage: "Processors registered for this project, with their access and status.",
  },
  "guide.processors.register": {
    id: "guide.processors.register",
    defaultMessage:
      "Register a processor from its descriptor file and its operator's public keys. The registration commits to the file's exact bytes, so choose the file the processor runs with. A full-project processor receives the project key and every member sees its badge. A token is shown once: give it, with the registration ID and the project root, to the operator through a channel you trust.",
  },
  "guide.processors.access": {
    id: "guide.processors.access",
    defaultMessage:
      "Per-job processors read only their jobs' inputs. Full-project ones hold the project key, and every member sees their badge.",
  },
  "guide.processors.chain": {
    id: "guide.processors.chain",
    defaultMessage:
      "Each processor in one line: the data it reads, the tasks of its inputs with the processors that write them, then what it writes. One that runs on upload and reads annotations waits until each item has them.",
  },
  "guide.processors.catalog": {
    id: "guide.processors.catalog",
    defaultMessage:
      "Processors this installation offers. Add one to the manifest in Settings (Processors), then register it here.",
  },
  "guide.processors.jobs": {
    id: "guide.processors.jobs",
    defaultMessage:
      "Jobs with their status, progress, inputs, outputs and logs. Open jobs can be cancelled.",
  },
  "guide.processors.jobFilters": {
    id: "guide.processors.jobFilters",
    defaultMessage:
      "Filter the jobs by status, processor and creation date. Targets show their pseudonym and series, decrypted on this device.",
  },
  "guide.export.page": {
    id: "guide.export.page",
    defaultMessage:
      "Release: an export worker decrypts what you choose and packages it as a plain zip archive.",
  },
  "guide.export.workers": {
    id: "guide.export.workers",
    defaultMessage:
      "The export workers this project trusts. This server's worker lets the operator see what it packages; one your institution runs keeps its keys off this server.",
  },
  "guide.export.selection": {
    id: "guide.export.selection",
    defaultMessage:
      "Filter the patients, then choose rows: a patient or study takes what it holds, with its parents.",
  },
  "guide.export.annotations": {
    id: "guide.export.annotations",
    defaultMessage:
      "Choose tasks, their labels and the statuses to take. Accepted only is one click.",
  },
  "guide.export.options": {
    id: "guide.export.options",
    defaultMessage:
      "Formats (the native layout, tables, labelmaps, and standard formats such as DICOM SEG, nnU-Net or COCO), where the archive is stored, how many days it is kept, folder names and the dataset card's texts. They autosave on this device.",
  },
  "guide.export.disclosure": {
    id: "guide.export.disclosure",
    defaultMessage:
      "Who decrypts the release and who can read the archive, before you confirm. This server's export worker lets the server's operator see the data while it is packaged, and archives kept on this server stay unencrypted until they expire.",
  },
  "guide.export.confirm": {
    id: "guide.export.confirm",
    defaultMessage:
      "Grants the chosen objects' keys to the worker and starts the export. Then you can close the browser.",
  },
  "guide.export.server.page": {
    id: "guide.export.server.page",
    defaultMessage: "Release: what you choose is packaged as a plain zip archive.",
  },
  "guide.export.server.disclosure": {
    id: "guide.export.server.disclosure",
    defaultMessage:
      "Who can read the archive, before you confirm. It stays unencrypted on this server until it expires.",
  },
  "guide.export.server.confirm": {
    id: "guide.export.server.confirm",
    defaultMessage: "Starts the release. Then you can close the browser.",
  },
  "guide.stats.server.tabs": {
    id: "guide.stats.server.tabs",
    defaultMessage:
      "Progress shows the tasks, the readers and their time. Reports: agreement between readers, labels, processors against readers.",
  },
  "guide.statistics.server.reports": {
    id: "guide.statistics.server.reports",
    defaultMessage: "A report is a release with the statistics report among its formats.",
  },
  "guide.export.list": {
    id: "guide.export.list",
    defaultMessage:
      "Releases with their progress, size and expiry. Copy a ready release's link, its code if it is protected, and the curl command; replace the link, or revoke it to delete the files.",
  },
  "guide.download.page": {
    id: "guide.download.page",
    defaultMessage:
      "A release shared with you: anyone with this link, and its code if it has one, can download it until it expires. An internal release opens only for members of its project.",
  },
  "guide.download.parts": {
    id: "guide.download.parts",
    defaultMessage: "Each part is a complete zip archive. Compare its SHA-256 after downloading.",
  },
  "guide.download.curl": {
    id: "guide.download.curl",
    defaultMessage: "On a server, download with curl: the command resumes an interrupted download.",
  },
  "guide.project.readers": {
    id: "guide.project.readers",
    defaultMessage:
      "Each reader's and processor's work: submitted, drafts and AI proposals, per task, and when they last annotated.",
  },
  "guide.releases.views": {
    id: "guide.releases.views",
    defaultMessage:
      "Releases, snapshots and the archive each have a tab. The address keeps the tab, so you can link to it.",
  },
  "guide.stats.tabs": {
    id: "guide.stats.tabs",
    defaultMessage:
      "Progress shows the tasks, the readers and their time. Reports are made by the export worker: agreement between readers, labels, processors against readers.",
  },
  "guide.export.source": {
    id: "guide.export.source",
    defaultMessage:
      "Export a selection you choose here, or a snapshot: its objects and annotations as they were when it was sealed.",
  },
  "guide.snapshots.page": {
    id: "guide.snapshots.page",
    defaultMessage:
      "A snapshot lists every object of the project and each annotation's revision, signed by the admin who made it. Exporting it later gives the same data.",
  },
  "guide.snapshots.new": {
    id: "guide.snapshots.new",
    defaultMessage:
      "Name the release and make it. The name and notes are encrypted; the form autosaves on this device.",
  },
  "guide.snapshots.options": {
    id: "guide.snapshots.options",
    defaultMessage:
      "With the consensus applied, a recorded consensus replaces the readers' answers it combines. Choose whether submitted annotations count, or accepted ones only.",
  },
  "guide.snapshots.list": {
    id: "guide.snapshots.list",
    defaultMessage:
      "Each snapshot's signature is checked here against the project's signed log. Export one, or delete it.",
  },
  "guide.snapshots.compare": {
    id: "guide.snapshots.compare",
    defaultMessage:
      "Choose two snapshots: what the later one added, removed or holds at another revision, by kind and by task.",
  },
  "guide.setupFirst.page": {
    id: "guide.setupFirst.page",
    defaultMessage:
      "This page opens once the setup is finished and the first version published. Until then, a project has its home, its members and its setup.",
  },
  "guide.setupFirst.links": {
    id: "guide.setupFirst.links",
    defaultMessage:
      "Admins continue setting up from here; the project home lists what is still missing.",
  },
  "guide.console.projects.terms": {
    id: "guide.console.projects.terms",
    defaultMessage:
      "When the terms of use change, email every project's admins from here, at least 30 days before the change applies, as the terms promise.",
  },
  "guide.console.project.end": {
    id: "guide.console.project.end",
    defaultMessage:
      "Status suspends, archives or makes a project read-only. Before a project ends, announce the day from it, so that its admins can export what they need; deleting the project is a separate step.",
  },
  "guide.console.feedback.table": {
    id: "guide.console.feedback.table",
    defaultMessage:
      "What people report or suggest from the Feedback entry, with the page they were on. Select a row to read it.",
  },
  "guide.console.feedback.filter": {
    id: "guide.console.feedback.filter",
    defaultMessage: "Open items by default; close one once it is handled.",
  },
  "guide.console.feedback.notices": {
    id: "guide.console.feedback.notices",
    defaultMessage: "Emails about new feedback, for your account only.",
  },
  "guide.console.feedback.github": {
    id: "guide.console.feedback.github",
    defaultMessage:
      "Open it as a prefilled GitHub issue (public: the sender's email is left out), then paste the issue's address back here.",
  },
  "guide.console.requests.digest": {
    id: "guide.console.requests.digest",
    defaultMessage:
      "Many requests? Get one email a day listing those that arrived since the last one, instead of one each.",
  },
  "guide.archive.page": {
    id: "guide.archive.page",
    defaultMessage:
      "When a manifest edit removes or changes what annotations or answers use, the admin maps them to what stays or archives them. Archived ones land here.",
  },
  "guide.archive.annotations": {
    id: "guide.archive.annotations",
    defaultMessage:
      "Each archived annotation under the task version that describes it, with its reader and the version that archived it. They no longer count, and releases take them on request.",
  },
  "guide.archive.answers": {
    id: "guide.archive.answers",
    defaultMessage:
      "Clinical form answers archived from the patients' forms, with the version that archived them.",
  },
  "guide.statistics.page": {
    id: "guide.statistics.page",
    defaultMessage:
      "Statistics: progress as the server counts it, and reports on what the annotations say. Nothing is computed in this browser.",
  },
  "guide.statistics.days": {
    id: "guide.statistics.days",
    defaultMessage: "Annotations submitted on each of the last 30 days.",
  },
  "guide.statistics.time": {
    id: "guide.statistics.time",
    defaultMessage:
      "Time spent annotating, from the annotation sessions: active time, sessions, items touched and time per item.",
  },
  "guide.statistics.reports": {
    id: "guide.statistics.reports",
    defaultMessage:
      "A report is a release with the statistics report among its formats. The export worker computes it, also on encrypted projects.",
  },
  "guide.statistics.progress": {
    id: "guide.statistics.progress",
    defaultMessage:
      "Each task's items done, and the readers' work. Admins see every reader; others see their own work.",
  },
  "guide.welcome.profile": {
    id: "guide.welcome.profile",
    defaultMessage:
      "Your name, affiliation and institution. The operators of this instance see them; your account menu's Profile changes them later.",
  },
  "guide.welcome.terms": {
    id: "guide.welcome.terms",
    defaultMessage: "The terms of using this research platform, with their version.",
  },
  "guide.welcome.accept": {
    id: "guide.welcome.accept",
    defaultMessage: "Accept the terms to continue. A new version asks again.",
  },
  "guide.profile.fields": {
    id: "guide.profile.fields",
    defaultMessage:
      "Your name, affiliation and institution, as the operators of this instance see them.",
  },
  "guide.profile.state": {
    id: "guide.profile.state",
    defaultMessage: "Changes go to the server as you type.",
  },
  "guide.profile.terms": {
    id: "guide.profile.terms",
    defaultMessage: "The research-use terms you accepted, and when.",
  },
  "guide.profile.updates": {
    id: "guide.profile.updates",
    defaultMessage: "Whether we email you about updates to Yggdrasil, and since when.",
  },
  "guide.account.tabs": {
    id: "guide.account.tabs",
    defaultMessage:
      "Your account in one place: profile and preferences, security and signed-in browsers.",
  },
  "guide.profile.preferences": {
    id: "guide.profile.preferences",
    defaultMessage: "The language and theme of the app are in your account menu: this opens it.",
  },
  "guide.devices.signOutOthers": {
    id: "guide.devices.signOutOthers",
    defaultMessage: "Signs out every other browser at once; this one stays signed in.",
  },
  "guide.devices.list": {
    id: "guide.devices.list",
    defaultMessage: "Your browsers, signed in or remembered.",
  },
  "guide.devices.revoke": {
    id: "guide.devices.revoke",
    defaultMessage:
      "Remove a device you no longer use, or one you lost: it is signed out and forgotten.",
  },
  "guide.security.password": {
    id: "guide.security.password",
    defaultMessage: "Your data password opens your data on a new browser, with the email code.",
  },
  "guide.security.slots": {
    id: "guide.security.slots",
    defaultMessage: "Remember this browser, or forget it.",
  },
  "guide.security.approve": {
    id: "guide.security.approve",
    defaultMessage:
      "A new browser of yours asks to open your data: type its code here, or scan its QR code, and compare the codes.",
  },
  "guide.signIn.email": {
    id: "guide.signIn.email",
    defaultMessage:
      "Your email address. No password: a code signs you in, sent there or shown by your authenticator app.",
  },
  "guide.signIn.byApp": {
    id: "guide.signIn.byApp",
    defaultMessage:
      "Set up an authenticator app here before? Its code works in place of the email.",
  },
  "guide.signIn.code": {
    id: "guide.signIn.code",
    defaultMessage: "The code from the email. Paste it, spaces and all.",
  },
  "guide.signIn.remember": {
    id: "guide.signIn.remember",
    defaultMessage:
      "Keep it ticked on your own computer: next time asks for less. Untick it on a shared one.",
  },
  "guide.signIn.secondStep": {
    id: "guide.signIn.secondStep",
    defaultMessage: "The 6 digits your authenticator app shows now. Each code works once.",
  },
  "guide.signIn.secondStepSetup": {
    id: "guide.signIn.secondStepSetup",
    defaultMessage:
      "Admins need an authenticator app. Scan the code with it, or copy the key into it.",
  },
  "guide.signIn.otherWays": {
    id: "guide.signIn.otherWays",
    defaultMessage: "Another browser of yours, or starting over with a new password.",
  },
  "guide.removeAdmin.act": {
    id: "guide.removeAdmin.act",
    defaultMessage: "Takes back only the admin the email names, in that one project.",
  },
  "guide.unsubscribe.act": {
    id: "guide.unsubscribe.act",
    defaultMessage: "Stops only the emails about updates. You need not sign in.",
  },
  "guide.newBrowser.signOut": {
    id: "guide.newBrowser.signOut",
    defaultMessage: "Signs out only the browser the email names.",
  },
  "guide.security.secondStep": {
    id: "guide.security.secondStep",
    defaultMessage:
      "Your second sign-in step: move it to another authenticator app, or get new recovery codes.",
  },
  "guide.signIn.request": {
    id: "guide.signIn.request",
    defaultMessage: "Lead a study and need a project? Request one.",
  },
  "guide.signIn.signUp": {
    id: "guide.signIn.signUp",
    defaultMessage: "No account? Create a demo account yourself.",
  },
  "guide.signUp.email": {
    id: "guide.signUp.email",
    defaultMessage:
      "Your email address. The browser runs a short check first, then a code is sent there.",
  },
  "guide.signUp.profile": {
    id: "guide.signUp.profile",
    defaultMessage: "Who you are, as the operators of this instance see it.",
  },
  "guide.signUp.updates": {
    id: "guide.signUp.updates",
    defaultMessage: "Tick it to hear about new versions. Your Profile page changes it later.",
  },
  "guide.signUp.signIn": {
    id: "guide.signUp.signIn",
    defaultMessage: "Already have an account? Sign in instead.",
  },
  "guide.signIn.language": {
    id: "guide.signIn.language",
    defaultMessage: "The interface language. Once you sign in, your account keeps it.",
  },
  "guide.request.language": {
    id: "guide.request.language",
    defaultMessage: "The interface language. Replies to your request come in it.",
  },
  "guide.request.form": {
    id: "guide.request.form",
    defaultMessage: "Tell the instance's operators about the project you lead.",
  },
  "guide.request.next": {
    id: "guide.request.next",
    defaultMessage:
      "What happens after you send the request: the operators reply by email, and once it is approved you are invited to set the project up.",
  },
  "guide.request.email": {
    id: "guide.request.email",
    defaultMessage: "Your email address, verified with a code when you send the request.",
  },
  "guide.request.modalities": {
    id: "guide.request.modalities",
    defaultMessage: "The kinds of data you will collect.",
  },
  "guide.request.responsibility": {
    id: "guide.request.responsibility",
    defaultMessage: "You stay responsible for the data: privacy, ethics approval and consent.",
  },
  "guide.unlock.unlock": {
    id: "guide.unlock.unlock",
    defaultMessage: "Confirm it's you to open project data on this page.",
  },
  "guide.unlock.password": {
    id: "guide.unlock.password",
    defaultMessage: "Your data password opens your data on any browser.",
  },
  "guide.unlock.otherDevice": {
    id: "guide.unlock.otherDevice",
    defaultMessage:
      "Or let a device where you're signed in approve this one, after you compare a code on both.",
  },
  "guide.unlock.startOver": {
    id: "guide.unlock.startOver",
    defaultMessage:
      "Forgot your password, with no remembered browser left? Start over with a new one. Someone then has to let you back in to the projects you are an admin of, and to end-to-end encrypted ones.",
  },
  "guide.unlock.trust": {
    id: "guide.unlock.trust",
    defaultMessage:
      "Remember this browser so you aren't asked next time. Never on a shared computer.",
  },
  "guide.keySetup.setup": {
    id: "guide.keySetup.setup",
    defaultMessage: "This browser is being prepared to open your data.",
  },
  "guide.console.projects.table": {
    id: "guide.console.projects.table",
    defaultMessage: "Every project with its usage and quotas. Plaintext metadata only.",
  },
  "guide.console.projects.filter": {
    id: "guide.console.projects.filter",
    defaultMessage:
      "Filter by title, slug or status; sort by any column. The server pages the table: choose the rows per page under it.",
  },
  "guide.console.projects.requests": {
    id: "guide.console.projects.requests",
    defaultMessage: "Project requests waiting for a decision.",
  },
  "guide.console.overview.figures": {
    id: "guide.console.overview.figures",
    defaultMessage:
      "Projects, who is online, failed jobs and email delivery over the last 24 hours.",
  },
  "guide.console.overview.maintenance": {
    id: "guide.console.overview.maintenance",
    defaultMessage: "The next maintenance window. Schedule, move or cancel one on the Status page.",
  },
  "guide.console.overview.sections": {
    id: "guide.console.overview.sections",
    defaultMessage:
      "The console's sections: requests, projects, users, the processor and plugin catalogs, and the instance's status.",
  },
  "guide.console.projects.health": {
    id: "guide.console.projects.health",
    defaultMessage: "Database, storage, email and job queue.",
  },
  "guide.console.project.counts": {
    id: "guide.console.project.counts",
    defaultMessage: "Storage, patients, annotations, members and processors of the project.",
  },
  "guide.console.project.quotas": {
    id: "guide.console.project.quotas",
    defaultMessage: "Usage against the quotas.",
  },
  "guide.console.project.actions": {
    id: "guide.console.project.actions",
    defaultMessage: "Change quotas or status, or delete the project by destroying its keys.",
  },
  "guide.console.project.audit": {
    id: "guide.console.project.audit",
    defaultMessage: "The project's audit chain, without encrypted reasons.",
  },
  "guide.console.requests.table": {
    id: "guide.console.requests.table",
    defaultMessage:
      "Requests for new projects. Open ones are shown first. On a row, Enter opens the request; A, D and Q approve, decline or ask for details.",
  },
  "guide.console.requests.filter": {
    id: "guide.console.requests.filter",
    defaultMessage: "Show requests by status.",
  },
  "guide.console.requests.notices": {
    id: "guide.console.requests.notices",
    defaultMessage:
      "Emails about new requests, for your account only. The count beside Requests shows those you have not seen.",
  },
  "guide.console.request.request": {
    id: "guide.console.request.request",
    defaultMessage: "What the requester told you about the project.",
  },
  "guide.console.request.actions": {
    id: "guide.console.request.actions",
    defaultMessage:
      "Approve it as a new project with the requester as its first admin, ask for details, or decline.",
  },
  "guide.console.users.search": {
    id: "guide.console.users.search",
    defaultMessage: "Find accounts by email.",
  },
  "guide.console.users.tier": {
    id: "guide.console.users.tier",
    defaultMessage: "Demo accounts alone, with how many came in and how many came back.",
  },
  "guide.console.users.updates": {
    id: "guide.console.users.updates",
    defaultMessage: "Write to the people you pick about updates.",
  },
  "guide.console.updates.form": {
    id: "guide.console.updates.form",
    defaultMessage: "The subject and the text, in English and, if you want, in Italian.",
  },
  "guide.console.updates.preview": {
    id: "guide.console.updates.preview",
    defaultMessage: "How the email looks, with the link that stops them.",
  },
  "guide.console.updates.people": {
    id: "guide.console.updates.people",
    defaultMessage:
      "Tick people, or filter and select all shown. People who did not ask for updates are marked and added apart; people who unsubscribed cannot be picked.",
  },
  "guide.console.updates.test": {
    id: "guide.console.updates.test",
    defaultMessage: "Sends it to you alone, if you want to see it in your mailbox first.",
  },
  "guide.console.updates.send": {
    id: "guide.console.updates.send",
    defaultMessage: "Shows who gets it before it goes. Nobody gets the same text twice.",
  },
  "guide.console.updates.sent": {
    id: "guide.console.updates.sent",
    defaultMessage:
      "What was sent, when and by whom. A subject opens the list of people, and lets you send the text to others.",
  },
  "guide.console.users.table": {
    id: "guide.console.users.table",
    defaultMessage: "Accounts with their status and last sign-in.",
  },
  "guide.console.processors.catalog": {
    id: "guide.console.processors.catalog",
    defaultMessage:
      "The processors this installation offers its projects. An entry is an offer, not a verification: a project registers it with its operator's keys before it reaches any data.",
  },
  "guide.console.processors.add": {
    id: "guide.console.processors.add",
    defaultMessage:
      "Add a processor's descriptor file, with the container image to run (pinned by digest) and a note on who runs it.",
  },
  "guide.console.processors.entry": {
    id: "guide.console.processors.entry",
    defaultMessage:
      "Each entry's details, image and note. Withdrawing stops offering it; projects that registered it keep it.",
  },
  "guide.console.plugins.catalog": {
    id: "guide.console.plugins.catalog",
    defaultMessage:
      "Modality plugins and annotation types from outside this installation. An enabled plugin runs in every member's app with the app's privileges and sees what members open and annotate: enable only code you reviewed. Enabling one version disables the others; disabling keeps its annotations, which no app shows until it is enabled again.",
  },
  "guide.console.plugins.add": {
    id: "guide.console.plugins.add",
    defaultMessage:
      "Pick a plugin package's two files: its manifest (yggdrasil-plugin.json) and its module. The module must match the manifest's integrity. Packages are added disabled.",
  },
  "guide.console.plugins.entry": {
    id: "guide.console.plugins.entry",
    defaultMessage:
      "Enable a plugin to load it in members' apps from their next start, disable it to stop. The badge says whether it loaded in this browser.",
  },
  "guide.console.user.facts": {
    id: "guide.console.user.facts",
    defaultMessage: "The account's status, keys and sign-ins.",
  },
  "guide.console.user.creation": {
    id: "guide.console.user.creation",
    defaultMessage:
      "Let the account create its own projects, and how many. It applies at once and is recorded in the audit log; Undo puts it back. Demo accounts never can; superadmins always can, without a limit.",
  },
  "guide.console.user.actions": {
    id: "guide.console.user.actions",
    defaultMessage:
      "Suspend or reinstate the account, reset its identity, sign out all its sessions without suspending it, or make it a superadmin (or stop it being one). Reset an identity only for someone who lost their password and every remembered browser, after verifying who they are outside this app; nothing they could read is removed, and admins share each project key again.",
  },
  "guide.console.settings.glance": {
    id: "guide.console.settings.glance",
    defaultMessage:
      "What applies now: off, or the provider and model, and where it comes from: set here, the server's environment, or the default. Once something is set here, Use the environment's value goes back to it.",
  },
  "guide.console.settings.leaves": {
    id: "guide.console.settings.leaves",
    defaultMessage:
      "What leaves the installation when the assistant is on: what project admins give it to set up a project. Never images, annotations or keys.",
  },
  "guide.console.settings.provider": {
    id: "guide.console.settings.provider",
    defaultMessage:
      "Choose where the assistant's text goes. A preset fills in the address; Custom takes any OpenAI-compatible endpoint, such as a server of your own.",
  },
  "guide.console.settings.model": {
    id: "guide.console.settings.model",
    defaultMessage:
      "To change the model, type its ID here and press Apply. The API key stays as it is, as long as the address does.",
  },
  "guide.console.settings.key": {
    id: "guide.console.settings.key",
    defaultMessage:
      "The key is write-only: stored encrypted and shown only by its last four characters. Replace or remove it at any time; a new address needs it again.",
  },
  "guide.console.settings.advanced": {
    id: "guide.console.settings.advanced",
    defaultMessage: "Limits on answer length, time and turns, with their defaults.",
  },
  "guide.console.settings.test": {
    id: "guide.console.settings.test",
    defaultMessage:
      "One small call with what is on screen: whether the endpoint answers, accepts the key, knows the model and calls a tool. Nothing is stored.",
  },
  "guide.console.settings.apply": {
    id: "guide.console.settings.apply",
    defaultMessage:
      "Apply changes the endpoint and its key together, at once, for everyone. The message that follows has Undo when the change can be taken back.",
  },
  "guide.console.settings.speech": {
    id: "guide.console.settings.speech",
    defaultMessage:
      "The processor that hears readers dictate: whether it runs, in how many projects it is, and the choice of another. A project gets it only when its admin adds it.",
  },
  "guide.console.health.status": {
    id: "guide.console.health.status",
    defaultMessage:
      "Overall state: degraded when a check fails, no worker runs or migrations are pending.",
  },
  "guide.console.health.queue": {
    id: "guide.console.health.queue",
    defaultMessage: "Background jobs: due, running and failed.",
  },
  "guide.console.maintenance.open": {
    id: "guide.console.maintenance.open",
    defaultMessage:
      "The scheduled or running window. Start it now, move it or cancel it while it is scheduled; every user's banner follows.",
  },
  "guide.console.maintenance.schedule": {
    id: "guide.console.maintenance.schedule",
    defaultMessage:
      "Schedule a window when none is open. Users see a banner at once; they cannot dismiss it in the last 10 minutes.",
  },
  "guide.console.maintenance.now": {
    id: "guide.console.maintenance.now",
    defaultMessage: "Who is online and the work a restart would interrupt now.",
  },
  "guide.console.maintenance.history": {
    id: "guide.console.maintenance.history",
    defaultMessage: "The latest windows, with when they began and ended and who scheduled them.",
  },
  "guide.console.activity.now": {
    id: "guide.console.activity.now",
    defaultMessage: "Accounts online and the work in progress that a restart interrupts.",
  },
  "guide.console.activity.online": {
    id: "guide.console.activity.online",
    defaultMessage: "Accounts with a session seen in the last 15 minutes.",
  },
  "guide.console.activity.pattern": {
    id: "guide.console.activity.pattern",
    defaultMessage:
      "Average active accounts per weekday and hour over the last eight weeks, in your time zone. Hover or use the arrow keys to read a slot.",
  },
  "guide.console.activity.quiet": {
    id: "guide.console.activity.quiet",
    defaultMessage:
      "The quietest hours from a day ahead, at night when nothing tells them apart. Pressing one fills the Start field.",
  },
  "guide.console.audit.chain": {
    id: "guide.console.audit.chain",
    defaultMessage: "The instance's audit chain: every superadmin action.",
  },
  "guide.console.audit.export": {
    id: "guide.console.audit.export",
    defaultMessage: "Export a chain with the server's own verification, to check it offline.",
  },
  "guide.setup.steps": {
    id: "guide.setup.steps",
    defaultMessage:
      "Settings in four parts: protection, data, work and publishing. Each step edits one part of the manifest; a mark counts what is left to do there. A field shows what it needs once you edit or leave it, and every step shows it all once you reach Review. Once published, the same steps stay the project's settings.",
  },
  "guide.setupGuided.ownWords": {
    id: "guide.setupGuided.ownWords",
    defaultMessage:
      "Describe your project in your own words. The assistant makes the changes you state and proposes the rest for you to accept.",
  },
  "guide.setupGuided.start": {
    id: "guide.setupGuided.start",
    defaultMessage:
      "Start from an example project, or answer five questions. Nothing is created until you confirm.",
  },
  "guide.setupGuided.conversation": {
    id: "guide.setupGuided.conversation",
    defaultMessage:
      "Each step lists everything you can choose: tick a row to add it, or press How it works to read about it. Every change can be undone. A violet card is a proposal: accept it, change it or set it aside.",
  },
  "guide.setupGuided.decisions": {
    id: "guide.setupGuided.decisions",
    defaultMessage:
      "Five steps make a project. Each turns green once decided; select one to go back to it.",
  },
  "guide.setupGuided.preview": {
    id: "guide.setupGuided.preview",
    defaultMessage:
      "The preview is the Workspace your readers will see, on sample images. It follows every change.",
  },
  "guide.setupGuided.fullEditor": {
    id: "guide.setupGuided.fullEditor",
    defaultMessage:
      "Every setting is also in the full editor. Both work on the same draft: switch at any time.",
  },
  "guide.setupChange.ownWords": {
    id: "guide.setupChange.ownWords",
    defaultMessage:
      "Say what to change in your own words. The assistant makes the changes you state and proposes the rest.",
  },
  "guide.setupChange.changes": {
    id: "guide.setupChange.changes",
    defaultMessage:
      "Every change from the published version, in plain words. Take back one, or all of them.",
  },
  "guide.setupChange.conversation": {
    id: "guide.setupChange.conversation",
    defaultMessage:
      "When a change concerns saved annotations, you are told how many and asked what happens to them. The assistant never decides that.",
  },
  "guide.setupChange.decisions": {
    id: "guide.setupChange.decisions",
    defaultMessage:
      "The project as it is. What you changed is marked in blue; select a step to see everything that is possible there, and change it without typing.",
  },
  "guide.setupChange.preview": {
    id: "guide.setupChange.preview",
    defaultMessage:
      "The preview is the Workspace your readers will see after you publish. It follows every change.",
  },
  "guide.setupChange.fullEditor": {
    id: "guide.setupChange.fullEditor",
    defaultMessage:
      "Every setting is also in the full editor. Both work on the same draft: switch at any time.",
  },
  "guide.setupChange.review": {
    id: "guide.setupChange.review",
    defaultMessage:
      "Review everything and publish the next version here. Until then nothing changes for the project's people.",
  },
  "guide.setup.change": {
    id: "guide.setup.change",
    defaultMessage:
      "Change the project by saying what you want, as when you created it, or edit each setting yourself. Both work on the same draft.",
  },
  "guide.setup.template": {
    id: "guide.setup.template",
    defaultMessage: "Start from a starter template, import a manifest file or export the draft.",
  },
  "guide.setup.basics.public": {
    id: "guide.setup.basics.public",
    defaultMessage: "The title and summary people outside the project may see.",
  },
  "guide.setup.basics.private": {
    id: "guide.setup.basics.private",
    defaultMessage: "The protocol and notes, encrypted for the project's people.",
  },
  "guide.setup.basics.banner": {
    id: "guide.setup.basics.banner",
    defaultMessage:
      "A picture for the project's card and page, cropped and encrypted on this device. Without one, a pattern is drawn.",
  },
  "guide.setup.basics.sites": {
    id: "guide.setup.basics.sites",
    defaultMessage: "Sites of a multi-centre project. People can be scoped to one.",
  },
  "guide.setup.basics.processLog": {
    id: "guide.setup.basics.processLog",
    defaultMessage:
      "What readers' browsers record of how they annotate, encrypted. Full by default; summaries only, or off.",
  },
  "guide.setup.basics.text": {
    id: "guide.setup.basics.text",
    defaultMessage:
      "Encrypt task names, labels and guidelines too, if they could reveal something about patients.",
  },
  "guide.setup.basics.demo": {
    id: "guide.setup.basics.demo",
    defaultMessage:
      "Let anyone with a demo account view this project, and choose the tasks whose annotations they see.",
  },
  "guide.setup.structure.timepoints": {
    id: "guide.setup.structure.timepoints",
    defaultMessage: "Timepoints of the studies, such as baseline and follow-up.",
  },
  "guide.setup.structure.required": {
    id: "guide.setup.structure.required",
    defaultMessage: "Series every study must have; uploads warn when one is missing.",
  },
  "guide.setup.structure.form": {
    id: "guide.setup.structure.form",
    defaultMessage: "The patient's clinical form, filled in at upload.",
  },
  "guide.setup.structure.preview": {
    id: "guide.setup.structure.preview",
    defaultMessage: "The form as uploaders will see it.",
  },
  "guide.setup.modalities.catalog": {
    id: "guide.setup.modalities.catalog",
    defaultMessage: "Add modalities from the catalog.",
  },
  "guide.setup.modalities.entries": {
    id: "guide.setup.modalities.entries",
    defaultMessage:
      "Per modality: accepted formats, de-identification, layout and hanging protocol.",
  },
  "guide.setup.preview": {
    id: "guide.setup.preview",
    defaultMessage:
      "The workspace this draft generates, on sample images from public datasets, updated as you edit.",
  },
  "guide.setup.tasks.list": {
    id: "guide.setup.tasks.list",
    defaultMessage:
      "The tasks readers answer, in the order the task panel shows them. Pick one to edit it.",
  },
  "guide.setup.tasks.binding": {
    id: "guide.setup.tasks.binding",
    defaultMessage: "The level and modality decide where a task appears.",
  },
  "guide.setup.tasks.workflow": {
    id: "guide.setup.tasks.workflow",
    defaultMessage: "Readers per item, the correction stage and whether the task is required.",
  },
  "guide.setup.tasks.research": {
    id: "guide.setup.tasks.research",
    defaultMessage:
      "Research options, off unless chosen: readers rate their confidence in each answer, admins give known answers to measure readers against, AI help is offered on a seeded share of the items only, and a seeded share of the items comes back to the same reader for a second reading.",
  },
  "guide.setup.tasks.assignment": {
    id: "guide.setup.tasks.assignment",
    defaultMessage:
      "With several readers, each keeps their own answer. Choose who annotates, whether readers see each other's answers before submitting, and how the consensus is computed.",
  },
  "guide.setup.tasks.add": {
    id: "guide.setup.tasks.add",
    defaultMessage: "Add a task from the annotation-type catalog.",
  },
  "guide.setup.processors.list": {
    id: "guide.setup.processors.list",
    defaultMessage: "Processor entries: what each processor may read and when it runs.",
  },
  "guide.setup.processors.inputs": {
    id: "guide.setup.processors.inputs",
    defaultMessage:
      "Inputs: the task each input reads, for example the task another processor's output writes. A processor that runs on upload waits until each item has them, then runs once.",
  },
  "guide.setup.processors.add": {
    id: "guide.setup.processors.add",
    defaultMessage:
      "Add an entry from a processor's descriptor file. This device keeps the file, encrypted, so registering it after publishing does not ask for it again.",
  },
  "guide.setup.processors.catalog": {
    id: "guide.setup.processors.catalog",
    defaultMessage:
      "Processors this installation offers. Adding one makes an entry from its descriptor, as a file would; you still register it with its operator's public keys after publishing.",
  },
  "guide.setup.members.admins": {
    id: "guide.setup.members.admins",
    defaultMessage:
      "Invite people. An end-to-end encrypted project needs a second admin: with one, the data is lost if that admin loses access.",
  },
  "guide.setup.guides.intro": {
    id: "guide.setup.guides.intro",
    defaultMessage:
      "An introduction for the project's people, shown on the project page and at the start of the workspace guide.",
  },
  "guide.setup.guides.guidelines": {
    id: "guide.setup.guides.guidelines",
    defaultMessage:
      "A guideline and up to four example images per option or label, shown as a card in the task panel.",
  },
  "guide.setup.guides.examples": {
    id: "guide.setup.guides.examples",
    defaultMessage:
      "Add an example image: its metadata is removed, it is encrypted on this device, and the draft names it.",
  },
  "guide.setup.guides.walkthroughs": {
    id: "guide.setup.guides.walkthroughs",
    defaultMessage:
      "The walkthroughs generated from the manifest, as readers and uploaders will see them: Preview lists the steps.",
  },
  "guide.setup.guides.preview": {
    id: "guide.setup.guides.preview",
    defaultMessage: "A live preview of the upload form and the task panel.",
  },
  "guide.setup.review.summary": {
    id: "guide.setup.review.summary",
    defaultMessage: "What the manifest defines, at a glance.",
  },
  "guide.setup.review.problems": {
    id: "guide.setup.review.problems",
    defaultMessage: "Problems block publishing. Each links to its step.",
  },
  "guide.setup.review.publish": {
    id: "guide.setup.review.publish",
    defaultMessage:
      "Publishing signs the manifest in this browser as the next version. When annotations or answers use what it removes or changes, a dialog lets you map them to what stays or archive them, in the same publication.",
  },
  "guide.setup.review.json": {
    id: "guide.setup.review.json",
    defaultMessage: "Download the settings file to keep it, or to start another project from it.",
  },
  "guide.whatsNew.guides.button": {
    id: "guide.whatsNew.guides.button",
    defaultMessage:
      "New: every page has a guide. The workspace's speaks your project's tasks and labels.",
  },
  "guide.whatsNew.phase1b.autosave": {
    id: "guide.whatsNew.phase1b.autosave",
    defaultMessage:
      "Work saves itself: every answer, shape and stroke is kept on this device at once and on the server seconds later, through reloads, crashes, Lock and sign-out. There is no Save button.",
  },
  "guide.whatsNew.phase1b.annotate": {
    id: "guide.whatsNew.phase1b.annotate",
    defaultMessage:
      "Region tasks ask about each shape or labelled region. Shapes can be relabelled and given holes, masks painted on 2D images, and tools used with a finger or a stylus.",
  },
  "guide.whatsNew.phase1b.upload": {
    id: "guide.whatsNew.phase1b.upload",
    defaultMessage:
      "Uploads read more formats, let you merge or split series before sending, and resume after a reload or a crash once you choose the same files again.",
  },
  "guide.whatsNew.phase1b.processors": {
    id: "guide.whatsNew.phase1b.processors",
    defaultMessage:
      "Processor results carry proof of the processor that made them, and this app checks it before showing them.",
  },
  "guide.whatsNew.phase1b.export": {
    id: "guide.whatsNew.phase1b.export",
    defaultMessage:
      "Admins export a project's data as an archive with a dataset card, downloaded through a link that expires.",
  },
  "guide.whatsNew.phase1b.keys": {
    id: "guide.whatsNew.phase1b.keys",
    defaultMessage:
      "Admins confirm a member who signs in differently by calling them and comparing a few numbers.",
  },
  "guide.whatsNew.phase1b.guides": {
    id: "guide.whatsNew.phase1b.guides",
    defaultMessage:
      "Guides remember what you have seen on every device, and the upload guide shows an example patient on an empty page.",
  },
  "guide.whatsNew.catalog.catalog": {
    id: "guide.whatsNew.catalog.catalog",
    defaultMessage:
      "Admins can add processors this installation offers in the Processors section of Settings, instead of uploading a descriptor file. They still register each one with its operator's keys.",
  },
  "guide.whatsNew.catalog.institution": {
    id: "guide.whatsNew.catalog.institution",
    defaultMessage: "The header names the institution that runs this installation.",
  },
  "guide.whatsNew.readers.opinions": {
    id: "guide.whatsNew.readers.opinions",
    defaultMessage:
      "Tasks can ask several readers per item. Each reader's answer is kept; readers see the others' only after submitting their own.",
  },
  "guide.whatsNew.readers.consensus": {
    id: "guide.whatsNew.readers.consensus",
    defaultMessage:
      "Admins record a consensus (majority vote, median, STAPLE for masks, or a pick) next to the readers' answers. Releases carry both.",
  },
  "guide.whatsNew.migration": {
    id: "guide.whatsNew.migration",
    defaultMessage:
      "New: a manifest edit can remove options, labels, tasks and form fields in use. Their annotations and answers are mapped to what stays or archived, and the Archive tab of Releases shows the archived ones.",
  },
  "guide.whatsNew.snapshots": {
    id: "guide.whatsNew.snapshots",
    defaultMessage:
      "New: admins freeze dataset releases as snapshots, with consensus applied, and export or compare them later in the Snapshots tab of Releases.",
  },
  "guide.whatsNew.signatures": {
    id: "guide.whatsNew.signatures",
    defaultMessage:
      "New: every answer carries proof of who wrote it. Consensus, corrections and exports check it; an answer whose author can't be verified is marked Author not verified and left out of them.",
  },
  "guide.whatsNew.correction": {
    id: "guide.whatsNew.correction",
    defaultMessage:
      "New: answers are no longer accepted or rejected. A task can add a correction stage: once an item's readers submit, another annotator starts from their answers and corrects them, and the latest correction is the task's value. Processors' proposals are corrected the same way.",
  },
  "guide.whatsNew.setupLists": {
    id: "guide.whatsNew.setupLists",
    defaultMessage:
      "New: setting up a project shows everything you can choose, step by step, and How it works explains each choice, the models that fit your tasks included. For a published project it is under Settings: change it, then What else is possible?",
  },
  "guide.whatsNew.folders": {
    id: "guide.whatsNew.folders",
    defaultMessage:
      "New: folders divide the work. The people on a folder read all of its patients; the others can look. Project admins make them in Data, in the project's menu, under Folders. The worklist shows your folders first, and who has already read each patient.",
  },
  "guide.whatsNew.statistics": {
    id: "guide.whatsNew.statistics",
    defaultMessage:
      "New: a project's Statistics page shows the dataset's figures and the agreement between readers, computed in your browser.",
  },
});

/** The messages of the tours generated from a manifest (`generate.ts`). */
const generated = defineMessages({
  "guide.task.choice": {
    id: "guide.task.choice",
    defaultMessage: "Click an option, or press {count, plural, one {1} other {1 to {last}}}.",
  },
  "guide.task.value": { id: "guide.task.value", defaultMessage: "Type the answer." },
  "guide.task.ontology": {
    id: "guide.task.ontology",
    defaultMessage:
      "Type part of a meaning or a code to search the code list, then pick the term. Each term carries its code and code system into the export.",
  },
  "guide.task.attachment": {
    id: "guide.task.attachment",
    defaultMessage:
      "Attach files such as reports or archives. Each file is encrypted on this device before it is uploaded and is never opened by the platform; Download decrypts it here again.",
  },
  "guide.task.interval": {
    id: "guide.task.interval",
    defaultMessage:
      "Mark runs of frames of the video: pick a label, step to the first frame, Start an interval here, then step to its last frame and End here. Each interval autosaves; its arrows go to its start and end.",
  },
  "guide.task.phases": {
    id: "guide.task.phases",
    defaultMessage:
      "Split the video or recording into phases: pick a phase, step to where it starts, then Start here; it lasts until the next phase starts. On the timeline under the player, drag a start (or focus it and press ← →) to move it by one frame, and right-click it to change its phase or remove it. Each change autosaves.",
  },
  "guide.task.frameTag": {
    id: "guide.task.frameTag",
    defaultMessage:
      "Tag single frames of the video: pick a label, step to the frame, then Tag this frame. Each tag autosaves.",
  },
  "guide.task.signalInterval": {
    id: "guide.task.signalInterval",
    defaultMessage:
      "Mark intervals of the recording: arm a label with Mark with in the toolbar, then drag across the waveform (Alt: on one channel only). Or select a range with Shift+← → and press Enter, or use Mark the selection here. Drag an interval's edge to move it; Delete removes the selected one. Each mark autosaves.",
  },
  "guide.task.signalEvent": {
    id: "guide.task.signalEvent",
    defaultMessage:
      "Mark events of the recording: arm a label with Mark with in the toolbar, then click the waveform where it happens (Alt: on one channel only), or move the cursor with ← → and press Enter, or use Mark the cursor here. Each mark autosaves.",
  },
  "guide.task.frameRate": {
    id: "guide.task.frameRate",
    defaultMessage:
      "This task annotates {rate} {rate, plural, one {frame} other {frames}} per second: Page Up and Page Down step between those frames, and shapes and masks go only on them.",
  },
  "guide.task.frameMasks": {
    id: "guide.task.frameMasks",
    defaultMessage:
      "Each annotated frame of the video has its own mask: paint on the frame on screen. Here you see how many frames have a mask, and the arrows step to the previous or next of them.",
  },
  "guide.task.required": {
    id: "guide.task.required",
    defaultMessage: "Required before the section can be submitted.",
  },
  "guide.task.point": {
    id: "guide.task.point",
    defaultMessage:
      "{key, select, none {Pick {label}, then click the image.} other {Pick {label}, then click the image ({key}).}}",
  },
  "guide.task.box": {
    id: "guide.task.box",
    defaultMessage:
      "{key, select, none {Pick {label}, then drag a box on the image, or click two opposite corners.} other {Pick {label}, then drag a box on the image, or click two opposite corners ({key}).}}",
  },
  "guide.task.polygon": {
    id: "guide.task.polygon",
    defaultMessage:
      "{key, select, none {Pick {label}, then outline it on the image: click for corners, drag to trace, or both. Close it on the first point, with a double click or with Enter; Backspace takes back the last corner or traced stretch.} other {Pick {label}, then outline it on the image ({key}): click for corners, drag to trace, or both. Close it on the first point, with a double click or with Enter; Backspace takes back the last corner or traced stretch.}}",
  },
  "guide.task.line": {
    id: "guide.task.line",
    defaultMessage:
      "{key, select, none {Pick {label}, then drag along what you measure, or click both ends. Its length shows beside it.} other {Pick {label}, then drag along what you measure, or click both ends. Its length shows beside it. Key: {key}.}}",
  },
  "guide.task.polyline": {
    id: "guide.task.polyline",
    defaultMessage:
      "{key, select, none {Pick {label}, then click its points; click the last one again, double-click or press Enter to finish. Its length shows beside it.} other {Pick {label}, then click its points; click the last one again, double-click or press Enter to finish. Its length shows beside it. Key: {key}.}}",
  },
  "guide.task.angle": {
    id: "guide.task.angle",
    defaultMessage:
      "{key, select, none {Pick {label}, then click three points: one end, the vertex, the other end. The angle shows beside it.} other {Pick {label}, then click three points: one end, the vertex, the other end. The angle shows beside it. Key: {key}.}}",
  },
  "guide.task.cobb": {
    id: "guide.task.cobb",
    defaultMessage:
      "{key, select, none {Pick {label}, then click both ends of the first line, then both ends of the second. The angle between them shows beside it.} other {Pick {label}, then click both ends of the first line, then both ends of the second. The angle between them shows beside it. Key: {key}.}}",
  },
  "guide.task.bidirectional": {
    id: "guide.task.bidirectional",
    defaultMessage:
      "{key, select, none {Pick {label}, then drag the longest diameter; drag the short axis ends to fit. Both lengths show beside it.} other {Pick {label}, then drag the longest diameter; drag the short axis ends to fit. Both lengths show beside it. Key: {key}.}}",
  },
  "guide.task.ellipse": {
    id: "guide.task.ellipse",
    defaultMessage:
      "{key, select, none {Pick {label}, then drag the ellipse's box on the image, or click two opposite corners. Its handles turn and stretch it; its area and mean value show beside it.} other {Pick {label}, then drag the ellipse's box on the image, or click two opposite corners. Its handles turn and stretch it; its area and mean value show beside it. Key: {key}.}}",
  },
  "guide.task.probe": {
    id: "guide.task.probe",
    defaultMessage:
      "{key, select, none {Pick {label}, then click the image: the value under it shows beside it.} other {Pick {label}, then click the image: the value under it shows beside it. Key: {key}.}}",
  },
  "guide.task.orientedBox": {
    id: "guide.task.orientedBox",
    defaultMessage:
      "{key, select, none {Pick {label}, then drag a box on the image, or click two opposite corners; its side handles turn and stretch it.} other {Pick {label}, then drag a box on the image, or click two opposite corners; its side handles turn and stretch it. Key: {key}.}}",
  },
  "guide.task.meshPoint": {
    id: "guide.task.meshPoint",
    defaultMessage:
      "{key, select, none {Pick {label}, then click the mesh where the landmark lies.} other {Pick {label}, then click the mesh where the landmark lies ({key}).}}",
  },
  "guide.task.meshRegion": {
    id: "guide.task.meshRegion",
    defaultMessage:
      "{key, select, none {Pick {label}, then paint the region on the mesh: the panel sizes the brush and turns it into an eraser (Shift too), Ctrl starts a new region.} other {Pick {label}, then paint the region on the mesh ({key}): the panel sizes the brush and turns it into an eraser (Shift too), Ctrl starts a new region.}}",
  },
  "guide.task.meshShapeEdit": {
    id: "guide.task.meshShapeEdit",
    defaultMessage:
      "Click a landmark or a region to select it: drag a selected landmark to move it over the surface, paint with a region's label to add to it, and use its row to change its label or delete it. Enter places at the centre of the view.",
  },
  "guide.task.shapeEdit": {
    id: "guide.task.shapeEdit",
    defaultMessage:
      "The panel lists the shapes in a compact list: click one to select it and move the view to it, or its bin to delete it; a mark says it still needs an answer. To change the selected shape, click a handle, then where it goes, or press the arrow keys (Shift: further). Its row changes its label. Enter draws at the centre of the view, without a pointer.",
  },
  "guide.task.sliceScope": {
    id: "guide.task.sliceScope",
    defaultMessage:
      "On a volume, the list shows what lies on the slice of the view you last clicked or scrolled, and follows it as you scroll. All lists everything.",
  },
  "guide.task.hole": {
    id: "guide.task.hole",
    defaultMessage:
      "To cut a hole, select the outline, press Cut a hole ({key}) and draw the hole inside it.",
  },
  "guide.task.polygonTool": {
    id: "guide.task.polygonTool",
    defaultMessage:
      "The outline tool ({key}): click for corners, drag to trace. Selecting an outline, on the image or in the list, turns it on: drag a corner to move it, or draw from one point of the outline to another to replace the stretch between them, the quickest way to fix an outline. Magnetic ({magnetic}) makes that stroke follow the image's edges. Click another outline to fix that one; Escape turns the tool off.",
  },
  "guide.task.redraw": {
    id: "guide.task.redraw",
    defaultMessage:
      "To redraw part of an outline, select it (the outline tool turns on) and draw from one point of the outline to another: the shorter stretch between them is replaced (Undo puts it back). With Magnetic ({key}), on by default, the stroke follows the image's edges.",
  },
  "guide.task.labelmap": {
    id: "guide.task.labelmap",
    defaultMessage:
      "{key, select, none {Segment {label} with the brush.} other {Segment {label} with the brush ({key}).}}",
  },
  "guide.task.labelmapImage": {
    id: "guide.task.labelmapImage",
    defaultMessage:
      "{key, select, none {Segment {label} with the brush on the image shown: each image has its own mask.} other {Segment {label} with the brush ({key}) on the image shown: each image has its own mask.}}",
  },
  "guide.task.brushModes": {
    id: "guide.task.brushModes",
    defaultMessage:
      "Paint with the brush ({brush}), erase ({eraser}), grow a region from the point you click ({grow}), or drag an outline that fills with the label: a lasso ({lasso}), a rectangle ({rectangle}) or a circle ({circle}).",
  },
  "guide.task.brushSize": {
    id: "guide.task.brushSize",
    defaultMessage: "The brush diameter in millimetres; [ and ] change it.",
  },
  "guide.task.brushSizeImage": {
    id: "guide.task.brushSizeImage",
    defaultMessage:
      "The brush diameter in millimetres, or in pixels on images without a pixel spacing; [ and ] change it.",
  },
  "guide.task.brushOptions": {
    id: "guide.task.brushOptions",
    defaultMessage:
      "Only within a value range keeps the brush and region grow to image values from From value to To value: type them, or press a pipette and click the image to take the value there (Esc cancels). The value under the pointer shows below. Without a range, region grow fills the connected area within the tolerance of the value you click. Grow in 3D spreads it through the slices, up to the 3D reach; otherwise it stays on the slice you click. Each stroke moves the other views to it, so it shows in every plane.",
  },
  "guide.task.paintOver": {
    id: "guide.task.paintOver",
    defaultMessage:
      "Paint over other classes ({key}): off, painting and erasing leave other classes as they are; on, they replace them.",
  },
  "guide.task.paintOverLocked": {
    id: "guide.task.paintOverLocked",
    defaultMessage:
      "Paint over other classes is set by the task: on, painting and erasing replace other classes; off, they leave them as they are.",
  },
  "guide.task.interpolate": {
    id: "guide.task.interpolate",
    defaultMessage:
      "Interpolate ({key}) fills the slices between two slices where you painted the current label, in the plane you painted in. One undo takes it back.",
  },
  "guide.task.other": { id: "guide.task.other", defaultMessage: "Answer it in the task panel." },
  "guide.task.smartSegment": {
    id: "guide.task.smartSegment",
    defaultMessage:
      "Smart segment ({key}) segments with an interactive processor: click inside the object on a slice, right-click outside it, or drag a box around it. A processor that answers in 3D also takes a scribble over the object or a lasso around it, and Backspace takes back the last prompt. The result is shown until you accept it with Enter, into the current label, or discard it with Escape; prompt again to refine it.",
  },
  "guide.task.dictation": {
    id: "guide.task.dictation",
    defaultMessage:
      "Press Dictate and speak: the text appears in the box as you talk, with a sound wave and the time beside the button. Press it again to stop; the text stays in your answer and saves as you go.",
  },
  "guide.task.area": {
    id: "guide.task.area",
    defaultMessage:
      "Only a part of each image is annotated here: the rest is dimmed. {zoom} zooms to the area, {hide} hides it for a moment. An image without its area is not ready yet.",
  },
  "guide.task.regionTitle": {
    id: "guide.task.regionTitle",
    defaultMessage: "{task}: region tasks",
  },
  "guide.task.region": {
    id: "guide.task.region",
    defaultMessage:
      "Each shape or mask of {task} has its own answers: select one, and answer {tasks} under it.",
  },
  "guide.task.regionRequired": {
    id: "guide.task.regionRequired",
    defaultMessage:
      "A dot marks a shape still missing a required answer. Next item counts them as open work.",
  },
  "guide.workspace.introTitle": {
    id: "guide.workspace.introTitle",
    defaultMessage: "About this project",
  },
  "guide.workspace.worklist": {
    id: "guide.workspace.worklist",
    defaultMessage:
      "This shows or hides the worklist ({key}): patients, studies and series, with a thumbnail of each series that has one. Search by pseudonym and pick one to open it. In View the list stays beside the images; in Annotate it closes once you pick, unless you pin it. Drag its edge to resize it.",
  },
  "guide.workspace.folders": {
    id: "guide.workspace.folders",
    defaultMessage:
      "The patients are in folders. Yours come first: Next item stays in them and in what is open to every reader. In other people's folders you can look, not annotate. Each patient says who has already read it.",
  },
  "guide.workspace.viewer": {
    id: "guide.workspace.viewer",
    defaultMessage: "The open item's images, under the toolbar. ? lists every key.",
  },
  "guide.workspace.toolbar": {
    id: "guide.workspace.toolbar",
    defaultMessage:
      "The toolbar: undo and redo, the tools that move through the image, the current task's tools in annotation mode and, at its end, Layout, Image (the window presets, Invert, the image details), Overlays and Reset the view. Point at a tool to see its name and key.",
  },
  "guide.workspace.more": {
    id: "guide.workspace.more",
    defaultMessage:
      "More holds what you need now and then: the keyboard shortcuts (?), focus mode (F), which hides everything but the images, this guide, which covers the tasks on screen, and your account.",
  },
  "guide.workspace.picture": {
    id: "guide.workspace.picture",
    defaultMessage:
      "Crop, mirror or rotate this picture for every reader. The stored image is unchanged and shapes keep their place on it.",
  },
  "guide.workspace.video": {
    id: "guide.workspace.video",
    defaultMessage:
      "The player of videos and cine loops: Space or K plays and pauses, ← and → (or ↑ and ↓) step one frame, Page Up and Page Down step between the frames the tasks annotate, J and L jump 10 seconds, the # button goes to a typed frame or time, and the bar below seeks. Frames are decoded on this device.",
  },
  "guide.workspace.regions": {
    id: "guide.workspace.regions",
    defaultMessage:
      "Dashed outlines: the regions the ultrasound scanner calibrated. Shapes drawn inside one measure in millimetres; elsewhere in pixels.",
  },
  "guide.workspace.slide": {
    id: "guide.workspace.slide",
    defaultMessage:
      "The slide viewer: drag to pan, scroll or pinch to zoom (= and − zoom, the arrow keys pan, R shows the whole slide). Only the tiles on screen are read and decrypted, on this device.",
  },
  "guide.workspace.mesh": {
    id: "guide.workspace.mesh",
    defaultMessage:
      "The mesh viewer: drag to turn the mesh, right-drag (or Shift-drag) to pan, scroll or pinch to zoom; the arrow keys turn it, = and − zoom, R shows it from the front. With a tool armed, right-drag turns it. The mesh is decrypted and drawn on this device.",
  },
  "guide.workspace.signal": {
    id: "guide.workspace.signal",
    defaultMessage:
      "The waveform viewer: one lane per channel over an ECG grid. Drag or scroll to move along the recording, click to set the cursor; the toolbar sets the paper speed ([ and ]), the gain (= and −) and display filters, which change only what is drawn. The recording is decrypted and drawn on this device.",
  },
  "guide.workspace.slidePlanes": {
    id: "guide.workspace.slidePlanes",
    defaultMessage:
      "This slide holds several planes (a confocal stack, focal planes or channels): Page Up and Page Down step between them. Shapes belong to the plane they are drawn on.",
  },
  "guide.workspace.tasks": {
    id: "guide.workspace.tasks",
    defaultMessage:
      "The tasks of the open item, in the worklist's place. One cell per task, filled once it is done. Answers are saved as you go, on this device first.",
  },
  "guide.workspace.answers": {
    id: "guide.workspace.answers",
    defaultMessage:
      "Answers shows the open item's tasks, read-only: what you answered, and the proposals and imported answers you can start from.",
  },
  "guide.workspace.readOnly": {
    id: "guide.workspace.readOnly",
    defaultMessage:
      "Your role views this project: you see the images and, under Opinions, the readers' answers, and change nothing.",
  },
  "guide.workspace.annotate": {
    id: "guide.workspace.annotate",
    defaultMessage:
      "Annotate (Shift+A) to answer: the open item's tasks take the worklist's place, the task's tools join the toolbar, and a video holds its frame. Answers save as you work.",
  },
  "guide.workspace.exitAnnotate": {
    id: "guide.workspace.exitAnnotate",
    defaultMessage:
      "{submits, select, yes {View (Esc) leaves annotation mode and submits your answers on screen.} other {View (Esc) leaves annotation mode. Your answers are already saved.}}",
  },
  "guide.workspace.sync": {
    id: "guide.workspace.sync",
    defaultMessage:
      "{submits, select, yes {The cloud shows whether your work is saved: on the server, being saved, kept on this device while offline, or a problem to open. Leaving annotation mode submits your answers.} other {The cloud shows whether your work is saved: on the server, being saved, kept on this device while offline, or a problem to open. Each answer is submitted once it is complete.}}",
  },
  "guide.workspace.switcher": {
    id: "guide.workspace.switcher",
    defaultMessage:
      "One task at a time: pick it here. At the foot of the panel, Next task moves to the next one, and after the last one Next item opens the next item; the count beside it shows how many of this item's tasks are done. The tools of the task shown are in the toolbar above the image, the armed tool's settings here, under the labels; the rows below them open in place. A segmentation is done once each of its required labels is painted; Clear the mask, or a label's eraser, starts over, and Undo takes it back.",
  },
  "guide.workspace.next": {
    id: "guide.workspace.next",
    defaultMessage: "Next item ({key}) opens the next item that still needs your answers.",
  },
  "guide.workspace.review": {
    id: "guide.workspace.review",
    defaultMessage:
      "Opinions shows the submitted answers of every reader and the corrections. Each answer is signed by its author; one whose signature does not verify is marked Author not verified and left out of consensus and exports.",
  },
  "guide.workspace.rail": {
    id: "guide.workspace.rail",
    defaultMessage:
      "The side bar opens a panel beside the images: what is open, your answers, the opinions, the guidelines and the history. Press an icon again to close it.",
  },
  "guide.workspace.guidelines": {
    id: "guide.workspace.guidelines",
    defaultMessage:
      "Guidelines shows the written guidance of the tasks on screen, one section per task, with each label's examples. The task open in the panel is unfolded; click a task's name to unfold or fold it.",
  },
  "guide.workspace.history": {
    id: "guide.workspace.history",
    defaultMessage:
      "History lists the annotation sessions that changed this item: who, when, for how long and what. Preview shows a session's masks and shapes as they were at its end; Restore brings that state back, and Delete this session reverts one of yours.",
  },
  "guide.workspace.replay": {
    id: "guide.workspace.replay",
    defaultMessage:
      "Replay lists the AI agent runs attached to this series. Replay one to watch it in the viewer, read-only: what the agent said and looked at, its prompts, each object's mask and each commit with its confidence. The player under the images plays, pauses, steps and changes speed; pauses between steps are shortened unless Real time is on.",
  },
  "guide.workspace.opinions": {
    id: "guide.workspace.opinions",
    defaultMessage:
      "Tasks with several readers list every reader's answer here, each in its reader's colour, with their consensus.",
  },
  "guide.workspace.popOut": {
    id: "guide.workspace.popOut",
    defaultMessage:
      "Pop out moves the task panel and the tools to a small window that stays above the others, so the images keep the whole page. Close that window, or press the button again there, to bring them back.",
  },
  "guide.workspace.popOutViewer": {
    id: "guide.workspace.popOutViewer",
    defaultMessage:
      "Pop out the viewer moves the images and the tools to a window of their own, which you can move to another screen, enlarge or put full screen, while this page keeps the worklist and the tasks. Close that window, or press Put the viewer back, to bring them back.",
  },
  "guide.project.role": {
    id: "guide.project.role",
    defaultMessage:
      "{role, select, admin {As an admin you set the project up, invite people and follow their work.} annotator {As an annotator you answer the project's tasks in the workspace.} viewer {As a viewer you can see the data and the annotations, not change them.} visitor {This is a demo project: you can view its images and try its tasks, but nothing you annotate is kept.} other {Your role in this project.}}",
  },
  "guide.project.joinRequest": {
    id: "guide.project.joinRequest",
    defaultMessage:
      "Ask the project's admins to let you in. They see your name and institution, and invite you by email.",
  },
  "guide.upload.drop": {
    id: "guide.upload.drop",
    defaultMessage:
      "Drop files or a folder: the upload starts at once, and the page asks only what the files do not say. DICOM folders go as they are. For other files, use one folder per patient.",
  },
  "guide.upload.entry": { id: "guide.upload.entry", defaultMessage: "{entry}: {formats}." },
  "guide.upload.sequences": {
    id: "guide.upload.sequences",
    defaultMessage: "{entry} sequences: {sequences}.",
  },
  "guide.upload.addPatient": {
    id: "guide.upload.addPatient",
    defaultMessage: "Add a patient for each record to enter.",
  },
  "guide.upload.options": {
    id: "guide.upload.options",
    defaultMessage:
      "For a few uploads: check the patients first, or give their pseudonyms in a mapping file.",
  },
});

/** Every message a tour may name, by ID. */
export const TOUR_MESSAGES: ReadonlyMap<string, MessageDescriptor> = new Map(
  [...Object.values(pageTours), ...Object.values(generated)].map((descriptor) => [
    String(descriptor.id),
    descriptor,
  ]),
);

export { guideMessages, progressMessage } from "./labels.ts";
