import { sql, type SQL } from "drizzle-orm";

export function namedArgs(
  options: Record<string, string | number | boolean | SQL | undefined>,
) {
  const args: SQL[] = [];
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const key =
      name === "limit" || name === "offset"
        ? sql.identifier(name)
        : sql.raw(name);
    args.push(sql`${key} => ${value}`);
  }
  return args;
}
