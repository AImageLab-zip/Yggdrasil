/**
 * What the sign-in page still asks once the session is open, and only of those who need it: the data
 * password, on a browser that does not hold the keys, then the second step of an admin who has not
 * set it up. A reload here opens the app, which asks the same (`KeyGate`, `Layout`).
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { defineMessages, FormattedMessage } from "react-intl";
import type { Me } from "../api/client.ts";
import { keyStatusQuery, keysQuery, setSharedBrowser } from "../crypto/keys.ts";
import { Unlock } from "../keys/Unlock.tsx";
import { SecondStepSetup } from "./SecondStepSetup.tsx";
import { asksSecondStep, putOffSecondStep } from "./secondStep.ts";

const messages = defineMessages({
  opening: { id: "afterSignIn.opening", defaultMessage: "Opening…" },
});

export function AfterSignIn({
  me,
  remember,
  onDone,
}: {
  me: Me;
  /** Whether the person asked to be remembered here. */
  remember: boolean;
  onDone: () => void;
}) {
  const [stage, setStage] = useState<"keys" | "second-step" | "done">("keys");
  const keys = useQuery({ ...keysQuery(me.id), enabled: me.hasKeys });
  const status = useQuery(keyStatusQuery);
  const unlocked = !!status.data?.unlocked && status.data.userId === me.id;
  // No keys yet (the app sets them up), or none to be read now: the app takes it from here.
  const noKeys = !me.hasKeys || keys.data === null || keys.isError || status.isError;
  const second = asksSecondStep(me);
  const told = useRef(false);

  useEffect(() => {
    setSharedBrowser(me.id, !remember);
  }, [me.id, remember]);
  useEffect(() => {
    if (stage === "keys" && (unlocked || noKeys)) setStage(second ? "second-step" : "done");
    if (stage === "done" && !told.current) {
      told.current = true;
      onDone();
    }
  }, [stage, unlocked, noKeys, second, onDone]);

  if (stage === "second-step" && me.secondStep) {
    return (
      <SecondStepSetup
        step={me.secondStep}
        onDone={() => setStage("done")}
        onLater={
          me.secondStep.required
            ? undefined
            : () => {
                putOffSecondStep(me.id);
                setStage("done");
              }
        }
      />
    );
  }
  if (stage === "keys" && keys.data && status.data && !unlocked) {
    return <Unlock bundle={keys.data} onSignIn remember={remember} />;
  }
  return <Opening />;
}

/** What a sign-in says while the app opens. */
export function Opening() {
  return (
    <p role="status" className="text-sm text-fg-muted">
      <FormattedMessage {...messages.opening} />
    </p>
  );
}
