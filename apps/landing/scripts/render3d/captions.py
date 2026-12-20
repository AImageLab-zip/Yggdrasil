"""The hero's runs and their captions: one short line per shown step, condensed from what the agent
did and said at that step of its trace (`ygg.agent-replay@1`). The wording is edited for reading;
the events, their order and every number are the run's own. Keyed by the step's number in the
replay (from 1). A caption covers its step and every mask event after it up to the next caption
(a prompt and its undo, say, read as one line); one numbered after the last mask event closes the
run. At most eight per run, so each can be read: the hero gives every caption time to be typed
and then about three seconds on screen.

GLM-5.3 Flash committed nothing on this case and is not in the hero (the agent page shows it).
"""

CASE_DIR = "cases/HCC_054"

# token: (replay file, model name, provider)
RUNS = {
    "opus": ("agent-replay-liver-opus-01a1cb75-8489.json.gz", "Claude Opus 5.5", "Anthropic"),
    "fable": ("agent-replay-liver-fable-01a1d16a-ad2e.json.gz", "Claude Fable 5.2", "Anthropic"),
    "haiku": ("agent-replay-liver-haiku-01a1ccbc-aff3.json.gz", "Claude Haiku 5.5", "Anthropic"),
    "gpt-6.1-sol": (
        "agent-replay-liver-gpt-6.1-sol-01a1d16a-3aaf.json.gz",
        "GPT-6.1 Sol",
        "OpenAI",
    ),
    "gpt-6-luna": ("agent-replay-liver-gpt-6-luna-01a1d167-bf08.json.gz", "GPT-6 Luna", "OpenAI"),
    "deepseek-v4.1-flash": (
        "agent-replay-liver-deepseek-v4.1-flash-01a1d16d-13cf.json.gz",
        "DeepSeek v4.1 Flash",
        "DeepSeek",
    ),
    "qwen4-max": ("agent-replay-liver-qwen4-max-01a1e4fb-0f89.json.gz", "Qwen 4 Max", "Alibaba"),
}

SAVED = ("Three structures saved", "Tre strutture salvate")
LIVER = ("Scribble on the liver", "Un tratto sul fegato")

CAPTIONS: dict[str, dict[int, tuple[str, str]]] = {
    "opus": {
        6: ("Scribble on the liver, around the tumour", "Un tratto sul fegato, attorno al tumore"),
        9: ("Liver good on every slice · 4 of 5", "Fegato corretto in ogni slice · 4 su 5"),
        14: ("Tumour found. A box fits it", "Tumore trovato. Un riquadro lo contiene"),
        17: ("Tumour committed, 40 cm³ · 4 of 5", "Tumore confermato, 40 cm³ · 4 su 5"),
        26: ("Scribble on the portal vein at the hilum", "Un tratto sulla vena porta, all'ilo"),
        29: ("Vein and its branches · 3 of 5", "Vena e suoi rami · 3 su 5"),
        31: SAVED,
    },
    "fable": {
        5: LIVER,
        7: ("Liver committed · 4 of 5", "Fegato confermato · 4 su 5"),
        12: ("A box around the tumour", "Un riquadro attorno al tumore"),
        14: ("Tumour committed, 40 cm³ · 4 of 5", "Tumore confermato, 40 cm³ · 4 su 5"),
        20: ("Scribble on the portal vein", "Un tratto sulla vena porta"),
        24: ("Vein tree from one scribble · 3 of 5", "Albero venoso da un tratto · 3 su 5"),
        26: SAVED,
    },
    "haiku": {
        6: LIVER,
        9: ("Whole liver from one scribble · 4 of 5", "Fegato intero da un tratto · 4 su 5"),
        13: ("Ring-like tumour, 41 cm³ · 4 of 5", "Tumore ad anello, 41 cm³ · 4 su 5"),
        20: ("Vein scribble, checked in 3D. Undo.", "Tratto sulla vena, visto in 3D. Annulla."),
        26: ("A coronal scribble at the hilum", "Un tratto coronale all'ilo"),
        29: ("Right branch only · 3 of 5", "Solo il ramo destro · 3 su 5"),
        32: SAVED,
    },
    "gpt-6.1-sol": {
        6: LIVER,
        12: ("Cuts out the mass and the hilum", "Toglie la massa e l'ilo"),
        21: ("Liver without tumour and vein · 4 of 5", "Fegato senza tumore e vena · 4 su 5"),
        25: ("Tumour, then a missed piece at the top", "Tumore, poi una parte mancante in alto"),
        34: ("Necrotic centre included · 4 of 5", "Centro necrotico incluso · 4 su 5"),
        39: ("Vein scribble, then three extensions", "Tratto sulla vena, poi tre estensioni"),
        67: ("Trunk and branches · 3 of 5", "Tronco e rami · 3 su 5"),
        72: ("Saved. Review the fine branches", "Salvato. Rivedere i rami sottili"),
    },
    "gpt-6-luna": {
        10: ("Scribble on the liver, minus the lesion", "Un tratto sul fegato, meno la lesione"),
        21: ("Liver committed · 3 of 5", "Fegato confermato · 3 su 5"),
        26: ("Tumour committed, 39 cm³ · 3 of 5", "Tumore confermato, 39 cm³ · 3 su 5"),
        46: ("Eight views later: a tiny vein mask", "Otto viste dopo: una vena minuscola"),
        51: ("A second scribble along the trunk", "Un secondo tratto lungo il tronco"),
        58: ("Hilar trunk only, 3 cm³ · 2 of 5", "Solo il tronco all'ilo, 3 cm³ · 2 su 5"),
        65: SAVED,
    },
    "deepseek-v4.1-flash": {
        8: ("Liver scribble leaks into the torso. Undo.", "Il tratto invade il torso. Annulla."),
        12: ("Again the whole abdomen. Undo.", "Di nuovo tutto l'addome. Annulla."),
        16: ("A box gets the abdominal wall. Discard.", "Un riquadro prende la parete. Scarta."),
        28: ("A coronal line: liver · 4 of 5", "Una linea coronale: fegato · 4 su 5"),
        40: ("Tumour committed, 167 cm³ · 4 of 5", "Tumore confermato, 167 cm³ · 4 su 5"),
        64: (
            "A line along the vein: portal tree · 3 of 5",
            "Una linea sulla vena: albero portale · 3 su 5",
        ),
        85: ("Final liver, others carved out · 4 of 5", "Fegato finale, altri esclusi · 4 su 5"),
        92: SAVED,
    },
    "qwen4-max": {
        17: ("Scribble inside the parenchyma", "Un tratto dentro il parenchima"),
        28: (
            "Liver committed after edge checks · 4 of 5",
            "Fegato confermato dopo i controlli · 4 su 5",
        ),
        35: ("Tumour through its centre · 4 of 5", "Tumore dal suo centro · 4 su 5"),
        58: ("Axial scribble along the hilar channel", "Tratto assiale lungo il canale all'ilo"),
        66: (
            "Too far down: trims below the confluence",
            "Troppo in basso: rifila sotto la confluenza",
        ),
        69: ("Adds the branches, 74 cm³ · 3 of 5", "Aggiunge i rami, 74 cm³ · 3 su 5"),
        77: SAVED,
    },
}
