# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# carport-service - Raspberry Pi PLC Service

## Project Overview

carport-service is a Node.js/TypeScript-based Programmable Logic Controller (PLC) service designed for Raspberry Pi. It provides GPIO control, serial device communication (TF-Luna distance sensor), and a Fastify-based REST API for industrial automation and IoT applications. This device will be used for controlling three garage door controllers.

## Architecture Overview

### Core Components

1. **Fastify Server Composition** (`src/composeServer.ts`)

   - Uses Fastify's plugin system with autoloading
   - Registers services before routes to ensure dependency availability
   - Config plugin loads first to provide environment and device configuration
   - Routes are prefixed with `/api/v1`

2. **Hardware Abstraction Layer** (`src/services/plcController.ts`)

   - Singleton controller managing GPIO pins and serial device
   - Uses `node-libgpiod` for GPIO control (BCM2835 chip)
   - Manages TF-Luna sensor via SerialPort with custom parser
   - Implements deferred promise pattern for serial command/response handling
   - Supports control of three garage doors with control actions: open, close, check, startmeasurement, stopmeasurement, getmeasurement

3. **Service Layer** (`src/services/carport.ts`)

   - Decorated as a Fastify plugin using `fastify-plugin`
   - Provides high-level API for PLC operations
   - Manages observation targets for real-time data streaming

4. **Configuration System** (`src/plugins/config.ts`)
   - Environment-based configuration using `env-schema`
   - Loads `.env` files from `./configs/${NODE_ENV}.env`
   - Builds the three door configurations from `DOOR*` and shared variables
   - Decorates Fastify instance with config object

## Development Commands

```bash
# Install dependencies
npm install

# Linting
npm run lint

# Build TypeScript
npm run build          # Standard build
npm run build:all      # Force rebuild all

# Build JSON schemas from TypeScript types
npm run build:schemas

# Clean build artifacts
npm run clean          # Clean TypeScript build
npm run uninstall      # Also delete dist, node_modules and package-lock.json (asks first)

# Release: bump + tag + push, which triggers the Release workflow to build and
# publish the image. Deploying it is a separate, later step (see Deployment).
./.scripts/incVersion.sh patch --commit --tag --push
./.scripts/incVersion.sh --promote <x.y.z> --commit --push

# Local/manual image build (CI is the normal path)
npm run dockerbuild    # build + push per configs/imageConfig.json
npm run dockerpush     # push only
```

Do not use `npm version` - the npm version hooks were removed so a version bump does
not build and push an image from a laptop as a side effect.

## Key Architectural Patterns

### Plugin Registration Flow

1. Config plugin registers first (provides `server.config`)
2. Services register via autoload (provides `server.carportService`)
3. Routes register last and use decorated services

### Serial Communication Pattern

- Commands sent to TF-Luna create deferred promises
- Custom parser (`TFLunaResponseParser`) accumulates bytes until valid response
- Response matching based on command prefixes
- Timeout handling for unresponsive device

### GPIO State Management

- Direct pin control via `node-libgpiod` Line objects
- State persistence through indicator light modes

## Configuration

### Environment Variables

Everything is an environment variable; there is no config file. Every variable has a
default in `src/plugins/config.ts`, validated and type-coerced by `env-schema`.

- `LOG_LEVEL`: Logging level (default: debug)
- `PORT`: Server port (default: 9092)

Door settings. Pins, UART and distance limits are per door; the rest is shared by all
three doors. Startup fails if a value is not a number or a GPIO pin is used twice.

| Variable | Default | Meaning |
|---|---|---|
| `DOOR{1,2,3}_ACTUATOR_PIN` | 16 / 18 / 19 | BCM pin driving the opener relay |
| `DOOR{1,2,3}_DOWN_PIN` | 6 / 7 / 2 | BCM pin of the closed limit switch |
| `DOOR{1,2,3}_UP_PIN` | 3 / 4 / 5 | BCM pin of the open limit switch |
| `DOOR{1,2,3}_SERIAL` | `/dev/ttyAMA0` / `4` / `5` | TF-Luna UART |
| `DOOR{1,2,3}_CLOSED_LIMIT` | 328 | TF-Luna reading in cm, door closed |
| `DOOR{1,2,3}_OPEN_LIMIT` | 85 | TF-Luna reading in cm, door open |
| `ACTUATOR_PULSE_MS` | 300 | Relay pulse length |
| `DOOR_CHECK_DELAY_SEC` | 30 | Wait after a pulse before re-reading the switches |
| `MOTION_MAX_SLOPE` | 25 | Motion model threshold |
| `MOTION_JITTER_SLOPE` | 0.4 | Motion model threshold |
| `TFLUNA_BAUD_RATE` | 115200 | TF-Luna serial speed |
| `TFLUNA_SAMPLE_RATE` | 2 | TF-Luna samples per second |

In deployment these come from `deploy/compose/.env`. The compose file marks every door
variable as required (`${VAR:?}`), so a deploy fails loudly if Portainer ignores the
`.env` instead of silently running on the built-in defaults. Local development reads
`configs/${NODE_ENV}.env`.

## API Endpoints

- `GET /health` - Health check. **Unprefixed** - `health.ts` is wrapped in `fp()`
  without the inner-`register` trick `carport.ts` uses, so fastify-plugin's
  `skip-override` discards the autoload prefix.
- `GET /version` - `{ name, version }` from `package.json`, to confirm which build is
  deployed. Unprefixed for the same reason as `/health`.
- `POST /api/v1/observe` - Start/stop data streaming
  - Body: `{ garageDoorId: number, observeTargets: { measurements: boolean, parserCommandResponse: boolean } }`
- `POST /api/v1/control` - Control GPIO outputs and TF-Luna measurements
  - Body: `{ garageDoorId: number, action: GarageDoorAction }`, `garageDoorId` zero-based.
    A door id outside the configured doors is rejected with a 400 (also on `/observe`).
  - Actions are **camelCase** and schema-validated: `actuate`, `open`, `close`,
    `check`, `startMeasurement`, `stopMeasurement`, `getMeasurement`. Lowercased
    spellings are rejected with a 400.
  - `open`/`close` name a target state: they `check()` the limit switches first, skip
    actuation when the door is already there, and refuse to actuate when neither
    switch reads (state `unknown`). Otherwise they pulse, wait `doorCheckDelaySec` and
    return the state actually reached. `actuate` pulses the relay unconditionally.
  - `getMeasurement` waits for the TF-Luna's reading and returns it as
    `data.distance` in cm, alongside the limit-switch `data.status`. It fails after 2s
    if the sensor does not answer. `0` means the signal was too weak to trust.

## Hardware Requirements

- Raspberry Pi with GPIO access (BCM2835 chip)
- TF-Luna distance sensor on serial ports (/dev/ttyAMA0, /dev/ttyAMA4, /dev/ttyAMA5)
- Garage1 control on GPIO pins 16 (actuate), 6 (down state), 3 (up state)
- Garage2 control on GPIO pins 18 (actuate), 7 (down state), 4 (up state)
- Garage3 control on GPIO pins 19 (actuate), 2 (down state), 5 (up state)

## Docker Build System

- Built and published by `.github/workflows/release.yml`, triggered by pushing a
  `carport-service/v*` tag. The workflow fails if the tag version and `package.json`
  version disagree.
- `linux/arm64` only (the Pi 4 is the sole target), built on a **native arm64 runner**
  (`ubuntu-24.04-arm`, free for public repos) rather than under QEMU - `node-libgpiod`
  is compiled from source by node-gyp and emulating that is slow.
- Two-stage build from `deploy/docker/Dockerfile`: `node:24-bookworm` build stage
  (node-gyp + libgpiod-dev) → `node:24-bookworm-slim` runtime (libgpiod2 only),
  non-root `plcuser`. Manifest-list base images, so buildx picks the base per platform.
- Linting is not run inside the image build; `ci.yml` lints every push.
- Release smoke test loads the `node-libgpiod` addon in the built image - a `/health`
  probe is impossible on a runner because the service needs `/dev/gpiochip0`.
- Image: `ghcr.io/sseiber/carport-service:{version}` plus `:latest`
- `.scripts/dockerBuild.cjs` is the manual path; it reads `configs/imageConfig.json`
  and switches `--load` to `--push` when `arch` names more than one platform.

## Important Implementation Details

- ES modules throughout (`"type": "module"`)
- Strict TypeScript with null checks
- JSON schemas auto-generated from TypeScript interfaces
- GPIO requires root or gpio group permissions
- Serial port locks prevent multiple access
- Fastify plugin timeout increased to 60 seconds for hardware initialization

## Deployment

Portainer Edge Stack, pulled from this repo. See `deploy/docs/deployment-guide.md` and
`deploy/docs/portainer-stack-runbook.md`.

- Stack: `deploy/compose/docker-compose.yml`, config in `deploy/compose/.env`
  (committed; Portainer reads it only when no stack variables are set in its UI)
- Releasing and deploying are two separate commits, in that order: promoting an
  `IMAGE_TAG` before the Release workflow publishes it makes the agent pull a
  nonexistent image.
- No volumes and no files on the Pi: the service keeps no runtime state, and the door
  settings are variables in `deploy/compose/.env`, so a settings change is a commit
  that redeploys the stack. Git is the backup.
- The Kubernetes manifests still in `./setup/deployment/` predate Portainer and are
  unused.
