import type { Context } from "hono";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { readFile, writeFile, rename, mkdir, rmdir } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";

const DATA_DIR = process.env.CHARGE_DATA_DIR || "./data";
const DATA_FILE = `${DATA_DIR}/sessions.json`;
const LOCK_DIR = `${DATA_DIR}/.lock`;
const DEFAULT_KWH = 18;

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
      await new Promise((r) => setTimeout(r, 20));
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

// Mirrors the banded prediction model in the /charge page (4 %-bands, EWMA
// per band seeded at 1.5 kW cold-start default), kept in sync by hand since
// this route runs server-side and the page runs client-side.
const BAND_EDGES = [0, 20, 50, 80, 100];
const EWMA_ALPHA = 0.3;
const DEFAULT_RATE_KW = 1.5;

function bandIndexForPct(pct: number): number {
  const clamped = Math.min(100, Math.max(0, pct));
  for (let i = 0; i < BAND_EDGES.length - 1; i++) {
    if (clamped < BAND_EDGES[i + 1] || i === BAND_EDGES.length - 2) return i;
  }
  return BAND_EDGES.length - 2;
}

function computeBandRates(history: SessionRecord[]): number[] {
  const rates = BAND_EDGES.slice(0, -1).map(() => DEFAULT_RATE_KW);
  const samples = BAND_EDGES.slice(0, -1).map(() => 0);
  const chronological = [...history].reverse();
  for (const s of chronological) {
    if (s.rate_kw === null || s.start_pct === null) continue;
    const idx = bandIndexForPct(s.start_pct);
    rates[idx] = samples[idx] === 0 ? s.rate_kw : EWMA_ALPHA * s.rate_kw + (1 - EWMA_ALPHA) * rates[idx];
    samples[idx] += 1;
  }
  return rates;
}

function simulateForwardPct(startPct: number, hours: number, rates: number[], batteryKwh: number): number {
  let pct = startPct;
  let remainingHours = Math.max(0, hours);
  while (remainingHours > 0 && pct < 100) {
    const idx = bandIndexForPct(pct);
    const upper = BAND_EDGES[idx + 1];
    const rateKw = rates[idx];
    const kwhToUpper = ((upper - pct) / 100) * batteryKwh;
    const hoursToUpper = rateKw > 0 ? kwhToUpper / rateKw : Infinity;
    if (hoursToUpper <= remainingHours) {
      pct = upper;
      remainingHours -= hoursToUpper;
    } else {
      pct += ((remainingHours * rateKw) / batteryKwh) * 100;
      remainingHours = 0;
    }
  }
  return Math.min(100, pct);
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = Buffer.from(a);
  const bBytes = Buffer.from(b);
  if (aBytes.length !== bBytes.length) return false;
  return timingSafeEqual(aBytes, bBytes);
}

function requireToken(c: Context): boolean {
  const expected = process.env.CHARGE_REMINDER_TOKEN;
  if (!expected) return false;
  const got = c.req.header("x-reminder-token");
  if (!got) return false;
  return constantTimeEqual(got, expected);
}

export default async (c: Context) => {
  if (!requireToken(c)) {
    return c.json({ error: "unauthorized" }, 401);
  }

  await acquireLock();
  try {
    const store = await readStore();
    const active = store.active;

    if (!active || active.target_pct === null || active.start_pct === null) {
      return c.json({ shouldNotify: false, reason: "no_active_target" });
    }

    if (active.reminder_sent_at !== null) {
      return c.json({ shouldNotify: false, reason: "already_sent" });
    }

    const bandRates = computeBandRates(store.history);
    const elapsedHours = (Date.now() - new Date(active.started_at).getTime()) / 3_600_000;
    const predictedPct = simulateForwardPct(active.start_pct, elapsedHours, bandRates, store.battery_kwh);

    if (predictedPct < active.target_pct) {
      return c.json({ shouldNotify: false, reason: "not_yet_reached", predictedPct, targetPct: active.target_pct });
    }

    // Mark sent now, before returning, so a retried/duplicate check can never double-notify.
    active.reminder_sent_at = new Date().toISOString();
    await writeStoreAtomic(store);

    return c.json({
      shouldNotify: true,
      predictedPct: Math.round(predictedPct),
      targetPct: active.target_pct,
      startedAt: active.started_at,
    });
  } finally {
    await releaseLock();
  }
};
