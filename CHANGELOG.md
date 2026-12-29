# Changelog

All notable changes to this project will be documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.16.0] - 2026-12-29

### Added

- Combine search predicates with `pdb.dismax` and an optional tie breaker.
- Index JSON fields with ordered `pdb.json_dynamic` rules.

## [0.15.0] - 2026-12-20

### Added

- Inspect a query plan without running the query with `diagnostics.explain(db, query)`.

## [0.14.0] - 2026-12-20

### Added

- Pass `{ concurrently: true }` as the fourth argument to `indexing.createIndex` to build an index concurrently outside a transaction.

## [0.13.0] - 2026-12-20

### Added

- Create a ParadeDB index on an existing table without running migrations with `indexing.createIndex`.

## [0.12.0] - 2026-12-20

### Added

- Read the creation time of an index with `diagnostics.indexCreatedAt`. Older indexes may return a null timestamp.
- Match a set of numeric values with `search.termSet`.

## [0.11.0] - 2026-12-15

### Changed

- **Breaking:** Require ParadeDB / pg_search 0.28.1 or newer.
- `vectorInfo`, `vectorConfig` and `vectorEstimatorInfo` call the `pdb` functions in place of the `paradedb` ones, which ParadeDB has deprecated.

### Fixed

- Preserve fuzzy transposition settings when the prefix option is omitted and handle empty search arrays.
- Return nullable types for missing snippets, snippet positions and distances involving nullable vectors.
- Type document counts as strings to match how postgres.js reads PostgreSQL `bigint` values.
- Reject invalid tokenizer names before rendering SQL.

## [0.10.0] - 2026-12-08

### Added

- Support for PostgreSQL 19.
- Support for native `pdb.vector` columns alongside existing pgvector columns.
- Support for proximity exclusion with `pdb.prox_not`.
- Synonym expansion diagnostics for inspecting tokens and their alternatives.

### Changed

- **Breaking:** Require ParadeDB / pg_search 0.28.0 or newer.
- The pgvector extension is now optional.
- **Breaking:** `indexing.vector` now creates a native `pdb.vector` column. Use `indexing.pgvector` to map an existing pgvector column.

## [0.9.0] - 2026-11-21

### Changed

- **Breaking:** Require Drizzle ORM 1.0.0-rc.6 and use the matching Drizzle Kit release. Drizzle removed the `.concurrently()` index builder method in this release.

## [0.8.0] - 2026-11-19

### Added

- Synonym search using `search.expand`, which builds the `pdb.expand` subquery for `search.matchAny`, `search.matchAll`, `search.phrase` and `search.parse`.
- `search.explainScore`, which explains the BM25 score of a row.

### Changed

- **Breaking:** Require ParadeDB 0.27.0 or newer.
- **Breaking:** Rename the `paradedbIndex` option `maxLeafSize` to `targetLeafSize` and replace `vectorFields` with `quantization` for ParadeDB 0.27.0.

## [0.7.1] - 2026-10-22

### Changed

- Build JavaScript modules and type declarations directly with the TypeScript compiler.
- Run tests and collect coverage with Node's built-in test runner.

### Removed

- Unused `tsx` and the `tsup`, Vitest, and Vite development dependency trees, including the vulnerable Vite dependency reported by Dependabot.

## [0.7.0] - 2026-10-16

### Added

- Cross-group facets using `search.combineAgg`.

### Changed

- **Breaking:** Require ParadeDB 0.26.2 or newer.

## [0.6.0] - 2026-10-07

### Added

- Index partitioning, target segment count, and vector quantization configuration.
- Vector storage, configuration, and estimator diagnostics, plus aggregation visibility modes.
- Snippet-position pagination with `limit` and `offset`.
- Index layer sizes, background layer sizes, and mutable segment row limits.

### Changed

- **Breaking:** `paradedbIndex().on()` treats every argument as an indexed field, accepts an expression first, and no longer generates `key_field`. Require ParadeDB 0.26.0 or newer.
- **Breaking:** Update vector index build options to `trainingSampleRatio` and `maxLeafSize` for ParadeDB 0.26.0 and remove the obsolete cluster replication option.

## [0.5.0] - 2026-08-21

### Changed

- Upgraded to Drizzle 1.0.0-rc.4.

## [0.4.0] - 2026-08-04

### Added

- Vector index build options on `paradedbIndex`: `centroidRatio`, `trainingSamplesPerCentroid`, and `clusterReplication`, emitted as `centroid_ratio`, `training_samples_per_centroid`, and `cluster_replication` in the index `WITH` clause.

## [0.3.0] - 2026-08-04

### Added

- Native vector search support: `vector` columns and `vectorField` opclasses in ParadeDB indexes, plus `l2Distance`/`cosineDistance`/`innerProduct` re-exports for Top-K queries ([paradedb/paradedb#5685](https://github.com/paradedb/paradedb/issues/5685)).

### Changed

- **Breaking**: `bm25Index`, `bm25Field`, and `Bm25IndexOptions` are renamed to `paradedbIndex`, `paradedbField`, and `ParadedbIndexOptions`, and indexes are always created with `USING paradedb`, which requires pg_search 0.25.0+ ([paradedb/paradedb#5706](https://github.com/paradedb/paradedb/issues/5706)).

## [0.2.0] - 2025-07-14

### Changed

- Updated documentation and copy.

## [0.1.0] - 2025-05-19

### Added

- Support for the ParadeDB query language, index management, and diagnostics.

[0.16.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/paradedb/drizzle-paradedb/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/paradedb/drizzle-paradedb/compare/v0.1.0
