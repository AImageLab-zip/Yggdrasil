#!/bin/bash
# Job-started hook of the deploy runners: only the CD workflow, on a push to (or a manual run on)
# the runner's own branch of this repository, ever runs here.
set -u
case "${YGG_RUNNER_STACK:-}" in
dev) branch=refs/heads/dev ;;
live) branch=refs/heads/main ;;
*) echo "deploy-guard: unknown stack '${YGG_RUNNER_STACK:-}'"; exit 1 ;;
esac
repo=AImageLab-zip/Yggdrasil
refuse() { echo "deploy-guard: refused ($1)"; exit 1; }
[ "${GITHUB_REPOSITORY:-}" = "$repo" ] || refuse "repository ${GITHUB_REPOSITORY:-?}"
case "${GITHUB_EVENT_NAME:-}" in push | workflow_dispatch) ;; *) refuse "event ${GITHUB_EVENT_NAME:-?}" ;; esac
[ "${GITHUB_REF:-}" = "$branch" ] || refuse "ref ${GITHUB_REF:-?}"
case "${GITHUB_WORKFLOW_REF:-}" in "$repo/.github/workflows/cd.yml@$branch") ;; *) refuse "workflow ${GITHUB_WORKFLOW_REF:-?}" ;; esac
echo "deploy-guard: $GITHUB_EVENT_NAME on $GITHUB_REF, cd.yml: allowed"
