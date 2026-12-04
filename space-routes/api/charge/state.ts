import type { Context } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const COOKIE_NAME = "charge_session";
const DATA_DIR = process.env.CHARGE_DATA_DIR || "./data";
const DATA_FILE = `${DATA_DIR}/sessions.json`;
const DEFAULT_KWH = 18;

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

async function readStore(): Promise<Store> {
  if (!existsSync(DATA_FILE)) {
    return { schema_version: 1, battery_kwh: DEFAULT_KWH, active: null, history: [] };
  }
  const raw = await readFile(DATA_FILE, "utf-8");
  return JSON.parse(raw) as Store;
}

export default async (c: Context) => {
  if (!verifySessionCookie(c.req.header("cookie"))) {
    return c.json({ error: "unauthorized" }, 401);
  }

  const store = await readStore();

  return c.json({
    active: store.active,
    history: store.history.slice(0, 10),
    battery_kwh: store.battery_kwh,
  });
};
