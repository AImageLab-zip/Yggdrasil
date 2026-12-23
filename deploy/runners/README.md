# Self-hosted runners

The hosting server runs this repository's GitHub Actions runners: three sandboxed CI runners
(label `ygg`, which `vars.RUNNER` selects; since 23 December 2026 only the `deploy` workflow's, which
builds and starts the whole stack: the repository is public, so GitHub's own runners are free for the rest,
and the live platform keeps its machine) and two deploy runners, one per stack (labels
`ygg-deploy-dev` and `ygg-deploy-live`). `setup.sh` installs or updates all of them.

```bash
sudo deploy/runners/setup.sh <token-file>   # tokens: Settings → Actions → Runners → New runner (valid 1 h)
sudo deploy/runners/setup.sh                # after changing anything here (runners already registered)
```

### Moving the runners to another repository

`setup.sh` moves every runner that is registered with a repository other than its `REPO_URL`
(this one moved from `AImageLab-zip/yggdrasil4` to `AImageLab-zip/Yggdrasil` in December 2026):
it checks first that there is a token and that none of them is running a job, installs the new
guard, then takes them one by one. Stopped half way, run it again (with a new token after an
hour). The checkouts in `/srv` need nothing: `cd.yml` points their `origin` at the repository it
runs from. Until the deploy runners have moved nothing is deployed, so the script comes from a
clone of its own:

```bash
# On your own machine (gh, signed in as an admin of the repository). One token serves all five.
gh api -X POST repos/AImageLab-zip/Yggdrasil/actions/runners/registration-token --jq .token \
  | ssh <server> 'umask 077; cat > runner-token'
# On the server
git clone -q --depth 1 -b dev https://github.com/AImageLab-zip/Yggdrasil ygg-setup
sudo ygg-setup/deploy/runners/setup.sh runner-token && rm -rf ygg-setup runner-token
```

The old repository keeps listing the runners as offline until they are removed there
(Settings → Actions → Runners).

## CI runners (`ygg4-ci@1..3`)

Each runs as its own unprivileged user (`ygg4-ci1..3`) inside RootlessKit (`ci-sandbox.sh`):
new user, mount and network namespaces, the network through slirp4netns.

- **Its own Docker.** `ci-inside.sh` starts a rootless Docker daemon in the sandbox; jobs never
  see the host's daemon (its socket is removed from the sandbox's view, and the runner user is
  not in the `docker` group), so they cannot touch the live stacks, their volumes or secrets.
- **Its own loopback.** Ports jobs publish (`make dev-up`, the smoke stack, E2E) bind in the
  sandbox only, so the runners never collide with each other or with the host, and
  `--disable-host-loopback` keeps the host's own 127.0.0.1 services out of reach.
- **No home directories.** `ProtectHome=yes`; `/srv/yggdrasil4*` is closed to them by group.
- **Its own Node.** `setup.sh` installs Node (`/opt/ygg4-node`), first on the runners' PATH, as
  GitHub's images have one: actions run before `setup-node` (pnpm/action-setup) need a recent one.
- **Bounded.** `ygg4-ci.slice` caps all three together, from the machine's size at every boot
  (`ci-limits.sh`, run by `ygg4-ci-limits.service`): every core but one, and the memory but 30 GB
  kept for the live platform (throttled 4 GB below that cap; 8 cores and 62 GB: 7 cores, 32 GB).
  Low CPU and I/O weights make the live platform win whenever both want the same resource, so
  the CPU cap only keeps one core free. A resized VM gets new limits when it restarts. Rootless Docker runs with the `cgroupfs` driver
  and so without cgroups of its own: containers stay in the runner's cgroup, under the slice's
  limits (per-container limits in compose files are ignored).
- **Cleaned.** `ci-cleanup.sh` (the job-completed hook) removes every container, volume,
  network and image, the workspace and temporary files after each job. Kept, each with a bound
  past which it is dropped whole: the build cache (8 GB), package caches (uv 8 GB, pnpm 6 GB,
  Playwright 3 GB, Deno 2 GB) and the tools setup actions download (3 GB); the Docker daemon's
  log is emptied past 50 MB and the runner's own logs go after a week. A runner's worst case is
  about 30 GB.

Jobs run as the namespace's root (the runner user on the host), without `sudo`: workflows install
Playwright's system packages only on GitHub-hosted runners (`setup.sh` installs them here) and
skip adding `*.ygg.localhost` to `/etc/hosts` when the sandbox has them already.

## Deploy runners (`ygg4-deploy@dev`, `ygg4-deploy@live`)

Both run as `ygg4-deploy` (groups `docker`, `ygg4-ops`), which owns the live checkout
(`/srv/yggdrasil4`) and the dev mirror (`/srv/yggdrasil4-dev`). Their job-started hook
(`deploy-guard.sh`) refuses every job but `.github/workflows/cd.yml` on a push to (or a manual
run on) the runner's own branch: `dev` for `ygg4-deploy@dev`, `main` for `ygg4-deploy@live`.
Pull requests never run there, whatever their workflows say.

## Deployment

| Stack | Checkout | Reached at | Updated by |
| --- | --- | --- | --- |
| live | `/srv/yggdrasil4` (`ygg4-deploy`) | `https://app.yggdrasil4.unimore.it` (through `caddy-proxy`) | a push to `main` |
| dev mirror | `/srv/yggdrasil4-dev` (`ygg4-deploy`) | through `caddy-proxy`, under host names of its own for the app, the storage, the site and the Mailpit mailbox (`compose.behind-proxy.yml` and `compose.mirror-proxy.yml`); the proxy admits the university network only and asks one shared password | a push to `dev` |

Each checkout's `deploy/.env` names its stack (compose project, image names `<name>:local`,
compose files, rehearsal on or off; `deploy/upgrade.sh`). `.github/workflows/cd.yml` checks out
the pushed commit there and runs `deploy/upgrade.sh`:

- **dev**: at once, without a rehearsal.
- **main**: only when every check on the merged `dev` commit passed; it schedules a maintenance
  window 30 minutes ahead (users see a banner; a superadmin may start, move or cancel it under
  Console → Maintenance), waits for it, and upgrades at its start. A newer push cancels a
  window still waiting; an upgrade in progress is never cancelled. To deploy sooner, start the
  window from the console, or run the workflow by hand on `main` with `minutes: 0`.

By hand (as `ygg4-deploy`, or a member of `ygg4-ops` with the `docker` group):

```bash
cd /srv/yggdrasil4 && deploy/upgrade.sh --rehearse-only   # what the next upgrade would do, live unchanged
cd /srv/yggdrasil4 && deploy/upgrade.sh --rollback        # previous images and the database before the last upgrade
deploy/upgrade.sh --admin maintenance show <id>           # ygg-admin in the running API
```

`caddy-proxy` (`/srv/caddy/Caddyfile`) answers for the live stack while it restarts with a page
saying maintenance is in progress (503, `Retry-After`), which the web app recognizes.

## Logs

```bash
journalctl -u ygg4-ci@1 -f                  # a runner (group systemd-journal)
sudo tail -f /var/lib/ygg4-ci/1/dockerd.log # its Docker daemon
```
