/** The second step of a sign-in whose emailed code was right (spec §9). */
import { useMutation } from "@tanstack/react-query";
import { ApiError, type Me } from "../api/client.ts";
import { SecondStepCode } from "./SecondStepCode.tsx";
import { passSecondStep, type SecondStepNeeded } from "./secondStep.ts";
import { type SignedIn, signInWithPasskey } from "./session.ts";

export function SecondStep({
  needed,
  onPassed,
  onPasskey,
  onExpired,
}: {
  needed: SecondStepNeeded;
  onPassed: (me: Me) => void;
  /** A passkey signs in by itself: the emailed code no longer matters. */
  onPasskey: (signedIn: SignedIn) => void;
  /** Too late, or too many wrong codes: from the start. */
  onExpired: () => void;
}) {
  const code = useMutation({
    mutationFn: (value: string) => passSecondStep(needed.token, value),
    onSuccess: onPassed,
    onError: (error) => {
      if (error instanceof ApiError && error.slug === "second-step-expired") onExpired();
    },
  });
  const passkey = useMutation({ mutationFn: signInWithPasskey, onSuccess: onPasskey });
  return (
    <SecondStepCode
      authenticator={needed.authenticator}
      passkey={needed.passkey}
      onCode={(value) => code.mutate(value)}
      onPasskey={() => passkey.mutate()}
      isPending={code.isPending || code.isSuccess}
      passkeyPending={passkey.isPending}
      error={code.error ?? passkey.error}
      onChange={() => {
        code.reset();
        passkey.reset();
      }}
    />
  );
}
