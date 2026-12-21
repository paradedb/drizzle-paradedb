import { sql } from "drizzle-orm";
import {
  alias,
  index,
  integer,
  jsonb,
  pgSchema,
  pgTable,
  text,
  varchar,
} from "drizzle-orm/pg-core";
import {
  generateDrizzleJson,
  generateMigration,
} from "drizzle-kit/api-postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";

import { indexing, search, tokenizer } from "../src/index.ts";
import { client, connectionString, db } from "./db.ts";

after(async () => {
  await client.end();
});

describe("ParadeDB indexing helpers", () => {
  it("indexes existing rows on an unqualified table", async () => {
    const items = pgTable("existing_items", {
      id: integer("id"),
      description: text("description"),
    });
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`CREATE TEMP TABLE existing_items (id integer PRIMARY KEY, description text) ON COMMIT DROP`,
      );
      await tx.insert(items).values({ id: 1, description: "running shoes" });
      await indexing.createIndex(tx, items, (t) =>
        indexing.paradedbIndex("existing_idx").on(t.id, t.description),
      );
      const rows = await tx
        .select({ id: items.id })
        .from(items)
        .where(search.matchAny(items.description, "shoes"));
      assert.deepEqual(rows, [{ id: 1 }]);
    });
  });

  it("creates a ParadeDB index concurrently outside a transaction", async () => {
    const items = pgTable("concurrent_items", {
      id: integer("id"),
      description: text("description"),
    });
    const queries: string[] = [];
    const loggedDb = drizzle({
      client,
      logger: { logQuery: (query) => queries.push(query) },
    });
    await db.execute(
      sql`CREATE TABLE concurrent_items (id integer PRIMARY KEY, description text)`,
    );
    try {
      await indexing.createIndex(
        loggedDb,
        items,
        (t) => indexing.paradedbIndex("concurrent_idx").on(t.id, t.description),
        { concurrently: true },
      );
      assert.match(queries[0], /^CREATE INDEX CONCURRENTLY /);
      const [row] = await db.execute<{ valid: boolean }>(sql`
        SELECT indisvalid AND indisready AS valid FROM pg_index
        WHERE indexrelid = 'concurrent_idx'::regclass
      `);
      assert.equal(row.valid, true);
    } finally {
      await db.execute(sql`DROP TABLE concurrent_items`);
    }
  });

  it("creates only the requested index on an existing table", async () => {
    const items = pgSchema("pg_temp").table(
      "direct_items",
      {
        id: integer("item_id"),
        body: text("description"),
        embedding: indexing.vector("embedding", { dimensions: 3 }),
      },
      (t) => [index("unrelated_idx").on(t.body)],
    );
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`CREATE TEMP TABLE direct_items (item_id integer PRIMARY KEY, description text, embedding pdb.vector(3)) ON COMMIT DROP`,
      );
      await indexing.createIndex(tx, items, (t) =>
        indexing
          .paradedbIndex("direct_idx", { targetSegmentCount: 2 })
          .on(
            t.id,
            indexing.paradedbField(t.body, tokenizer.simple()),
            indexing.vectorField(t.embedding, "cosine"),
          )
          .where(sql`${t.id} > 0`),
      );
      const [row] = await tx.execute<{
        definition: string;
        unrelated: string | null;
      }>(sql`
        SELECT pg_get_indexdef('pg_temp.direct_idx'::regclass) AS definition,
               to_regclass('pg_temp.unrelated_idx') AS unrelated
      `);
      assert.equal(row.unrelated, null);
      assert.match(
        row.definition,
        /USING paradedb .*item_id.*description.*pdb.simple.*embedding.*vector_cosine_ops/,
      );
      assert.match(row.definition, /target_segment_count.*2.*WHERE/);
    });
  });

  it("rejects unrelated builders and aliases", async () => {
    const items = pgTable("items", { id: integer("id") });
    await assert.rejects(
      indexing.createIndex(db, items, (t) => index().on(t.id)),
      /ParadeDB index/,
    );
    await assert.rejects(
      indexing.createIndex(db, alias(items, "a"), (t) =>
        indexing.paradedbIndex().on(t.id),
      ),
      /table alias/,
    );
  });

  it("quotes tokenizer arguments and options only in SQL", () => {
    const value = tokenizer.regexPattern("a'b", { lowercase: false });
    assert.equal(
      tokenizer.renderTokenizer(value),
      "pdb.regex_pattern('a''b','lowercase=false')",
    );
    assert.equal(
      tokenizer.renderSearchTokenizer(value),
      "regex_pattern(a'b,lowercase=false)",
    );
  });

  it("rejects invalid tokenizer names", () => {
    const invalid = { name: "not a name" };
    assert.throws(
      () => tokenizer.renderTokenizer(invalid),
      /Invalid tokenizer name/,
    );
    assert.throws(
      () => tokenizer.renderSearchTokenizer(invalid),
      /Invalid tokenizer name/,
    );
  });

  it("generates and runs an index with a tokenized first field", async () => {
    const products = pgTable(
      "indexing_test_products",
      {
        id: integer("id").primaryKey(),
        description: text("description"),
        metadata: jsonb("metadata"),
        rating: integer("rating"),
      },
      (table) => [
        indexing
          .paradedbIndex("indexing_test_products_idx")
          .on(
            indexing.paradedbField(
              table.description,
              tokenizer.ngram(3, 3, { positions: true }),
            ),
            indexing.paradedbField(
              indexing.jsonText(table.metadata, "color"),
              tokenizer.literal({ alias: "metadata_color" }),
            ),
            search.alias(sql`${table.rating} + 1`, "next_rating"),
          )
          .where(sql`${table.rating} > 0`),
      ],
    );

    const prev = await generateDrizzleJson({});
    const cur = await generateDrizzleJson({ products });
    const statements = await generateMigration(prev, cur);

    assert.deepStrictEqual(
      statements[1],
      `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ((("description")::pdb.ngram(3,3,'positions=true')),(("metadata" ->> 'color')::pdb.literal('alias=metadata_color')),(("rating" + 1)::pdb.alias('next_rating'))) WHERE "rating" > 0;`,
    );

    await runStatements(statements);
  });

  it("generates and runs array, expression, multi-tokenizer, concurrent, and search tokenizer index SQL", async () => {
    const products = pgTable(
      "indexing_test_products",
      {
        id: integer("id").primaryKey(),
        description: text("description"),
        category: text("category"),
        categories: text("categories").array(),
        tags: varchar("tags", { length: 255 }).array(),
      },
      (table) => [
        indexing
          .paradedbIndex("indexing_test_products_idx", {
            searchTokenizer: tokenizer.simple({ lowercase: false }),
          })
          .on(
            table.id,
            table.categories,
            indexing.paradedbField(table.tags, tokenizer.literal()),
            indexing.paradedbField(
              sql`${table.description} || ' ' || ${table.category}`,
              tokenizer.simple({ alias: "description_concat" }),
            ),
            indexing.paradedbField(table.description, tokenizer.literal()),
            indexing.paradedbField(
              table.description,
              tokenizer.simple({ alias: "description_simple" }),
            ),
          ),
      ],
    );

    const prev = await generateDrizzleJson({});
    const cur = await generateDrizzleJson({ products });
    const statements = await generateMigration(prev, cur);

    assert.deepStrictEqual(
      statements[1],
      `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ("id","categories",(("tags")::pdb.literal),(("description" || ' ' || "category")::pdb.simple('alias=description_concat')),(("description")::pdb.literal),(("description")::pdb.simple('alias=description_simple'))) WITH (search_tokenizer='simple(lowercase=false)');`,
    );

    const [createTable, createIndex] = statements;
    await runStatements(
      [
        createTable,
        createIndex.replace(/^CREATE INDEX /, "CREATE INDEX CONCURRENTLY "),
      ],
      async () => {
        const [index] = await client<{ indisvalid: boolean }[]>`
        SELECT indisvalid FROM pg_index
        WHERE indexrelid = 'indexing_test_products_idx'::regclass
      `;
        assert.equal(index.indisvalid, true);
      },
    );
  });
  it("generates search tokenizer with no arguments", async () => {
    const products = pgTable(
      "indexing_test_products",
      {
        id: integer("id").primaryKey(),
        description: text("description"),
        category: text("category"),
        categories: text("categories").array(),
        tags: varchar("tags", { length: 255 }).array(),
      },
      (table) => [
        indexing
          .paradedbIndex("indexing_test_products_idx", {
            searchTokenizer: tokenizer.simple(),
          })
          .on(table.id, table.categories),
      ],
    );

    const prev = await generateDrizzleJson({});
    const cur = await generateDrizzleJson({ products });
    const statements = await generateMigration(prev, cur);

    assert.deepStrictEqual(
      statements[1],
      `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ("id","categories") WITH (search_tokenizer='simple');`,
    );

    await runStatements(statements);
  });

  it("generates and runs vector field index SQL with opclasses", async () => {
    // An index takes one vector field, so each metric gets its own index.
    for (const [metric, opclass] of [
      [undefined, "pdb.vector_l2_ops"],
      ["cosine", "pdb.vector_cosine_ops"],
      ["ip", "pdb.vector_ip_ops"],
    ] as const) {
      const statements = await generateVectorIndexStatements({}, metric);

      assert.deepStrictEqual(
        statements[1],
        `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ("id",(("description")::pdb.simple),"embedding" ${opclass});`,
      );

      await runStatements(statements);
    }
  });

  for (const [type, prefix] of [
    [indexing.vector, "pdb."],
    [indexing.pgvector, ""],
  ] as const) {
    it(`uses ParadeDB Top-K on ${prefix}vector columns`, async () => {
      const statements = await generateVectorIndexStatements(
        {},
        "cosine",
        type,
      );
      assert.ok(statements[0].includes(`"embedding" ${prefix}vector(3)`));
      assert.ok(
        statements[1].includes(`"embedding" ${prefix}vector_cosine_ops`),
      );
      const verify = async (testClient: typeof client) => {
        const testDb = drizzle({ client: testClient });
        await testClient`
          INSERT INTO indexing_test_products (id, description, embedding)
          VALUES (1, 'first', '[1,0,0]'), (2, 'second', '[0,1,0]')
        `;
        const mapped = pgTable("indexing_test_products", {
          embedding: type("embedding", { dimensions: 3 }),
        });
        const required = pgTable("indexing_test_products", {
          embedding: type("embedding", { dimensions: 3 }).notNull(),
        });
        const nearest = await testDb
          .select({
            value: search.l2Distance(required.embedding, [1, 0, 0]),
          })
          .from(required)
          .limit(1);
        const scalar: number = nearest[0].value;
        assert.equal(typeof scalar, "number");
        await testClient`INSERT INTO indexing_test_products (id, description) VALUES (3, 'null')`;
        for (const distance of [
          search.l2Distance,
          search.cosineDistance,
          search.innerProduct,
        ]) {
          const rows = await testDb
            .select({ value: distance(mapped.embedding, [1, 0, 0]) })
            .from(mapped);
          const values: (number | null)[] = rows.map((row) => row.value);
          // @ts-expect-error A nullable embedding does not guarantee a number.
          const required: number = rows[0].value;
          assert.ok(values.includes(null));
          assert.equal(values.filter((v) => typeof v === "number").length, 2);
        }
        const query = sql`
          SELECT id FROM indexing_test_products
          ORDER BY embedding <=> '[1,0,0]'
          LIMIT 1
        `;
        assert.match(
          JSON.stringify(
            await testDb.execute(sql`EXPLAIN (COSTS OFF) ${query}`),
          ),
          /TopKScanExecState/,
        );
        assert.match(JSON.stringify(await testDb.execute(query)), /"id":1/);
      };

      if (type === indexing.vector) {
        await withPgSearchOnlyDatabase(async (testClient) => {
          for (const statement of statements) {
            await testClient.unsafe(statement);
          }
          await verify(testClient);
        });
      } else {
        await runStatements(statements, () => verify(client));
      }
    });
  }

  it("generates and runs vector index SQL with all build options", async () => {
    const statements = await generateVectorIndexStatements({
      trainingSampleRatio: 0.01,
      targetLeafSize: 32,
      partitionBy: ["embedding"],
      targetSegmentCount: 8,
      quantization: 0,
      layerSizes: "0",
      backgroundLayerSizes: "100MB, 1GB",
      mutableSegmentRows: 0,
    });

    assert.deepStrictEqual(
      statements[1],
      `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ("id",(("description")::pdb.simple),"embedding" pdb.vector_l2_ops) WITH (training_sample_ratio=0.01, target_leaf_size=32, partition_by='embedding', target_segment_count=8, quantization='0', layer_sizes='0', background_layer_sizes='100MB, 1GB', mutable_segment_rows=0);`,
    );

    await runStatements(statements);
  });

  it("generates and runs vector index SQL with a single build option", async () => {
    const statements = await generateVectorIndexStatements({
      trainingSampleRatio: 0.5,
    });

    assert.deepStrictEqual(
      statements[1],
      `CREATE INDEX "indexing_test_products_idx" ON "indexing_test_products" USING paradedb ("id",(("description")::pdb.simple),"embedding" pdb.vector_l2_ops) WITH (training_sample_ratio=0.5);`,
    );

    await runStatements(statements);
  });

  it(
    "applies a paradedb index with drizzle-kit push",
    { timeout: 60_000 },
    async () => {
      const tempDir = await mkdtemp(
        join(dirname(fileURLToPath(import.meta.url)), "drizzle-kit-"),
      );

      await writeFile(
        join(tempDir, "schema.ts"),
        `import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { indexing, tokenizer } from "../../src/index";

export const products = pgTable("drizzle_kit_products", {
  id: integer("id").primaryKey(),
  description: text("description"),
  category: text("category"),
}, (table) => [
  indexing.paradedbIndex("drizzle_kit_products_idx").on(
    table.id,
    indexing.paradedbField(table.description, tokenizer.simple()),
    table.category,
  ),
]);
`,
      );

      await writeFile(
        join(tempDir, "drizzle.config.ts"),
        `import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres",
  },
  schemaFilter: "public",
  tablesFilter: "drizzle_kit_products",
});
`,
      );

      await db.execute(sql.raw("DROP TABLE IF EXISTS drizzle_kit_products"));

      try {
        await promisify(execFile)(
          process.execPath,
          [
            join(
              dirname(fileURLToPath(import.meta.url)),
              "..",
              "node_modules",
              "drizzle-kit",
              "bin.js",
            ),
            "push",
            "--config",
            "drizzle.config.ts",
            "--force",
          ],
          // drizzle-kit transpiles the schema; exclude its transformed copies from coverage.
          { cwd: tempDir, env: { ...process.env, NODE_V8_COVERAGE: "" } },
        );

        const indexes = await client`
          SELECT indexdef
          FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'drizzle_kit_products'
            AND indexname = 'drizzle_kit_products_idx'
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.indexdef),
          [
            "CREATE INDEX drizzle_kit_products_idx ON public.drizzle_kit_products USING paradedb (id, ((description)::pdb.simple), category)",
          ],
        );

        await db.execute(
          sql.raw(`
          INSERT INTO drizzle_kit_products (id, description, category)
          VALUES (1, 'comfortable running shoes', 'footwear')
        `),
        );

        const results = await client`
          SELECT id
          FROM drizzle_kit_products
          WHERE description &&& 'running'
        `;

        assert.deepStrictEqual(
          results.map((row) => row.id),
          [1],
        );
      } finally {
        await db.execute(sql.raw("DROP TABLE IF EXISTS drizzle_kit_products"));
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );
});

async function generateVectorIndexStatements(
  options: indexing.ParadedbIndexOptions = {},
  metric?: indexing.VectorMetric,
  vectorColumn:
    typeof indexing.vector | typeof indexing.pgvector = indexing.vector,
): Promise<string[]> {
  const products = pgTable(
    "indexing_test_products",
    {
      id: integer("id").notNull(),
      description: text("description"),
      embedding: vectorColumn("embedding", { dimensions: 3 }),
    },
    (table) => [
      indexing
        .paradedbIndex("indexing_test_products_idx", options)
        .on(
          table.id,
          indexing.paradedbField(table.description, tokenizer.simple()),
          indexing.vectorField(table.embedding, metric),
        ),
    ],
  );

  const prev = await generateDrizzleJson({});
  const cur = await generateDrizzleJson({ products });
  return generateMigration(prev, cur);
}

async function runStatements(
  statements: string[],
  verify?: () => Promise<void>,
) {
  await db.execute(sql.raw(`DROP TABLE IF EXISTS indexing_test_products`));

  try {
    for (const statement of statements) {
      await client.unsafe(statement);
    }
    await verify?.();
  } finally {
    await db.execute(sql.raw(`DROP TABLE IF EXISTS indexing_test_products`));
  }
}

async function withPgSearchOnlyDatabase(
  run: (testClient: typeof client) => Promise<void>,
) {
  const name = `native_vector_${randomUUID()}`;
  await client`CREATE DATABASE ${client(name)} TEMPLATE template0`;
  const testClient = postgres(connectionString, { database: name });
  try {
    await testClient`CREATE EXTENSION pg_search`;
    const installed =
      await testClient`SELECT 1 FROM pg_extension WHERE extname = 'vector'`;
    assert.equal(installed.length, 0);
    await run(testClient);
  } finally {
    try {
      await testClient.end();
    } finally {
      await client`DROP DATABASE ${client(name)}`;
    }
  }
}
