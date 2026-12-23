import { describe, expect, it } from "vitest";
import type { LogStatus } from "../crypto/service.ts";
import { encryptionOf, waitsForPeople } from "./encryption.ts";

const log = (open: boolean) => ({ alert: null, open }) as LogStatus;

describe("encryptionOf", () => {
  it("follows the verified log, whatever the server says of the project", () => {
    expect(encryptionOf({ open: true }, log(false))).toBe("e2e");
    expect(encryptionOf({ open: false }, log(true))).toBe("server");
  });

  it("has only the server's word until a log is verified, or while it is not trusted", () => {
    expect(encryptionOf({ open: true }, undefined)).toBe("server");
    expect(encryptionOf({ open: false }, null)).toBe("e2e");
    expect(encryptionOf({ open: false }, { alert: "fork" })).toBe("e2e");
  });

  it("has people wait for one another in end-to-end encrypted projects only", () => {
    expect(waitsForPeople("server")).toBe(false);
    expect(waitsForPeople("e2e")).toBe(true);
  });
});
