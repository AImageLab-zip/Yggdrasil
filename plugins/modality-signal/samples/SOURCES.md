# Sample signal: sources

The workspace preview's sample ECG, made by `scripts/samples/build.py`. It stays under its
dataset's licence, not the project's; `DATA-LICENSES.md` lists it too.

| File | Source | Licence | What was changed |
|---|---|---|---|
| `ecg.edf` | PTB-XL 1.0.3, record `00001_hr` (12-lead ECG, 10 s at 500 Hz). Wagner et al., PhysioNet, <https://doi.org/10.13026/kfzx-aw45> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Converted from WFDB to EDF, the 12 leads in millivolts; the EDF patient and recording fields anonymous ("X") and the start date the EDF placeholder (1 January 1985). |
