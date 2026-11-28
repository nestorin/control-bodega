/**
 * Merge helpers for warehouse-scoped Firestore reads.
 *
 * A Firestore document id is unique inside its collection, so the same record
 * can never belong to two different warehouses. Merging the results of several
 * per-warehouse queries therefore keeps the first occurrence of every id.
 */

export function mergeById<T extends { id: string }>(records: T[]): T[] {
  const merged = new Map<string, T>();
  for (const record of records) {
    if (!merged.has(record.id)) {
      merged.set(record.id, record);
    }
  }
  return Array.from(merged.values());
}
