# Image build

`deploy/docker/Dockerfile` is a two-stage build producing a `linux/arm64` image for
the Raspberry Pi 4, published to `ghcr.io/sseiber/carport-service`.

**The normal path is CI** — see [deployment-guide.md](./deployment-guide.md), Part 2.
This document covers how the image is put together and how to build one by hand.

## How it is assembled

1. **Build stage** (`node:24-bookworm`) — installs `build-essential`, `python3`, and
   `libgpiod-dev`, runs `npm ci`, compiles TypeScript, then `npm prune --production`
   and deletes the sources.
2. **Runtime stage** (`node:24-bookworm-slim`) — carries only `libgpiod2`, the pruned
   `node_modules`, and `dist`. Runs as non-root `plcuser` (groups `gpio`, `dialout`),
   exposes 9092, and healthchecks `/health`.

Both stages use manifest-list base images, so buildx selects the correct base for the
target platform — there is no `arm64v8/*` pinning and the same Dockerfile builds
natively on the Pi or cross-builds from a workstation.

`node-libgpiod` ships **no prebuilt binaries** and is compiled by node-gyp in the build
stage. That happens once per target platform, so the resulting `.node` binary always
matches the image it ships in. It is also the most fragile part of the image, which is
why the release workflow's smoke test loads the addon and asserts it reports a libgpiod
version.

Linting is deliberately **not** run inside the build — `ci.yml` lints every push, and
repeating it per image build only slows releases.

## Why arm64 only

The Pi 4 is the only deploy target. An amd64 variant would have to QEMU-emulate a
node-gyp native compile for no consumer. The release workflow builds on a **native
arm64 runner** (`ubuntu-24.04-arm`, free for public repos) instead of emulating.

`.scripts/dockerBuild.cjs` still handles a comma-separated `arch` by switching
`--load` to `--push` (a multi-platform build cannot be loaded into the local image
store), so adding amd64 later is a one-line change to
[`configs/imageConfig.json`](../../configs/imageConfig.json) — plus a container-driver
builder:

```bash
docker buildx create --name carportmulti --driver docker-container --bootstrap --use
```

## Building by hand

Natively on the Pi, or on an arm64 workstation:

```bash
docker build -f deploy/docker/Dockerfile -t carport-service:local .
```

Or through the config file, which also tags and pushes:

```bash
npm run dockerbuild     # build + push per configs/imageConfig.json
npm run dockerpush      # push only (no-op for a multi-platform arch, which pushes during build)
```

```json
{
    "dockerfile": "deploy/docker/Dockerfile",
    "arch": "linux/arm64",
    "imageName": "ghcr.io/sseiber/carport-service"
}
```

The version tag comes from `package.json`.

## Running it

The service needs `/dev/gpiochip0` and the TF-Luna UARTs passed through, and its door
settings as environment variables from `deploy/compose/.env`. Use the stack:

```bash
docker compose -f deploy/compose/docker-compose.yml up -d
```

## Environment variables

- `NODE_ENV` — node environment (development/production)
- `LOG_LEVEL` — logging level (debug/info/warn/error)
- `PORT` — application port (default: 9092)
- `DOOR*` and shared door settings — pins, UARTs, limits and timing; see
  [deployment-guide.md](./deployment-guide.md), step 5
- `TZ` — container timezone

## Troubleshooting

- **GPIO access denied** — run with `privileged: true`, or match the host's `gpio`
  group GID to the Dockerfile's.
- **Serial port busy** — a getty or ModemManager is holding the UART; see
  [deployment-guide.md](./deployment-guide.md), step 3.
- **Deploy fails with "required variable ... is missing a value"** — the stack did not
  get `deploy/compose/.env`; see [deployment-guide.md](./deployment-guide.md), step 5.
- **Container exits at startup with an `envConfig` error** — a door setting is not a
  number, or one GPIO pin is assigned twice.
- **Device not found** — the stack names a `/dev/ttyAMA*` the host doesn't have.
  Reconcile `ls -l /dev/ttyAMA*` with `DOOR*_SERIAL` in `deploy/compose/.env`.
