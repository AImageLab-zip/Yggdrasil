/**
 * The guided setup assistant's knowledge of the platform, generated from the specification so it
 * never falls behind it: what the platform does (`platform.md`, the one hand-written part), the
 * manifest's members (`specs/manifest/v1.schema.json`), how each intent is written
 * (`specs/manifest/canonical-encodings.md`), and the built-in modality and annotation types (the
 * app's plugin registry).
 *
 * `scripts/guide-gen.ts` (`make gen`) writes it to `apps/api/src/ygg_api/llm/guide_knowledge.md`,
 * which the server puts into the `guide` purpose's system prompt; a test fails when that file is
 * stale. Never imported by the app.
 */
import type { AnnotationTypePlugin, PluginRegistry } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api/refs";
import { annotatableLevels } from "@yggdrasil/plugin-api/task-levels";
import encodings from "../../../../../specs/manifest/canonical-encodings.md?raw";
import manifestSchema from "../../../../../specs/manifest/v1.schema.json?raw";
import platform from "./platform.md?raw";

interface SchemaNode {
  readonly $ref?: string;
  readonly description?: string;
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly items?: SchemaNode;
  readonly required?: readonly string[];
}

/** The parts of the manifest the knowledge lists, with the members it leaves out. */
const PARTS: readonly { readonly title: string; readonly def: string; readonly skip?: string[] }[] =
  [
    { title: "A modality entry (`modalities[]`)", def: "modality", skip: ["deid"] },
    { title: "A task (`tasks[]`)", def: "task", skip: ["review"] },
    { title: "The structure (`structure`)", def: "structure" },
    { title: "A clinical form field (`structure.clinicalForm[]`)", def: "formField" },
    { title: "Guides (`guides`)", def: "guides" },
  ];

/** A description's first sentence, at most `max` characters. */
function firstSentence(text: string, max = 260): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/\.(\s|$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

function kindOf(node: SchemaNode): string {
  if (node.enum) return node.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (node.$ref) return node.$ref.slice(node.$ref.lastIndexOf("/") + 1);
  if (node.type === "array" && node.items) return `list of ${kindOf(node.items)}`;
  return node.type ?? "value";
}

function manifestMembers(): string {
  const schema = JSON.parse(manifestSchema) as SchemaNode & {
    $defs: Record<string, SchemaNode>;
  };
  const lines: string[] = [
    "## The manifest",
    "",
    `${firstSentence(schema.description ?? "", 400)} Its top-level members: ${Object.keys(
      schema.properties ?? {},
    )
      .filter((key) => key !== "processors")
      .map((key) => `\`${key}\``)
      .join(", ")}. You change it only with the operations; this is what they write.`,
  ];
  for (const part of PARTS) {
    const def = schema.$defs[part.def];
    if (!def?.properties) continue;
    lines.push("", `### ${part.title}`, "");
    if (def.description) lines.push(firstSentence(def.description, 400), "");
    for (const [key, member] of Object.entries(def.properties)) {
      if (part.skip?.includes(key)) continue;
      const required = def.required?.includes(key) ? ", required" : "";
      const description = member.description ? `: ${firstSentence(member.description)}` : "";
      lines.push(`- \`${key}\` (${kindOf(member)}${required})${description}`);
    }
  }
  return lines.join("\n");
}

function modalityTypes(registry: PluginRegistry): string {
  const lines = ["## Modality types (`add_modality`'s `plugin`)", ""];
  for (const { descriptor: d } of registry.modalities()) {
    const formats = d.formats.map((format) => format.name).join(", ");
    const facts = [
      d.description,
      formats && `Formats: ${formats}.`,
      d.layouts?.length ? `Layouts: ${d.layouts.join(", ")}.` : "",
      d.supportsSequences ? "Takes named sequences (T1, T2, FLAIR…)." : "",
      d.annotationTypes.length > 0
        ? `Task types: ${d.annotationTypes.filter((ref) => !registry.annotationType(ref)?.supersededBy).join(", ")}.`
        : "No image tasks: clinical form fields and patient-level tasks only.",
    ].filter(Boolean);
    lines.push(`- \`${pluginRef(d)}\` ${d.name}. ${facts.join(" ")}`);
  }
  return lines.join("\n");
}

/** The modality types a type cannot be annotated at all its levels on, and where it can. */
function exceptions(type: AnnotationTypePlugin, registry: PluginRegistry): string {
  const by = new Map<string, string[]>();
  for (const { descriptor } of registry.modalities()) {
    if (!descriptor.annotationTypes.includes(pluginRef(type))) continue;
    const levels = annotatableLevels(type, descriptor);
    if (levels.length === type.levels.length) continue;
    const only = levels.join(", ");
    by.set(only, [...(by.get(only) ?? []), `\`${pluginRef(descriptor)}\``]);
  }
  return [...by].map(([only, refs]) => ` On ${refs.join(", ")}: ${only} only.`).join("");
}

function annotationTypes(registry: PluginRegistry): string {
  const lines = ["## Annotation types (`add_task`'s and `add_form_field`'s `type`)", ""];
  for (const type of registry.annotationTypes()) {
    // Superseded: kept for the manifests that have it, never chosen for a new task.
    const facts = type.supersededBy
      ? [
          `Superseded by \`${type.supersededBy}\`: only tasks that already have it keep it; never use it for a new task.`,
        ]
      : [
          type.description,
          type.example ? `For example: ${type.example}` : "",
          `Levels: ${type.levels.join(", ")}.${exceptions(type, registry)}`,
        ].filter(Boolean);
    lines.push(`- \`${pluginRef(type)}\` ${type.name}. ${facts.join(" ")}`);
  }
  return lines.join("\n");
}

/** The knowledge pack, Markdown, ending with one newline. */
export function knowledgePack(registry: PluginRegistry): string {
  const parts = [
    "<!-- Generated by apps/web/scripts/guide-gen.ts (make gen) from apps/web/src/wizard/guided/platform.md, specs/manifest/ and the built-in plugins. Do not edit. -->",
    platform.trim(),
    modalityTypes(registry),
    annotationTypes(registry),
    encodings.trim().replace(/^(#+) /gm, "#$1 "),
    manifestMembers(),
  ];
  return `${parts.join("\n\n")}\n`;
}
