# Governance

Yggdrasil is developed by [AImageLab](https://aimagelab.unimore.it) at the University of Modena and Reggio Emilia.

## Maintainers

- Lorenzo Borghi ([@lorenzobrg](https://github.com/lorenzobrg)) — lead developer
- Omar Carpentiero ([@homarone00](https://github.com/homarone00))

Maintainers review and merge pull requests, decide on the roadmap, and handle security reports and code-of-conduct reports.

## Decisions

- Product behaviour follows the specification in `docs/spec/`. Changes to it are made by the maintainers and recorded in the document's version history.
- Technical decisions that span components are recorded in [docs/architecture.md](docs/architecture.md), together with any deviation from the specification and the reason for it.
- Public contracts (manifest, annotation, processor and `YGG1` formats) are versioned with semantic versioning. Breaking changes require a new major version.

## Version 3

This repository holds version 4 on `main` and `dev`. Version 3, a different code base under its own research-only licence, ended at the tag `yggdrasil-3-final` and stays on the branch `v3`; nothing here applies to its code.

## Licensing (decided)

Yggdrasil is licensed under AGPL-3.0-only, and stays so: it is not relicensed. Research use is free under the AGPL.

AImageLab also offers a separate sponsor or commercial licence for uses the AGPL does not fit, agreed case by case with the organisation that asks. Such a licence covers only code whose rights AImageLab holds. Contributions are accepted under the Developer Certificate of Origin and there is no CLA, so a contribution from someone else stays under AGPL-3.0-only alone unless its author agrees otherwise; contributing never grants AImageLab more than the AGPL does.

## Funding and sponsors

Donations, sponsorships and separate licences fund development and hosting. Sponsor logos appear on the landing page and README only, never inside the annotation workspace, and sponsorship confers no control over the roadmap.
