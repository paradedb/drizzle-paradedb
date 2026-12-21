import { namedArgs } from "./sql.ts";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Return the PostgreSQL plan without executing the query. */
export async function explain(
  db: {
    execute<T extends Record<string, unknown>>(query: SQL): PromiseLike<T[]>;
  },
  query: SQLWrapper,
): Promise<string> {
  const rows = await db.execute<{ "QUERY PLAN": string }>(
    sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`,
  );
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

export type VerifyIndexOptions = {
  heapAllIndexed?: boolean;
  sampleRate?: number;
  reportProgress?: boolean;
  verbose?: boolean;
  onErrorStop?: boolean;
  segmentIds?: number[];
};

export type VerifyAllIndexesOptions = Omit<
  VerifyIndexOptions,
  "verbose" | "segmentIds"
> & {
  schemaPattern?: string;
  indexPattern?: string;
};

export type VerifyIndexResult = {
  check_name: string;
  passed: boolean;
  details: string;
};

export type VerifyAllIndexesResult = VerifyIndexResult & {
  schemaname: string;
  indexname: string;
};

// postgres.js returns PostgreSQL bigint counts as strings to preserve precision.
export type IndexSegment = {
  partition_name: string;
  segment_idx: number;
  segment_id: string;
  num_docs: string;
  num_deleted: string;
  max_doc: string;
};

export type IndexInfo = {
  schemaname: string;
  tablename: string;
  indexname: string;
  indexrelid: number;
  num_segments: number;
  total_docs: string;
};

export function verifyIndex(
  index: string,
  options: VerifyIndexOptions = {},
): SQL<VerifyIndexResult[]> {
  return sql`SELECT * FROM pdb.verify_index(${index}${renderVerifyIndexOptions(options)})`;
}

export function verifyAllIndexes(
  options: VerifyAllIndexesOptions = {},
): SQL<VerifyAllIndexesResult[]> {
  const args: SQL[] = [];

  if (options.schemaPattern !== undefined)
    args.push(sql`schema_pattern => ${options.schemaPattern}`);
  if (options.indexPattern !== undefined)
    args.push(sql`index_pattern => ${options.indexPattern}`);
  args.push(...namedArgs(verifyOptions(options)));

  return sql`SELECT * FROM pdb.verify_all_indexes(${sql.join(args, sql`, `)})`;
}

export function indexCreatedAt(
  index: string,
): SQL<{ created_at: Date | null }[]> {
  return sql`SELECT pdb.index_created_at(${index}::regclass) AS created_at`;
}

export function indexSegments(index: string): SQL<IndexSegment[]> {
  return sql`SELECT * FROM pdb.index_segments(${index})`;
}

export function indexes(): SQL<IndexInfo[]> {
  return sql`SELECT * FROM pdb.indexes()`;
}

export type SynonymExpansionResult = {
  position: number;
  token: string;
  alternatives: string[];
};

export function synonymExpansion(
  index: string,
  input: string,
): SQL<SynonymExpansionResult[]> {
  return sql`SELECT * FROM pdb.synonym_expansion(${index}::regclass, ${input})`;
}

function renderVerifyIndexOptions(options: VerifyIndexOptions): SQL {
  const args = namedArgs({
    ...verifyOptions(options),
    verbose: options.verbose,
    segment_ids: options.segmentIds && renderIntegerArray(options.segmentIds),
  });
  return args.length ? sql`, ${sql.join(args, sql`, `)}` : sql``;
}

function verifyOptions(options: VerifyIndexOptions) {
  return {
    heapallindexed: options.heapAllIndexed,
    sample_rate: options.sampleRate,
    report_progress: options.reportProgress,
    on_error_stop: options.onErrorStop,
  };
}

function renderIntegerArray(values: number[]): SQL {
  return sql`ARRAY[${sql.join(values, sql`, `)}]::integer[]`;
}

export type VectorConfig = {
  index_oid: number;
  quantized: boolean;
  layers: number[] | null;
  bytes_per_row: number | null;
  settings_version: number | null;
};

export type VectorEstimatorInfo = {
  depth: number;
  bias: number;
  spread: number;
  sample_rows: number;
  query_count: number;
  query_source: string;
};

export type VectorInfo = {
  segno: string;
  vector_field: string;
  vector_format: string;
  vector_num_vectors: string;
  vector_num_centroids: string | null;
  vector_min_cluster_size: string | null;
  vector_max_cluster_size: string | null;
  vector_avg_cluster_size: number | null;
  vector_empty_clusters: string | null;
  vector_total_rows: string | null;
  vector_router: string | null;
  vector_router_levels: number[] | null;
  quantized: boolean;
  layers: number[] | null;
  quantizer_kinds: string[] | null;
  bytes_per_row: number | null;
};

export function vectorInfo(index: string, field: string): SQL<VectorInfo[]> {
  return sql`SELECT * FROM pdb.vector_info(${index}::regclass, ${field}::text)`;
}

export function vectorConfig(
  index: string,
  field: string,
): SQL<VectorConfig[]> {
  return sql`SELECT * FROM pdb.vector_config(${index}::regclass, ${field}::text)`;
}

export function vectorEstimatorInfo(
  index: string,
  field: string,
  queries?: readonly (readonly number[])[],
): SQL<VectorEstimatorInfo[]> {
  const queryArg =
    queries === undefined
      ? sql``
      : sql`, ARRAY[${sql.join(
          queries.map((query) => sql`${JSON.stringify(query)}::pdb.vector`),
          sql`, `,
        )}]::pdb.vector[]`;
  return sql`SELECT * FROM pdb.vector_estimator_info(${index}::regclass, ${field}::text${queryArg})`;
}
