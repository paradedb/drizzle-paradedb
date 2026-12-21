import {
  getTableName,
  getTableSchema,
  isTableAlias,
  sql,
  SQL,
  type SQLWrapper,
} from "drizzle-orm";
import {
  customType,
  ExtraConfigColumn,
  index,
  IndexBuilder,
  PgColumn,
  type PgTable,
  type PgTableFn,
  pgTable,
  pgSchema,
} from "drizzle-orm/pg-core";
import {
  renderSearchTokenizer,
  renderTokenizer,
  type Tokenizer,
} from "./tokenizer.ts";

export { vector as pgvector } from "drizzle-orm/pg-core";

export const vector = customType<{
  data: number[];
  driverData: string;
  config: { dimensions: number };
  configRequired: true;
}>({
  dataType(config) {
    if (!Number.isInteger(config.dimensions) || config.dimensions < 1) {
      throw new RangeError("Vector dimensions must be a positive integer");
    }
    return `pdb.vector(${config.dimensions})`;
  },
  toDriver(value) {
    return JSON.stringify(value);
  },
  fromDriver(value) {
    return JSON.parse(value) as number[];
  },
});

type IndexField = PgColumn | SQL;

export type ParadedbIndexOptions = {
  searchTokenizer?: Tokenizer;
  layerSizes?: string;
  backgroundLayerSizes?: string;
  mutableSegmentRows?: number;
  trainingSampleRatio?: number;
  targetLeafSize?: number;
  /** Names of single-valued columnar index fields. */
  partitionBy?: readonly string[];
  targetSegmentCount?: number;
  /** Layer widths for all vector fields, or `0` for no quantization. */
  quantization?: 0 | readonly (1 | 2 | 3 | 4)[];
};

export function paradedbIndex(
  name?: string,
  options: ParadedbIndexOptions = {},
): {
  on(...fields: [IndexField, ...IndexField[]]): IndexBuilder;
} {
  return {
    on(...fields) {
      const withOptions: Record<string, string> = {};
      if (options.searchTokenizer) {
        withOptions.search_tokenizer = quote(
          renderSearchTokenizer(options.searchTokenizer),
        );
      }
      if (options.trainingSampleRatio !== undefined) {
        withOptions.training_sample_ratio = String(options.trainingSampleRatio);
      }
      if (options.targetLeafSize !== undefined) {
        withOptions.target_leaf_size = String(options.targetLeafSize);
      }

      if (options.partitionBy !== undefined) {
        withOptions.partition_by = quote(options.partitionBy.join(","));
      }
      if (options.targetSegmentCount !== undefined) {
        withOptions.target_segment_count = String(options.targetSegmentCount);
      }
      if (options.quantization !== undefined) {
        withOptions.quantization = quote(JSON.stringify(options.quantization));
      }

      if (options.layerSizes !== undefined)
        withOptions.layer_sizes = quote(options.layerSizes);
      if (options.backgroundLayerSizes !== undefined)
        withOptions.background_layer_sizes = quote(
          options.backgroundLayerSizes,
        );
      if (options.mutableSegmentRows !== undefined) {
        withOptions.mutable_segment_rows = String(options.mutableSegmentRows);
      }
      const builder = index(name).using("paradedb", ...fields);
      return Object.keys(withOptions).length
        ? builder.with(withOptions)
        : builder;
    },
  };
}

/** Create one index on an existing table using Drizzle Kit's PostgreSQL generator. */
export async function createIndex<T extends PgTable>(
  db: { execute(query: SQL): PromiseLike<unknown> },
  table: T,
  define: (table: T) => IndexBuilder,
  /** Concurrent builds must run outside a transaction. */
  options: { concurrently?: boolean } = {},
): Promise<void> {
  if (isTableAlias(table))
    throw new Error("Cannot create an index on a table alias");
  const builder = define(table);
  if (builder.build(table).config.method !== "paradedb") {
    throw new Error("Expected a ParadeDB index");
  }

  const { generateDrizzleJson, generateMigration } =
    await import("drizzle-kit/api-postgres");
  const schema = getTableSchema(table);
  const defineTable: PgTableFn<string | undefined> =
    schema && schema !== "public" ? pgSchema(schema).table : pgTable;
  // Diff just the requested index, excluding other indexes and constraints on the table.
  const name = getTableName(table);
  const before = await generateDrizzleJson({ table: defineTable(name, {}) });
  const after = await generateDrizzleJson({
    table: defineTable(name, {}, () => [builder]),
  });
  const statements = await generateMigration(before, after);
  if (statements.length !== 1 || !statements[0].startsWith("CREATE INDEX ")) {
    throw new Error(
      "Expected a single CREATE INDEX statement from Drizzle Kit",
    );
  }
  // Drizzle Kit does not expose CONCURRENTLY on PostgreSQL index builders.
  const statement = options.concurrently
    ? statements[0].replace(/^CREATE INDEX /, "CREATE INDEX CONCURRENTLY ")
    : statements[0];
  await db.execute(sql.raw(statement));
}

export function paradedbField(field: SQLWrapper, tokenizer: Tokenizer): SQL {
  return sql`((${field})::${sql.raw(renderTokenizer(tokenizer))})`;
}

export type VectorMetric = "l2" | "cosine" | "ip";

const vectorOpClasses: Record<VectorMetric, string> = {
  l2: "pdb.vector_l2_ops",
  cosine: "pdb.vector_cosine_ops",
  ip: "pdb.vector_ip_ops",
};

export function vectorField(
  column: PgColumn,
  metric: VectorMetric = "l2",
): IndexField {
  const opclass = vectorOpClasses[metric];
  const name = column.getSQLType().startsWith("vector(")
    ? opclass.slice(4)
    : opclass;
  return column instanceof ExtraConfigColumn
    ? column.op(name)
    : sql`${column} ${sql.raw(name)}`;
}

export function jsonText(column: SQLWrapper, key: string): SQL {
  return sql`${column} ->> ${sql.raw(quote(key))}`;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
