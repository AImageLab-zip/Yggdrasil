import { expect, test } from "vitest";
import { recoveryCode } from "./codes.ts";

test("a recovery code takes its shape while it is typed", () => {
  expect(recoveryCode("ab")).toBe("AB");
  expect(recoveryCode("abcd")).toBe("ABCD");
  expect(recoveryCode("abcde")).toBe("ABCD-E");
  expect(recoveryCode("abcd efgh-jkmn pqrs")).toBe("ABCD-EFGH-JKMN-PQRS");
  expect(recoveryCode("ABCD-EFGH-JKMN-PQRSX")).toBe("ABCD-EFGH-JKMN-PQRS");
});
