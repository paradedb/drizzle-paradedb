#!/usr/bin/env bash
#
# smoke_package_install.sh
#
# Builds the npm package, installs the packed tarball into a throwaway project,
# and exercises the public API from it. This catches packaging problems the test
# suite cannot see, because the tests import from src/ while consumers get only
# whatever `files` and `exports` actually publish.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

PKG_NAME="$(node -p "require('./package.json').name")"
VERSION="$(node -p "require('./package.json').version")"
DRIZZLE_VERSION="$(node -p "require('./package.json').peerDependencies['drizzle-orm']")"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/drizzle-paradedb-smoke.XXXXXX")"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

echo "Building ${PKG_NAME}@${VERSION}..."
pnpm build >/dev/null

TARBALL="${WORK_DIR}/$(npm pack --silent --pack-destination "${WORK_DIR}")"
tar -tzf "${TARBALL}" package/dist/index.js package/dist/index.d.ts >/dev/null

APP_DIR="${WORK_DIR}/app"
mkdir -p "${APP_DIR}"
cd "${APP_DIR}"

cat >package.json <<'JSON'
{
  "name": "drizzle-paradedb-smoke",
  "private": true,
  "version": "0.0.0",
  "type": "module"
}
JSON

# Use the repository's package manager and install the consumer's Drizzle peer.
pnpm add "drizzle-orm@${DRIZZLE_VERSION}" "${TARBALL}"

cat >smoke.mjs <<JSON
import { integer, PgDialect, pgTable, text } from "drizzle-orm/pg-core";
import { search } from "${PKG_NAME}";

const mockItems = pgTable("mock_items", {
  id: integer("id").primaryKey(),
  description: text("description"),
});

const { sql } = new PgDialect().sqlToQuery(
  search.matchAll(mockItems.description, "running shoes"),
);

if (!sql.includes("&&&")) {
  console.error(\`Expected the ParadeDB match operator in: \${sql}\`);
  process.exit(1);
}

console.log("✅ Package smoke install passed for ${PKG_NAME}@${VERSION}");
JSON

node smoke.mjs
