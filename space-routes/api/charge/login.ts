import type { Context } from "hono";
import { createHmac, timingSafeEqual, pbkdf2Sync } from "node:crypto";

const SESSION_TTL_SEC = 90 * 24 * 60 * 60;
const COOKIE_NAME = "charge_session";

function sign(payload: string): string {
  const secret = process.env.CHARGE_SESSION_SECRET || "";
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function makeSessionCookie(): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const payload = JSON.stringify({ exp });
  const payloadB64 = Buffer.from(payload).toString("base64url");
  const sig = sign(payloadB64);
  const value = `${payloadB64}.${sig}`;
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`;
}

function verifyPasscode(passcode: string): boolean {
  const stored = process.env.CHARGE_PASSCODE_HASH || "";
  const [saltB64, hashB64] = stored.split(":");
  if (!saltB64 || !hashB64) return false;
  const salt = Buffer.from(saltB64, "base64");
  const expected = Buffer.from(hashB64, "base64");
  const actual = pbkdf2Sync(passcode, salt, 200000, expected.length, "sha256");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// In-memory login throttle: max 8 attempts per 5 minutes per IP, resets on success.
const attempts = new Map<string, { count: number; windowStart: number }>();
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 8;

function isThrottled(ip: string): boolean {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.windowStart > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return rec.count >= MAX_ATTEMPTS;
}

function recordFailure(ip: string) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.windowStart > WINDOW_MS) {
    attempts.set(ip, { count: 1, windowStart: Date.now() });
  } else {
    rec.count += 1;
  }
}

export default async (c: Context) => {
  const ip = c.req.header("x-forwarded-for") || "unknown";

  if (isThrottled(ip)) {
    return c.json({ error: "rate_limited", message: "Too many attempts. Try again in a few minutes." }, 429);
  }

  if (!process.env.CHARGE_PASSCODE_HASH || !process.env.CHARGE_SESSION_SECRET) {
    return c.json({ error: "server_misconfigured" }, 500);
  }

  let body: { passcode?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_input" }, 400);
  }

  if (!body.passcode || typeof body.passcode !== "string") {
    return c.json({ error: "invalid_input" }, 400);
  }

  if (!verifyPasscode(body.passcode)) {
    recordFailure(ip);
    return c.json({ error: "unauthorized" }, 401);
  }

  attempts.delete(ip);
  c.header("Set-Cookie", makeSessionCookie());
  return c.json({ ok: true });
};
