import type { Context } from "hono";
import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir, rmdir } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";

const COOKIE_NAME = "charge_session";
const DATA_DIR = process.env.CHARGE_DATA_DIR || "./data";
const DATA_FILE = `${DATA_DIR}/sessions.json`;
const LOCK_DIR = `${DATA_DIR}/.lock`;
const DEFAULT_KWH = 18;
const MAX_HISTORY = 200;

function sign(payload: string): string {
  const secret = process.env.CHARGE_SESSION_SECRET || "";
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function verifySessionCookie(cookieHeader: string | undefined | null): boolean {
  if (!cookieHeader) return false;
  const match = cookieHeader.split(";").map(s => s.trim()).find(s => s.startsWith(`${COOKIE_NAME}=`));
  if (!match) return false;
  const value = match.slice(COOKIE_NAME.length + 1);
  const [payloadB64, sig] = value.split(".");
  if (!payloadB64 || !sig) return false;
  const expectedSig = sign(payloadB64);
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
    return typeof payload.exp === "number" && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

interface SessionRecord {
  id: string;
  started_at: string;
  start_pct: number | null;
  target_pct: number | null;
  ended_at: string | null;
  end_pct: number | null;
  duration_min: number | null;
  rate_kw: number | null;
  excluded_reason: string | null;
  reminder_sent_at: string | null;
}

interface Store {
  schema_version: 1;
  battery_kwh: number;
  active: SessionRecord | null;
  history: SessionRecord[];
}

async function acquireLock(): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });
  for (let i = 0; i < 50; i++) {
    try {
      await mkdir(LOCK_DIR);
      return;
    } catch {
      await new Promise(r => setTimeout(r, 20));
    }
  }
  throw new Error("lock_timeout");
}

async function releaseLock(): Promise<void> {
  try {
    await rmdir(LOCK_DIR);
  } catch {
    // ignore
  }
}

async function readStore(): Promise<Store> {
  if (!existsSync(DATA_FILE)) {
    return { schema_version: 1, battery_kwh: DEFAULT_KWH, active: null, history: [] };
  }
  const raw = await readFile(DATA_FILE, "utf-8");
  return JSON.parse(raw) as Store;
}

async function writeStoreAtomic(store: Store): Promise<void> {
  const tmp = `${DATA_FILE}.tmp-${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(store, null, 2), "utf-8");
  await rename(tmp, DATA_FILE);
}

function isValidPct(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
}

export default async (c: Context) => {
  if (!verifySessionCookie(c.req.header("cookie"))) {
    return c.json({ error: "unauthorized" }, 401);
  }

  let body: { end_pct?: number | null };
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const end_pct = body.end_pct ?? null;

  if (end_pct !== null && !isValidPct(end_pct)) {
    return c.json({ error: "invalid_input", message: "end_pct must be 0-100" }, 400);
  }

  await acquireLock();
  try {
    const store = await readStore();

    if (!store.active) {
      return c.json({ error: "not_charging" }, 409);
    }

    const record = store.active;

    if (
      end_pct !== null &&
      record.start_pct !== null &&
      end_pct < record.start_pct
    ) {
      return c.json({ error: "invalid_input", message: "end_pct must be >= start_pct" }, 400);
    }

    const endedAt = new Date();
    const startedAt = new Date(record.started_at);
    const durationMin = (endedAt.getTime() - startedAt.getTime()) / 60000;

    record.ended_at = endedAt.toISOString();
    record.end_pct = end_pct;
    record.duration_min = Math.round(durationMin * 10) / 10;

    const hasBothReadings = record.start_pct !== null && end_pct !== null;
    const positiveDuration = durationMin > 0;
    const positiveGain = hasBothReadings && (end_pct as number) > (record.start_pct as number);

    if (!hasBothReadings) {
      record.excluded_reason = "missing_reading";
    } else if (!positiveDuration) {
      record.excluded_reason = "non_positive_duration";
    } else if (!positiveGain) {
      record.excluded_reason = "non_positive_gain";
    } else {
      record.excluded_reason = null;
      const pctGain = (end_pct as number) - (record.start_pct as number);
      const kwhAdded = (pctGain / 100) * store.battery_kwh;
      const hours = durationMin / 60;
      record.rate_kw = Math.round((kwhAdded / hours) * 100) / 100;
    }

    store.active = null;
    store.history.unshift(record);
    store.history = store.history.slice(0, MAX_HISTORY);

    await writeStoreAtomic(store);

    return c.json({ active: store.active, history: store.history.slice(0, 10), battery_kwh: store.battery_kwh });
  } finally {
    await releaseLock();
  }
};
