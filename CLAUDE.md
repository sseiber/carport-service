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
   - Reads device configuration from `garageDoorControllerConfig.json`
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

### Environment Variables (required)

- `LOG_LEVEL`: Logging level (default: debug)
- `PORT`: Server port (default: 9092)
- `carportServiceStorage`: Data storage path (default: /rpi-gd/data)

### Device Configuration (`garageDoorControllerConfig.json`)

```json
[
  {
    "actuatorPin": 16,
    "downStatePin": 6,
    "upStatePin": 3,
    "actuatorPulseDurationMs": 300,
    "doorCheckDelaySec": 20,
    "motionModelConfig": {
      "maxSlope": 25,
      "jitterSlope": 0.4
    },
    "tfLunaConfig": {
      "closedLimit": 328,
      "openLimit": 85,
      "serialPort": "/dev/ttyAMA0",
      "baudRate": 115200,
      "sampleRate": 2
    }
  },
  {
    "actuatorPin": 18,
    "downStatePin": 7,
    "upStatePin": 4,
    "actuatorPulseDurationMs": 300,
    "doorCheckDelaySec": 20,
    "motionModelConfig": {
      "maxSlope": 25,
      "jitterSlope": 0.4
    },
    "tfLunaConfig": {
      "closedLimit": 328,
      "openLimit": 85,
      "serialPort": "/dev/ttyAMA1",
      "baudRate": 115200,
      "sampleRate": 2
    }
  },
  {
    "actuatorPin": 19,
    "downStatePin": 2,
    "upStatePin": 5,
    "actuatorPulseDurationMs": 300,
    "doorCheckDelaySec": 20,
    "motionModelConfig": {
      "maxSlope": 25,
      "jitterSlope": 0.4
    },
    "tfLunaConfig": {
      "closedLimit": 328,
      "openLimit": 85,
      "serialPort": "/dev/ttyAMA2",
      "baudRate": 115200,
      "sampleRate": 2
    }
  }
]
```

## API Endpoints

- `GET /health` - Health check. **Unprefixed** - `health.ts` is wrapped in `fp()`
  without the inner-`register` trick `carport.ts` uses, so fastify-plugin's
  `skip-override` discards the autoload prefix.
- `POST /api/v1/observe` - Start/stop data streaming
  - Body: `{ garageDoorId: number, observeTargets: { measurements: boolean, parserCommandResponse: boolean } }`
- `POST /api/v1/control` - Control GPIO outputs and TF-Luna measurements
  - Body: `{ garageDoorId: number, action: GarageDoorAction }`, `garageDoorId` zero-based
  - Actions are **camelCase** and schema-validated: `actuate`, `open`, `close`,
    `check`, `startMeasurement`, `stopMeasurement`, `getMeasurement`. Lowercased
    spellings are rejected with a 400.
  - `open`/`close` name a target state: they `check()` the limit switches first, skip
    actuation when the door is already there, then wait `doorCheckDelaySec` and return
    the state actually reached. `actuate` pulses the relay unconditionally.

## Hardware Requirements

- Raspberry Pi with GPIO access (BCM2835 chip)
- TF-Luna distance sensor on serial ports (/dev/ttyAMA0, /dev/ttyAMA1, /dev/ttyAMA2)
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
- `/rpi-gd/data` is a **read-only bind mount**, not a named volume. The service only
  reads `garageDoorControllerConfig.json` from it and writes nothing, so there is no
  runtime state to back up - Git is the backup, and the canonical copy lives at
  `deploy/compose/garageDoorControllerConfig.json`.
- The Kubernetes manifests still in `./setup/deployment/` predate Portainer and are
  unused.
