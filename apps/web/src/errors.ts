import { RpcError } from "@yggdrasil/plugin-api/rpc";
import { defineMessage, defineMessages, type IntlShape } from "react-intl";
import { ApiError } from "./api/client.ts";
import { ProcessorTrustError } from "./processors/descriptor.ts";

const messages = defineMessages({
  registrationRefused: {
    id: "errors.processorRegistrationRefused",
    defaultMessage: "Manifest entry doesn't fit the descriptor. Nothing signed.",
  },
  confirmationRequired: {
    id: "errors.processorConfirmationRequired",
    defaultMessage: "Confirm the processor gets the project key.",
  },
  servedMismatch: {
    id: "errors.processorServedMismatch",
    defaultMessage: "Registration mismatch. No key shared; remove the processor.",
  },
  descriptorUnverified: {
    id: "errors.processorDescriptorUnverified",
    defaultMessage: "Descriptor not verified. Cannot run.",
  },
  targetRefused: {
    id: "errors.processorTargetRefused",
    defaultMessage: "Processor doesn't accept this item. Nothing granted.",
  },
  otpInvalid: {
    id: "errors.otpInvalid",
    defaultMessage: "Wrong or expired code. Request a new one.",
  },
  rateLimitedNoDelay: {
    id: "errors.rateLimitedNoDelay",
    defaultMessage: "Too many attempts. Try again later.",
  },
  recipientsChanged: {
    id: "errors.recipientsChanged",
    defaultMessage: "The number of people just changed. Look at it and send again.",
  },
  alreadySent: {
    id: "errors.alreadySent",
    defaultMessage: "This text was sent already. Write another one.",
  },
  affiliationRequired: {
    id: "errors.affiliationRequired",
    defaultMessage: "Choose your kind of affiliation.",
  },
  accountSuspended: { id: "errors.accountSuspended", defaultMessage: "This account is suspended." },
  manifestMismatch: {
    id: "errors.manifestMismatch",
    defaultMessage: "Manifest version mismatch. Reload; tell an admin if it persists.",
  },
  workerFailed: {
    id: "errors.workerFailed",
    defaultMessage: "The app didn't finish loading. Check the connection.",
  },
  keysLocked: {
    id: "errors.keysLocked",
    defaultMessage: "Locked. Unlock and try again.",
  },
  logAlert: {
    id: "errors.logAlert",
    defaultMessage: "Something looks wrong with this project. Ask an admin to call you.",
  },
  verification: {
    id: "errors.verification",
    defaultMessage: "Verification failed: data doesn't match the project's history.",
  },
  epochBehind: {
    id: "errors.epochBehind",
    defaultMessage:
      "Access to this project is being updated. Work stays on this device until then.",
  },
  notTheFounder: {
    id: "errors.notTheFounder",
    defaultMessage:
      "This project was not started by your browser, so it can't be set up as it was promised. Don't use it: write to this server's operator.",
  },
  rotationPending: {
    id: "errors.rotationPending",
    defaultMessage: "An access change is pending: nothing new can be added. Tell an admin.",
  },
  noEpochKey: {
    id: "errors.noEpochKey",
    defaultMessage: "You can't open this data yet.",
  },
  confirmationMismatch: {
    id: "errors.confirmationMismatch",
    defaultMessage: "Slug does not match.",
  },
  statusTransition: {
    id: "errors.statusTransition",
    defaultMessage: "Status changed meanwhile. Reload.",
  },
  verificationInvalid: {
    id: "errors.verificationInvalid",
    defaultMessage: "Verification expired or used. Verify again.",
  },
  requestsClosed: {
    id: "errors.requestsClosed",
    defaultMessage: "Project requests are closed.",
  },
  signUpClosed: {
    id: "errors.signUpClosed",
    defaultMessage: "Sign-ups are closed.",
  },
  proofInvalid: {
    id: "errors.proofInvalid",
    defaultMessage: "Browser check failed. Send the code again.",
  },
  coversUnsaved: {
    id: "errors.coversUnsaved",
    defaultMessage:
      "A box you drew, moved or removed is not on the server yet, so others do not have it. Open its picture in Anonymize, then try again.",
  },
  pictureChanged: {
    id: "errors.pictureChanged",
    defaultMessage:
      "This picture has other files now than those on screen. Reload the page and look again.",
  },
  coveredPictures: {
    id: "errors.coveredPictures",
    defaultMessage:
      "Parts of these pictures are covered, or a processor suggests to. Visitors of a demo would see what is under the boxes. Make a release, which blacks the parts out, and start a demo from its files.",
  },
  projectDemo: {
    id: "errors.projectDemo",
    defaultMessage: "Not in a public demo: visitors get the pictures as they are.",
  },
  coversChanged: {
    id: "errors.coversChanged",
    defaultMessage:
      "Covered parts of the pictures changed meanwhile. Delete this release and start again.",
  },
  picturesNotChecked: {
    id: "errors.picturesNotChecked",
    defaultMessage:
      "Not every picture was looked at. Look at the others, or state that you checked the data.",
  },
  statementNeeded: {
    id: "errors.statementNeeded",
    defaultMessage:
      "This release holds items that Anonymize does not support, such as videos. State that you checked the data.",
  },
  slugTaken: { id: "errors.slugTaken", defaultMessage: "Another project uses this slug." },
  notAllowedToCreate: {
    id: "errors.notAllowedToCreate",
    defaultMessage: "This account cannot create projects. Request one instead.",
  },
  projectLimitReached: {
    id: "errors.projectLimitReached",
    defaultMessage: "Project limit reached. Ask a superadmin for more.",
  },
  demoAccount: {
    id: "errors.demoAccount",
    defaultMessage: "Not possible for a demo account.",
  },
  superadminAccount: {
    id: "errors.superadminAccount",
    defaultMessage: "Superadmins create projects without a limit.",
  },
  termsOutdated: {
    id: "errors.termsOutdated",
    defaultMessage: "Terms changed. Reload to read them.",
  },
  emailMismatch: {
    id: "errors.emailMismatch",
    defaultMessage: "The email does not match the account.",
  },
  stepUpRequired: {
    id: "errors.stepUpRequired",
    defaultMessage: "Confirm with your second sign-in step.",
  },
  secondStepRequired: {
    id: "errors.secondStepRequired",
    defaultMessage: "This needs a code from your authenticator app. Reload the page to type it.",
  },
  authenticatorClosed: {
    id: "errors.authenticatorClosed",
    defaultMessage: "Too many wrong codes for this address. Get a code by email instead.",
  },
  secondStepInvalid: {
    id: "errors.secondStepInvalid",
    defaultMessage: "Wrong code, or already used.",
  },
  secondStepExpired: {
    id: "errors.secondStepExpired",
    defaultMessage: "That took too long. Start again.",
  },
  secondStepSetup: {
    id: "errors.secondStepSetup",
    defaultMessage: "Set up your second sign-in step first.",
  },
  secondStepNeeded: {
    id: "errors.secondStepNeeded",
    defaultMessage: "Admins keep their second sign-in step.",
  },
  noReplyAddress: {
    id: "errors.noReplyAddress",
    defaultMessage: "No reply address is set (YGG_PROJECT_REQUESTS_REPLY_TO).",
  },
  startInPast: {
    id: "errors.startInPast",
    defaultMessage: "The start is in the past. Use Start now to begin at once.",
  },
  requesterSuspended: {
    id: "errors.requesterSuspended",
    defaultMessage: "Requester suspended. Reinstate first.",
  },
  requestClosed: {
    id: "errors.requestClosed",
    defaultMessage: "Already approved or declined.",
  },
  ownAccount: {
    id: "errors.ownAccount",
    defaultMessage: "Can't change your own status.",
  },
  lastAdmin: {
    id: "errors.lastAdmin",
    defaultMessage: "Sole admin of a project. Add another admin first.",
  },
  keysChanged: {
    id: "errors.keysChanged",
    defaultMessage: "Changed on another device. Try again.",
  },
  emailInvalid: { id: "errors.emailInvalid", defaultMessage: "Not an email address." },
  network: {
    id: "errors.network",
    defaultMessage: "Server unreachable. Check the connection.",
  },
  alreadyMember: {
    id: "errors.alreadyMember",
    defaultMessage: "Already in the project or invited.",
  },
  memberQuota: {
    id: "errors.memberQuota",
    defaultMessage: "The project has no seat left. Ask the operator to raise its limit of people.",
  },
  siteNameTaken: { id: "errors.siteNameTaken", defaultMessage: "Another site has this name." },
  siteInUse: {
    id: "errors.siteInUse",
    defaultMessage: "People or data still refer to this site.",
  },
});

const rateLimitedMessage = defineMessage<{ minutes: number }>({
  id: "errors.rateLimited",
  defaultMessage:
    "Too many attempts. Try again in {minutes, plural, one {# minute} other {# minutes}}.",
});

const catalogMessages = defineMessages({
  duplicate: {
    id: "errors.catalogDuplicate",
    defaultMessage: "Already in the catalog.",
  },
  withdrawn: {
    id: "errors.catalogWithdrawn",
    defaultMessage: "Withdrawn: can't change.",
  },
  descriptorInvalid: {
    id: "errors.descriptorInvalid",
    defaultMessage: "Not a valid processor descriptor.",
  },
});

const pluginMessages = defineMessages({
  invalid: { id: "errors.pluginInvalid", defaultMessage: "Not a valid plugin package." },
  integrity: {
    id: "errors.pluginIntegrity",
    defaultMessage: "Module fails the integrity check.",
  },
  duplicate: {
    id: "errors.pluginDuplicate",
    defaultMessage: "This version is already in the catalog.",
  },
  conflict: {
    id: "errors.pluginConflict",
    defaultMessage: "Conflicts with an enabled plugin.",
  },
  enabled: {
    id: "errors.pluginEnabled",
    defaultMessage: "Disable the plugin before removing it.",
  },
});

const internalMessage = defineMessage<{ id: string }>({
  id: "errors.internal",
  defaultMessage: "Server error. Quote request ID {id} when reporting it.",
});

const unexpectedMessage = defineMessage<{ detail: string }>({
  id: "errors.unexpected",
  defaultMessage: "Something went wrong ({detail}).",
});

/** A short, literal sentence for an error from an API call or the crypto worker. */
export function errorMessage(intl: IntlShape, error: unknown): string {
  if (error instanceof Error && error.name === "CoversUnsaved") {
    return intl.formatMessage(messages.coversUnsaved);
  }
  if (error instanceof ApiError) {
    switch (error.slug) {
      case "otp-invalid":
        return intl.formatMessage(messages.otpInvalid);
      case "rate-limited":
        return error.retryAfterSeconds
          ? intl.formatMessage(rateLimitedMessage, {
              minutes: Math.ceil(error.retryAfterSeconds / 60),
            })
          : intl.formatMessage(messages.rateLimitedNoDelay);
      case "account-suspended":
        return intl.formatMessage(messages.accountSuspended);
      case "confirmation-mismatch":
        return intl.formatMessage(messages.confirmationMismatch);
      case "status-transition":
        return intl.formatMessage(messages.statusTransition);
      case "verification-invalid":
        return intl.formatMessage(messages.verificationInvalid);
      case "requests-closed":
        return intl.formatMessage(messages.requestsClosed);
      case "sign-up-closed":
        return intl.formatMessage(messages.signUpClosed);
      case "proof-invalid":
        return intl.formatMessage(messages.proofInvalid);
      case "picture-changed":
        return intl.formatMessage(messages.pictureChanged);
      case "covered-pictures":
        return intl.formatMessage(messages.coveredPictures);
      case "project-demo":
        return intl.formatMessage(messages.projectDemo);
      case "covers-changed":
        return intl.formatMessage(messages.coversChanged);
      case "pictures-not-checked":
        return intl.formatMessage(messages.picturesNotChecked);
      case "statement-needed":
        return intl.formatMessage(messages.statementNeeded);
      case "slug-taken":
        return intl.formatMessage(messages.slugTaken);
      case "not-allowed-to-create":
        return intl.formatMessage(messages.notAllowedToCreate);
      case "project-limit-reached":
        return intl.formatMessage(messages.projectLimitReached);
      case "demo-account":
        return intl.formatMessage(messages.demoAccount);
      case "superadmin-account":
        return intl.formatMessage(messages.superadminAccount);
      case "recipients-changed":
        return intl.formatMessage(messages.recipientsChanged);
      case "already-sent":
        return intl.formatMessage(messages.alreadySent);
      case "affiliation-required":
        return intl.formatMessage(messages.affiliationRequired);
      case "terms-outdated":
        return intl.formatMessage(messages.termsOutdated);
      case "keys-changed":
        return intl.formatMessage(messages.keysChanged);
      case "last-admin":
        return intl.formatMessage(messages.lastAdmin);
      case "email-mismatch":
        return intl.formatMessage(messages.emailMismatch);
      case "confirmation-required":
        return intl.formatMessage(messages.stepUpRequired);
      case "second-step-required":
        return intl.formatMessage(messages.secondStepRequired);
      case "authenticator-closed":
        return intl.formatMessage(messages.authenticatorClosed);
      case "second-step-invalid":
        return intl.formatMessage(messages.secondStepInvalid);
      case "second-step-expired":
        return intl.formatMessage(messages.secondStepExpired);
      case "second-step-setup":
        return intl.formatMessage(messages.secondStepSetup);
      case "second-step-needed":
        return intl.formatMessage(messages.secondStepNeeded);
      case "no-reply-address":
        return intl.formatMessage(messages.noReplyAddress);
      case "start-in-past":
        return intl.formatMessage(messages.startInPast);
      case "requester-suspended":
        return intl.formatMessage(messages.requesterSuspended);
      case "request-closed":
        return intl.formatMessage(messages.requestClosed);
      case "own-account":
        return intl.formatMessage(messages.ownAccount);
      case "already-member":
        return intl.formatMessage(messages.alreadyMember);
      case "member-quota":
        return intl.formatMessage(messages.memberQuota);
      case "site-name-taken":
        return intl.formatMessage(messages.siteNameTaken);
      case "site-in-use":
        return intl.formatMessage(messages.siteInUse);
      case "catalog-duplicate":
        return intl.formatMessage(catalogMessages.duplicate);
      case "catalog-withdrawn":
        return intl.formatMessage(catalogMessages.withdrawn);
      case "descriptor-invalid":
        return intl.formatMessage(catalogMessages.descriptorInvalid);
      case "plugin-invalid":
        return intl.formatMessage(pluginMessages.invalid);
      case "plugin-integrity":
        return intl.formatMessage(pluginMessages.integrity);
      case "plugin-duplicate":
        return intl.formatMessage(pluginMessages.duplicate);
      case "plugin-conflict":
        return intl.formatMessage(pluginMessages.conflict);
      case "plugin-enabled":
        return intl.formatMessage(pluginMessages.enabled);
      case "email-invalid":
        return intl.formatMessage(messages.emailInvalid);
      case "internal":
        if (error.requestId) return intl.formatMessage(internalMessage, { id: error.requestId });
        return intl.formatMessage(unexpectedMessage, { detail: error.message });
      default:
        return intl.formatMessage(unexpectedMessage, { detail: error.message });
    }
  }
  if (error instanceof ProcessorTrustError) {
    return intl.formatMessage(
      {
        "registration-refused": messages.registrationRefused,
        "confirmation-required": messages.confirmationRequired,
        "served-mismatch": messages.servedMismatch,
        "descriptor-unverified": messages.descriptorUnverified,
        "target-refused": messages.targetRefused,
      }[error.code],
    );
  }
  if (error instanceof RpcError) {
    if (error.code === "locked") return intl.formatMessage(messages.keysLocked);
    if (error.code === "worker-failed") return intl.formatMessage(messages.workerFailed);
    if (error.code === "log-alert") return intl.formatMessage(messages.logAlert);
    if (error.code === "no-epoch-key") return intl.formatMessage(messages.noEpochKey);
    if (error.code === "not-the-founder") return intl.formatMessage(messages.notTheFounder);
    if (error.code === "rotation-pending") return intl.formatMessage(messages.rotationPending);
    if (error.code === "epoch-behind") return intl.formatMessage(messages.epochBehind);
    if (error.code === "manifest-mismatch" || error.code === "pipeline-mismatch") {
      return intl.formatMessage(messages.manifestMismatch);
    }
    if (["rejected", "malformed", "authentication-failed"].includes(error.code)) {
      return intl.formatMessage(messages.verification);
    }
    return intl.formatMessage(unexpectedMessage, { detail: error.message });
  }
  if (error instanceof Error) {
    // They closed "Confirm it's you" (`auth/StepUp.tsx`): nothing went wrong.
    if (error.name === "StepUpCancelled") return "";
    if (error instanceof TypeError) return intl.formatMessage(messages.network);
    return intl.formatMessage(unexpectedMessage, { detail: error.message });
  }
  return intl.formatMessage(unexpectedMessage, { detail: String(error) });
}

const fieldMessages = defineMessages({
  required: { id: "errors.fieldRequired", defaultMessage: "Required." },
  email: { id: "errors.fieldEmail", defaultMessage: "Enter a full email address." },
  tooLow: { id: "errors.fieldTooLow", defaultMessage: "Too low." },
  whole: { id: "errors.fieldWhole", defaultMessage: "Whole numbers only." },
});

/** The page's own words for a field's native validity, instead of the browser's sentence. */
export function validityMessage(intl: IntlShape, validity: ValidityState): string | undefined {
  if (validity.valueMissing) return intl.formatMessage(fieldMessages.required);
  if (validity.typeMismatch) return intl.formatMessage(fieldMessages.email);
  if (validity.rangeUnderflow) return intl.formatMessage(fieldMessages.tooLow);
  if (validity.stepMismatch) return intl.formatMessage(fieldMessages.whole);
  return undefined;
}

/** A field's error in the page's words: `errorMessage={fieldError(intl)}`. */
export function fieldError(
  intl: IntlShape,
): (validation: { validationDetails: ValidityState; validationErrors: string[] }) => string {
  return ({ validationDetails, validationErrors }) =>
    validityMessage(intl, validationDetails) ?? validationErrors.join(" ");
}

/**
 * The error under an email field that asks for a code: the request's failure (a 422 is an
 * address the server does not take), else the field's own validity.
 */
export function emailFieldError(
  intl: IntlShape,
  failure: unknown,
): (validation: { validationDetails: ValidityState; validationErrors: string[] }) => string {
  return ({ validationDetails, validationErrors }) => {
    if (failure instanceof ApiError && failure.status === 422) {
      return intl.formatMessage(fieldMessages.email);
    }
    if (failure) return errorMessage(intl, failure);
    return validityMessage(intl, validationDetails) ?? validationErrors.join(" ");
  };
}
