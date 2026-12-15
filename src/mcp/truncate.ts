const MAX_STRING = 2000;
const MAX_DEPTH = 8;
const MAX_KEYS = 80;

export function truncateForMcp(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return "[truncated]";
  if (typeof value === "string") {
    if (value.length <= MAX_STRING) return value;
    return `${value.slice(0, MAX_STRING)}…`;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateForMcp(item, depth + 1));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [key, val] of entries.slice(0, MAX_KEYS)) {
      out[key] = truncateForMcp(val, depth + 1);
    }
    if (entries.length > MAX_KEYS) out._truncated_keys = entries.length - MAX_KEYS;
    return out;
  }
  return String(value);
}