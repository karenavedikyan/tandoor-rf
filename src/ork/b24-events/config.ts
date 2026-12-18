import { constantTimeEqual, loadOrkConfig } from "../config";

function eventsSecret(raw: string | undefined): string | null {
  const v = raw?.trim();
  if (!v || v.length < 16 || v.length > 256 || !/^[\x21-\x7E]+$/.test(v)) return null;
  return v;
}

export function loadOrkB24EventsSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  return eventsSecret(env.ORK_B24_EVENTS_SECRET);
}

export function verifyOrkB24EventsSecret(provided: string): boolean {
  const expected = loadOrkB24EventsSecret();
  if (!expected) return false;
  return constantTimeEqual(provided, expected);
}

export function orkB24EventsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return loadOrkConfig(env).enabled && loadOrkB24EventsSecret(env) !== null;
}