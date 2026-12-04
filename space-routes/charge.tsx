import { useEffect, useState, useCallback, useMemo } from "react";
import { Zap, Clock, LogOut } from "lucide-react";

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
}

interface StateResponse {
  active: SessionRecord | null;
  history: SessionRecord[];
  battery_kwh: number;
}

// Midnight Electric theme — teal/cyan = active energy, cyan = measured data,
// violet = planned/calculated, coral = stopped, amber = caution.
const theme = {
  bgPage: "#070B12",
  bgCard: "#111722",
  bgElevated: "#171F2C",
  bgInput: "#0D1720",
  bgHistory: "#121925",

  borderSubtle: "#273141",
  borderHover: "#3A475B",
  borderFocus: "#38D9C5",

  textPrimary: "#F4F7FB",
  textSecondary: "#A7B3C7",
  textMuted: "#6F7D93",

  electricCyan: "#43C6FF",
  chargeTeal: "#20E3B2",
  chargeDeep: "#079F84",
  estimateViolet: "#A78BFA",

  stoppedCoral: "#FF6673",
  stoppedDeep: "#C94658",
  warningAmber: "#FFBE55",

  shadowCard: "0 24px 70px rgb(0 0 0 / 35%)",
  shadowActive: "0 0 28px rgb(32 227 178 / 25%)",

  DEFAULT_RATE_KW: 1.5,
};

const PAGE_BG_IDLE = `radial-gradient(circle at 50% 18%, rgb(34 55 78 / 22%), transparent 42%), ${theme.bgPage}`;
const PAGE_BG_CHARGING = `radial-gradient(circle at 50% 18%, rgb(32 227 178 / 13%), transparent 38%), ${theme.bgPage}`;

const GLOBAL_STYLES = `
@keyframes bgGlowPulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}
@keyframes ringExpand {
  0% { box-shadow: 0 0 0 0 rgba(255, 190, 85, 0.45); }
  100% { box-shadow: 0 0 0 14px rgba(255, 190, 85, 0); }
}
.charge-bg-pulse {
  animation: bgGlowPulse 3.5s ease-in-out infinite;
}
.confirm-ring::after {
  content: "";
  position: absolute;
  inset: -6px;
  border-radius: 999px;
  animation: ringExpand 1.1s ease-out infinite;
  pointer-events: none;
}
input[type="number"]::-webkit-inner-spin-button,
input[type="number"]::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
input[type="number"] {
  -moz-appearance: textfield;
  appearance: textfield;
  font-variant-numeric: tabular-nums;
}
.tabular-nums {
  font-variant-numeric: tabular-nums;
}
`;

function fmtMelbourne(iso: string): string {
  return new Date(iso).toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function elapsedLabel(startedAt: string, now: number): string {
  const mins = Math.floor((now - new Date(startedAt).getTime()) / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const BAND_EDGES = [0, 20, 50, 80, 100];
const EWMA_ALPHA = 0.3;

type Provenance = "default" | "learning" | "learned";

interface BandRate {
  rateKw: number;
  samples: number;
  provenance: Provenance;
}

function bandIndexForPct(pct: number): number {
  const clamped = Math.min(100, Math.max(0, pct));
  for (let i = 0; i < BAND_EDGES.length - 1; i++) {
    if (clamped < BAND_EDGES[i + 1] || i === BAND_EDGES.length - 2) return i;
  }
  return BAND_EDGES.length - 2;
}

function provenanceForSamples(samples: number): Provenance {
  if (samples === 0) return "default";
  if (samples < 3) return "learning";
  return "learned";
}

// Learns one EWMA rate per %-band from completed sessions, keyed by the band
// the session started in. Cold-start default (1.5 kW) is used until a band
// has real samples; the model gets more accurate as sessions accumulate
// because the charging curve slopes down near full (per the original spec).
function computeBandRates(history: SessionRecord[]): BandRate[] {
  const bands: BandRate[] = BAND_EDGES.slice(0, -1).map(() => ({
    rateKw: theme.DEFAULT_RATE_KW,
    samples: 0,
    provenance: "default",
  }));

  // Walk oldest-first so the EWMA weights recent sessions more heavily.
  const chronological = [...history].reverse();
  for (const s of chronological) {
    if (s.rate_kw === null || s.start_pct === null) continue;
    const idx = bandIndexForPct(s.start_pct);
    const band = bands[idx];
    band.rateKw = band.samples === 0 ? s.rate_kw : EWMA_ALPHA * s.rate_kw + (1 - EWMA_ALPHA) * band.rateKw;
    band.samples += 1;
  }

  return bands.map((b) => ({ ...b, provenance: provenanceForSamples(b.samples) }));
}

// Steps forward through bands (rate can change at each boundary), returning
// the pct reached after `hours` of charging from `startPct`.
function simulateForwardPct(startPct: number, hours: number, bands: BandRate[], batteryKwh: number): number {
  let pct = startPct;
  let remainingHours = Math.max(0, hours);
  while (remainingHours > 0 && pct < 100) {
    const idx = bandIndexForPct(pct);
    const upper = BAND_EDGES[idx + 1];
    const rateKw = bands[idx].rateKw;
    const kwhToUpper = ((upper - pct) / 100) * batteryKwh;
    const hoursToUpper = rateKw > 0 ? kwhToUpper / rateKw : Infinity;
    if (hoursToUpper <= remainingHours) {
      pct = upper;
      remainingHours -= hoursToUpper;
    } else {
      const pctGain = ((remainingHours * rateKw) / batteryKwh) * 100;
      pct += pctGain;
      remainingHours = 0;
    }
  }
  return Math.min(100, pct);
}

// Inverse of simulateForwardPct: hours needed to go from startPct to targetPct.
function hoursToReach(startPct: number, targetPct: number, bands: BandRate[], batteryKwh: number): number | null {
  if (targetPct <= startPct) return 0;
  let pct = startPct;
  let hours = 0;
  while (pct < targetPct) {
    const idx = bandIndexForPct(pct);
    const upper = Math.min(BAND_EDGES[idx + 1], targetPct);
    const rateKw = bands[idx].rateKw;
    if (rateKw <= 0) return null;
    const kwhToUpper = ((upper - pct) / 100) * batteryKwh;
    hours += kwhToUpper / rateKw;
    pct = upper;
    if (upper >= 100) break;
  }
  return hours;
}

function fmtHours(hours: number): string {
  if (!Number.isFinite(hours)) return "—";
  const totalMin = Math.round(hours * 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

function predictPct(
  active: SessionRecord | null,
  batteryKwh: number,
  bands: BandRate[],
  now: number
): number | null {
  if (!active || active.start_pct === null) return null;
  const elapsedHours = (now - new Date(active.started_at).getTime()) / 3_600_000;
  return simulateForwardPct(active.start_pct, elapsedHours, bands, batteryKwh);
}

function StatusLabel({ active, confirming }: { active: boolean; confirming: boolean }) {
  const label = active ? (confirming ? "Tap to confirm stop" : "Charging") : "Stopped";
  const color = confirming ? theme.warningAmber : active ? "#53F1C9" : theme.textSecondary;
  const bg = confirming
    ? "rgb(255 190 85 / 10%)"
    : active
    ? "rgb(32 227 178 / 10%)"
    : "rgb(167 179 199 / 8%)";
  const border = confirming
    ? "1px solid rgb(255 190 85 / 22%)"
    : active
    ? "1px solid rgb(32 227 178 / 23%)"
    : `1px solid ${theme.borderSubtle}`;
  return (
    <div className="flex justify-center">
      <span
        className="inline-flex items-center gap-2 rounded-full text-[13px] font-bold uppercase"
        style={{
          padding: "7px 12px",
          letterSpacing: "0.08em",
          color,
          background: bg,
          border,
        }}
      >
        <span className="inline-block size-[7px] rounded-full" style={{ backgroundColor: color }} />
        {label}
      </span>
    </div>
  );
}

function ChargeToggle({
  active,
  confirming,
  onClick,
}: {
  active: boolean;
  confirming: boolean;
  onClick: () => void;
}) {
  const on = active;
  return (
    <div className="space-y-3">
      <StatusLabel active={on} confirming={confirming} />
      <button
        type="button"
        onClick={onClick}
        aria-pressed={on}
        aria-label={on ? "Stop charging" : "Start charging"}
        className="relative w-full rounded-full transition-[background,box-shadow] duration-300 ease-in-out focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
        style={{
          height: "120px",
          background: on
            ? confirming
              ? "linear-gradient(90deg, #8E4B12, #F1A53A)"
              : "linear-gradient(90deg, #087B6C 0%, #11B697 48%, #26E8B6 100%)"
            : "#202938",
          border: on
            ? confirming
              ? "1px solid rgb(255 190 85 / 35%)"
              : "1px solid rgb(75 246 201 / 35%)"
            : "1px solid #2D394B",
          boxShadow: on
            ? confirming
              ? "0 0 30px rgb(255 190 85 / 28%)"
              : "inset 0 1px 0 rgb(255 255 255 / 14%), 0 0 26px rgb(32 227 178 / 25%)"
            : "inset 0 2px 8px rgb(0 0 0 / 24%)",
        }}
      >
        <span
          className={`absolute top-[8px] rounded-full flex items-center justify-center transition-[left] duration-[420ms] ${
            confirming ? "confirm-ring" : ""
          }`}
          style={{
            left: on ? "calc(100% - 112px)" : "8px",
            width: "104px",
            height: "104px",
            background: on
              ? confirming
                ? "linear-gradient(145deg, #F8FAFD, #DDE5EF)"
                : "#E8FFF8"
              : "linear-gradient(145deg, #F8FAFD, #DDE5EF)",
            border: "1px solid rgb(255 255 255 / 55%)",
            boxShadow:
              on && !confirming
                ? "0 8px 24px rgb(0 0 0 / 28%), 0 0 30px rgb(89 255 210 / 35%)"
                : "0 8px 24px rgb(0 0 0 / 35%), inset 0 1px 0 white",
            transitionTimingFunction: "cubic-bezier(.2, .85, .25, 1)",
          }}
        >
          <Zap
            strokeWidth={2.2}
            className="size-8"
            style={{ color: on ? (confirming ? theme.stoppedDeep : "#06251D") : theme.textMuted }}
          />
        </span>
      </button>
    </div>
  );
}

function ProgressBar({ pct, targetPct }: { pct: number | null; targetPct: number | null }) {
  const fill = pct ?? 0;
  return (
    <div className="relative pt-6">
      <div
        className="relative rounded-full"
        style={{
          height: "12px",
          background: "#202A39",
          overflow: "visible",
          boxShadow: "inset 0 1px 4px rgb(0 0 0 / 35%)",
        }}
      >
        <div
          className="h-full rounded-full transition-[width] duration-700 ease-out"
          style={{
            width: `${fill}%`,
            background: `linear-gradient(90deg, ${theme.electricCyan}, ${theme.chargeTeal})`,
            boxShadow: "0 0 14px rgb(32 227 178 / 25%)",
          }}
        />
        {targetPct !== null && (
          <div className="absolute top-1/2 -translate-y-1/2" style={{ left: `${targetPct}%` }}>
            <div
              className="absolute -translate-x-1/2 -translate-y-full whitespace-nowrap text-[12px] mb-1"
              style={{ color: theme.textSecondary, top: "-8px" }}
            >
              {targetPct}%
            </div>
            <div
              className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                width: "3px",
                height: "22px",
                background: theme.textPrimary,
                boxShadow: "0 0 0 3px rgb(244 247 251 / 12%)",
              }}
            />
          </div>
        )}
      </div>
      <div className="flex justify-between text-[11px] mt-2 tabular-nums" style={{ color: theme.textMuted }}>
        <span>0%</span>
        <span>100%</span>
      </div>
    </div>
  );
}

function PctInput({
  value,
  onChange,
  placeholder,
  accent,
  alwaysOn,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  accent: string;
  alwaysOn?: boolean;
}) {
  const hasValue = value.trim() !== "";
  const showAccent = alwaysOn || hasValue;
  return (
    <div className="relative">
      <input
        type="number"
        inputMode="numeric"
        min={0}
        max={100}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-2xl px-4 text-center outline-none"
        style={{
          height: "68px",
          backgroundColor: theme.bgInput,
          border: `1px solid ${theme.borderSubtle}`,
          boxShadow: showAccent ? `inset 3px 0 0 ${accent}` : "none",
          color: theme.textPrimary,
          fontSize: "24px",
          fontWeight: 600,
        }}
        onFocus={(e) => {
          e.currentTarget.style.borderColor = theme.borderFocus;
          e.currentTarget.style.boxShadow =
            (showAccent ? `inset 3px 0 0 ${accent}, ` : "") +
            "0 0 0 3px rgb(56 217 197 / 12%), inset 0 1px 0 rgb(255 255 255 / 3%)";
        }}
        onBlur={(e) => {
          e.currentTarget.style.borderColor = theme.borderSubtle;
          e.currentTarget.style.boxShadow = showAccent ? `inset 3px 0 0 ${accent}` : "none";
        }}
      />
      <span
        className="absolute right-4 top-1/2 -translate-y-1/2 text-sm font-semibold pointer-events-none"
        style={{ color: theme.textMuted }}
      >
        %
      </span>
    </div>
  );
}

function FieldBadge({ label }: { label: string }) {
  return (
    <span
      className="rounded-full"
      style={{
        fontSize: "11px",
        padding: "3px 7px",
        color: "#53F1C9",
        background: "rgb(32 227 178 / 9%)",
      }}
    >
      {label}
    </span>
  );
}

export default function ChargePage() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [passcode, setPasscode] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const [state, setState] = useState<StateResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  const [pctInput, setPctInput] = useState("");
  const [targetInput, setTargetInput] = useState("80");
  const [confirmStop, setConfirmStop] = useState(false);

  // Optimistic toggle state: overrides server state immediately on tap, reconciled after response.
  const [optimisticActive, setOptimisticActive] = useState<boolean | null>(null);

  const fetchState = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch("/api/charge/state", { headers: { Accept: "application/json" } });
      if (res.status === 401) {
        setAuthed(false);
        return;
      }
      const data = await res.json();
      setState(data);
      setAuthed(true);
      setOptimisticActive(null);
    } catch {
      setError("Could not load state.");
    }
  }, []);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!confirmStop) return;
    const t = setTimeout(() => setConfirmStop(false), 4000);
    return () => clearTimeout(t);
  }, [confirmStop]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoggingIn(true);
    setLoginError(null);
    try {
      const res = await fetch("/api/charge/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ passcode }),
      });
      if (res.ok) {
        setPasscode("");
        await fetchState();
      } else if (res.status === 429) {
        setLoginError("Too many attempts. Try again in a few minutes.");
      } else {
        setLoginError("Wrong passcode.");
      }
    } catch {
      setLoginError("Network error.");
    } finally {
      setLoggingIn(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/charge/logout", { method: "POST" });
    setAuthed(false);
    setState(null);
  }

  async function handleStart() {
    setError(null);
    try {
      const start_pct = pctInput.trim() === "" ? null : Number(pctInput);
      const target_pct = targetInput.trim() === "" ? null : Number(targetInput);
      const res = await fetch("/api/charge/start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ start_pct, target_pct }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || data.error || "Could not start.");
        setOptimisticActive(null);
        return;
      }
      setState(data);
      setOptimisticActive(null);
      setPctInput("");
    } catch {
      setError("Network error.");
      setOptimisticActive(null);
    }
  }

  async function handleStop() {
    setError(null);
    try {
      const end_pct = pctInput.trim() === "" ? null : Number(pctInput);
      const res = await fetch("/api/charge/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ end_pct }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.message || data.error || "Could not stop.");
        setOptimisticActive(null);
        return;
      }
      setState(data);
      setOptimisticActive(null);
      setPctInput("");
    } catch {
      setError("Network error.");
      setOptimisticActive(null);
    }
  }

  const active = state?.active ?? null;
  const displayActive = optimisticActive !== null ? optimisticActive : !!active;

  function handleToggleClick() {
    if (!displayActive) {
      if (pctInput.trim() === "") {
        setError("Enter the starting battery % before starting a session.");
        return;
      }
      setOptimisticActive(true);
      handleStart();
      return;
    }
    if (!confirmStop) {
      setConfirmStop(true);
      return;
    }
    setConfirmStop(false);
    setOptimisticActive(false);
    handleStop();
  }

  const bandRates = useMemo(() => computeBandRates(state?.history ?? []), [state?.history]);
  const batteryKwh = state?.battery_kwh ?? 18;
  const predictedPct = active ? predictPct(active, batteryKwh, bandRates, now) : null;
  const currentBand = predictedPct !== null ? bandRates[bandIndexForPct(predictedPct)] : null;
  const etaToTarget =
    predictedPct !== null && active?.target_pct != null
      ? hoursToReach(predictedPct, active.target_pct, bandRates, batteryKwh)
      : null;
  const etaToFull = predictedPct !== null ? hoursToReach(predictedPct, 100, bandRates, batteryKwh) : null;

  if (authed === null) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6" style={{ background: PAGE_BG_IDLE }}>
        <p style={{ color: theme.textMuted }}>Loading…</p>
      </main>
    );
  }

  if (!authed) {
    return (
      <main className="min-h-screen flex items-center justify-center p-6" style={{ background: PAGE_BG_IDLE }}>
        <form onSubmit={handleLogin} className="w-full max-w-xs space-y-4">
          <h1 className="text-2xl font-bold text-center" style={{ color: theme.textPrimary }}>
            EV Charge Tracker
          </h1>
          <input
            type="password"
            inputMode="numeric"
            autoFocus
            placeholder="Passcode"
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            className="w-full rounded-2xl px-4 py-3 text-lg text-center"
            style={{
              backgroundColor: theme.bgInput,
              border: `1px solid ${theme.borderSubtle}`,
              color: theme.textPrimary,
            }}
          />
          {loginError && <p className="text-sm text-center" style={{ color: theme.stoppedCoral }}>{loginError}</p>}
          <button
            type="submit"
            disabled={loggingIn || !passcode}
            className="w-full rounded-2xl py-3 text-lg font-semibold disabled:opacity-50"
            style={{
              background: `linear-gradient(90deg, ${theme.electricCyan}, ${theme.chargeTeal})`,
              color: "#06251D",
            }}
          >
            {loggingIn ? "Checking…" : "Unlock"}
          </button>
        </form>
      </main>
    );
  }

  return (
    <main
      className="min-h-screen p-4 pb-12 max-w-md mx-auto transition-[background] duration-700"
      style={{ background: displayActive ? PAGE_BG_CHARGING : PAGE_BG_IDLE, fontFamily: 'Inter, "SF Pro Display", "Segoe UI", sans-serif' }}
    >
      <style>{GLOBAL_STYLES}</style>
      {displayActive && (
        <div
          className="charge-bg-pulse pointer-events-none fixed inset-0 -z-10"
          style={{ background: PAGE_BG_CHARGING }}
        />
      )}
      <div className="flex items-center justify-between mb-8 pt-2">
        <h1 className="font-bold" style={{ color: theme.textPrimary, fontSize: "28px", letterSpacing: "-0.02em" }}>
          EV Charge Tracker
        </h1>
        <button onClick={handleLogout} className="p-2" style={{ color: theme.textMuted }} aria-label="Log out">
          <LogOut className="size-5" />
        </button>
      </div>

      {error && (
        <div
          className="mb-4 rounded-2xl px-4 py-2 text-sm"
          style={{
            color: theme.stoppedCoral,
            background: "rgb(255 102 115 / 10%)",
            border: "1px solid rgb(255 102 115 / 22%)",
          }}
        >
          {error}
        </div>
      )}

      <div
        className="mb-10 space-y-6"
        style={{
          background: `linear-gradient(145deg, #131A25, #0F151F)`,
          border: `1px solid ${theme.borderSubtle}`,
          borderRadius: "28px",
          boxShadow: `inset 0 1px 0 rgb(255 255 255 / 4%), ${theme.shadowCard}`,
          padding: "32px 22px",
        }}
      >
        <ChargeToggle active={displayActive} confirming={confirmStop} onClick={handleToggleClick} />

        {active ? (
          <div className="space-y-5">
            <div className="text-center py-2">
              {predictedPct !== null ? (
                <div className="inline-flex items-start">
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: "clamp(56px, 12vw, 88px)",
                      fontWeight: 750,
                      letterSpacing: "-0.055em",
                      lineHeight: 0.95,
                      background: `linear-gradient(135deg, ${theme.electricCyan} 0%, ${theme.chargeTeal} 55%, ${theme.estimateViolet} 100%)`,
                      WebkitBackgroundClip: "text",
                      WebkitTextFillColor: "transparent",
                      backgroundClip: "text",
                    }}
                  >
                    {predictedPct.toFixed(0)}
                  </span>
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: "calc(clamp(56px, 12vw, 88px) * 0.45)",
                      fontWeight: 750,
                      marginTop: "6px",
                      background: `linear-gradient(135deg, ${theme.electricCyan} 0%, ${theme.chargeTeal} 55%, ${theme.estimateViolet} 100%)`,
                      WebkitBackgroundClip: "text",
                      WebkitTextFillColor: "transparent",
                      backgroundClip: "text",
                    }}
                  >
                    %
                  </span>
                </div>
              ) : (
                <div>
                  <div
                    className="tabular-nums"
                    style={{ fontSize: "56px", fontWeight: 750, color: theme.textMuted }}
                  >
                    —
                  </div>
                  <div className="text-xs mt-1" style={{ color: theme.textMuted }}>
                    Add starting charge to calculate
                  </div>
                </div>
              )}
              {predictedPct !== null && currentBand && (
                <div className="text-xs mt-1" style={{ color: theme.textMuted }}>
                  estimated current charge · {currentBand.rateKw.toFixed(1)} kW
                  {currentBand.provenance === "default" && " · default rate"}
                  {currentBand.provenance === "learning" && " · learning"}
                  {currentBand.provenance === "learned" && " · learned"}
                </div>
              )}
              {(etaToTarget !== null || etaToFull !== null) && (
                <div className="flex justify-center gap-4 text-xs mt-2 tabular-nums" style={{ color: theme.textSecondary }}>
                  {active?.target_pct != null && etaToTarget !== null && (
                    <span>ETA to {active.target_pct}%: {fmtHours(etaToTarget)}</span>
                  )}
                  {etaToFull !== null && (
                    <span>ETA to full: {fmtHours(etaToFull)}</span>
                  )}
                </div>
              )}
            </div>

            <ProgressBar pct={predictedPct ?? active.start_pct} targetPct={active.target_pct} />

            <div className="flex items-center gap-2" style={{ color: theme.textPrimary }}>
              <Clock className="size-4" style={{ color: theme.textMuted }} />
              <span className="tabular-nums">Elapsed: {elapsedLabel(active.started_at, now)}</span>
            </div>
            <div className="text-sm tabular-nums" style={{ color: theme.textMuted }}>
              Started {fmtMelbourne(active.started_at)}
              {active.start_pct !== null ? ` at ${active.start_pct}%` : " (no reading)"}
            </div>

            <div>
              <label
                className="block mb-2"
                style={{ fontSize: "14px", fontWeight: 650, color: theme.textSecondary, letterSpacing: "0.015em" }}
              >
                Current battery % (optional) — used when you stop
              </label>
              <PctInput value={pctInput} onChange={setPctInput} placeholder="" accent={theme.chargeTeal} alwaysOn />
            </div>
            {confirmStop && (
              <p className="text-center text-sm" style={{ color: theme.warningAmber }}>
                Tap again to stop
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-6">
            <div>
              <label
                className="mb-2 flex items-center gap-2"
                style={{ fontSize: "14px", fontWeight: 650, color: theme.textSecondary, letterSpacing: "0.015em" }}
              >
                Starting battery %
                <FieldBadge label="Required" />
              </label>
              <PctInput value={pctInput} onChange={setPctInput} placeholder="" accent={theme.chargeTeal} alwaysOn />
            </div>

            <div>
              <label
                className="mb-2 flex items-center gap-2"
                style={{ fontSize: "14px", fontWeight: 650, color: theme.textSecondary, letterSpacing: "0.015em" }}
              >
                Target %
                <FieldBadge label="Optional" />
              </label>
              <PctInput value={targetInput} onChange={setTargetInput} placeholder="80" accent={theme.chargeTeal} alwaysOn />
            </div>
          </div>
        )}
      </div>

      <div className="flex items-baseline gap-2 mb-3">
        <h2 style={{ fontSize: "18px", fontWeight: 700, letterSpacing: "-0.015em", color: theme.textPrimary }}>
          Recent sessions
        </h2>
        {(state?.history ?? []).length > 0 && (
          <span style={{ fontSize: "14px", color: theme.textMuted }}>· {(state?.history ?? []).length}</span>
        )}
      </div>
      <div className="grid gap-3">
        {(state?.history ?? []).length === 0 && (
          <p className="text-sm" style={{ color: theme.textMuted }}>
            No sessions yet.
          </p>
        )}
        {(state?.history ?? []).map((s) => (
          <div
            key={s.id}
            className="rounded-2xl transition-[transform,background,border-color]"
            style={{
              background: `linear-gradient(145deg, #141C28, #111722)`,
              border: `1px solid ${theme.borderSubtle}`,
              padding: "18px 20px",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.transform = "translateY(-1px)";
              e.currentTarget.style.borderColor = theme.borderHover;
              e.currentTarget.style.background = "#17202D";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.transform = "translateY(0)";
              e.currentTarget.style.borderColor = theme.borderSubtle;
              e.currentTarget.style.background = "linear-gradient(145deg, #141C28, #111722)";
            }}
          >
            <div className="flex justify-between tabular-nums" style={{ color: theme.textPrimary }}>
              <span>{fmtMelbourne(s.started_at)}</span>
              <span style={{ color: theme.textMuted }}>
                {s.duration_min !== null ? `${Math.round(s.duration_min)} min` : "—"}
              </span>
            </div>
            <div className="mt-1 flex justify-between items-center flex-wrap gap-2">
              <span className="tabular-nums" style={{ color: theme.textSecondary }}>
                {s.start_pct ?? "?"}% → {s.end_pct ?? "?"}%
              </span>
              {s.rate_kw !== null ? (
                <span className="tabular-nums text-sm" style={{ color: theme.chargeTeal }}>
                  {s.rate_kw > 0 ? "+" : ""}
                  {s.rate_kw.toFixed(1)} kW
                </span>
              ) : s.excluded_reason ? (
                <span
                  className="rounded-full text-xs"
                  style={{
                    padding: "3px 8px",
                    color: "#FFD080",
                    background: "rgb(255 190 85 / 9%)",
                    border: "1px solid rgb(255 190 85 / 18%)",
                  }}
                >
                  Incomplete reading
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </main>
  );
}
