/**
 * `node scripts/export.ts`: register export workers and start exports on the `seed-demo` project
 * as its admin Ada's browser will from the Export page, so both shapes of the export
 * worker can be exercised before that page exists. It needs `make seed` first. Like
 * `scripts/processor.ts` it runs its own API (port 8192) and job worker against the development
 * database while it works, or uses an API that is already running with `YGG_SEED_API_URL` (and
 * `YGG_SEED_WEB_ORIGIN`, `YGG_MAILPIT_API`, `YGG_SEED_DIR`; the smoke test's stack).
 *
 *   register --bundled [--token-out <file>]
 *       Registers the hosting server's export worker (GET /v1/export-worker: its announced
 *       public keys and descriptor) with an admin-signed `processor` record. Its exports are
 *       visible to the operator. Prints the registration ID.
 *   register --keys <public keys JSON> [--descriptor <file>] [--token-out <file>]
 *       Registers an institution-run worker from its public keys (`ygg-processor public-keys`)
 *       and the descriptor it runs with (`ygg-export-worker descriptor`, the default). Prints the
 *       registration ID, its token and the project's root (`--root` of `ygg-export-worker run`).
 *   start --worker <id> [--skip <n>] [--patients <n>] [--destination host|worker]
 *         [--days <1-30>] [--link-out <file>] [--protect [--code-out <file>]]
 *       Selects n patients (all by default; after the first `--skip`, in ID order) with their
 *       studies, series and complete
 *       assets, grants each object's key to the worker (bound to the project's root), seals the
 *       parameters, makes the link token (host destination; with `--protect`, also a code that
 *       downloads must send in `X-Ygg-Link-Code`) and starts the export. Prints the export ID,
 *       its link and its code (or writes them to the files given).
 *   status --export <id>
 *       The export's status, progress and parts, and its link and code (opened from the sealed
 *       copy).
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  deriveObjectKey,
  type EpochKey,
  epochSecret,
  openBoundObject,
  openKey,
  ready,
  sealBoundObject,
  sealKey,
  signExportStatement,
  statementParameters,
  uuidv7,
} from "@yggdrasil/crypto";
import { fromBase64, ok, type Schemas, toBase64 } from "./seed/client.ts";
import { ADA, Project, person, readUsers, SLUG, WEB_ORIGIN, withApi } from "./seed/project.ts";

const API_PORT = 8192;
const SHIPPED_DESCRIPTOR = new URL(
  "../sdk/python-processor/src/yggdrasil_processor/export/export-worker.json",
  import.meta.url,
);
const encoder = new TextEncoder();

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A link code as the web app makes it: 100 random bits, Crockford's base32, groups of five. */
function newLinkCode(): string {
  const bytes = randomBytes(20);
  const chars = [...bytes].map((byte) => CROCKFORD[byte & 31]).join("");
  return chars.match(/.{5}/g)?.join("-") ?? chars;
}
const decoder = new TextDecoder();
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

type Values = Record<string, string | boolean | undefined>;

function fail(message: string): never {
  console.error(`export: ${message}`);
  process.exit(2);
}

async function seedProject(apiUrl: string): Promise<Project> {
  const ada = await person(apiUrl, ADA, readUsers(), { create: false });
  const listed = ok(await ada.session.api.GET("/v1/projects"), "listing projects");
  const id = listed.find((p) => p.slug === SLUG)?.id;
  if (!id) fail(`no ${SLUG} project: run \`make seed\` first`);
  const project = new Project(id, ada);
  await project.replay();
  return project;
}

// --- register --------------------------------------------------------------------------------

async function register(apiUrl: string, values: Values): Promise<void> {
  const project = await seedProject(apiUrl);
  const { api } = project.admin.session;
  let bytes: Uint8Array;
  let keys: { x25519: string; ed25519: string };
  if (values.bundled) {
    const found = ok(await api.GET("/v1/export-worker"), "reading the bundled export worker");
    if (!found.bundled) fail("this server runs no export worker of its own (none announced)");
    bytes = fromBase64(found.bundled.descriptorBytes);
    keys = found.bundled.publicKeys;
  } else {
    const keysFile = String(values.keys ?? fail("--keys or --bundled is required"));
    keys = JSON.parse(readFileSync(keysFile, "utf8")) as typeof keys;
    bytes = readFileSync(String(values.descriptor ?? SHIPPED_DESCRIPTOR));
  }
  const descriptor = JSON.parse(
    decoder.decode(bytes),
  ) as Schemas["ExportWorkerRegistrationRequest"]["descriptor"];
  const workerId = uuidv7();
  const registered = ok(
    await api.POST("/v1/projects/{project_id}/export-workers", {
      params: { path: { project_id: project.id } },
      body: {
        descriptor,
        descriptorBytes: toBase64(bytes),
        publicKeys: keys,
        signed: project.sign({
          type: "processor",
          processorId: workerId,
          entryId: "export",
          descriptorSha256: new Uint8Array(
            await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
          ),
          x25519: fromBase64(keys.x25519),
          ed25519: fromBase64(keys.ed25519),
          access: "per-job",
        }),
      },
    }),
    "registering the export worker",
  );
  await project.replay();
  const worker = ok(
    await api.GET("/v1/projects/{project_id}/export-workers/{worker_id}", {
      params: { path: { project_id: project.id, worker_id: workerId } },
    }),
    "reading the export worker",
  );
  if (values["token-out"]) {
    writeFileSync(String(values["token-out"]), `${registered.token}\n`, { mode: 0o600 });
  }
  console.log(
    JSON.stringify(
      {
        project: project.id,
        worker: workerId,
        deployment: worker.deployment,
        root: toHex(project.log.root),
        destinations: descriptor.destinations,
        ...(values["token-out"] || worker.deployment === "bundled"
          ? {}
          : { token: registered.token }),
      },
      null,
      2,
    ),
  );
}

// --- start -----------------------------------------------------------------------------------

/** Every page of a listing that takes a `cursor`. */
async function all<T>(
  page: (cursor: string | undefined) => Promise<{ items: T[]; next: string | null }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const found = await page(cursor);
    items.push(...found.items);
    cursor = found.next ?? undefined;
  } while (cursor);
  return items;
}

type Input = Schemas["ExportInputIn"];

async function start(apiUrl: string, values: Values): Promise<void> {
  const workerId = String(values.worker ?? fail("--worker is required"));
  const destination = String(values.destination ?? "host") as "host" | "worker";
  const days = Number(values.days ?? 7);
  const skip = Number(values.skip ?? 0);
  const limit = values.patients === undefined ? Number.POSITIVE_INFINITY : Number(values.patients);
  const project = await seedProject(apiUrl);
  const { api } = project.admin.session;
  const path = { project_id: project.id };
  const registration = project.log.processors.get(workerId);
  if (!registration?.active) fail(`no active export worker ${workerId} in the signed log`);
  const keys = await project.epochKeys();
  const root = project.log.root;
  // The export's ID comes first: its parameters and every grant are bound to it (YGG1 1.2).
  const exportId = uuidv7();

  /** The object's key, as an admin's client has it: derived (member-written) or sealed to the
   * epoch (processor-written). */
  const objectKey = async (id: string, epoch: number, sealed?: string | null) => {
    const key: EpochKey | undefined = keys.get(epoch);
    if (!key) throw new Error(`no key of epoch ${epoch}`);
    if (sealed) {
      return openKey(key.privateKey, fromBase64(sealed), {
        purpose: "object-key",
        subjectId: id,
        epoch,
      });
    }
    return deriveObjectKey(await epochSecret(project.id, key), id);
  };
  const grant = async (
    kind: Input["kind"],
    id: string,
    epoch: number,
    sealed?: string | null,
  ): Promise<Input> => ({
    kind,
    id,
    epoch,
    grant: toBase64(
      await sealKey(registration.x25519, await objectKey(id, epoch, sealed), {
        purpose: "export-key-grant",
        subjectId: id,
        epoch,
        root,
        exportId,
      }),
    ),
  });

  const live = <T extends { deletedAt: string | null }>(rows: T[]) =>
    rows.filter((row) => row.deletedAt === null);
  const patients = live(
    await all((cursor) =>
      api
        .GET("/v1/projects/{project_id}/patients", { params: { path, query: { cursor } } })
        .then((r) => ok(r, "listing patients")),
    ),
  )
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(skip, skip + limit);
  if (patients.length === 0) fail("the project has no patients");
  const inputs: Input[] = [];
  for (const patient of patients) {
    inputs.push(await grant("patient", patient.id, patient.encMeta.epoch));
    const studies = live(
      await all((cursor) =>
        api
          .GET("/v1/projects/{project_id}/studies", {
            params: { path, query: { patientId: patient.id, cursor } },
          })
          .then((r) => ok(r, "listing studies")),
      ),
    );
    for (const study of studies) {
      inputs.push(await grant("study", study.id, study.encMeta.epoch));
      const series = live(
        await all((cursor) =>
          api
            .GET("/v1/projects/{project_id}/series", {
              params: { path, query: { studyId: study.id, cursor } },
            })
            .then((r) => ok(r, "listing series")),
        ),
      );
      for (const item of series) {
        // A derived series (a processor wrote it) is under its own sealed key, not a derived one.
        inputs.push(await grant("series", item.id, item.encMeta.epoch, item.encMeta.sealedKey));
        const assets = live(
          await all((cursor) =>
            api
              .GET("/v1/projects/{project_id}/assets", {
                params: { path, query: { seriesId: item.id, cursor } },
              })
              .then((r) => ok(r, "listing assets")),
          ),
        );
        for (const asset of assets) {
          if (asset.state !== "complete") continue;
          inputs.push(await grant("asset", asset.id, asset.encMeta.epoch, asset.encMeta.sealedKey));
        }
      }
    }
  }

  // The parameters (specs/export/parameters-v1), sealed as `bound-export-parameters` (bound to
  // the export and its destination) and granted for the export.
  const epoch = project.log.epoch;
  const parametersId = uuidv7();
  const parametersKey = await objectKey(parametersId, epoch);
  const parameters = {
    formats: ["ygg-native"],
    names: "ids",
    card: { title: "seed-demo export", summary: "Synthetic data exported by scripts/export.ts." },
  };
  const ciphertext = sealBoundObject(parametersKey, encoder.encode(JSON.stringify(parameters)), {
    context: { type: "bound-export-parameters", projectId: project.id, exportId, destination },
    objectId: parametersId,
  });
  // The admin's export statement (YGG1 1.3 §6.3): the worker refuses an export without it.
  const statement = signExportStatement(project.admin.identity.ed25519.privateKey, {
    root,
    exportId,
    signer: project.admin.userId,
    workerId,
    destination,
    days,
    parameters: statementParameters({ id: parametersId, epoch, ciphertext }),
  });
  const draft = ok(
    await api.POST("/v1/projects/{project_id}/exports", {
      params: { path },
      body: {
        id: exportId,
        // Synthetic data: it identifies nobody (`apps/web/src/projects/dataCheck.tsx`).
        purpose: "sharing",
        dataCheck: 1,
        worker: workerId,
        destination,
        days,
        parameters: {
          id: parametersId,
          epoch,
          key: toBase64(
            await sealKey(registration.x25519, parametersKey, {
              purpose: "export-key-grant",
              subjectId: parametersId,
              epoch,
              root,
              exportId,
            }),
          ),
          ciphertext: toBase64(ciphertext),
        },
        statement: {
          statement: toBase64(statement.statement),
          signature: toBase64(statement.signature),
        },
      },
    }),
    "creating the export",
  );
  const exportPath = { project_id: project.id, export_id: draft.id };
  for (let at = 0; at < inputs.length; at += 10_000) {
    ok(
      await api.POST("/v1/projects/{project_id}/exports/{export_id}/inputs", {
        params: { path: exportPath },
        body: { inputs: inputs.slice(at, at + 10_000) },
      }),
      "adding inputs",
    );
  }
  let link: string | null = null;
  let code: string | null = null;
  if (destination === "host") {
    // The link token is made here and never leaves the admins: the server keeps its SHA-256 and
    // a copy sealed for the project's admins (`export-link`, object ID the export ID), holding
    // the code too when the link is protected (`<token>\n<code>`).
    const token = `ygx_${randomBytes(32).toString("base64url")}`;
    code = values.protect ? newLinkCode() : null;
    const linkKey = await objectKey(draft.id, epoch);
    ok(
      await api.PUT("/v1/projects/{project_id}/exports/{export_id}/link", {
        params: { path: exportPath },
        body: {
          token,
          ...(code && { code }),
          link: {
            id: draft.id,
            epoch,
            enc: toBase64(
              sealBoundObject(linkKey, encoder.encode(code ? `${token}\n${code}` : token), {
                context: { type: "export-link", projectId: project.id },
                objectId: draft.id,
              }),
            ),
          },
        },
      }),
      "setting the link",
    );
    link = `${WEB_ORIGIN}/x/${token}`;
  }
  const started = ok(
    await api.POST("/v1/projects/{project_id}/exports/{export_id}:start", {
      params: { path: exportPath },
    }),
    "starting the export",
  );
  if (link && values["link-out"]) {
    writeFileSync(String(values["link-out"]), `${link}\n`, { mode: 0o600 });
  }
  if (code && values["code-out"]) {
    writeFileSync(String(values["code-out"]), `${code}\n`, { mode: 0o600 });
  }
  console.log(
    JSON.stringify(
      {
        export: draft.id,
        status: started.status,
        operatorVisible: started.operatorVisible,
        inputs: inputs.length,
        patients: patients.length,
        ...(values["link-out"] ? {} : { link }),
        ...(code && !values["code-out"] && { code }),
      },
      null,
      2,
    ),
  );
}

// --- status ----------------------------------------------------------------------------------

async function status(apiUrl: string, values: Values): Promise<void> {
  const exportId = String(values.export ?? fail("--export is required"));
  const project = await seedProject(apiUrl);
  const detail = ok(
    await project.admin.session.api.GET("/v1/projects/{project_id}/exports/{export_id}", {
      params: { path: { project_id: project.id, export_id: exportId }, query: { limit: 1 } },
    }),
    "reading the export",
  );
  let link: string | null = null;
  let code: string | null = null;
  if (detail.link) {
    const keys = await project.epochKeys();
    const key = keys.get(detail.link.epoch);
    if (!key) throw new Error(`no key of epoch ${detail.link.epoch}`);
    const token = openBoundObject(
      deriveObjectKey(await epochSecret(project.id, key), detail.link.id),
      fromBase64(detail.link.enc),
      { context: { type: "export-link", projectId: project.id }, objectId: detail.link.id },
    );
    const [opened, sealedCode] = decoder.decode(token).split("\n");
    link = `${WEB_ORIGIN}/x/${opened}`;
    code = sealedCode ?? null;
  }
  console.log(
    JSON.stringify(
      {
        export: detail.id,
        status: detail.status,
        destination: detail.destination,
        operatorVisible: detail.operatorVisible,
        progress: detail.progress,
        totals: detail.totals,
        size: detail.size,
        parts: detail.parts,
        expires: detail.expires,
        purged: detail.purged,
        link,
        code,
      },
      null,
      2,
    ),
  );
}

// --- Main ------------------------------------------------------------------------------------

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    bundled: { type: "boolean" },
    keys: { type: "string" },
    descriptor: { type: "string" },
    "token-out": { type: "string" },
    worker: { type: "string" },
    patients: { type: "string" },
    skip: { type: "string" },
    destination: { type: "string" },
    days: { type: "string" },
    "link-out": { type: "string" },
    protect: { type: "boolean" },
    "code-out": { type: "string" },
    export: { type: "string" },
  },
});
const commands: Record<string, (apiUrl: string) => Promise<void>> = {
  register: (apiUrl) => register(apiUrl, values),
  start: (apiUrl) => start(apiUrl, values),
  status: (apiUrl) => status(apiUrl, values),
};
const command = commands[positionals[0] ?? ""];
if (!command) fail("usage: export.ts register|start|status [options] (see the file header)");

await ready();
await withApi(API_PORT, command);
