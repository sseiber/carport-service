# Carport garage door controller service

Node.js/TypeScript PLC service for Raspberry Pi: GPIO control of three garage door
openers, TF-Luna distance sensing over serial, and a Fastify REST API.

## Dependencies

- Node >= 24
- NPM
- Docker

## Install

- Clone this repository
- `npm i`
- Put environment variables in `./configs/development.env` (door settings default to the production wiring; see [CLAUDE.md](CLAUDE.md))
- Run (F5)

## Development

- **lint:** `npm run lint`
- **build:** `npm run build`
- **build JSON schemas from types:** `npm run build:schemas`
- **clean:** `npm run clean`
- **uninstall:** `npm run uninstall` (also deletes `dist`, `node_modules` and `package-lock.json`; asks first)

## API

`GET /health` and `GET /version` (both unprefixed). Everything else is under `/api/v1`:

- `POST /api/v1/control` — `{ "garageDoorId": 0, "action": "check" }`
  - `garageDoorId` is zero-based (0, 1, 2); anything else is a 400
  - `action` is camelCase: `actuate | open | close | check | startMeasurement | stopMeasurement | getMeasurement`
  - `open`/`close` read the limit switches first and skip actuation if the door is
    already there. If neither switch reads (`unknown`) they do nothing. Otherwise they
    pulse, wait `doorCheckDelaySec` and report the state reached. `actuate` pulses the
    relay unconditionally.
  - `getMeasurement` returns the TF-Luna reading as `data.distance` in cm (`0` means
    the signal was too weak to trust), with the limit-switch state in `data.status`.
- `POST /api/v1/observe` — toggle measurement/parser streaming

The service logs its full route table at startup, which is the quickest way to confirm
what a running build actually exposes.

## Build and deploy

The image is built and published by GitHub Actions and deployed to the Pi through
Portainer from this repo.

```bash
./.scripts/incVersion.sh patch --commit --tag --push   # 1. build + publish the image
./.scripts/incVersion.sh --promote 4.0.4 --commit --push   # 2. point the stack at it
```

| | |
|---|---|
| Image | `ghcr.io/sseiber/carport-service` (linux/arm64) |
| Build | [`.github/workflows/release.yml`](.github/workflows/release.yml) |
| Dockerfile | [`deploy/docker/Dockerfile`](deploy/docker/Dockerfile) |
| Stack | [`deploy/compose/docker-compose.yml`](deploy/compose/docker-compose.yml) + [`.env`](deploy/compose/.env) |

Docs:

- [deploy/docs/deployment-guide.md](deploy/docs/deployment-guide.md) — Pi provisioning,
  release flow, verification
- [deploy/docs/portainer-stack-runbook.md](deploy/docs/portainer-stack-runbook.md) —
  Portainer edge stacks, env var handling, auto-deploy
- [deploy/docs/build-guide.md](deploy/docs/build-guide.md) — image internals, manual builds

Legacy Kubernetes manifests remain in [setup/deployment/](setup/deployment/); they
predate the Portainer setup and are unused.
