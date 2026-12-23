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
  accountSuspended: { id: "errors.accountSuspended", defaultMessage: "This account is suspended." },
  passkeyInvalid: {
    id: "errors.passkeyInvalid",
    defaultMessage: "Passkey not accepted. Try again.",
  },
  passkeyExists: {
    id: "errors.passkeyExists",
    defaultMessage: "This passkey is already registered.",
  },
  unlockFirst: {
    id: "errors.unlockFirst",
    defaultMessage:
      "Open your data first: adding your passkey again would replace the one that opens it.",
  },
  passkeySessionRequired: {
    id: "errors.passkeySessionRequired",
    defaultMessage: "Sign in with a passkey that opens your data to delete passkeys.",
  },
  passkeyUnavailable: {
    id: "errors.passkeyUnavailable",
    defaultMessage: "This browser cannot use a passkey here. Use the email code.",
  },
  passkeyCancelled: {
    id: "errors.passkeyCancelled",
    defaultMessage: "Passkey cancelled or timed out.",
  },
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
  passkeyCannotUnlock: {
    id: "errors.passkeyCannotUnlock",
    defaultMessage: "This passkey can't open your data.",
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
  passkeyConfirmationRequired: {
    id: "errors.passkeyConfirmationRequired",
    defaultMessage: "Confirm with your second sign-in step.",
  },
  secondStepUnproven: {
    id: "errors.secondStepUnproven",
    defaultMessage: "Confirm your second sign-in step first, under Account, Passkeys.",
  },
  secondStepChanged: {
    id: "errors.secondStepChanged",
    defaultMessage: "They set it up again meanwhile. Reload, and ask them again.",
  },
  secondStepRequired: {
    id: "errors.secondStepRequired",
    defaultMessage: "Confirm it's you with your second sign-in step.",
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
    defaultMessage: "Admins sign in with a second step.",
  },
  lastSecondStep: {
    id: "errors.lastSecondStep",
    defaultMessage:
      "This passkey is the second sign-in step. Set up another one, or reset it, first.",
  },
  noPasskey: {
    id: "errors.noPasskey",
    defaultMessage: "Set up your second sign-in step first, under Account, Passkeys.",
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

/** A short, literal sentence for an error from an API call or a WebAuthn ceremony. */
export function errorMessage(intl: IntlShape, error: unknown): string {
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
      case "passkey-invalid":
        return intl.formatMessage(messages.passkeyInvalid);
      case "passkey-exists":
        return intl.formatMessage(messages.passkeyExists);
      case "unlock-first":
        return intl.formatMessage(messages.unlockFirst);
      case "passkey-session-required":
        return intl.formatMessage(messages.passkeySessionRequired);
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
      case "terms-outdated":
        return intl.formatMessage(messages.termsOutdated);
      case "keys-changed":
        return intl.formatMessage(messages.keysChanged);
      case "last-admin":
        return intl.formatMessage(messages.lastAdmin);
      case "email-mismatch":
        return intl.formatMessage(messages.emailMismatch);
      case "confirmation-required":
        return intl.formatMessage(messages.passkeyConfirmationRequired);
      case "second-step-unproven":
        return intl.formatMessage(messages.secondStepUnproven);
      case "second-step-changed":
        return intl.formatMessage(messages.secondStepChanged);
      case "second-step-required":
        return intl.formatMessage(messages.secondStepRequired);
      case "second-step-invalid":
        return intl.formatMessage(messages.secondStepInvalid);
      case "second-step-expired":
        return intl.formatMessage(messages.secondStepExpired);
      case "second-step-setup":
        return intl.formatMessage(messages.secondStepSetup);
      case "second-step-needed":
        return intl.formatMessage(messages.secondStepNeeded);
      case "last-second-step":
        return intl.formatMessage(messages.lastSecondStep);
      case "no-passkey":
        return intl.formatMessage(messages.noPasskey);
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
    if (error.code === "no-matching-slot") return intl.formatMessage(messages.passkeyCannotUnlock);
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
    // WebAuthn: NotAllowedError when the user cancels or the prompt times out;
    // InvalidStateError when the authenticator already holds a passkey for this account.
    if (error.name === "NotAllowedError" || error.name === "AbortError") {
      return intl.formatMessage(messages.passkeyCancelled);
    }
    if (error.name === "InvalidStateError") return intl.formatMessage(messages.passkeyExists);
    // NotSupportedError: no authenticator or no discoverable credentials; SecurityError: the
    // browser refuses passkeys for this address.
    if (error.name === "NotSupportedError" || error.name === "SecurityError") {
      return intl.formatMessage(messages.passkeyUnavailable);
    }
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
