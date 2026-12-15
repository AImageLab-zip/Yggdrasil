import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiBackend } from "./backend.ts";
import { SaveError } from "./session.ts";

const deleteReply = vi.fn();
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  return { ...actual, api: { DELETE: (...args: unknown[]) => deleteReply(...args) } };
});
vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({}),
}));

afterEach(() => deleteReply.mockReset());

const server = { id: "a1", revision: 2, status: "submitted" as const, body: {}, updatedAt: "" };
const problem = (status: number, slug: string) => ({
  error: { type: `urn:ygg:problem:${slug}`, title: slug, status },
  response: new Response(null, { status }),
});

describe("deleting an annotation", () => {
  const backend = () => apiBackend(new QueryClient(), "project", "reader");

  it("is done when the server already deleted it (sent twice)", async () => {
    deleteReply.mockResolvedValue(problem(404, "not-found"));
    await expect(backend().remove(server)).resolves.toBeUndefined();
  });

  it("still fails on any other refusal", async () => {
    deleteReply.mockResolvedValue(problem(403, "forbidden"));
    await expect(backend().remove(server)).rejects.toBeInstanceOf(SaveError);
  });
});
