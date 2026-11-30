#!/usr/bin/env bash
# Copyright 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Installs one exact Fern CLI release. The npm tarball must match a sha512 that
# is either reviewed in fern-cli-integrity.txt or supplied by the caller. The
# checked tarball is the only package that gets installed, and no package
# script runs.

set -euo pipefail

fail() {
  echo "::error::$1" >&2
  exit "${2:-1}"
}

version="${FERN_CLI_VERSION:?FERN_CLI_VERSION is required}"
integrity="${FERN_CLI_INTEGRITY:-}"
reviewed="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/fern-cli-integrity.txt"

# The same rule as prepare.py: an exact version, never a range or a tag.
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]]; then
  fail 'fern-cli-version must be an exact version' 64
fi
if [[ -z "$integrity" ]]; then
  integrity="$(awk -v version="$version" '$1 == version { print $2 }' "$reviewed")"
  if [[ -z "$integrity" ]]; then
    fail "Fern CLI $version has no reviewed integrity in this action. Set fern-cli-integrity to the sha512 dist.integrity of fern-api@$version." 64
  fi
fi
if [[ ! "$integrity" =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]]; then
  fail 'fern-cli-integrity must be an npm sha512 integrity value (sha512-...)' 64
fi

work="$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is required}/fern-cli.XXXXXX")"
installed=false
# Leave nothing behind unless the install is complete.
trap '[[ "$installed" == true ]] || rm -rf -- "$work"' EXIT
download="$work/download"
mkdir "$download"

# npm only fetches the tarball. The check below does not rely on what the
# registry reports about it.
npm pack --ignore-scripts --pack-destination "$download" "fern-api@$version" >/dev/null
tarball="$download/fern-api-$version.tgz"
if [[ ! -f "$tarball" ]]; then
  fail "npm did not return fern-api-$version.tgz"
fi
actual="$(node -e '
  const { createHash } = require("node:crypto");
  const { readFileSync } = require("node:fs");
  process.stdout.write("sha512-" + createHash("sha512").update(readFileSync(process.argv[1])).digest("base64"));
' "$tarball")"
if [[ "$actual" != "$integrity" ]]; then
  fail "fern-api@$version does not match the expected integrity. Nothing was installed."
fi

# A private prefix, not a global install: in a global install npm also installs
# the optional dependencies of the CLI, which float and are not checked here.
npm install --prefix "$work" --ignore-scripts --omit=optional \
  --no-package-lock --no-save --no-audit --no-fund "$tarball" >/dev/null

modules="$work/node_modules"
extra="$(find "$modules" -mindepth 2 -maxdepth 3 -name package.json ! -path "$modules/fern-api/package.json")"
if [[ -n "$extra" || ! -x "$modules/.bin/fern" ]]; then
  fail 'npm did not install exactly the checked Fern CLI package'
fi
unpacked="$(node -p 'require(process.argv[1]).version' "$modules/fern-api/package.json")"
if [[ "$unpacked" != "$version" ]]; then
  fail "the checked tarball contains Fern CLI $unpacked, not $version"
fi

rm -rf -- "$download"
echo "$modules/.bin" >> "${GITHUB_PATH:?GITHUB_PATH is required}"
# Without this the CLI replaces itself at run time with another release from
# npm whenever fern.config.json names a different version, or none is found.
echo 'FERN_NO_VERSION_REDIRECTION=true' >> "${GITHUB_ENV:?GITHUB_ENV is required}"
installed=true
echo "Installed Fern CLI $version ($integrity)"
