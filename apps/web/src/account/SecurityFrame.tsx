/**
 * The account's Security tab: the second sign-in step, which needs no unlocked data, then what does
 * (`pages/Security.tsx`), behind the key gate.
 */
import { KeyGate } from "../keys/KeyGate.tsx";
import { SecondStepCard } from "./SecondStepCard.tsx";

export function SecurityFrame() {
  return (
    <div className="flex min-h-0 flex-col gap-4">
      <SecondStepCard />
      {/* Inside the account's frame, whose h1 is "Account": the key screens' titles are h2. */}
      <KeyGate nested />
    </div>
  );
}
