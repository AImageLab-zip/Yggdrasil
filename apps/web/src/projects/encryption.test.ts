import { describe, expect, it } from "vitest";
import type { LogStatus } from "../crypto/service.ts";
import { encryptionOf, waitsForPeople } from "./encryption.ts";

const log = (open: boolean, epoch = 1) => ({ alert: null, open, epoch }) as LogStatus;

describe("encryptionOf", () => {
  it("follows the verified log, whatever the server says of the project", () => {
    expect(encryptionOf({ encryption: "server" }, log(false))).toBe("e2e");
    expect(encryptionOf({ encryption: "e2e" }, log(true))).toBe("server");
  });

  it("has only the server's word until a keyed log is verified, or while it is not trusted", () => {
    // From before the server founded projects: its admin's app has not made the key yet.
    expect(encryptionOf({ encryption: "server" }, log(false, 0))).toBe("server");
    expect(encryptionOf({ encryption: "server" }, undefined)).toBe("server");
    expect(encryptionOf({ encryption: "e2e" }, null)).toBe("e2e");
    expect(encryptionOf({ encryption: "e2e" }, { alert: "fork" })).toBe("e2e");
  });

  it("has people wait for one another in end-to-end encrypted projects only", () => {
    expect(waitsForPeople("server")).toBe(false);
    expect(waitsForPeople("e2e")).toBe(true);
  });
});
