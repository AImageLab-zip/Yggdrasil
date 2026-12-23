import { QueryClient } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { type JobDetail, jobStatementQuery } from "./api.ts";

const PROJECT = "0192f0c4-0000-7000-8000-000000000001";
const MEMBER = "0192f0c4-0000-7000-8000-00000000000a";
const worker = vi.hoisted(() => ({ signer: "" }));

vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({ checkJobStatement: async () => ({ signer: worker.signer }) }),
}));
vi.mock("../projects/data.ts", async (original) => ({
  ...(await original<typeof import("../projects/data.ts")>()),
  projectKeysQuery: () => ({ queryKey: ["keys"], queryFn: async () => ({}) }),
}));

const job = (createdBy: string | null) =>
  ({ id: "j", processor: "p", targets: [], parameters: null, createdBy }) as unknown as JobDetail;

test.each([
  ["its creator", MEMBER, MEMBER, true],
  ["the server, for a job it started", PROJECT, null, true],
  ["another member", MEMBER, "0192f0c4-0000-7000-8000-00000000000b", false],
  ["a member, for a job nobody started", MEMBER, null, false],
])("a statement signed by %s", async (_, signer, createdBy, verified) => {
  worker.signer = signer;
  const result = await new QueryClient().fetchQuery(jobStatementQuery(PROJECT, job(createdBy)));
  expect(result.verified).toBe(verified);
});
