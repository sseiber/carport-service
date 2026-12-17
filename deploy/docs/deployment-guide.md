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

Whatever appears here must match the `DOOR*_SERIAL` values in
[`deploy/compose/.env`](../compose/.env). If the stack names a device the host doesn't have,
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

### 5. Door settings

Nothing is copied onto the Pi. The door settings are variables in
[`deploy/compose/.env`](../compose/.env) and reach the service with the stack:

| Variable | Default | Meaning |
|---|---|---|
| `DOOR{1,2,3}_ACTUATOR_PIN` | 16 / 18 / 19 | BCM pin driving the opener relay |
| `DOOR{1,2,3}_DOWN_PIN` | 6 / 7 / 2 | BCM pin of the closed limit switch |
| `DOOR{1,2,3}_UP_PIN` | 3 / 4 / 5 | BCM pin of the open limit switch |
| `DOOR{1,2,3}_SERIAL` | `/dev/ttyAMA0` / `4` / `5` | TF-Luna UART |
| `DOOR{1,2,3}_CLOSED_LIMIT` | 328 | Starting TF-Luna reading in cm, door closed |
| `DOOR{1,2,3}_OPEN_LIMIT` | 85 | Starting TF-Luna reading in cm, door open |
| `ACTUATOR_PULSE_MS` | 300 | Relay pulse length |
| `DOOR_TRAVEL_TIMEOUT_SEC` | 30 | Longest `open`/`close` follow a door before giving up |
| `MOTION_MAX_SLOPE` | 25 | Motion model threshold |
| `MOTION_JITTER_SLOPE` | 0.4 | Motion model threshold |
| `TFLUNA_BAUD_RATE` | 115200 | TF-Luna serial speed |
| `TFLUNA_SAMPLE_RATE` | 2 | TF-Luna samples per second |

To change one, edit `.env`, commit and push: the stack redeploys with the new value.
**Git is the backup** — there is no volume or file on the Pi to snapshot.

The compose file requires every door variable, so if Portainer ignores the `.env`
(it does as soon as one stack variable is defined in its UI) the deploy fails with
"required variable ... is missing a value" instead of running on stale values.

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
curl http://<pi-host>:9092/version                  # -> {"name":"carport-service","version":"x.y.z"}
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

`open` and `close` name a goal, not a button press. The service watches the door and
pulses the opener only when the door is not heading for the goal, then returns as soon
as the goal's limit switch engages — about 20 seconds for a full travel. A `close` sent
while a door is opening takes over and brings it back down. `data.result` in the
response says how it ended.

If a door that was on its way turns back or stops by itself, the service does not pulse
again: that is the opener's safety beam or an obstruction, and the result is `reversed`
or `stalled`. `actuate` is the raw escape hatch: it pulses the relay unconditionally.

> **Sensor limits:** `DOOR*_CLOSED_LIMIT` / `DOOR*_OPEN_LIMIT` are starting values for the
> TF-Luna distance with each door closed and open. The service tunes them from real
> readings every time a limit switch confirms an end, and reports the current values as
> `data.limits`. The tuned values live in memory, so after a few cycles copy them into
> `deploy/compose/.env` if you want a restart to begin from them.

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
