# Portainer Stack Runbook — carport-service

How the Carport PLC Pi is managed with Portainer and GitOps. For the Pi build-out and
the release flow, see [deployment-guide.md](./deployment-guide.md).

---

## The model

```
Environment (the Pi)  →  Edge Group (deployment target)  →  Edge Stack (this compose file)
```

- **Environment** — one edge agent equals one environment. Registered under
  *Administration → Environment-related → Environments*. A newly checked-in agent
  lands in the **Waiting Room** (under Edge Compute) until you approve it.
- **Edge Group** — the deployment target (*Edge Compute → Edge Groups*). Not the same
  thing as an *Environment Group*, which is only for organization and RBAC. One
  environment can sit in both for different reasons.
- **Edge Stack** — `docker compose up` pushed remotely. Point it at an Edge Group; the
  agent applies it on its next check-in.
- **Edge Configurations** — distributes *files* (not containers) to a known host path.
  The scale-up path if you ever want `garageDoorControllerConfig.json` pushed from
  Portainer instead of copied by hand.

---

## Creating the stack

*Edge Stacks → Add Stack*, build method **Repository**:

| Field | Value |
|---|---|
| Repository URL | `https://github.com/sseiber/carport-service` |
| Repository reference | `refs/heads/main` |
| Compose file path | `deploy/compose/docker-compose.yml` |
| Authentication | Off — this repo is public |
| Target | The Edge Group holding the carport Pi |

> The repo is public, so no PAT is needed. If it is ever made private, use a
> fine-grained token with **Contents: Read-only** and the repository *explicitly
> selected* under "Repository access". Forgetting that selection produces a misleading
> `"Write access to repository not granted"` 403 — you don't need write access, you
> need the repo picked. Classic tokens with `repo` scope are the zero-friction
> fallback.

---

## Environment variables — the part that bites

Variables set in **Portainer's UI are not persisted to Git** and can be lost on
redeploy. This stack therefore keeps everything in
[`deploy/compose/.env`](../compose/.env), committed next to the compose file, which
Portainer reads automatically.

> **Critical gotcha:** Portainer reads `.env` **only if no variables have been defined
> for the stack in its UI**. Defining even one there makes it skip the file entirely.
> Keep the two approaches mutually exclusive — for this stack, that means defining
> none in the UI.

`.env` holds no secrets, and this service currently needs none. If that changes, do
**not** put them in the UI or in `env_file:` (which has a known bug where `stack.env`
is deleted and recreated during redeploy). Pass them as webhook URL query params from
a GitHub Actions secret instead:

```yaml
- name: Trigger Portainer stack update
  run: |
    WEBHOOK_URL="${{ secrets.PORTAINER_WEBHOOK_CARPORT }}?SOME_SECRET=${{ secrets.SOME_SECRET }}"
    curl -X POST "$WEBHOOK_URL" --fail --silent --show-error
```

That keeps the value out of both Git and Portainer's database, and it survives every
redeploy.

| Variable type | Where it lives | Survives redeploy |
|---|---|---|
| Non-secret config | `deploy/compose/.env` in Git | ✅ |
| Secrets | GitHub Actions secret → webhook query param | ✅ |
| Per-device values | Portainer *Environment* settings | ✅ |
| Anything in the stack's UI variables | Portainer DB | ❌ avoid |

---

## Auto-deploy

Two ways for a Git change to reach the Pi:

- **Polling** — Portainer checks Git on an interval. Zero setup; it only redeploys
  when the watched file's commit hash actually changed.
- **Webhook** — immediate. Requires Portainer to be reachable from GitHub.

[`.github/workflows/deploy-carport.yml`](../../.github/workflows/deploy-carport.yml)
implements the webhook path, filtered to `deploy/compose/**` so unrelated pushes don't
fire it. To enable it, add the Portainer-generated URL as the repository secret
`PORTAINER_WEBHOOK_CARPORT`. Without the secret the workflow logs a notice and exits
cleanly, leaving polling to do the work.

GitHub webhook settings, if you register one directly instead: content type
`application/json`, **secret blank** (Portainer does not validate GitHub's
`X-Hub-Signature-256`, so a secret buys nothing), SSL verification on, push events
only.

> The webhook URL's UUID *is* the security mechanism — treat the whole URL as a secret.

---

## Image tags

`.env` pins `IMAGE_TAG` to an explicit version rather than tracking `:latest`, so every
deploy is a reviewable commit and a rollback is a one-line revert:

```bash
./.scripts/incVersion.sh --promote 4.0.3 --commit --push    # roll back
```

Release and deploy are deliberately separate commits — see
[deployment-guide.md](./deployment-guide.md), Part 2. Promoting a tag before the
Release workflow has published it makes the agent pull an image that doesn't exist yet.

---

## Volumes on edge devices

This stack uses a **bind mount** (`${DATA_PATH}:/rpi-gd/data:ro`), not a named volume.
On an edge device the data path should be visible and editable on the host — you can
`cat` and edit the config in place over SSH. Named volumes hide data under
`/var/lib/docker/volumes/` behind a Compose project-name prefix, which is the right
call for database state but the wrong one here.

The mount is read-only because the service only reads its config and writes nothing,
so **there is no runtime state to back up** — Git is the backup for
`garageDoorControllerConfig.json`.

---

## Gotchas worth knowing

- **Migrating a Web Editor stack to Git is not an in-place conversion.** The build
  method is fixed at creation. Copy the compose out, push it to Git, create a new
  Git-backed stack under a temporary name, verify, delete the old one, then rename. In
  polling mode the containers keep running throughout, so the device may never go down.
- **Git submodules** are not pulled by Portainer.
- **Relative-path volumes** work on Docker Standalone/Swarm but not edge environments —
  use absolute host paths, as this stack does.
- **Async/tunnel mode** adds a poll delay before changes land on the device.
- **A second Pi** would go in the same Edge Group and get this identical stack, with
  per-device differences handled by per-Environment variables in Portainer. Only split
  into separate stacks once the devices genuinely diverge.
