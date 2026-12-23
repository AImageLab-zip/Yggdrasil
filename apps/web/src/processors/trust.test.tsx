import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ManifestProcessor } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toBase64 } from "../crypto/keys.ts";
import type { SignedProcessor } from "../crypto/service.ts";
import { messages } from "../i18n/index.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import { type Processor, processorsQuery, register } from "./api.ts";
import {
  checkServedDescriptor,
  isProblem,
  type ParsedDescriptor,
  ProcessorTrustError,
  parseDescriptor,
} from "./descriptor.ts";
import { ProcessorsPanel } from "./ProcessorsPanel.tsx";

// What an admin signs comes from the descriptor file chosen locally, and what members
// see is checked against what was signed.

const signLogRecord = vi.fn();
vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({ signLogRecord }),
}));

afterEach(() => {
  cleanup();
  signLogRecord.mockReset();
});

const THRESHOLD = new TextEncoder().encode(`{
  "id": "ygg.threshold",
  "version": "1.0.0",
  "name": "Threshold segmentation",
  "inputs": { "level": "series", "modalities": ["ygg.volume@1"] },
  "outputs": [{ "id": "mask", "type": "ygg.segmentation.labelmap@1", "labels": ["foreground"] }],
  "triggers": ["manual"],
  "access": "per-job"
}
`);
const PROJECT = "01928c4e-0000-7000-8000-0000000000aa";
const PROCESSOR = "01928c4e-0000-7000-8000-0000000000bb";
const TASKS = [{ id: "mask", type: "ygg.segmentation.labelmap@1" }];
const KEYS = { x25519: btoa("x".repeat(32)), ed25519: btoa("e".repeat(32)) };

async function parsed(bytes: Uint8Array): Promise<ParsedDescriptor> {
  const result = await parseDescriptor(new Uint8Array(bytes));
  if (isProblem(result)) throw new Error(result.code);
  return result;
}

/** The threshold descriptor with another access mode: other bytes, another hash. */
function withAccess(access: "per-job" | "full-project"): Uint8Array {
  const document = JSON.parse(new TextDecoder().decode(THRESHOLD));
  return new TextEncoder().encode(JSON.stringify({ ...document, access }));
}

function entry(access: "per-job" | "full-project"): ManifestProcessor {
  return {
    id: "threshold",
    trigger: "manual",
    access,
    outputs: [{ output: "mask", task: "mask" }],
  };
}

describe("registration", () => {
  it("refuses an entry whose server copy says full-project for a per-job file, unsigned", async () => {
    const descriptor = await parsed(THRESHOLD);
    expect(descriptor.descriptor.access).toBe("per-job");
    const refused = register(new QueryClient(), PROJECT, {
      entry: entry("full-project"),
      tasks: TASKS,
      descriptor,
      keys: KEYS,
      confirmedFullProject: true,
    });
    await expect(refused).rejects.toBeInstanceOf(ProcessorTrustError);
    await expect(refused).rejects.toMatchObject({ code: "registration-refused" });
    expect(signLogRecord).not.toHaveBeenCalled();
  });

  it("needs the confirmation for full-project access before signing", async () => {
    const descriptor = await parsed(withAccess("full-project"));
    const refused = register(new QueryClient(), PROJECT, {
      entry: entry("full-project"),
      tasks: TASKS,
      descriptor,
      keys: KEYS,
      confirmedFullProject: false,
    });
    await expect(refused).rejects.toMatchObject({ code: "confirmation-required" });
    expect(signLogRecord).not.toHaveBeenCalled();
  });
});

function served(bytes: Uint8Array | null, document: unknown, access = "per-job") {
  return {
    id: PROCESSOR,
    processor: "threshold",
    access,
    status: "active",
    descriptor: { id: "ygg.threshold", version: "1.0.0" },
    descriptorDocument: document,
    descriptorBytes: bytes && toBase64(bytes),
    holdsKey: false,
    revokedAt: null,
    created: "2026-10-07T00:00:00Z",
  } as unknown as Processor;
}

describe("members' check of the served descriptor (limit 11)", () => {
  it("verifies the exact bytes against the signed hash, the document, entry and access", async () => {
    const local = await parsed(THRESHOLD);
    const signed = {
      entryId: "threshold",
      access: "per-job" as const,
      descriptorSha256: local.sha256,
    };
    const ok = await checkServedDescriptor(served(THRESHOLD, local.descriptor), signed);
    expect(ok).toEqual({ status: "verified", descriptor: local.descriptor });

    const widened = { ...local.descriptor, inputs: { level: "patient", modalities: ["x"] } };
    const cases = [
      served(withAccess("per-job"), local.descriptor), // other bytes: another hash
      served(THRESHOLD, widened), // the document differs from the bytes
      served(THRESHOLD, local.descriptor, "full-project"), // access flipped
    ];
    for (const one of cases) {
      expect(await checkServedDescriptor(one, signed)).toEqual({ status: "mismatch" });
    }
    expect(await checkServedDescriptor(served(THRESHOLD, local.descriptor), undefined)).toEqual({
      status: "mismatch",
    });
    expect(await checkServedDescriptor(served(null, local.descriptor), signed)).toEqual({
      status: "unverified",
    });
  });

  it("shows an alert on a processor whose served descriptor does not match", async () => {
    const local = await parsed(THRESHOLD);
    const other = withAccess("per-job"); // what the server serves: not the signed bytes
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const signed: SignedProcessor = {
      id: PROCESSOR,
      entryId: "threshold",
      access: "per-job",
      descriptorSha256: local.sha256,
      active: true,
    };
    queryClient.setQueryData(projectKeysQuery(PROJECT).queryKey, {
      log: {
        alert: null,
        head: 5,
        root: new Uint8Array(32).fill(9),
        epoch: 1,
        admins: [],
        members: [],
        pendingInvitations: [],
        processors: [signed],
        manifestVersion: 0,
        pipelineVersion: 0,
        open: false,
        serverAdmits: false,
        serverIsAdmin: false,
      },
      epochs: [1],
    });
    queryClient.setQueryData(processorsQuery(PROJECT).queryKey, [
      served(other, JSON.parse(new TextDecoder().decode(other))),
    ]);
    const project = {
      id: PROJECT,
      status: "active",
      membership: { permissions: ["project.read"] },
    } as unknown as Project;
    render(
      <IntlProvider locale="en" messages={messages}>
        <QueryClientProvider client={queryClient}>
          <ProcessorsPanel project={project} manifest={undefined} />
        </QueryClientProvider>
      </IntlProvider>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Descriptor not the one signed. Can't run; tell an admin.",
    );
  });
});
