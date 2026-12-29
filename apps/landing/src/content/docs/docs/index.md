---
title: Documentation
description: Install Yggdrasil, understand its privacy model, read its contracts and write processors.
---

Yggdrasil is an open-source platform to collect, view, annotate, process and export 2D and 3D medical images. Browsers de-identify and encrypt every file before it is uploaded, so the server stores ciphertext plus a documented list of metadata.

## Start here

- [Install with Docker Compose](/docs/install/): what an instance needs and how to run one.
- [Privacy and security model](/docs/privacy-security/): what is encrypted, who holds the keys, and what the operator can still see.
- [Annotating](/docs/annotate/): how work saves itself, and how tasks, shapes, masks, region tasks and corrections work.
- [Supported formats](/docs/formats/): which files each modality takes, how they are recognised, and what to convert first.
- [Specifications](/docs/specs/): the public contracts for manifests, annotations, plugins, processors and the YGG1 encryption format.
- [Processor SDK quickstart](/docs/processor-sdk/): run your own model on a project's data with Python.
- [Plugins and the plugin catalog](/docs/plugins/): add modality plugins and annotation types to an installation, and write your own.
- [Bulk upload from the command line](/docs/cli/): upload large datasets with `ygg`, de-identified and encrypted on your machine.
- [Releases and exports](/docs/export/): release a chosen part of a project or a snapshot from the Releases page, who decrypts it, and how to download and check the archive.

## One institution per installation

Each installation of Yggdrasil belongs to one institution and holds only that institution's research projects; partners from other institutions join them as invited members. Another institution [installs its own](/docs/install/) with Docker Compose: the same release, with no closed features, and none of the other installations' data. Researchers of an institution that runs one request a project from its [landing page](/).

## Licensing

Yggdrasil is free software under the [GNU AGPL v3.0](https://www.gnu.org/licenses/agpl-3.0.html), and research use is free under it. An installation that runs a modified version links its own source code from the app (AGPL §13; see [the install guide](/docs/install/)). Companies support development and hosting through sponsorship. For a use the AGPL does not fit, such as a closed product, AImageLab offers a separate licence, agreed case by case: contact [AImageLab](https://aimagelab.unimore.it). The AGPL release stays as it is.

## Words used in these pages

| Term | Meaning |
| --- | --- |
| Project | A study with its own members, key, manifest and data. |
| Manifest | The versioned JSON document that decides a project's modalities, tasks and guides. |
| Pipeline | The versioned document, signed apart from the manifest, that decides which processors run, when, and how their labels map onto the tasks. |
| Member | A person with a role in a project: admin, annotator or viewer. Annotators may also be allowed to upload or run processors. |
| Site | A contributing centre inside a project. Members can be limited to their own site's patients. |
| Processor | An external program that claims jobs, decrypts its inputs and posts results. |
| Export worker | A program a project trusts to decrypt and package exports: this server's, or one the project's institution runs. |
| Superadmin | An operator of the instance. Superadmins manage projects and accounts. The Console shows them no images or annotations, but whoever runs the server can read a server-encrypted project; nobody outside an end-to-end encrypted one can. |
