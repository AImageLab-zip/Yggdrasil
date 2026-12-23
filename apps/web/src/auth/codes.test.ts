import { expect, test } from "vitest";
import { digits, recoveryCode } from "./codes.ts";

test("pasted codes lose what is not theirs", () => {
  expect(digits(" 1234 5678 ", 8)).toBe("12345678");
  expect(digits("Your code is 123-456.", 6)).toBe("123456");
  expect(digits("1234567890", 6)).toBe("123456");
});

test("a recovery code takes its shape while it is typed", () => {
  expect(recoveryCode("ab")).toBe("AB");
  expect(recoveryCode("abcd")).toBe("ABCD");
  expect(recoveryCode("abcde")).toBe("ABCD-E");
  expect(recoveryCode("abcd efgh-jkmn pqrs")).toBe("ABCD-EFGH-JKMN-PQRS");
  expect(recoveryCode("ABCD-EFGH-JKMN-PQRSX")).toBe("ABCD-EFGH-JKMN-PQRS");
});
