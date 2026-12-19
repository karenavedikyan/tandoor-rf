const UUID_KEY_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when dedupe_key can be cast to uuid in SQL (kb_entries, kb_questions, users). */
export function isUuidDedupeKey(key: string): boolean {
  return UUID_KEY_RE.test(key.trim());
}