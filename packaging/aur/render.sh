#!/usr/bin/env bash
# Writes the PKGBUILD for a version to stdout: render.sh <version> <the release's .deb> <LICENSE.md>
set -euo pipefail
sha() { sha256sum "$1" | cut -d' ' -f1; }
sed -e "s/@VERSION@/$1/" -e "s/@DEB@/$(basename "$2")/" \
  -e "s/@DEB_SHA256@/$(sha "$2")/" -e "s/@LICENSE_SHA256@/$(sha "$3")/" \
  "$(dirname "$0")/PKGBUILD.in"
