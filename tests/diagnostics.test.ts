import { PgDialect } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { client, db } from "./db.ts";
import { after, describe, it } from "node:test";

import {
  indexSegments,
  indexes,
  synonymExpansion,
  vectorConfig,
  vectorEstimatorInfo,
  type VectorEstimatorInfo,
  type VectorInfo,
  vectorInfo,
  verifyAllIndexes,
  verifyIndex,
} from "../src/diagnostics.ts";

const dialect = new PgDialect();

describe("ParadeDB index diagnostics helpers", () => {
  it("runs verify_index", () => {
    const query = dialect.sqlToQuery(
      verifyIndex("search_idx", {
        heapAllIndexed: true,
        sampleRate: 0.1,
        reportProgress: true,
        verbose: true,
        onErrorStop: true,
        segmentIds: [0, 2],
      }),
    );

    assert.equal(
      query.sql,
      "SELECT * FROM pdb.verify_index($1, heapallindexed => $2, sample_rate => $3, report_progress => $4, on_error_stop => $5, verbose => $6, segment_ids => ARRAY[$7, $8]::integer[])",
    );
    assert.deepStrictEqual(query.params, [
      "search_idx",
      true,
      0.1,
      true,
      true,
      true,
      0,
      2,
    ]);
  });

  it("runs verify_index with no options", () => {
    const query = dialect.sqlToQuery(verifyIndex("search_idx"));

    assert.equal(query.sql, "SELECT * FROM pdb.verify_index($1)");
    assert.deepStrictEqual(query.params, ["search_idx"]);
  });

  it("runs verify_all_indexes", () => {
    const query = dialect.sqlToQuery(
      verifyAllIndexes({
        schemaPattern: "public",
        indexPattern: "search_%",
        heapAllIndexed: true,
      }),
    );

    assert.equal(
      query.sql,
      "SELECT * FROM pdb.verify_all_indexes(schema_pattern => $1, index_pattern => $2, heapallindexed => $3)",
    );
    assert.deepStrictEqual(query.params, ["public", "search_%", true]);
  });

  it("runs verify_all_indexes with no options", () => {
    const query = dialect.sqlToQuery(verifyAllIndexes());

    assert.equal(query.sql, "SELECT * FROM pdb.verify_all_indexes()");
    assert.deepStrictEqual(query.params, []);
  });

  it("binds the synonym index and input", () => {
    const query = dialect.sqlToQuery(
      synonymExpansion("shop_synonyms_idx", "red sofa"),
    );

    assert.equal(
      query.sql,
      "SELECT * FROM pdb.synonym_expansion($1::regclass, $2)",
    );
    assert.deepStrictEqual(query.params, ["shop_synonyms_idx", "red sofa"]);
  });

  it("runs index metadata functions", () => {
    assert.equal(
      dialect.sqlToQuery(indexSegments("search_idx")).sql,
      "SELECT * FROM pdb.index_segments($1)",
    );
    assert.deepStrictEqual(
      dialect.sqlToQuery(indexSegments("search_idx")).params,
      ["search_idx"],
    );
    assert.equal(
      dialect.sqlToQuery(indexes()).sql,
      "SELECT * FROM pdb.indexes()",
    );
  });

  it("runs vector diagnostics", () => {
    const info = dialect.sqlToQuery(vectorInfo("search_idx", "embedding"));
    assert.equal(
      info.sql,
      "SELECT * FROM paradedb.vector_info($1::regclass, $2::text)",
    );
    assert.deepStrictEqual(info.params, ["search_idx", "embedding"]);

    const config = dialect.sqlToQuery(vectorConfig("search_idx", "embedding"));
    assert.equal(
      config.sql,
      "SELECT * FROM paradedb.vector_config($1::regclass, $2::text)",
    );
    assert.deepStrictEqual(config.params, ["search_idx", "embedding"]);

    const estimator = dialect.sqlToQuery(
      vectorEstimatorInfo("search_idx", "embedding"),
    );
    assert.equal(
      estimator.sql,
      "SELECT * FROM paradedb.vector_estimator_info($1::regclass, $2::text)",
    );
    assert.deepStrictEqual(estimator.params, ["search_idx", "embedding"]);

    const estimatorWithQueries = dialect.sqlToQuery(
      vectorEstimatorInfo("search_idx", "embedding", [[0.1, 0.2]]),
    );
    assert.equal(
      estimatorWithQueries.sql,
      "SELECT * FROM paradedb.vector_estimator_info($1::regclass, $2::text, ARRAY[$3::pdb.vector]::pdb.vector[])",
    );
    assert.deepStrictEqual(estimatorWithQueries.params, [
      "search_idx",
      "embedding",
      "[0.1,0.2]",
    ]);
  });

  after(() => client.end());

  it("estimates a quantized vector index using provided samples", async () => {
    await client.unsafe(`
      CREATE TABLE estimator_items (id integer PRIMARY KEY, embedding pdb.vector(64));
      INSERT INTO estimator_items
      SELECT i, (SELECT json_agg(sin(i * n))::text FROM generate_series(1,64) AS n)::pdb.vector
      FROM generate_series(1,1500) AS i;
      CREATE INDEX estimator_idx ON estimator_items USING paradedb (id, embedding pdb.vector_l2_ops)
      WITH (quantization='[1]');
    `);
    try {
      const [info] = await db.execute<VectorInfo>(
        vectorInfo("estimator_idx", "embedding"),
      );
      assert.ok(info.vector_router);
      assert.ok(info.vector_router_levels?.length);
      const samples = [Array<number>(64).fill(1)];
      const [row] = await db.execute<VectorEstimatorInfo>(
        vectorEstimatorInfo("estimator_idx", "embedding", samples),
      );
      assert.equal(row.query_source, "provided");
      assert.equal(row.query_count, samples.length);
      assert.ok(row.sample_rows > 0);
    } finally {
      await client.unsafe("DROP TABLE estimator_items");
    }
  });
});
