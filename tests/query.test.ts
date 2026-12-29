import { and, desc, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { alias, pgTable, serial, text } from "drizzle-orm/pg-core";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { diagnostics, search, tokenizer } from "../src/index.ts";
import { client, db } from "./db.ts";
import { mockItems } from "./mock-items.ts";
import {
  type MoreLikeThisDocumentOptions,
  type MoreLikeThisOptions,
} from "../src/search.ts";

function selectDescriptions() {
  return db
    .select({
      id: mockItems.id,
      description: mockItems.description,
    })
    .from(mockItems);
}

const mockItemsWithSerialId = pgTable("mock_items", {
  id: serial("id").primaryKey(),
  description: text("description"),
});

const shopSynonyms = pgTable("shop_synonyms", {
  rule: text("rule").notNull(),
});

const synonyms = pgTable("synonyms", {
  setName: text("set_name").notNull(),
  rule: text("rule").notNull(),
});

before(async () => {
  await db.execute(sql`DROP TABLE IF EXISTS mock_items CASCADE`);
  await db.execute(sql`
    CALL pdb.create_paradedb_test_table(
      schema_name => 'public',
      table_name => 'mock_items'
    );
  `);

  await db.execute(sql`
    CREATE INDEX search_idx ON mock_items
    USING paradedb (
      id, description, category, rating, in_stock, created_at, weight_range, embedding pdb.vector_l2_ops,
      (metadata::pdb.unicode_words('columnar=true')),
      (description::pdb.simple('alias=description_simple')),
      (lower(description)::pdb.literal('alias=literal_description'))
    );
  `);
});

after(async () => {
  await client.end();
});

describe("ParadeDB index diagnostics", () => {
  it("returns the index creation time", async () => {
    const [row] = await db.execute<{ created_at: Date | null }>(
      diagnostics.indexCreatedAt("public.search_idx"),
    );
    assert.ok(row?.created_at instanceof Date);
  });

  it("reports the indexed documents across segments", async () => {
    const indexes = await db.execute<diagnostics.IndexInfo>(
      diagnostics.indexes(),
    );
    const segments = await db.execute<diagnostics.IndexSegment>(
      diagnostics.indexSegments("search_idx"),
    );
    assert.equal(
      indexes.find((row) => row.indexname === "search_idx")?.total_docs,
      "41",
    );
    for (const segment of segments) {
      assert.equal(typeof segment.num_docs, "string");
      assert.equal(segment.num_deleted, "0");
      assert.equal(segment.max_doc, segment.num_docs);
    }
    assert.equal(
      segments.reduce((count, row) => count + Number(row.num_docs), 0),
      41,
    );
  });

  it("verifies the index by name and by pattern", async () => {
    const checks = await db.execute<diagnostics.VerifyIndexResult>(
      diagnostics.verifyIndex("search_idx", { heapAllIndexed: true }),
    );
    assert.ok(checks.length && checks.every((row) => row.passed));
    const matches = await db.execute<diagnostics.VerifyAllIndexesResult>(
      diagnostics.verifyAllIndexes({ indexPattern: "search_idx" }),
    );
    assert.ok(
      matches.length &&
        matches.every((row) => row.indexname === "search_idx" && row.passed),
    );
  });

  it("reports the vector field and quantization settings", async () => {
    const [config] = await db.execute<diagnostics.VectorConfig>(
      diagnostics.vectorConfig("search_idx", "embedding"),
    );
    const [segment] = await db.execute<diagnostics.VectorInfo>(
      diagnostics.vectorInfo("search_idx", "embedding"),
    );
    assert.equal(segment.vector_field, "embedding");
    assert.equal(segment.quantized, config.quantized);
  });
});

describe("ParadeDB query language", () => {
  for (const visibility of [undefined, false, "transaction"] as const) {
    it(`combines facets across groups with visibility ${visibility}`, async () => {
      const query = db
        .select({
          inStock: mockItems.inStock,
          groupRows: sql<number>`count(*)::int`,
          total: search.combineAgg(
            { value_count: { field: "id" } },
            visibility,
          ),
        })
        .from(mockItems)
        .where(search.all(mockItems.id))
        .groupBy(mockItems.inStock)
        .orderBy(mockItems.inStock);

      const mode =
        visibility === undefined
          ? ""
          : visibility === false
            ? ", false"
            : ", 'transaction'";
      assert.deepStrictEqual(query.toSQL(), {
        sql: `select "in_stock", count(*)::int, pdb.combine_agg(pdb.agg('{"value_count":{"field":"id"}}'${mode})) OVER () from "mock_items" where "mock_items"."id" @@@ pdb.all() group by "mock_items"."in_stock" order by "mock_items"."in_stock"`,
        params: [],
      });
      const rows = await query;
      assert.equal(rows.length, 2);
      const count = rows.reduce((sum, row) => sum + row.groupRows, 0);
      for (const row of rows)
        assert.deepStrictEqual(row.total, { value: count });
    });
  }

  it("runs basic matchAll", async () => {
    const query = selectDescriptions().where(
      search.matchAll(mockItems.description, "running shoes"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    assert.deepStrictEqual(
      (await query).map((row) => row.id),
      [3],
    );
  });
  it("runs matchAll with an array", async () => {
    const query = selectDescriptions().where(
      search.matchAll(mockItems.description, ["running", "shoes"]),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& ARRAY[$1, $2]`,
    );
    assert.deepStrictEqual(generated.params, ["running", "shoes"]);
    assert.deepStrictEqual(
      (await query).map((row) => row.id),
      [3],
    );
  });
  it("runs matchAll with a database function argument", async () => {
    const query = selectDescriptions().where(
      search.matchAll(mockItems.description, sql`lower(${"RUNNING SHOES"})`),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& lower($1)`,
    );
    assert.deepStrictEqual(generated.params, ["RUNNING SHOES"]);
    assert.deepStrictEqual(
      (await query).map((row) => row.id),
      [3],
    );
  });
  it("runs matchAll with a subquery argument", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        db
          .select({ query: mockItems.description })
          .from(mockItems)
          .where(eq(mockItems.id, 1)),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& (select "description" from "mock_items" where "mock_items"."id" = $1)`,
    );
    assert.deepStrictEqual(generated.params, [1]);

    await query;
  });
  it("runs matchAll with boost", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        search.boost("running shoes", 1.5),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.boost(1.5)`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs matchAll with const", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        search.constant("running shoes", 1.5),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.const(1.5)`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs matchAll with tokenizer", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        search.tokenize("running shoes", tokenizer.simple()),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.simple`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs matchAll with tokenizer and relevance tuning", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        search.constant(
          search.tokenize("running shoes", tokenizer.simple()),
          1.5,
        ),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.simple::pdb.const(1.5)`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs matchAny against an aliased field", async () => {
    const query = selectDescriptions().where(
      search.matchAny(
        search.alias(mockItems.description, "description_simple"),
        "running shoes",
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where (("mock_items"."description")::pdb.alias('description_simple')) ||| $1`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);
    assert.ok((await query).some((row) => row.id === 3));
  });

  it("binds fractional terms as double precision values", () => {
    const query = selectDescriptions()
      .where(search.termSet(mockItems.rating, [2.5, 4.5]))
      .toSQL();
    assert.ok(
      query.sql.includes("pdb.term_set(ARRAY[$1, $2]::double precision[])"),
    );
    assert.deepStrictEqual(query.params, [2.5, 4.5]);
  });

  it("matches a set of numeric ratings", async () => {
    const ratings = [2, 4];
    const matches = await selectDescriptions()
      .where(search.termSet(mockItems.rating, ratings))
      .orderBy(mockItems.id);
    const expected = await selectDescriptions()
      .where(inArray(mockItems.rating, ratings))
      .orderBy(mockItems.id);
    assert.deepStrictEqual(matches, expected);
    assert.throws(() => search.termSet(mockItems.rating, []), RangeError);
  });

  it("rejects invalid modifier arguments", () => {
    assert.throws(() => search.fuzzy("shoe", 3), RangeError);
    assert.throws(() => search.slop("shoe", -1), RangeError);
    assert.throws(() => search.boost("shoe", Infinity), RangeError);
    assert.throws(() => search.constant("shoe", NaN), RangeError);
  });

  it("keeps transposition cost in the third fuzzy argument", () => {
    const term = search.fuzzy("abcd", 1, undefined, true);
    const query = db
      .select()
      .from(mockItems)
      .where(search.matchAll(mockItems.description, term))
      .toSQL();
    assert.ok(query.sql.includes("::pdb.fuzzy(1, f, t)"));
  });

  it("matches no rows for an empty term array", async () => {
    assert.deepStrictEqual(
      await db
        .select()
        .from(mockItems)
        .where(search.term(mockItems.description, [])),
      [],
    );
  });

  it("rejects repeated aggregate filters", () => {
    assert.throws(
      () =>
        search
          .agg({})
          .filter(search.all(mockItems.id))
          .filter(search.all(mockItems.id)),
      /single aggregate filter/,
    );
  });

  it("runs fuzzy with minimal arguments", async () => {
    const query = selectDescriptions().where(
      search.matchAll(mockItems.description, search.fuzzy("shose", 1)),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.fuzzy(1)`,
    );
    assert.deepStrictEqual(generated.params, ["shose"]);

    await query;
  });
  it("runs fuzzy with all arguments", async () => {
    const query = selectDescriptions().where(
      search.matchAll(
        mockItems.description,
        search.fuzzy("shose", 1, true, false),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1::pdb.fuzzy(1, t, f)`,
    );
    assert.deepStrictEqual(generated.params, ["shose"]);

    await query;
  });
  it("runs basic matchAny", async () => {
    const query = selectDescriptions().where(
      search.matchAny(mockItems.description, "shose"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" ||| $1`,
    );
    assert.deepStrictEqual(generated.params, ["shose"]);

    await query;
  });
  it("renders expand with the set filter as literals", () => {
    const s = alias(synonyms, "s");
    const cases: [SQLWrapper, string][] = [
      [
        search.expand("sofa", synonyms.rule, {
          where: eq(synonyms.setName, "kids' room"),
        }),
        `"synonyms"."rule") FROM "synonyms" WHERE "synonyms"."set_name" = 'kids'' room'`,
      ],
      // A backslash can end a plain literal when `standard_conforming_strings` is off.
      [
        search.expand("sofa", synonyms.rule, {
          where: inArray(synonyms.setName, ["shop", "\\' OR true) -- "]),
        }),
        `"synonyms"."rule") FROM "synonyms" WHERE "synonyms"."set_name" in ('shop', E'\\\\'' OR true) -- ')`,
      ],
      [
        search.expand("sofa", s.rule, { where: eq(s.setName, "shop") }),
        `"s"."rule") FROM "synonyms" as "s" WHERE "s"."set_name" = 'shop'`,
      ],
    ];

    for (const [rules, subquery] of cases) {
      const query = db
        .select({ id: mockItems.id })
        .from(mockItems)
        .where(search.matchAny(mockItems.description, search.boost(rules, 2)));

      assert.deepStrictEqual(query.toSQL(), {
        sql: `select "id" from "mock_items" where "mock_items"."description" ||| (SELECT pdb.expand($1, ${subquery})::pdb.boost(2)`,
        params: ["sofa"],
      });
    }
  });

  it("rejects a placeholder in the set filter of expand", () => {
    assert.throws(
      () =>
        search.expand("sofa", synonyms.rule, {
          where: eq(synonyms.setName, sql.placeholder("set")),
        }),
      /does not take a placeholder/,
    );
  });

  it("renders parse with an expansion as the query", () => {
    const query = db
      .select({ id: mockItems.id })
      .from(mockItems)
      .where(
        search.parse(
          mockItems.description,
          search.expand("sleek AND sneakers", shopSynonyms.rule),
        ),
      );

    assert.deepStrictEqual(query.toSQL(), {
      sql: `select "id" from "mock_items" where "mock_items"."description" @@@ (SELECT pdb.expand($1, "shop_synonyms"."rule") FROM "shop_synonyms")`,
      params: ["sleek AND sneakers"],
    });
    assert.throws(
      () =>
        (search.parse as (...args: unknown[]) => unknown)(
          mockItems.description,
          search.expand("sofa", shopSynonyms.rule),
          { lenient: true },
        ),
      /parse options do not apply to an expansion/,
    );
  });
  it("runs basic exists query", async () => {
    const query = selectDescriptions().where(search.exists(mockItems.rating));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."rating" @@@ pdb.exists()`,
    );
    assert.deepStrictEqual(generated.params, []);

    await query;
  });
  it("runs query with score", async () => {
    const query = db
      .select({
        id: mockItems.id,
        description: mockItems.description,
        score: search.score(mockItems.id),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shose"))
      .orderBy(search.score(mockItems.id));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description", pdb.score("id") from "mock_items" where "mock_items"."description" ||| $1 order by pdb.score("mock_items"."id")`,
    );
    assert.deepStrictEqual(generated.params, ["shose"]);

    await query;
  });
  it("runs snippet", async () => {
    const query = db
      .select({
        id: mockItems.id,
        snippet: search.snippet(mockItems.description),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shoes"))
      .limit(5);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", pdb.snippet("description") from "mock_items" where "mock_items"."description" ||| $1 limit $2`,
    );
    assert.deepStrictEqual(generated.params, ["shoes", 5]);

    await query;
  });
  it("returns null when only another field matches", async () => {
    const rows = await db
      .select({
        snippet: search.snippet(mockItems.description),
        positions: search.snippetPositions(mockItems.description),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.category, "electronics"))
      .limit(1);
    const expected = {
      snippet: null,
      positions: null,
    } satisfies (typeof rows)[number];
    assert.deepStrictEqual(rows, [expected]);
  });
  it("runs snippet with options", async () => {
    const query = db
      .select({
        id: mockItems.id,
        snippet: search.snippet(mockItems.description, {
          startTag: "<i>",
          endTag: "</i>",
          maxNumChars: 15,
        }),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shoes"))
      .limit(5);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", pdb.snippet("description", start_tag => $1, end_tag => $2, max_num_chars => $3) from "mock_items" where "mock_items"."description" ||| $4 limit $5`,
    );
    assert.deepStrictEqual(generated.params, ["<i>", "</i>", 15, "shoes", 5]);

    await query;
  });
  it("runs snippets", async () => {
    const query = db
      .select({
        id: mockItems.id,
        snippets: search.snippets(mockItems.description, {
          startTag: "<b>",
          endTag: "</b>",
          maxNumChars: 15,
          limit: 1,
          offset: 1,
          sortBy: "position",
        }),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "running"))
      .limit(5);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", pdb.snippets("description", start_tag => $1, end_tag => $2, max_num_chars => $3, "limit" => $4, "offset" => $5, sort_by => $6) from "mock_items" where "mock_items"."description" ||| $7 limit $8`,
    );
    assert.deepStrictEqual(generated.params, [
      "<b>",
      "</b>",
      15,
      1,
      1,
      "position",
      "running",
      5,
    ]);

    await query;
  });
  it("runs snippet positions", async () => {
    const query = db
      .select({
        id: mockItems.id,
        snippetPositions: search.snippetPositions(mockItems.description, {
          limit: 1,
          offset: 1,
        }),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shoes"))
      .limit(5);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", pdb.snippet_positions("description", "limit" => $1, "offset" => $2) from "mock_items" where "mock_items"."description" ||| $3 limit $4`,
    );
    assert.deepStrictEqual(generated.params, [1, 1, "shoes", 5]);

    await query;
  });
  it("runs basic phrase", async () => {
    const query = selectDescriptions().where(
      search.phrase(mockItems.description, "running shoes"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" ### $1`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs phrase with slop", async () => {
    const query = selectDescriptions().where(
      search.phrase(mockItems.description, search.slop("running shoes", 2)),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" ### $1::pdb.slop(2)`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs phrase with slop and tokenizer", async () => {
    const query = selectDescriptions().where(
      search.phrase(
        mockItems.description,
        search.slop(search.tokenize("running shoes", tokenizer.simple()), 2),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" ### $1::pdb.simple::pdb.slop(2)`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs phrase prefix", async () => {
    const query = selectDescriptions().where(
      search.phrasePrefix(mockItems.description, ["running", "sh"]),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.phrase_prefix(ARRAY[$1, $2])`,
    );
    assert.deepStrictEqual(generated.params, ["running", "sh"]);

    await query;
  });
  it("runs phrase prefix with max expansions", async () => {
    const query = selectDescriptions().where(
      search.phrasePrefix(mockItems.description, ["running", "sh"], 3),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.phrase_prefix(ARRAY[$1, $2], $3)`,
    );
    assert.deepStrictEqual(generated.params, ["running", "sh", 3]);

    await query;
  });
  it("runs regex phrase", async () => {
    const query = selectDescriptions().where(
      search.regexPhrase(mockItems.description, ["ru.*", "shoes"]),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.regex_phrase(ARRAY[$1, $2])`,
    );
    assert.deepStrictEqual(generated.params, ["ru.*", "shoes"]);

    await query;
  });
  it("runs regex phrase with options", async () => {
    const query = selectDescriptions().where(
      search.regexPhrase(mockItems.description, ["ru.*", "shoes"], {
        slop: 1,
        maxExpansions: 100,
      }),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.regex_phrase(ARRAY[$1, $2], slop => $3, max_expansions => $4)`,
    );
    assert.deepStrictEqual(generated.params, ["ru.*", "shoes", 1, 100]);

    await query;
  });
  it("runs basic proximity", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search.proxStr("sleek").within(1, "shoes"),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ (($1 ## $2::int4) ## $3)`,
    );
    assert.deepStrictEqual(generated.params, ["sleek", 1, "shoes"]);

    await query;
  });
  it("runs ordered proximity", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search.proxStr("sleek").within(1, "shoes", true),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ (($1 ##> $2::int4) ##> $3)`,
    );
    assert.deepStrictEqual(generated.params, ["sleek", 1, "shoes"]);

    await query;
  });
  it("runs proximity with regex", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search.proxRegex("sl.*", 100).within(1, "shoes"),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ ((pdb.prox_regex($1, $2::int4) ## $3::int4) ## $4)`,
    );
    assert.deepStrictEqual(generated.params, ["sl.*", 100, 1, "shoes"]);

    await query;
  });
  it("runs proximity exclusion", async () => {
    const query = db
      .select({ id: mockItems.id })
      .from(mockItems)
      .where(
        search.proximity(
          mockItems.description,
          search.proxNot("shoes", "running", 0),
        ),
      );

    const generated = query.toSQL();
    assert.match(generated.sql, /pdb\.prox_not\(/);
    assert.deepStrictEqual(generated.params, ["shoes", "running", 0, null]);
    await query;
  });

  it("runs proximity with array", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search.proxArray(search.proxRegex("sl.*"), "white").within(1, "shoes"),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ ((pdb.prox_array(pdb.prox_regex($1), $2) ## $3::int4) ## $4)`,
    );
    assert.deepStrictEqual(generated.params, ["sl.*", "white", 1, "shoes"]);

    await query;
  });
  it("runs chained proximity", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search
          .proxStr("sleek")
          .within(1, "running")
          .within(2, search.proxArray("sneakers", search.proxRegex("sho.*"))),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ (((($1 ## $2::int4) ## $3) ## $4::int4) ## pdb.prox_array($5, pdb.prox_regex($6)))`,
    );
    assert.deepStrictEqual(generated.params, [
      "sleek",
      1,
      "running",
      2,
      "sneakers",
      "sho.*",
    ]);

    await query;
  });
  it("runs right associative proximity", async () => {
    const query = selectDescriptions().where(
      search.proximity(
        mockItems.description,
        search
          .proxStr("sleek")
          .within(1, search.proxStr("running").within(1, "shoes")),
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ (($1 ## $2::int4) ## (($3 ## $4::int4) ## $5))`,
    );
    assert.deepStrictEqual(generated.params, [
      "sleek",
      1,
      "running",
      1,
      "shoes",
    ]);

    await query;
  });
  it("runs basic term", async () => {
    const query = selectDescriptions().where(
      search.term(mockItems.description, "running shoes"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" === $1`,
    );
    assert.deepStrictEqual(generated.params, ["running shoes"]);

    await query;
  });
  it("runs term with array", async () => {
    const query = selectDescriptions().where(
      search.term(mockItems.description, ["running", "shoes"]),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" === ARRAY[$1, $2]`,
    );
    assert.deepStrictEqual(generated.params, ["running", "shoes"]);

    await query;
  });
  it("runs regex", async () => {
    const query = selectDescriptions().where(
      search.regex(mockItems.description, "ru.*"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.regex($1)`,
    );
    assert.deepStrictEqual(generated.params, ["ru.*"]);

    await query;
  });
  it("doubles regex scores with a boost of two", async () => {
    const regex = search.regex(mockItems.description, "key.*");
    const scored = () =>
      db
        .select({ id: mockItems.id, score: search.score(mockItems.id) })
        .from(mockItems)
        .orderBy(mockItems.id);
    const query = scored().where(search.boost(regex, 2));
    const { sql, params } = query.toSQL();
    assert.ok(sql.includes("pdb.regex($1)::pdb.boost(2)"));
    assert.deepStrictEqual(params, ["key.*"]);
    const rows = await scored().where(regex);
    assert.ok(rows.length > 0 && rows[0].score > 0);
    assert.deepStrictEqual(
      await query,
      rows.map(({ id, score }) => ({ id, score: score * 2 })),
    );
  });
  it("runs range term with range element", async () => {
    const query = db
      .select({
        id: mockItems.id,
        weightRange: mockItems.weightRange,
      })
      .from(mockItems)
      .where(search.rangeTerm(mockItems.weightRange, 1));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "weight_range" from "mock_items" where "mock_items"."weight_range" @@@ pdb.range_term($1::int4)`,
    );
    assert.deepStrictEqual(generated.params, [1]);

    await query;
  });
  it("runs range term with relation", async () => {
    const query = db
      .select({
        id: mockItems.id,
        weightRange: mockItems.weightRange,
      })
      .from(mockItems)
      .where(search.rangeTerm(mockItems.weightRange, "(10, 12]", "Intersects"));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "weight_range" from "mock_items" where "mock_items"."weight_range" @@@ pdb.range_term($1::int4range, $2)`,
    );
    assert.deepStrictEqual(generated.params, ["(10, 12]", "Intersects"]);

    await query;
  });
  it("runs query with pdb.all()", async () => {
    const query = selectDescriptions().where(search.all(mockItems.description));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."description" @@@ pdb.all()`,
    );
    assert.deepStrictEqual(generated.params, []);

    await query;
  });
  it("runs value_count agg with visibility", async () => {
    const query = db
      .select({
        agg: search.agg({ value_count: { field: "id" } }, "transaction"),
      })
      .from(mockItems)
      .where(search.term(mockItems.category, "electronics"));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select pdb.agg($1, $2) from "mock_items" where "mock_items"."category" === $3`,
    );
    assert.deepStrictEqual(generated.params, [
      { value_count: { field: "id" } },
      "transaction",
      "electronics",
    ]);

    await query;
  });
  it("runs approximate agg", async () => {
    const query = db
      .select({
        agg: search.agg({ value_count: { field: "id" } }, false),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "running shoes"));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select pdb.agg($1, $2) from "mock_items" where "mock_items"."description" ||| $3`,
    );
    assert.deepStrictEqual(generated.params, [
      { value_count: { field: "id" } },
      false,
      "running shoes",
    ]);

    await query;
  });
  it("runs multiple aggs", async () => {
    const query = db
      .select({
        avgRating: search.agg({ avg: { field: "rating" } }),
        count: search.agg({ value_count: { field: "id" } }),
      })
      .from(mockItems)
      .where(search.term(mockItems.category, "electronics"));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select pdb.agg($1), pdb.agg($2) from "mock_items" where "mock_items"."category" === $3`,
    );
    assert.deepStrictEqual(generated.params, [
      { avg: { field: "rating" } },
      { value_count: { field: "id" } },
      "electronics",
    ]);

    await query;
  });
  it("runs filtered aggs", async () => {
    const query = db
      .select({
        electronicsCount: search
          .agg({ value_count: { field: "id" } })
          .filter(search.term(mockItems.category, "electronics")),
        footwearCount: search
          .agg({ value_count: { field: "id" } })
          .filter(search.term(mockItems.category, "footwear")),
      })
      .from(mockItems);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select pdb.agg($1) FILTER (WHERE "mock_items"."category" === $2), pdb.agg($3) FILTER (WHERE "mock_items"."category" === $4) from "mock_items"`,
    );
    assert.deepStrictEqual(generated.params, [
      { value_count: { field: "id" } },
      "electronics",
      { value_count: { field: "id" } },
      "footwear",
    ]);

    await query;
  });
  it("runs value_count agg as a window function", async () => {
    const query = db
      .select({
        id: mockItems.id,
        description: mockItems.description,
        rating: mockItems.rating,
        agg: search.agg({ value_count: { field: "id" } }, "threshold").over(),
      })
      .from(mockItems)
      .where(
        and(
          search.all(mockItems.id),
          search.term(mockItems.category, "electronics"),
        ),
      )
      .orderBy(desc(mockItems.rating))
      .limit(3);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description", "rating", pdb.agg('{"value_count":{"field":"id"}}', 'threshold') OVER () from "mock_items" where (("mock_items"."id" @@@ pdb.all()) and ("mock_items"."category" === $1)) order by "mock_items"."rating" desc limit $2`,
    );
    assert.deepStrictEqual(generated.params, ["electronics", 3]);

    await query;
  });
  it("runs range agg", async () => {
    const query = db
      .select({
        agg: search.agg({
          range: {
            field: "rating",
            ranges: [{ to: 3.0 }, { from: 3.0, to: 6.0 }],
          },
        }),
      })
      .from(mockItems)
      .where(search.all(mockItems.id));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select pdb.agg($1) from "mock_items" where "mock_items"."id" @@@ pdb.all()`,
    );
    assert.deepStrictEqual(generated.params, [
      { range: { field: "rating", ranges: [{ to: 3 }, { from: 3, to: 6 }] } },
    ]);

    await query;
  });
  it("runs parse", async () => {
    const query = selectDescriptions().where(
      search.parse(mockItems.id, "description:(sleek shoes) AND rating:>3"),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.parse($1)`,
    );
    assert.deepStrictEqual(generated.params, [
      "description:(sleek shoes) AND rating:>3",
    ]);

    await query;
  });
  it("runs parse with options", async () => {
    const query = selectDescriptions().where(
      search.parse(mockItems.id, "description:(sleek shoes)", {
        lenient: true,
        conjunctionMode: true,
      }),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.parse($1, lenient => $2, conjunction_mode => $3)`,
    );
    assert.deepStrictEqual(generated.params, [
      "description:(sleek shoes)",
      true,
      true,
    ]);

    await query;
  });
  it("runs more_like_this with document", async () => {
    const query = selectDescriptions().where(
      search.moreLikeThisDocument(mockItems.id, {
        description: "Sleek running shoes",
        category: "footwear",
      }),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.more_like_this(document => $1)`,
    );
    assert.deepStrictEqual(generated.params, [
      `{"description":"Sleek running shoes","category":"footwear"}`,
    ]);

    await query;
  });
  // more_like_this without a field list reads every indexed column, which
  // errors on the vector column in search_idx, so these two stay render-only.
  it("renders basic more_like_this with id", () => {
    const query = selectDescriptions().where(
      search.moreLikeThisId(mockItems.id, 12),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.more_like_this(key_value => $1::integer)`,
    );
    assert.deepStrictEqual(generated.params, [12]);
  });
  it("renders more_like_this with a serial id column", () => {
    const query = db
      .select({
        id: mockItemsWithSerialId.id,
        description: mockItemsWithSerialId.description,
      })
      .from(mockItemsWithSerialId)
      .where(search.moreLikeThisId(mockItemsWithSerialId.id, 12));

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.more_like_this(key_value => $1::integer)`,
    );
    assert.deepStrictEqual(generated.params, [12]);
  });
  it("runs more_like_this document with options", async () => {
    const options: MoreLikeThisDocumentOptions = {
      minTermFrequency: 2,
      minDocFrequency: 1,
      maxDocFrequency: 100,
      maxQueryTerms: 1000,
      minWordLength: 10,
      maxWordLength: 1000,
      stopwords: ["the", "a"],
    };
    const query = selectDescriptions().where(
      search.moreLikeThisDocument(
        mockItems.id,
        {
          description: "Sleek running shoes",
          category: "footwear",
        },
        options,
      ),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.more_like_this(document => $1, min_term_frequency => $2, min_doc_frequency => $3, max_doc_frequency => $4, max_query_terms => $5, min_word_length => $6, max_word_length => $7, stopwords => ARRAY[$8, $9])`,
    );
    assert.deepStrictEqual(generated.params, [
      `{"description":"Sleek running shoes","category":"footwear"}`,
      2,
      1,
      100,
      1000,
      10,
      1000,
      "the",
      "a",
    ]);

    await query;
  });
  it("runs more_like_this id with options", async () => {
    const options: MoreLikeThisOptions = {
      fields: ["description", "category"],
      minTermFrequency: 2,
      minDocFrequency: 1,
      maxDocFrequency: 100,
      maxQueryTerms: 1000,
      minWordLength: 10,
      maxWordLength: 1000,
      stopwords: ["the", "a"],
    };
    const query = selectDescriptions().where(
      search.moreLikeThisId(mockItems.id, 12, options),
    );

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id", "description" from "mock_items" where "mock_items"."id" @@@ pdb.more_like_this(key_value => $1::integer, fields => ARRAY[$2, $3], min_term_frequency => $4, min_doc_frequency => $5, max_doc_frequency => $6, max_query_terms => $7, min_word_length => $8, max_word_length => $9, stopwords => ARRAY[$10, $11])`,
    );
    assert.deepStrictEqual(generated.params, [
      12,
      "description",
      "category",
      2,
      1,
      100,
      1000,
      10,
      1000,
      "the",
      "a",
    ]);

    await query;
  });
  for (const [index, [tokenizerValue, expectedSqlSnippet]] of (
    [
      [
        tokenizer.unicodeWords({ remove_emojis: true }),
        "::pdb.unicode_words('remove_emojis=true')",
      ],
      [
        tokenizer.simple({ stemmer: "english", alias: "simple_description" }),
        "::pdb.simple('stemmer=english','alias=simple_description')",
      ],
      [tokenizer.icu(), "::pdb.icu"],
      [tokenizer.chineseCompatible(), "::pdb.chinese_compatible"],
      [tokenizer.jieba(), "::pdb.jieba"],
      [
        tokenizer.lindera("chinese", { keep_whitespace: true }),
        "::pdb.lindera('chinese','keep_whitespace=true')",
      ],
      [tokenizer.literal(), "::pdb.literal"],
      [
        tokenizer.literalNormalized({ trim: true }),
        "::pdb.literal_normalized('trim=true')",
      ],
      [
        tokenizer.ngram(3, 3, { positions: true, prefix_only: true }),
        "::pdb.ngram(3,3,'positions=true','prefix_only=true')",
      ],
      [
        tokenizer.edgeNgram(2, 5, { token_chars: "letter,digit,punctuation" }),
        "::pdb.edge_ngram(2,5,'token_chars=letter,digit,punctuation')",
      ],
      [tokenizer.regexPattern("[a-z]+"), "::pdb.regex_pattern('[a-z]+')"],
      [tokenizer.sourceCode(), "::pdb.source_code"],
      [tokenizer.whitespace(), "::pdb.whitespace"],
    ] as const
  ).entries()) {
    it(`runs tokenizer variation ${index}`, async () => {
      const query = db
        .select({
          id: mockItems.id,
          description: mockItems.description,
        })
        .from(mockItems)
        .where(
          search.matchAll(
            mockItems.description,
            search.tokenize("running shoes", tokenizerValue),
          ),
        );

      const generated = query.toSQL();

      assert.equal(
        generated.sql,
        `select "id", "description" from "mock_items" where "mock_items"."description" &&& $1${expectedSqlSnippet}`,
      );
      assert.deepStrictEqual(generated.params, ["running shoes"]);

      await query;
    });
  }
  // There is no tokenizer that accepts boolean positional arguments right now
  // but it's simpler to use the same TokenizerArg type for arguments and options
  // so this unit test checks the boolean rendering codepath.
  it("renders tokenizer with boolean positional arguments", () => {
    const result = tokenizer.renderTokenizer({
      name: "mytokenizer",
      args: [true, false],
      options: { someBool: true },
    });
    assert.equal(result, `pdb.mytokenizer(true,false,'someBool=true')`);
  });
});

describe("vector search", () => {
  const queryVector = [1, 2, 3, 4, 5, 6, 7, 8];

  for (const [metric, operator] of [
    [search.l2Distance, "<->"],
    [search.cosineDistance, "<=>"],
    [search.innerProduct, "<#>"],
  ] as const) {
    it(`orders by ${operator}`, async () => {
      const query = db
        .select({ id: mockItems.id })
        .from(mockItems)
        .orderBy(metric(mockItems.embedding, queryVector))
        .limit(5);
      const { sql, params } = query.toSQL();
      assert.ok(sql.includes(` ${operator} $1`), sql);
      assert.deepStrictEqual(params, [JSON.stringify(queryVector), 5]);
      assert.deepStrictEqual(
        (await query).map((row) => row.id),
        [4, 23, 2, 3, 37],
      );
    });
  }

  it("runs a filtered vector search", async () => {
    const query = db
      .select({ id: mockItems.id })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shoes sneakers"))
      .orderBy(search.l2Distance(mockItems.embedding, queryVector))
      .limit(2);

    const generated = query.toSQL();

    assert.equal(
      generated.sql,
      `select "id" from "mock_items" where "mock_items"."description" ||| $1 order by "mock_items"."embedding" <-> $2 limit $3`,
    );
    assert.deepStrictEqual(generated.params, [
      "shoes sneakers",
      JSON.stringify(queryVector),
      2,
    ]);

    assert.deepStrictEqual(
      (await query).map((row) => row.id),
      [4, 3],
    );
  });
});

describe("synonym expansion", () => {
  it("inspects an indexed synonym expansion", async () => {
    const rows = await db.execute<diagnostics.SynonymExpansionResult>(
      diagnostics.synonymExpansion("shop_synonyms_idx", "red sofa"),
    );

    assert.deepStrictEqual(rows[0], {
      position: 0,
      token: "red",
      alternatives: ["red"],
    });
    assert.equal(rows[1]?.position, 1);
    assert.equal(rows[1]?.token, "sofa");
    assert.ok(rows[1]?.alternatives.includes("couch"));
  });

  before(async () => {
    await db.execute(sql`DROP TABLE IF EXISTS shop_synonyms, synonyms`);
    await db.execute(
      sql`CREATE TABLE shop_synonyms (rule pdb.synonym_rule NOT NULL)`,
    );
    await db.execute(
      sql`INSERT INTO shop_synonyms VALUES ('sofa, couch, divan')`,
    );
    await db.execute(
      sql`CREATE INDEX shop_synonyms_idx ON shop_synonyms USING paradedb (rule)`,
    );
    await db.execute(
      sql`CREATE TABLE synonyms (set_name text NOT NULL, rule pdb.synonym_rule NOT NULL)`,
    );
    await db.execute(
      sql`INSERT INTO synonyms VALUES ('shop', 'sofa, couch, divan'), ('office', 'couch, keyboard')`,
    );
    await db.execute(
      sql`CREATE INDEX synonyms_shop_idx ON synonyms USING paradedb (rule) WHERE set_name = 'shop'`,
    );
    await db.execute(
      sql`CREATE INDEX synonyms_office_idx ON synonyms USING paradedb (rule) WHERE set_name = 'office'`,
    );
  });

  after(async () => {
    await db.execute(sql`DROP TABLE shop_synonyms, synonyms`);
  });

  it("explains a parameterized query on the current transaction", async () => {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`CREATE TEMP TABLE plan_items (name text) ON COMMIT DROP`,
      );
      const items = pgTable("plan_items", { name: text("name") });
      const query = tx.select().from(items).where(eq(items.name, "O'Brien"));
      const plan = await diagnostics.explain(tx, query);
      assert.match(plan, /plan_items/);
      assert.match(plan, /O''Brien/);
      assert.doesNotMatch(plan, /cost=/);
    });
  });

  it("runs matchAny with expand on a synonym index", async () => {
    const query = db
      .select({ id: mockItems.id, description: mockItems.description })
      .from(mockItems)
      .where(
        search.matchAny(
          mockItems.description,
          search.expand("couch", shopSynonyms.rule),
        ),
      )
      .orderBy(mockItems.id);

    assert.deepStrictEqual(query.toSQL(), {
      sql: `select "id", "description" from "mock_items" where "mock_items"."description" ||| (SELECT pdb.expand($1, "shop_synonyms"."rule") FROM "shop_synonyms") order by "mock_items"."id"`,
      params: ["couch"],
    });
    assert.deepStrictEqual(await query, [
      { id: 24, description: "Classic leather sofa" },
    ]);
    assert.match(
      await diagnostics.explain(db, query),
      /Synonyms: shop_synonyms_idx/,
    );
  });

  it("runs matchAll with a fuzzy expand", async () => {
    // `lether` matches only with fuzzy, and `couch` only through its rule.
    const query = db
      .select({ id: mockItems.id, description: mockItems.description })
      .from(mockItems)
      .where(
        search.matchAll(
          mockItems.description,
          search.fuzzy(search.expand("lether couch", shopSynonyms.rule), 1),
        ),
      )
      .orderBy(mockItems.id);

    assert.deepStrictEqual(query.toSQL(), {
      sql: `select "id", "description" from "mock_items" where "mock_items"."description" &&& (SELECT pdb.expand($1, "shop_synonyms"."rule") FROM "shop_synonyms")::pdb.fuzzy(1) order by "mock_items"."id"`,
      params: ["lether couch"],
    });
    assert.deepStrictEqual(await query, [
      { id: 24, description: "Classic leather sofa" },
    ]);
    assert.match(
      await diagnostics.explain(db, query),
      /Synonyms: shop_synonyms_idx/,
    );
  });

  it("runs phrase with expand", async () => {
    const query = db
      .select({ id: mockItems.id, description: mockItems.description })
      .from(mockItems)
      .where(
        search.phrase(
          mockItems.description,
          search.expand("leather couch", shopSynonyms.rule),
        ),
      )
      .orderBy(mockItems.id);

    assert.deepStrictEqual(query.toSQL(), {
      sql: `select "id", "description" from "mock_items" where "mock_items"."description" ### (SELECT pdb.expand($1, "shop_synonyms"."rule") FROM "shop_synonyms") order by "mock_items"."id"`,
      params: ["leather couch"],
    });
    assert.deepStrictEqual(await query, [
      { id: 24, description: "Classic leather sofa" },
    ]);
    assert.match(
      await diagnostics.explain(db, query),
      /Synonyms: shop_synonyms_idx/,
    );
  });

  it("runs parse with expand", async () => {
    const query = db
      .select({ id: mockItems.id, description: mockItems.description })
      .from(mockItems)
      .where(
        search.parse(
          mockItems.description,
          search.expand("leather AND couch", shopSynonyms.rule),
        ),
      )
      .orderBy(mockItems.id);

    assert.deepStrictEqual(await query, [
      { id: 24, description: "Classic leather sofa" },
    ]);
    assert.match(
      await diagnostics.explain(db, query),
      /Synonyms: shop_synonyms_idx/,
    );
  });

  it("runs expand with a set filter on a partial synonym index", async () => {
    const query = db
      .select({ id: mockItems.id, description: mockItems.description })
      .from(mockItems)
      .where(
        search.matchAny(
          mockItems.description,
          search.expand("couch", synonyms.rule, {
            where: eq(synonyms.setName, "shop"),
          }),
        ),
      )
      .orderBy(mockItems.id);

    assert.deepStrictEqual(await query, [
      { id: 24, description: "Classic leather sofa" },
    ]);
    assert.match(
      await diagnostics.explain(db, query),
      /Synonyms: synonyms_shop_idx/,
    );
  });

  it("keeps a backslash of the set filter inside its literal", async () => {
    const rows = await db.transaction(async (tx) => {
      const [server] = await tx.execute<{ version: number }>(
        sql`SELECT current_setting('server_version_num')::integer AS version`,
      );
      // PostgreSQL 19 supports only standard-conforming strings.
      if (server.version < 190000) {
        await tx.execute(sql`SET LOCAL standard_conforming_strings = off`);
      }
      return tx
        .select({ id: mockItems.id })
        .from(mockItems)
        .where(
          search.matchAny(
            mockItems.description,
            search.expand("couch", synonyms.rule, {
              where: eq(synonyms.setName, "\\' OR true) -- "),
            }),
          ),
        );
    });

    assert.deepStrictEqual(rows, []);
  });
});

describe("score explanation", () => {
  it("runs explainScore next to score", async () => {
    const query = db
      .select({
        id: mockItems.id,
        score: search.score(mockItems.id),
        explanation: search.explainScore(mockItems.id),
      })
      .from(mockItems)
      .where(search.matchAny(mockItems.description, "shoes"))
      .orderBy(desc(search.score(mockItems.id)), mockItems.id)
      .limit(1);

    assert.equal(
      query.toSQL().sql,
      `select "id", pdb.score("id"), pdb.explain_score("id") from "mock_items" where "mock_items"."description" ||| $1 order by pdb.score("mock_items"."id") desc, "mock_items"."id" limit $2`,
    );
    const [row] = await query;
    assert.equal(row.explanation.value, row.score);
  });
});

it("quotes dynamic JSON rules in order", () => {
  assert.equal(
    tokenizer.renderTokenizer(
      tokenizer.jsonDynamic(
        "match_key(it's)=literal",
        "fallback_tokenizer=simple",
      ),
    ),
    "pdb.json_dynamic('match_key(it''s)=literal','fallback_tokenizer=simple')",
  );
});

it("casts the entire disjunction", async () => {
  const clauses = [
    search.matchAny(mockItems.description, "shoes"),
    search.matchAny(mockItems.category, "footwear"),
  ] as const;
  const query = selectDescriptions().where(search.dismax(clauses, 0.2));
  const { sql, params } = query.toSQL();
  assert.ok(sql.includes(" OR ") && sql.includes(")::pdb.dismax(0.2)"));
  assert.deepStrictEqual(params, ["shoes", "footwear"]);
  assert.throws(() => search.dismax(clauses, 2), RangeError);
  await query;
});
