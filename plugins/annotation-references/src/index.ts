/**
 * Annotation types that refer to something outside the answer itself: coded terms of a
 * terminology (`ygg.ontology.term`) and files attached to a target (`ygg.attachment.file`).
 * Attachments need the host's services (`useAnnotationServices`): file storage. (Links between
 * annotations, `ygg.relation.link`, were withdrawn on 16 October 2026.)
 */

import {
  type AnnotationTypePlugin,
  itemGuidelines,
  majoritySubset,
  majorityVote,
  type PayloadProblem,
  renamedSet,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type {
  AttachmentFileBody,
  AttachmentFileConfig,
  OntologyTermBody,
  OntologyTermConfig,
} from "@yggdrasil/specs";
import { AttachmentDisplay, AttachmentEditor, AttachmentInput, MAX_FILES } from "./attachment.tsx";
import { cards } from "./cards.tsx";
import { mediaTypeAccepted } from "./files.ts";
import { help } from "./help.ts";
import { OntologyTermDisplay, OntologyTermEditor, OntologyTermInput } from "./ontology.tsx";

const selector = { required: false };

/** `ygg.ontology.term@1`: one term of the task's code list, or several when it allows them. */
export const ontologyTerm: AnnotationTypePlugin<OntologyTermBody, OntologyTermConfig> = {
  id: "ygg.ontology.term",
  version: "1.0.0",
  name: "Ontology term",
  ...typeHelp(help.term, help.termExample),
  card: cards.term,
  body: specsSchema("urn:ygg:schema:types:ygg.ontology.term:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.ontology.term:config:1"),
  levels: ["patient", "study", "series", "asset", "region"],
  selector,
  validate: (body, config) => {
    const known = new Set(config.terms.map((term) => term.id));
    const problems: PayloadProblem[] = body.terms.flatMap((term, index) =>
      known.has(term) ? [] : [{ pointer: `/terms/${index}`, code: "unknown-term" }],
    );
    if (!config.multiple && body.terms.length > 1) {
      problems.push({ pointer: "/terms", code: "too-many" });
    }
    return problems;
  },
  conditionValue: (body) => body.terms,
  references: {
    defined: (config) => config.terms.map((term) => term.id),
    used: (body) => body.terms,
    rename: (body, map) => ({ ...body, terms: renamedSet(body.terms, map) as typeof body.terms }),
  },
  guidelines: itemGuidelines("terms"),
  aggregation: "majority-vote",
  consensus: (bodies, rule, config) => {
    if (rule !== "majority-vote" || bodies.length === 0) return undefined;
    if (config.multiple) {
      const terms = majoritySubset(bodies.map((body) => body.terms));
      return terms.length > 0 ? { terms: terms as OntologyTermBody["terms"] } : undefined;
    }
    const term = majorityVote(bodies.map((body) => body.terms[0] ?? ""));
    return term ? { terms: [term] } : undefined;
  },
  agreement: {
    scale: "set",
    value: (body) => body.terms,
    categories: (config) => config.terms.map(({ id, name }) => ({ id, name })),
  },
  // How many terms a reader picked.
  extent: { kind: "count", of: (body) => [{ value: body.terms.length, unit: "1" }] },
  input: OntologyTermInput,
  display: OntologyTermDisplay,
  configEditor: OntologyTermEditor,
};

/** `ygg.attachment.file@1`: files attached to a target, each an encrypted derived asset. */
export const attachmentFile: AnnotationTypePlugin<AttachmentFileBody, AttachmentFileConfig> = {
  id: "ygg.attachment.file",
  version: "1.0.0",
  name: "Attachment",
  ...typeHelp(help.attachment, help.attachmentExample),
  card: cards.attachment,
  body: specsSchema("urn:ygg:schema:types:ygg.attachment.file:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.attachment.file:config:1"),
  levels: ["patient", "study", "series", "asset"],
  selector,
  validate: (body, config) => {
    const problems: PayloadProblem[] = [];
    if (body.files.length > (config.maxFiles ?? MAX_FILES)) {
      problems.push({ pointer: "/files", code: "too-many" });
    }
    const seen = new Set<string>();
    for (const [index, file] of body.files.entries()) {
      if (seen.has(file.asset))
        problems.push({ pointer: `/files/${index}`, code: "duplicate-file" });
      seen.add(file.asset);
      if (!mediaTypeAccepted(file.mediaType, config.mediaTypes)) {
        problems.push({ pointer: `/files/${index}/mediaType`, code: "media-type" });
      }
    }
    return problems;
  },
  aggregation: "none",
  // How many files a reader attached.
  extent: { kind: "count", of: (body) => [{ value: body.files.length, unit: "1" }] },
  assets: (body) => body.files.map((file) => file.asset),
  input: AttachmentInput,
  display: AttachmentDisplay,
  configEditor: AttachmentEditor,
};

export const referenceTypes = [ontologyTerm, attachmentFile] as const;
export { MAX_FILES, sizeText } from "./attachment.tsx";
export { mediaTypeAccepted, mediaTypeOf, safeFileName, sizeParts } from "./files.ts";
