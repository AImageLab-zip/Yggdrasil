"""The assistant's smaller purpose (spec §11; architecture §40), beside describe and edit
(`describe.py`): a system prompt and the tool the model may call, held here so that the gateway
answers project definition only (owner, 2026-12-19).

- **texts**: drafts the guidelines a manifest lacks, or translates its names and guidelines. The
  browser sends the draft and the fields to write (JSON pointers); the model answers by calling
  `write_texts` once, which the browser applies to those fields only.
"""

from typing import Literal

from ygg_api.i18n import Locale
from ygg_api.llm.describe import LANGUAGES
from ygg_api.llm.providers import Tool

TextsKind = Literal["guidelines", "translate"]

TEXTS_COMMON = """\
You help a researcher write the texts of an imaging annotation project on Yggdrasil, a research \
platform that collects, de-identifies, encrypts, views, annotates and exports medical images. \
The project is configured by its manifest, a JSON document: modalities, a clinical form, \
annotation tasks with their labels, options and levels, and guidelines that annotators read \
while they work. The researcher reviews what you write before it is used.

The message gives the manifest and the fields to write, each by its JSON pointer. Answer by \
calling write_texts once, with one text for each field you were given and no other pointer. Do \
not answer in prose.

Rules:
- The texts are about the study, never about a patient. If the manifest holds what looks like \
patient data (names, dates of birth, record numbers), do not repeat it.
- Names stay short (at most a few words); guidelines are plain sentences, without Markdown \
headings.
"""

GUIDELINES = """\
Your job: draft the missing guidelines. A guideline tells an annotator when to choose a label, \
option or level, or how to do a task: a one or two sentence definition, then what to include \
and exclude, and how to decide borderline cases. Keep to the usual definitions of the field \
(the modality, the anatomy, the grading system the names refer to); never invent a threshold, \
score or criterion that the manifest or common practice does not give, and say "decide with \
the project's lead" where a rule is the researcher's to set. At most 80 words each.
"""

TRANSLATE = """\
Your job: translate each field's current text. Keep the meaning, the register and the length; \
keep proper names, product names, abbreviations, ontology codes, units and numbers as they \
are. A field that is already in the target language comes back unchanged.
"""


def texts_prompt(kind: TextsKind, locale: Locale) -> str:
    job = GUIDELINES if kind == "guidelines" else TRANSLATE
    return f"{TEXTS_COMMON}\n{job}\nWrite every text in {LANGUAGES[locale]}.\n"


WRITE_TEXTS = Tool(
    name="write_texts",
    description="The texts, one per field you were given, by its JSON pointer.",
    input_schema={
        "type": "object",
        "properties": {
            "texts": {
                "type": "array",
                "maxItems": 400,
                "items": {
                    "type": "object",
                    "properties": {
                        "pointer": {"type": "string", "description": "The field's JSON pointer."},
                        "text": {"type": "string", "minLength": 1, "maxLength": 20000},
                    },
                    "required": ["pointer", "text"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["texts"],
        "additionalProperties": False,
    },
)
