const DEFAULT_HASH_BUCKETS = 16;

export function quoteIdent(value) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error(`Unsafe SQL identifier: ${value}`);
  }
  return `"${value.replace(/"/g, '""')}"`;
}

export function monthKey(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid partition date: ${date}`);
  return `${d.getUTCFullYear()}_${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function nextMonth(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid partition date: ${date}`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

export function tenantBucket(tenantId, buckets = DEFAULT_HASH_BUCKETS) {
  if (!tenantId) throw new Error("tenantId is required");
  if (!Number.isInteger(buckets) || buckets < 1 || buckets > 1024) {
    throw new Error("buckets must be an integer between 1 and 1024");
  }
  let hash = 2166136261;
  for (const ch of String(tenantId)) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % buckets;
}

export function buildMonthlyTenantPartitions({
  baseTable,
  tenantId,
  start,
  months = 3,
  buckets = DEFAULT_HASH_BUCKETS,
} = {}) {
  if (!baseTable) throw new Error("baseTable is required");
  if (!Number.isInteger(months) || months < 1 || months > 36) {
    throw new Error("months must be an integer between 1 and 36");
  }
  const bucket = tenantBucket(tenantId, buckets);
  const out = [];
  let cursor = new Date(start || Date.now());
  cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));
  for (let i = 0; i < months; i++) {
    const from = cursor;
    const to = nextMonth(cursor);
    out.push({
      name: `${baseTable}_t${bucket}_${monthKey(from)}`,
      baseTable,
      tenantId,
      bucket,
      from: from.toISOString(),
      to: to.toISOString(),
    });
    cursor = to;
  }
  return out;
}

export function renderPartitionDDL(partitions, { tenantColumn = "tenant_bucket", timeColumn = "created_at" } = {}) {
  return partitions.map((p) => {
    const table = quoteIdent(p.name);
    const parent = quoteIdent(p.baseTable);
    return [
      `CREATE TABLE IF NOT EXISTS ${table} PARTITION OF ${parent}`,
      `FOR VALUES FROM (${p.bucket}, '${p.from}') TO (${p.bucket + 1}, '${p.to}');`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${p.name}_${timeColumn}_idx`)} ON ${table} (${quoteIdent(timeColumn)} DESC);`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${p.name}_${tenantColumn}_idx`)} ON ${table} (${quoteIdent(tenantColumn)});`,
    ].join("\n");
  }).join("\n\n");
}

export function createPartitionManifest(config) {
  const partitions = buildMonthlyTenantPartitions(config);
  return {
    strategy: "tenant_hash_monthly_range",
    hashBuckets: config.buckets || DEFAULT_HASH_BUCKETS,
    partitions,
    ddl: renderPartitionDDL(partitions, config),
  };
}

export function upcomingMonthWindows(from = new Date(), count = 2) {
  const windows = [];
  let cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  for (let i = 0; i <= count; i++) {
    const start = new Date(cursor);
    const end = nextMonth(cursor);
    windows.push({
      nameSuffix: monthKey(start),
      from: start.toISOString(),
      to: end.toISOString(),
    });
    cursor = end;
  }
  return windows;
}

export function requiredFuturePartitionNames(baseTable = "event_index", from = new Date()) {
  return upcomingMonthWindows(from, 2).map((w) => `${baseTable}_${w.nameSuffix}`);
}

export async function inspectPartitionParent(query, baseTable = "event_index") {
  const result = await query(
    `SELECT c.relkind, pg_get_partkeydef(c.oid) AS partkey
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = $1 AND n.nspname = 'public'`,
    [baseTable],
  );
  return result.rows?.[0] ?? null;
}

export async function ensureUpcomingMonthlyPartitions(query, { baseTable = "event_index", now = new Date() } = {}) {
  const windows = upcomingMonthWindows(now, 2);
  const created = [];
  let parent = null;
  try {
    parent = await inspectPartitionParent(query, baseTable);
  } catch {
    parent = null;
  }
  const canCreateChildren = parent?.relkind === "p" && /created_at/i.test(String(parent.partkey || ""));

  for (const window of windows) {
    const name = `${baseTable}_${window.nameSuffix}`;
    if (canCreateChildren) {
      await query(
        `CREATE TABLE IF NOT EXISTS ${quoteIdent(name)} PARTITION OF ${quoteIdent(baseTable)}
         FOR VALUES FROM ('${window.from}') TO ('${window.to}')`,
      );
    }
    await query(
      `INSERT INTO event_index_partition_registry (partition_name, range_start, range_end)
       VALUES ($1, $2, $3)
       ON CONFLICT (partition_name) DO NOTHING`,
      [name, window.from, window.to],
    );
    created.push(name);
  }
  return created;
}

export async function findMissingRequiredPartitions(query, { baseTable = "event_index", now = new Date() } = {}) {
  const required = requiredFuturePartitionNames(baseTable, now);
  try {
    const parent = await inspectPartitionParent(query, baseTable);
    if (parent?.relkind === "p") {
      const result = await query(
        `SELECT c.relname AS partition_name
         FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = $1`,
        [baseTable],
      );
      const present = new Set((result.rows || []).map((r) => r.partition_name));
      return required.filter((name) => !present.has(name));
    }
    const result = await query(
      `SELECT partition_name FROM event_index_partition_registry WHERE partition_name = ANY($1::text[])`,
      [required],
    );
    const present = new Set((result.rows || []).map((r) => r.partition_name));
    return required.filter((name) => !present.has(name));
  } catch (err) {
    return required;
  }
}
