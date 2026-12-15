import type { Pool } from "pg";
import {
  idempotencyRequestHash,
  loadIdempotencyReplay,
  parseIdempotencyKey,
  storeIdempotency,
  stripIdempotencyKey,
} from "../../ork/api-idempotency";
import { OrkValidationError } from "../../ork/validate";

function responseStatus(result: unknown): number {
  if (result && typeof result === "object" && "error" in (result as Record<string, unknown>)) {
    const code = (result as { error: { code: string } }).error.code;
    if (code === "FORBIDDEN") return 403;
    if (code === "NOT_FOUND") return 404;
    if (code === "EXECUTOR_INACTIVE" || code === "IDEMPOTENCY_CONFLICT" || code === "CONFLICT") return 409;
    return 422;
  }
  return 200;
}

export async function runMcpIdempotent(
  pool: Pool,
  toolName: string,
  args: Record<string, unknown>,
  handler: (payload: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  let key: string | null = null;
  try {
    key = parseIdempotencyKey(args.idempotency_key);
  } catch (error) {
    if (error instanceof OrkValidationError) {
      return { error: { code: "VALIDATION_ERROR", message: error.message } };
    }
    throw error;
  }
  const payload = stripIdempotencyKey(args);
  const route = `mcp:${toolName}`;
  const hash = idempotencyRequestHash(route, payload);
  if (key) {
    const prior = await loadIdempotencyReplay(pool, key, route, hash);
    if (prior === "conflict") {
      return { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key уже использован с другим телом запроса." } };
    }
    if (prior) return prior.body;
  }
  const result = await handler(payload);
  if (key) {
    await storeIdempotency(pool, key, route, hash, responseStatus(result), result);
  }
  return result;
}