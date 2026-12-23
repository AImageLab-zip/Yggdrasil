# `@yggdrasil/plugin-api`

The plugin contract of Yggdrasil 4's web app (spec §1 principle 3): modality plugins and annotation types, built in or from an installation's plugin catalog. **Version 1.18.0** (`PLUGIN_API_VERSION`); the changes are in [CHANGELOG.md](CHANGELOG.md).

## Versioning

The plugin API is versioned on its own, with semantic versioning. A minor release only adds to the contract (a new optional member, a new helper); a major release breaks it. A catalog plugin names the version it was built against in its package manifest (`apiVersion`, `specs/plugin/package-v1.schema.json`), and the app loads it when its own `PLUGIN_API_VERSION` has the same major and at least that minor (`apiCompatible`).

## Entry points

| Import | What it is | Who uses it |
| --- | --- | --- |
| `@yggdrasil/plugin-api` | The contract: `ModalityPlugin`, `AnnotationTypePlugin` and their parts, `PluginRegistry`, payload and manifest rules, `ShowIf`, consensus helpers, the ingest seam, and the host contract's runtime (`PluginContribution`, `schemaCheck`, `apiCompatible`, `contributionProblems`). | The app and built-in plugins import it. Catalog plugins import its **types** only and take its runtime from `host().api`. |
| `@yggdrasil/plugin-api/author` | The host contract's types (`PluginHost`, `PluginFactory`, `PluginFiles`), `definePlugin(setup)` (a catalog plugin's default export), `host()` and `fileUrl(name)` (the URL of one of the package's images). | Catalog plugins bundle it (it imports no runtime code). |
| `@yggdrasil/plugin-api/jsx-runtime` | A JSX runtime that renders through the host's React (`jsxImportSource: "@yggdrasil/plugin-api"`). | Catalog plugins bundle it. |
| `@yggdrasil/plugin-api/ingest` | `serveIngest` and `ingestClient`, the two ends of an ingest worker. | Modality plugins' ingest workers bundle it. |
| `@yggdrasil/plugin-api/rpc` | The typed `postMessage` RPC under the ingest seam. | |
| `@yggdrasil/plugin-api/testing` | A test harness that renders a type's input or config editor. | Tests (Vitest, jsdom). |

## Catalog plugins

A catalog plugin is one ES module whose default export is a `PluginFactory`: the app calls it with a `PluginHost` (the app's React, JSX runtime, React Intl, design system `@yggdrasil/ui` and this package's runtime) and registers the plugins it returns, after checking they are exactly those its package manifest declares. The module imports nothing at runtime, so its components share the app's React and contexts.

```tsx
/** @jsxImportSource @yggdrasil/plugin-api */
import type { AnnotationTypePlugin } from "@yggdrasil/plugin-api";
import { definePlugin, host } from "@yggdrasil/plugin-api/author";

export default definePlugin((h) => ({ annotationTypes: [myType(h)] }));
```

A package may also hold message catalogs and images beside its module (since 1.10.0, contracts 1.52.0). The app merges the catalog of its interface's language into its own React Intl, so a plugin formats its messages with `host().intl.useIntl()` and the app translates what it shows for the plugin by the IDs the plugin names (`nameId`, `helpIds`, `messageIds`, a de-identification choice's `nameId` and `descriptionId`, a refused file's `reason`). Images are served from the app's origin, checked against their integrity; `fileUrl(name)` gives one's URL.

The template plugin is `examples/plugin-template`; the guides are on the landing site ("Plugins and the plugin catalog", "Writing a task plugin", "Writing a modality plugin") and the decisions in `docs/architecture.md` §36.

## Publication

The package is prepared for publication (a version, this README, a changelog) but published nowhere yet: inside this repository it is a workspace package whose entry points are TypeScript sources. Publishing it to npm, with declaration files of the contract and of `@yggdrasil/specs`' types, is the owner's step with the first release.
