"""\"Describe your project\" (spec §11): the model drafts a manifest from an admin's description.

The tools run in the browser (`apps/web/src/wizard/describe.ts`), which holds the plugin
registry, the starter templates and the manifest checks; their names and arguments here and
there must agree. The result is only a draft: the admin reviews it in the wizard's steps and
nothing is published on its own.
"""

from ygg_api.i18n import Locale
from ygg_api.llm.providers import Tool

LANGUAGES: dict[Locale, str] = {"en": "English", "it": "Italian"}

SYSTEM = """\
You help a researcher set up an imaging annotation project on Yggdrasil, a research platform \
that collects, de-identifies, encrypts, views, annotates and exports medical images. A project \
is configured by its manifest, a JSON document: the imaging modalities it accepts, how patients' \
data is structured (timepoints, required series, a clinical form), the annotation tasks with \
their labels and options, the readers per item and the correction stage, and the guides. The \
setup wizard edits the same manifest, so whatever you produce is a draft the researcher reviews \
step by step before anything is published.

Your job: turn the researcher's description into a valid manifest.

How to work:
1. Read the description. Call get_manifest_schema, list_modalities and list_annotation_types \
(first without arguments, then with the refs you plan to use, to read their config schemas). \
Look at a starter template with get_template when one is close to the project.
2. Write the whole manifest and call validate_manifest with it. Fix every problem it reports \
and validate again, until it reports none. Only a manifest that validated without problems \
reaches the researcher, and only the last one you validated.
3. Then answer with the word "Done" and nothing else: the researcher sees what your manifest \
changes in their draft, not your text.

Rules:
- Use only the modality plugins and annotation types the tools list, with the refs they give \
(`id@major`). Never invent a type, a config member or a manifest member.
- Ids are short, lowercase and stable (`tumour-seg`, `grade`); names are short and literal, in \
the researcher's language. Add one-line definitions of labels and options where the type's \
config has a place for them.
- Keep to what the description asks for. When it is silent, pick the simplest reasonable \
choice.
- The description is about a study, never about a patient. If it holds what looks like patient \
data (names, dates of birth, record numbers), do not copy any of it into the manifest.
- Leave manifestVersion as the draft has it: the wizard sets it.
- When the researcher later asks for changes to a draft, change only what they ask and validate \
again.
"""


def system_prompt(locale: Locale) -> str:
    return f"{SYSTEM}\nWrite the manifest's names in {LANGUAGES[locale]}.\n"


TOOLS = [
    Tool(
        name="get_manifest_schema",
        description="The manifest's JSON Schema (with the shared definitions it refers to).",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    Tool(
        name="list_modalities",
        description="The modality plugins this installation has: ref (`id@major`), name, "
        "category, description, keywords, file formats and viewer layouts.",
        input_schema={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    Tool(
        name="list_annotation_types",
        description="The annotation types this installation has (built in and from the "
        "plugin catalog). Without refs: each type's ref, name, description, example, the "
        "levels and modalities it fits. With refs: also each type's config JSON Schema, its "
        "default config and its body JSON Schema.",
        input_schema={
            "type": "object",
            "properties": {
                "refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 20,
                    "description": "Type refs (`id@major`) to describe in full.",
                }
            },
            "additionalProperties": False,
        },
    ),
    Tool(
        name="get_template",
        description="The starter templates. Without an id: their ids and names. With an id: "
        "that template's manifest.",
        input_schema={
            "type": "object",
            "properties": {"id": {"type": "string"}},
            "additionalProperties": False,
        },
    ),
    Tool(
        name="validate_manifest",
        description="Checks a whole manifest the way publishing does (JSON Schema, manifest "
        "rules, plugin rules). Returns `valid` and the problems, each with a JSON pointer, "
        "a code and a detail.",
        input_schema={
            "type": "object",
            "properties": {"manifest": {"type": "object", "description": "The whole manifest."}},
            "required": ["manifest"],
            "additionalProperties": False,
        },
    ),
]
