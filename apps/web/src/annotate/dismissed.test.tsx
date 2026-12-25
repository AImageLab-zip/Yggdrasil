import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useDismissedProposals } from "./dismissed.ts";

const calls: { method: string; path: string; id?: string }[] = [];
let kept: string[] | null = [];
let refuse = false;

// The server keeps the reader's dismissals (`kept`), or refuses to (null: a visitor).
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const reply = (ok: boolean, data?: unknown) =>
    Promise.resolve({ data, response: new Response(null, { status: ok ? 200 : 403 }) });
  const write =
    (method: string) =>
    (path: string, { params }: { params: { path: { annotation_id: string } } }) => {
      calls.push({ method, path, id: params.path.annotation_id });
      return reply(kept !== null && !refuse);
    };
  return {
    ...actual,
    api: {
      GET: (path: string) => {
        calls.push({ method: "GET", path });
        return kept === null ? reply(false) : reply(true, { annotations: kept });
      },
      PUT: write("PUT"),
      DELETE: write("DELETE"),
    },
  };
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe("dismissed proposals", () => {
  it("are the server's, changed at once and sent", async () => {
    kept = ["a"];
    calls.length = 0;
    const { result } = renderHook(() => useDismissedProposals("p"), { wrapper });
    await waitFor(() => expect([...result.current.ids]).toEqual(["a"]));
    act(() => result.current.set("b", true));
    await waitFor(() => expect([...result.current.ids]).toEqual(["a", "b"]));
    act(() => result.current.set("a", false));
    await waitFor(() => expect([...result.current.ids]).toEqual(["b"]));
    expect(calls.filter(({ method }) => method !== "GET")).toEqual([
      {
        method: "PUT",
        path: "/v1/projects/{project_id}/proposal-dismissals/{annotation_id}",
        id: "b",
      },
      {
        method: "DELETE",
        path: "/v1/projects/{project_id}/proposal-dismissals/{annotation_id}",
        id: "a",
      },
    ]);
  });

  it("sends an undo after its deletion, and forgets a refused change", async () => {
    kept = [];
    calls.length = 0;
    const { result } = renderHook(() => useDismissedProposals("r"), { wrapper });
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => {
      result.current.set("d", true);
      result.current.set("e", true);
    });
    await waitFor(() => expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(2));
    act(() => result.current.set("d", false));
    expect([...result.current.ids]).toEqual(["e"]);
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ method: "DELETE", id: "d" }));
    // The list was readable, the change is not allowed (another reader's item).
    refuse = true;
    act(() => result.current.set("f", true));
    expect(result.current.ids.has("f")).toBe(true);
    await waitFor(() => expect(result.current.ids.has("f")).toBe(false));
    refuse = false;
  });

  it("last for the page's life where the server keeps none", async () => {
    kept = null;
    calls.length = 0;
    const { result } = renderHook(() => useDismissedProposals("q"), { wrapper });
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => result.current.set("c", true));
    expect([...result.current.ids]).toEqual(["c"]);
    expect(calls.filter(({ method }) => method !== "GET")).toEqual([]);
  });
});
