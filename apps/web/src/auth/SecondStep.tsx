/** The second step of a sign-in whose emailed code was right (spec §9). */
import { useMutation } from "@tanstack/react-query";
import { ApiError, type Me } from "../api/client.ts";
import { SecondStepCode } from "./SecondStepCode.tsx";
import { passSecondStep, type SecondStepNeeded } from "./secondStep.ts";

export function SecondStep({
  needed,
  onPassed,
  onExpired,
}: {
  needed: SecondStepNeeded;
  onPassed: (me: Me) => void;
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
  return (
    <SecondStepCode
      onCode={(value) => code.mutate(value)}
      isPending={code.isPending || code.isSuccess}
      error={code.error}
      onChange={code.reset}
    />
  );
}
