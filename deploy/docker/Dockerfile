# Multi-arch Dockerfile (linux/amd64, linux/arm64) for the Carport PLC service.
#
# node:24-bookworm is a manifest list, so buildx selects the correct base per
# target platform - no arm64v8/* pinning, and the same Dockerfile builds natively
# on the Pi or cross-builds from a workstation.
#
# node-libgpiod ships no prebuilt binaries: it is compiled from source by node-gyp
# in the build stage, which is why the toolchain and libgpiod-dev live there and
# only libgpiod2 is carried into the runtime stage. Because the compile happens
# once per target platform, the resulting .node binary always matches its image.

# Stage 1: Build stage with node-gyp and build tools
FROM node:24-bookworm AS buildstage

# Install build dependencies for node-gyp and libgpiod
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Build essentials for node-gyp
    build-essential \
    python3 \
    make \
    g++ \
    # libgpiod development files
    libgpiod2 \
    libgpiod-dev \
    # Additional tools
    git \
    && rm -rf /var/lib/apt/lists/*

# Ensure python3 is the default python for node-gyp
RUN ln -s /usr/bin/python3 /usr/bin/python || true

ENV WORKINGDIR=/app
WORKDIR ${WORKINGDIR}

# Install deps first (manifest + lockfile) for better layer caching
COPY package.json package-lock.json ${WORKINGDIR}/

# Install all dependencies (including dev dependencies for building)
RUN npm ci --verbose

# Copy source files
COPY tsconfig.json ${WORKINGDIR}/
COPY src ${WORKINGDIR}/src

# Build the TypeScript project. Linting is not run here - .github/workflows/ci.yml
# lints every push, and repeating it per image build only slows the release.
RUN npm run build

# Remove dev dependencies, keeping only production
RUN npm prune --production

# Clean up source files after build
RUN rm -rf src tsconfig.json

# Stage 2: Runtime stage - minimal image for running
FROM node:24-bookworm-slim AS runtime

# Links the package to this repository on GHCR. Without it the package is
# unlinked and the repo's GITHUB_TOKEN has no write access to it.
LABEL org.opencontainers.image.source="https://github.com/sseiber/carport-service"
LABEL org.opencontainers.image.description="Carport garage door controller service"
LABEL org.opencontainers.image.licenses="MIT"

# Install only runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Runtime library for GPIO access
    libgpiod2 \
    # Clean up
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# Non-root user, in gpio for /dev/gpiochip* and dialout for the TF-Luna UARTs
RUN groupadd -g 997 gpio && \
    useradd -m -s /bin/bash plcuser && \
    usermod -aG gpio,dialout plcuser

# Pre-create the storage dir owned by the app user so a fresh named volume inherits
# writable ownership (garageDoorControllerConfig.json lives here)
RUN mkdir -p /rpi-gd/data && chown -R plcuser:plcuser /rpi-gd

ENV WORKINGDIR=/app
WORKDIR ${WORKINGDIR}

# Copy built application from build stage
COPY --from=buildstage --chown=plcuser:plcuser ${WORKINGDIR}/package*.json ${WORKINGDIR}/
COPY --from=buildstage --chown=plcuser:plcuser ${WORKINGDIR}/node_modules ${WORKINGDIR}/node_modules
COPY --from=buildstage --chown=plcuser:plcuser ${WORKINGDIR}/dist ${WORKINGDIR}/dist

# Switch to non-root user
USER plcuser

# Expose application port
EXPOSE 9092

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s \
    CMD node -e "require('http').get('http://localhost:9092/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1))"

# Set Node.js production environment
ENV NODE_ENV=production

# Start the application
ENTRYPOINT ["node", "/app/dist/index.js"]
