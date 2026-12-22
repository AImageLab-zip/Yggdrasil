# Yggdrasil

**Yggdrasil by AImageLab** is an open-source, patient-centred platform to collect, view, annotate, process and export 2D and 3D medical images. Files are de-identified and end-to-end encrypted in the browser, so the hosting operator stores only ciphertext.

## How it works

- **The manifest is the product.** A project's versioned JSON manifest decides which modalities, annotation tasks, processors and guides appear.
- **Zero-knowledge by default.** De-identification and encryption run on the uploader's device. The server keeps ciphertext, wrapped keys and a documented list of plaintext metadata.
- **Everything is a plugin.** Modalities, annotation types, processors and exporters share one public contract.
- **Machines are annotators too.** External processors pull jobs over HTTPS, decrypt only what they are granted, and post results as proposals.
- **Work saves itself.** Every answer, shape and stroke autosaves, encrypted, to the device and then to the server; there is no Save button.
- **Export on purpose.** Project admins export a chosen subset as a plain zip that an export worker the project trusts packages, behind a link that expires.

The full specification is in [docs/spec/yggdrasil-4-platform-specification.md](docs/spec/yggdrasil-4-platform-specification.md).

## Repository

| Path | Contents |
| --- | --- |
| `apps/api` | Python FastAPI server (metadata, wrapped keys, presigned URLs) |
| `apps/web` | React + TypeScript single-page app |
| `apps/landing` | Landing page and documentation site (Astro + Starlight) |
| `packages/`, `plugins/`, `specs/`, `sdk/` | Shared libraries, plugins, public contracts and the processor SDK |
| `deploy/` | Docker Compose files, service configuration, the smoke suite, the restore drill and the reproducibility check |
| `docs/` | Specification, architecture decisions and the security review package |

## Development

Prerequisites: Node 26, pnpm 12, [uv](https://docs.astral.sh/uv/), Docker with Compose.

```bash
make setup     # install JS and Python dependencies
make dev-up    # start Postgres, RustFS (S3) and Mailpit
make check     # lint, type-check and test everything
make dev-api   # API on http://127.0.0.1:8000
make dev-web   # web app; open http://localhost:5173 (passkeys need a host name)
make seed      # an encrypted and an open demo project with synthetic images (after dev-up)
make e2e       # the browser suite (after dev-up)
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[AGPL-3.0-only](LICENSE) for the source code. The few excerpts of public research datasets used on the landing site stay under their own licences, some of them non-commercial: see [DATA-LICENSES.md](DATA-LICENSES.md). Research use is free under the AGPL. Companies can support development and hosting through sponsorship. For a use the AGPL does not fit, such as shipping Yggdrasil inside a closed product, AImageLab can offer a separate licence, agreed case by case: contact [AImageLab](https://aimagelab.unimore.it). The AGPL release stays as it is; see [GOVERNANCE.md](GOVERNANCE.md#licensing-decided).

Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/); there is no CLA.

Developed by [AImageLab](https://aimagelab.unimore.it), University of Modena and Reggio Emilia.
