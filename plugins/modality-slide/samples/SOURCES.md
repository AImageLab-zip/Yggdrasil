# Sample slide: sources

The workspace preview's sample whole-slide image, made by `scripts/samples/build.py`. It stays under
its source's licence, not the project's; `DATA-LICENSES.md` lists it too.

| File | Source | Licence | What was changed |
|---|---|---|---|
| `cmu-1.tiff` | OpenSlide test data, `Aperio/CMU-1-Small-Region.svs` (a region of an H&E-stained section). Carnegie Mellon University, <https://openslide.cs.cmu.edu/download/openslide-testdata/Aperio/> | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Its pixels re-tiled into a pyramidal TIFF of three levels (256-pixel JPEG tiles), keeping the pixel size (0.499 µm); the scanner's description and every other tag left behind. |
