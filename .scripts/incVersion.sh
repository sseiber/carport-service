#!/bin/bash

# Release helper for carport-service.
#
# Releasing an image and deploying it are deliberately two steps, in this order:
#
#   1. Bump + tag + push  -> the Release workflow builds and publishes the image
#   2. Promote            -> points the Portainer stack at the published tag
#
# Doing both in one commit would race: Portainer would see the new IMAGE_TAG and try
# to pull an image that the Release workflow has not finished building yet.
#
# Usage:
#   ./incVersion.sh <major|minor|patch> [--commit] [--tag] [--push]
#   ./incVersion.sh --version <x.y.z> [--commit] [--tag] [--push]
#   ./incVersion.sh --promote <x.y.z> [--commit] [--push]
#
# Examples:
#   ./incVersion.sh patch                        # Bump package.json only (no commit)
#   ./incVersion.sh patch --commit --tag --push  # Bump, commit, tag, push -> triggers Release
#   ./incVersion.sh --promote 4.0.4 --commit --push  # Point the stack at 4.0.4

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${REPO_ROOT}/deploy/compose/.env"
PKG_JSON="${REPO_ROOT}/package.json"
TAG_PREFIX="carport-service"

usage() {
    echo "Usage: $0 <major|minor|patch> [--commit] [--tag] [--push]"
    echo "       $0 --version <x.y.z> [--commit] [--tag] [--push]"
    echo "       $0 --promote <x.y.z> [--commit] [--push]"
    echo ""
    echo "Modes:"
    echo "  major|minor|patch   Increment that component of package.json's version"
    echo "  --version <x.y.z>   Set an explicit version"
    echo "  --promote <x.y.z>   Set IMAGE_TAG in deploy/compose/.env, so Portainer"
    echo "                      deploys that already-published image. Run this only"
    echo "                      after the Release workflow has pushed the tag."
    echo ""
    echo "Flags:"
    echo "  --commit  Commit the change"
    echo "  --tag     Create the ${TAG_PREFIX}/vX.Y.Z git tag (implies --commit)"
    echo "  --push    Push commit and tag to origin (implies --commit; --tag unless promoting)"
    exit 1
}

[[ $# -lt 1 ]] && usage

BUMP_TYPE=""
EXPLICIT_VERSION=""
PROMOTE_VERSION=""
COMMIT_CHANGES=false
CREATE_TAG=false
PUSH=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        major|minor|patch) BUMP_TYPE="$1" ;;
        --version|--promote)
            flag="$1"
            shift
            if [[ $# -eq 0 ]] || [[ "$1" == --* ]]; then
                echo "Error: ${flag} requires a value (e.g. ${flag} 4.0.4)"
                usage
            fi
            if [[ "$flag" == "--version" ]]; then EXPLICIT_VERSION="$1"; else PROMOTE_VERSION="$1"; fi
            ;;
        --commit) COMMIT_CHANGES=true ;;
        --tag) CREATE_TAG=true; COMMIT_CHANGES=true ;;
        --push) PUSH=true; COMMIT_CHANGES=true ;;
        *) echo "Unknown argument: $1"; usage ;;
    esac
    shift
done

# --promote never creates a version tag; the tag belongs to the build, not the deploy
if [[ -n "$PROMOTE_VERSION" ]]; then
    if [[ -n "$BUMP_TYPE" || -n "$EXPLICIT_VERSION" ]]; then
        echo "Error: --promote cannot be combined with a version bump"
        usage
    fi
    if [[ ! "$PROMOTE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        echo "Error: --promote needs a semver value (e.g. 4.0.4), got: $PROMOTE_VERSION"
        exit 1
    fi
    [[ -f "$ENV_FILE" ]] || { echo "Error: ${ENV_FILE} not found"; exit 1; }

    CURRENT_TAG=$(sed -n 's/^IMAGE_TAG=//p' "$ENV_FILE")
    sed -i '' "s/^IMAGE_TAG=.*/IMAGE_TAG=${PROMOTE_VERSION}/" "$ENV_FILE"

    # A restructured .env would make the sed above a silent no-op, which would commit
    # a "deploy" that never moved the tag. Fail loudly instead.
    APPLIED=$(sed -n 's/^IMAGE_TAG=//p' "$ENV_FILE")
    if [[ "$APPLIED" != "$PROMOTE_VERSION" ]]; then
        echo "Error: failed to update IMAGE_TAG in ${ENV_FILE} (found: '${APPLIED:-none}')"
        exit 1
    fi
    echo "  Updated deploy/compose/.env IMAGE_TAG: ${CURRENT_TAG:-none} → ${PROMOTE_VERSION}"
    echo ""

    if [[ "$COMMIT_CHANGES" == true ]]; then
        git -C "$REPO_ROOT" add deploy/compose/.env
        git -C "$REPO_ROOT" commit -m "Deploy carport-service ${PROMOTE_VERSION}"
        echo "  Committed the stack update"
        if [[ "$PUSH" == true ]]; then
            git -C "$REPO_ROOT" push origin HEAD
            echo "  Pushed. Portainer picks it up on its next poll (or via the deploy webhook)."
        else
            echo "  Push with: git push origin HEAD"
        fi
    else
        echo "IMAGE_TAG updated. To also commit, re-run with --commit"
    fi
    exit 0
fi

if [[ -n "$EXPLICIT_VERSION" && -n "$BUMP_TYPE" ]]; then
    echo "Error: Cannot use both --version and a bump type (major|minor|patch)"
    usage
fi
if [[ -z "$EXPLICIT_VERSION" && -z "$BUMP_TYPE" ]]; then
    echo "Error: Must specify major, minor, patch, --version <x.y.z>, or --promote <x.y.z>"
    usage
fi
if [[ -n "$EXPLICIT_VERSION" && ! "$EXPLICIT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Error: Version must be in semver format (e.g. 5.0.0), got: $EXPLICIT_VERSION"
    exit 1
fi

# --push implies a tag here: pushing a version bump without its tag would publish no image
if [[ "$PUSH" == true ]]; then
    CREATE_TAG=true
fi

bump_version() {
    local current="$1" type="$2"
    IFS='.' read -r major minor patch <<< "$current"
    case "$type" in
        major) major=$((major + 1)); minor=0; patch=0 ;;
        minor) minor=$((minor + 1)); patch=0 ;;
        patch) patch=$((patch + 1)) ;;
    esac
    echo "${major}.${minor}.${patch}"
}

CURRENT_VERSION=$(node -p "require('${PKG_JSON}').version")

if [[ -n "$EXPLICIT_VERSION" ]]; then
    NEW_VERSION="$EXPLICIT_VERSION"
    echo "Setting version: ${CURRENT_VERSION} → ${NEW_VERSION} (explicit)"
else
    NEW_VERSION=$(bump_version "$CURRENT_VERSION" "$BUMP_TYPE")
    echo "Bumping version: ${CURRENT_VERSION} → ${NEW_VERSION} (${BUMP_TYPE})"
fi
echo ""

node -e "
    const fs = require('fs');
    const pkg = JSON.parse(fs.readFileSync('${PKG_JSON}', 'utf8'));
    pkg.version = '${NEW_VERSION}';
    fs.writeFileSync('${PKG_JSON}', JSON.stringify(pkg, null, 4) + '\n');
"
echo "  Updated package.json → ${NEW_VERSION}"
echo ""

if [[ "$COMMIT_CHANGES" == true ]]; then
    git -C "$REPO_ROOT" add package.json
    git -C "$REPO_ROOT" commit -m "Bump carport-service version to ${NEW_VERSION}"
    echo "  Committed version bump"
    echo ""
fi

if [[ "$CREATE_TAG" == true ]]; then
    TAG="${TAG_PREFIX}/v${NEW_VERSION}"
    git -C "$REPO_ROOT" tag "$TAG"
    echo "  Created tag: ${TAG}"
    echo ""
    if [[ "$PUSH" == true ]]; then
        echo "Pushing to origin..."
        git -C "$REPO_ROOT" push origin HEAD "$TAG"
        echo ""
        echo "Done. The Release workflow is building ${NEW_VERSION}."
        echo "Once it finishes, deploy it with:"
        echo "  ./.scripts/incVersion.sh --promote ${NEW_VERSION} --commit --push"
    else
        echo "Tag created locally. Push with:"
        echo "  git push origin HEAD ${TAG}"
    fi
elif [[ "$COMMIT_CHANGES" != true ]]; then
    echo "Version bumped. To also commit, re-run with --commit"
fi
