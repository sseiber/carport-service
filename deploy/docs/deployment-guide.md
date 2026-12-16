# Deploying carport-service

The service runs as a single container on a dedicated Raspberry Pi 4, deployed and
updated through **Portainer** from this repository. The image is built and published
by GitHub Actions — nothing is built on a laptop or on the Pi for a normal release.

| Piece | Where |
|---|---|
| Image build | [`.github/workflows/release.yml`](../../.github/workflows/release.yml) |
| Image | `ghcr.io/sseiber/carport-service` |
| Dockerfile | [`deploy/docker/Dockerfile`](../docker/Dockerfile) |
| Stack | [`deploy/compose/docker-compose.yml`](../compose/docker-compose.yml) |
| Stack config | [`deploy/compose/.env`](../compose/.env) |
| Portainer mechanics | [portainer-stack-runbook.md](./portainer-stack-runbook.md) |

---

## Part 1 — Provision the Pi (once)

### 1. Storage & OS

- **Boot from a USB SSD, not an SD card.** This is a 24/7 writer (logs); SD cards wear
  out and corrupt — the most common cause of a dead Pi appliance. A small USB3 SSD is
  cheap insurance. High-endurance SD is the fallback.
- **OS: Raspberry Pi OS Lite — 64-bit (arm64).** The Pi 4 is ARM hardware, so it needs
  the arm64 build, *not* amd64 (both are "64-bit", but the architectures are
  incompatible). Raspberry Pi OS is what the GPIO/UART device-tree overlays in step 3
  are documented against.
- **Use wired Ethernet.** Don't put a door controller on Wi-Fi.

### 2. Flash it headless

Use **Raspberry Pi Imager** → Raspberry Pi OS Lite (64-bit) → gear (⚙️) to
pre-configure: hostname `carport`, SSH with your **public key** (not a password),
username, locale, timezone.

### 3. Enable the UARTs and GPIO

Three TF-Luna sensors need three UARTs, and the actuator/state pins need
`/dev/gpiochip0`. Both come from firmware config, so get this right before starting
the container. The reference [`setup/rpiconfig/config.txt`](../../setup/rpiconfig/config.txt)
is the known-good file; the lines that matter:

```ini
enable_uart=1
dtoverlay=disable-bt      # frees UART0/ttyAMA0 on GPIO 14/15 from the Bluetooth modem
dtoverlay=uart0
dtoverlay=uart4
dtoverlay=uart5
```

Merge those into `/boot/firmware/config.txt` (older images: `/boot/config.txt`),
disable the modem service that would claim the primary UART, and reboot:

```bash
sudo systemctl disable hciuart
sudo reboot
```

**Then verify what you actually got.** Overlay names and the resulting `/dev/ttyAMA*`
numbering do not reliably line up one-to-one:

```bash
ls -l /dev/ttyAMA*        # which UARTs came up
ls -l /dev/gpiochip*      # expect gpiochip0 (BCM2835)
```

Whatever appears here must match two things: the `DOOR*_SERIAL` values in
[`deploy/compose/.env`](../compose/.env), and the `serialPort` values inside
`garageDoorControllerConfig.json`. If the stack names a device the host doesn't have,
the container fails to start with a device-not-found error.

**Release the serial ports.** Only one process may hold a TF-Luna UART:

```bash
sudo systemctl disable --now serial-getty@ttyAMA0.service
sudo apt purge -y modemmanager                    # if present
```

### 4. Baseline + Docker

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y unattended-upgrades
sudo dpkg-reconfigure --priority=low unattended-upgrades

# Give the Pi a DHCP reservation on your router, or set a static IP.

sudo apt install -y ufw
sudo ufw allow OpenSSH
sudo ufw allow 9092/tcp
sudo ufw enable

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER                     # log out/in afterward
sudo systemctl enable --now docker
```

### 5. Place the device config on the host

The stack bind-mounts `DATA_PATH` (default `/rpi-gd/data`) **read-only** — the service
only reads `garageDoorControllerConfig.json` from it and writes nothing. Copy this
repo's copy onto the Pi:

```bash
sudo mkdir -p /rpi-gd/data
sudo cp garageDoorControllerConfig.json /rpi-gd/data/
sudo chmod 644 /rpi-gd/data/garageDoorControllerConfig.json
```

The canonical copy lives at [`deploy/compose/garageDoorControllerConfig.json`](../compose/garageDoorControllerConfig.json).
Because the mount is read-only and the service never writes it, **Git is the backup** —
there is no volume to snapshot. Edit it here, commit, and re-copy to the Pi.

> A read-only mount means ownership doesn't matter; the file only has to be readable.
> That is why there is no `chown` dance for the container's non-root user.

### 6. Install the Portainer edge agent

Follow [portainer-stack-runbook.md](./portainer-stack-runbook.md) → *Environments*.
The device shows up in Portainer's Waiting Room; approve it and tag it so an Edge
Group can target it.

---

## Part 2 — Release an image

Releases are tag-driven. Bumping the version and deploying it are **two separate
steps, in this order** — otherwise Portainer tries to pull an image that the build
hasn't finished publishing yet.

### Step 1: build and publish

```bash
./.scripts/incVersion.sh patch --commit --tag --push
```

That bumps `package.json`, commits, creates `carport-service/vX.Y.Z`, and pushes.
Pushing the tag triggers [`release.yml`](../../.github/workflows/release.yml), which:

1. Checks the tag version matches `package.json` (fails loudly if they drifted)
2. Builds `deploy/docker/Dockerfile` for `linux/arm64` on a **native arm64 runner**
3. Smoke-tests the image by loading the `node-libgpiod` native addon — this proves
   node-gyp produced an arm64 binary that links against the runtime stage's
   `libgpiod2`, which is the most likely way this image breaks
4. Pushes `:X.Y.Z` and `:latest` to GHCR

### Step 2: deploy it

Once the workflow is green:

```bash
./.scripts/incVersion.sh --promote 4.0.4 --commit --push
```

That sets `IMAGE_TAG` in [`deploy/compose/.env`](../compose/.env) and pushes. Portainer
picks it up on its next poll (or immediately, via the deploy webhook). Pinning the tag
rather than tracking `:latest` is what makes each deploy deliberate and auditable.

> `./.scripts/incVersion.sh` with no arguments prints the full usage.

### Building locally instead

For an image you want to run or test by hand — e.g. natively on the Pi, with no
network round-trip:

```bash
docker build -f deploy/docker/Dockerfile -t carport-service:local .
```

`npm run dockerbuild` does the same through
[`configs/imageConfig.json`](../../configs/imageConfig.json) and pushes the result. It
exists for one-off builds; CI is the normal path.

---

## Part 3 — Verify

```bash
curl http://<pi-host>:9092/health                   # -> Healthy
docker logs -f carport-service                      # route table + GPIO init
```

The service logs its full route table at startup (the `showRoutes` plugin), so the
logs are the fastest way to confirm an endpoint actually registered.

```bash
# Read door 1's state (garageDoorId is zero-based: 0, 1, 2)
curl -X POST http://<pi-host>:9092/api/v1/control \
     -H 'content-type: application/json' \
     -d '{"garageDoorId":0,"action":"check"}'

# Distance measurement from door 1's TF-Luna
curl -X POST http://<pi-host>:9092/api/v1/control \
     -H 'content-type: application/json' \
     -d '{"garageDoorId":0,"action":"getMeasurement"}'
```

**Confirm `check` and `getMeasurement` report sane values before driving a door.**

`open` and `close` read the limit switches first and skip actuation when the door is
already at the requested state, then wait `doorCheckDelaySec` and report the state
actually reached — so those calls take roughly that long to return. `actuate` is the
raw escape hatch: it pulses the relay unconditionally.

> **Sensor limits:** `closedLimit` / `openLimit` are TF-Luna distance readings, not
> values you can guess. Take `getMeasurement` readings with each door fully open and
> fully closed, set the limits from those, commit, re-copy to the Pi, and restart.

---

## Operational notes

- **A firmware change is a reboot.** Any edit to `config.txt` only takes effect after
  one, and the container's device mappings fail until then.
- **Time sync** (`systemd-timesyncd`, on by default) matters for logs and TLS.
- **`privileged: true`** is what makes `/dev/gpiochip0` usable without matching host
  and container group IDs. To drop it, remove the line and align the host's `gpio`
  and `dialout` GIDs with the ones in [`deploy/docker/Dockerfile`](../docker/Dockerfile).
- **Legacy Kubernetes manifests** still sit in [`setup/deployment/`](../../setup/deployment/).
  They predate the Portainer setup and are not used by it.
