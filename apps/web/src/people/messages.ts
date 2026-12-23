import { defineMessage, defineMessages, type MessageDescriptor } from "react-intl";
import type { KeyReview } from "../crypto/service.ts";
import type { Member, MemberFlags } from "../projects/members.ts";

export const messages = defineMessages({
  title: { id: "members.title", defaultMessage: "People" },
  adminsTitle: { id: "members.adminsTitle", defaultMessage: "Admins of this project" },
  adminsText: {
    id: "members.adminsText",
    defaultMessage: "Admins manage access: ask one of them for a role, a site or upload rights.",
  },
  loading: { id: "members.loading", defaultMessage: "Loading people…" },
  invite: { id: "members.invite", defaultMessage: "Invite" },
  joinTitle: { id: "members.join.title", defaultMessage: "Requests to join" },
  joinText: {
    id: "members.join.text",
    defaultMessage: "Demo users asking to join.",
  },
  joinPerson: { id: "members.join.person", defaultMessage: "Person" },
  joinAsked: { id: "members.join.asked", defaultMessage: "Asked" },
  joinNone: { id: "members.join.none", defaultMessage: "No requests to join." },
  joinNoneNext: {
    id: "members.join.noneNext",
    defaultMessage: "Demo visitors who ask to join appear here, to invite or dismiss.",
  },
  joinNoProfile: { id: "members.join.noProfile", defaultMessage: "No profile yet" },
  joinDismiss: { id: "members.join.dismiss", defaultMessage: "Dismiss" },
  tableLabel: { id: "members.tableLabel", defaultMessage: "People in the project" },
  email: { id: "members.email", defaultMessage: "Email" },
  emailInvalid: { id: "members.emailInvalid", defaultMessage: "Enter an email address." },
  role: { id: "members.role", defaultMessage: "Role" },
  person: { id: "members.person", defaultMessage: "Person" },
  sites: { id: "members.sites", defaultMessage: "Sites" },
  permissions: { id: "members.permissions", defaultMessage: "Permissions" },
  added: { id: "members.added", defaultMessage: "Added" },
  none: { id: "members.none", defaultMessage: "None" },
  everything: { id: "members.permissions.everything", defaultMessage: "Everything" },
  readOnly: { id: "members.permissions.readOnly", defaultMessage: "Read only" },
  invitePeople: { id: "members.invitePeople", defaultMessage: "Invite people" },
  views: { id: "members.views", defaultMessage: "People views" },
  viewPeople: { id: "members.view.people", defaultMessage: "People" },
  viewReaders: { id: "members.view.readers", defaultMessage: "Readers" },
  viewRequests: { id: "members.view.requests", defaultMessage: "Requests" },
  readersNone: {
    id: "members.readers.none",
    defaultMessage: "No task assigns readers. Assign them in Settings, Tasks.",
  },
  autoAccess: {
    id: "members.autoAccess",
    defaultMessage: "Access is granted while an admin has the app open.",
  },
  needsYouTitle: { id: "members.needsYou.title", defaultMessage: "Needs you" },
  needsYouText: {
    id: "members.needsYou.text",
    defaultMessage: "Call them and compare a few numbers before letting them in.",
  },
  backText: {
    id: "members.back.text",
    defaultMessage:
      "They started over after losing access. Let them back in if you know it was them.",
  },
  letBackIn: { id: "members.back.action", defaultMessage: "Let back in" },
  stepText: {
    id: "members.step.text",
    defaultMessage: "They can't act as an admin until someone confirms it's them.",
  },
  stepConfirm: { id: "members.step.action", defaultMessage: "Confirm" },
  stepDone: { id: "members.step.done", defaultMessage: "Confirmed: they act as an admin again" },
  compareCode: { id: "members.needsYou.compare", defaultMessage: "Compare numbers" },
  rolesTitle: { id: "members.roles.title", defaultMessage: "Roles" },
  emails: { id: "members.emails", defaultMessage: "Emails" },
  emailsHelp: {
    id: "members.emailsHelp",
    defaultMessage: "Comma-separated",
  },
  access: { id: "members.access", defaultMessage: "Access" },
  actions: { id: "members.actions", defaultMessage: "Actions" },
  you: { id: "members.you", defaultMessage: "(you)" },
  noMembers: { id: "members.noMembers", defaultMessage: "No one yet." },
  allSites: { id: "members.allSites", defaultMessage: "All sites" },
  stateActive: { id: "members.state.active", defaultMessage: "Has access" },
  stateInvited: { id: "members.state.invited", defaultMessage: "Invited, not joined" },
  stateNoKeys: {
    id: "members.state.noKeys",
    defaultMessage: "Waiting for them to sign in",
  },
  stateSharing: { id: "members.state.sharing", defaultMessage: "Getting access…" },
  stateUnknown: {
    id: "members.state.unknown",
    defaultMessage: "Can't be checked: no access",
  },
  confirmKey: { id: "members.confirmKey", defaultMessage: "Confirm it's them" },
  showSafetyCode: { id: "members.showSafetyCode", defaultMessage: "Numbers to compare" },
  codeTitle: { id: "members.codeTitle", defaultMessage: "Numbers to compare" },
  close: { id: "members.close", defaultMessage: "Close" },
  changeRole: { id: "members.changeRole", defaultMessage: "Change role" },
  editAccess: { id: "members.editAccess", defaultMessage: "Permissions and site" },
  removeMember: { id: "members.removeMember", defaultMessage: "Remove" },
  revokeInvitation: { id: "members.revokeInvitation", defaultMessage: "Revoke invitation" },
  cancel: { id: "members.cancel", defaultMessage: "Cancel" },
  done: { id: "members.done", defaultMessage: "Done" },
  undo: { id: "members.undo", defaultMessage: "Undo" },
  applyText: {
    id: "members.applyText",
    defaultMessage: "Changes apply immediately.",
  },
  inviteTitle: { id: "members.inviteTitle", defaultMessage: "Invite people" },
  inviteText: {
    id: "members.inviteText",
    defaultMessage: "They sign in, then an admin's app lets them in.",
  },
  inviteTextServer: {
    id: "members.inviteTextServer",
    defaultMessage: "They sign in with this address and the project opens.",
  },
  sendInvitation: { id: "members.sendInvitation", defaultMessage: "Send invitation" },
  flags: { id: "members.flags", defaultMessage: "Permissions" },
  site: { id: "members.site", defaultMessage: "Site" },
  siteDescription: {
    id: "members.siteDescription",
    defaultMessage: "Sees and uploads only that site's patients.",
  },
  roleTitle: { id: "members.roleTitle", defaultMessage: "Change role" },
  accessTitle: { id: "members.accessTitle", defaultMessage: "Permissions and site" },
  removeTitle: { id: "members.removeTitle", defaultMessage: "Remove from project" },
  revokeTitle: { id: "members.revokeTitle", defaultMessage: "Revoke invitation" },
  safetyCode: { id: "members.safetyCode", defaultMessage: "Numbers to compare" },
  shareKey: { id: "members.shareKey", defaultMessage: "Numbers match: let them in" },
  notKeyed: {
    id: "members.notKeyed",
    defaultMessage: "Not set up yet. Invitations wait until then.",
  },
  invited: { id: "members.invited", defaultMessage: "Invitation sent" },
  saved: { id: "members.saved", defaultMessage: "Updated" },
  roleSaved: { id: "members.roleSaved", defaultMessage: "Role changed" },
  promote: { id: "members.promote", defaultMessage: "Make admin" },
  demote: { id: "members.demote", defaultMessage: "Remove admin role" },
  removed: { id: "members.removed", defaultMessage: "Removed" },
  revoked: { id: "members.revoked", defaultMessage: "Invitation revoked" },
  keyShared: { id: "members.keyShared", defaultMessage: "Access granted" },
  rotateTitle: { id: "members.rotateTitle", defaultMessage: "Lock out their old devices?" },
  rotate: { id: "members.rotate", defaultMessage: "Lock out old devices" },
  notNow: { id: "members.notNow", defaultMessage: "Not now" },
  keyRotated: { id: "members.keyRotated", defaultMessage: "Old devices locked out" },
});

export const flagMessages = defineMessages({
  canUpload: { id: "members.flag.canUpload", defaultMessage: "Can upload" },
  canRunProcessors: { id: "members.flag.canRunProcessors", defaultMessage: "Can run processors" },
}) satisfies Record<keyof MemberFlags, MessageDescriptor>;

export const FLAGS = Object.keys(flagMessages) as (keyof MemberFlags)[];

export type ConfirmReview = Extract<KeyReview, { kind: "confirm" }>;

export const codeTextMessage = defineMessage<{ email: string }>({
  id: "members.codeText",
  defaultMessage: "Read these to {email} by phone or in person when they ask.",
});

export const reasonMessages: Record<ConfirmReview["reason"], MessageDescriptor> = {
  "key-change": defineMessage<{ email: string }>({
    id: "members.reason.keyChange",
    defaultMessage: "{email} signs in differently now (for example after losing a device).",
  }),
  "known-person": defineMessage<{ email: string }>({
    id: "members.reason.knownPerson",
    defaultMessage: "{email} signed in differently before.",
  }),
  "trust-unreadable": defineMessage<{ email: string }>({
    id: "members.reason.trustUnreadable",
    defaultMessage:
      "This browser can't check {email} on its own. Let them in only if the numbers match.",
  }),
  "keys-of-another": defineMessage<{ email: string }>({
    id: "members.reason.keysOfAnother",
    defaultMessage:
      "This belongs to another account. Let them in only if {email} confirms the numbers.",
  }),
};

export const rotateOfferMessage = defineMessage<{ email: string }>({
  id: "members.rotateOffer",
  defaultMessage: "{email} is in. If they lost a device, lock it out now.",
});

export const compareMessage = defineMessage<{ email: string }>({
  id: "members.compare",
  defaultMessage:
    "Call {email} or meet them, and compare. Let them in only if every digit matches.",
});

export const twoAdminsMessage = defineMessage<{ holding: number }>({
  id: "members.twoAdmins",
  defaultMessage:
    "Activates when two admins have access ({holding, plural, =0 {none yet} one {# now} other {# now}}). Invite a second admin.",
});

export const waitingForMessage = defineMessage<{ email: string }>({
  id: "members.waitingFor",
  defaultMessage: "Activates when two admins have access: waiting for {email} to sign in.",
});

export const shareWithMessage = defineMessage<{ email: string }>({
  id: "members.shareWith",
  defaultMessage: "Activates when two admins have access: let {email} in (their row below).",
});

export const removeMessage = defineMessage<{ email: string }>({
  id: "members.removeText",
  defaultMessage:
    "{email} loses access to anything added from now on. Copies they already opened or downloaded stay with them.",
});

export const removeOpenMessage = defineMessage<{ email: string }>({
  id: "members.removeOpenText",
  defaultMessage: "{email} loses access.",
});

export const removeSelfMessage = defineMessage<{ email: string }>({
  id: "members.removeSelfText",
  defaultMessage: "You leave the project and lose access to its data.",
});

export const revokeMessage = defineMessage<{ email: string }>({
  id: "members.revokeText",
  defaultMessage: "The invitation stops working.",
});

export const promoteMessage = defineMessage<{ email: string }>({
  id: "members.promoteText",
  defaultMessage: "{email} can manage people, settings and processors.",
});
export const demoteMessage = defineMessage<{ email: string; role: string }>({
  id: "members.demoteText",
  defaultMessage: "{email} becomes {role}.",
});

export const actionsLabel = defineMessage<{ email: string }>({
  id: "members.actionsLabel",
  defaultMessage: "Actions for {email}",
});

export const backTitleMessage = defineMessage<{ name: string }>({
  id: "members.back.title",
  defaultMessage: "Let {name} back in?",
});

export const backMessage = defineMessage<{ email: string }>({
  id: "members.back.confirm",
  defaultMessage:
    "{email} started over after losing access, and is an admin here. Someone who took over their email could have done it: ask them first, by phone or in person.",
});

export const stepTitleMessage = defineMessage<{ name: string }>({
  id: "members.step.title",
  defaultMessage: "Is it really {name}?",
});

export const stepMessage = defineMessage<{ email: string; date: string }>({
  id: "members.step.confirm",
  defaultMessage:
    "{email} set up their second sign-in step on {date} with nothing but an emailed code behind it. Someone who took over their email could have done it: ask them first, by phone or in person.",
});

export type DialogState =
  | {
      readonly kind: "role" | "access" | "remove" | "code" | "back" | "step";
      readonly member: Member;
    }
  | { readonly kind: "confirm"; readonly member: Member; readonly review: ConfirmReview }
  | null;

/** What each role may do, for the roles legend. */
export const roleTexts = defineMessages({
  admin: {
    id: "members.roleText.admin",
    defaultMessage: "People, settings, processors",
  },
  annotator: { id: "members.roleText.annotator", defaultMessage: "Works through the queue" },
  viewer: { id: "members.roleText.viewer", defaultMessage: "Reads, cannot change" },
});

export const confirmTitleMessage = defineMessage<{ name: string }>({
  id: "members.confirmTitle",
  defaultMessage: "Confirm it's really {name}",
});

export const needsKeyMessage = defineMessage<{ name: string }>({
  id: "members.needsYou.confirm",
  defaultMessage: "Confirm it's really {name}",
});

export const invitedCountMessage = defineMessage<{ count: number }>({
  id: "members.invitedCount",
  defaultMessage: "{count, plural, one {Invitation sent} other {# invitations sent}}",
});

export const sendInvitationsMessage = defineMessage<{ count: number }>({
  id: "members.sendInvitations",
  defaultMessage: "{count, plural, one {Send invitation} other {Send # invitations}}",
});

export const notEmailsMessage = defineMessage<{ count: number; emails: string }>({
  id: "members.notEmails",
  defaultMessage:
    "{count, plural, one {Not an email address} other {Not email addresses}}: {emails}",
});

export const inviteFailedMessage = defineMessage<{ email: string; error: string }>({
  id: "members.inviteFailed",
  defaultMessage: "{email}: {error}",
});
