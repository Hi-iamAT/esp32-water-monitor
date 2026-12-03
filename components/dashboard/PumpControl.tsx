"use client";

import { useEffect, useRef, useState } from "react";

import type { ControlMode, PumpState } from "@/types/database";

/**
 * Pump controls — AUTO / MANUAL ON / MANUAL OFF.
 *
 * This UI NEVER touches the relay: it only saves a command in Supabase
 * (via POST /api/pump-command). The ESP32 polls the command and applies
 * it locally, and its own safety cutoffs (invalid sensor, high level,
 * max runtime) always win — even in MANUAL mode.
 */

type CommandInfo = {
  mode: ControlMode;
  pump: PumpState;
  updated_at: string | null;
  expires_at: string | null;
  acknowledged_at: string | null;
  /** null = the row was written by the device (mode chosen with OK). */
  updated_by?: string | null;
};

/** Prefer whichever command is newer (device sync vs. this tab). */
function newestCommand(
  a: CommandInfo | null,
  b: CommandInfo | null,
): CommandInfo | null {
  if (!a) return b;
  if (!b) return a;
  const ta = a.updated_at ? Date.parse(a.updated_at) : 0;
  const tb = b.updated_at ? Date.parse(b.updated_at) : 0;
  return tb >= ta ? b : a;
}

type Props = {
  deviceCode: string;
  deviceOnline: boolean;
  /** Current stored command (null = no row yet → AUTO/OFF default). */
  command: CommandInfo | null;
  /** ACTUAL state reported by the device, from the latest reading. */
  actualMode: ControlMode | null;
  /** Whether the device has started (user pressed OK after boot/calibration). */
  systemStarted?: boolean | null;
  /** Whether the pump is locked out locally (RESET button or max runtime). */
  pumpLocked?: boolean | null;
  /** AUTO thresholds the device runs with (start / high cutoff). */
  autoOnPercent: number;
  autoOffPercent: number;
};

export function PumpControl({
  deviceCode,
  deviceOnline,
  command,
  actualMode,
  systemStarted = null,
  pumpLocked = null,
  autoOnPercent,
  autoOffPercent,
}: Props) {
  const [pending, setPending] = useState<ControlMode | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  /** Command the user last saved through this UI (for expiry countdown). */
  const [saved, setSaved] = useState<CommandInfo | null>(null);
  const rateLimited = useRef(0);

  // A device-side mode choice (1×/2× OK) is written to device_commands by
  // the ingest API; show it as soon as it is newer than this tab's request.
  const shown: CommandInfo | null = newestCommand(saved, command);
  const shownFromDevice =
    shown === command && command !== null && command.updated_by == null;
  const shownRef = useRef<CommandInfo | null>(shown);
  useEffect(() => {
    shownRef.current = shown;
  }, [shown]);

  /* Countdown until the saved MANUAL ON expires. */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  async function send(
    mode: ControlMode,
    pump: PumpState,
    opts: { silent?: boolean } = {},
  ) {
    const silent = opts.silent === true;

    if (mode === "MANUAL" && pump === "ON" && !silent) {
      const confirmed = window.confirm(
        `Request pump ON?\n\nThe pump will run only while the command is valid (re-checked every few seconds) and the ESP32's safety cutoffs permit it (invalid sensor, tank full at ${autoOffPercent}%, max runtime, pump locked by RESET, or system not started).\nEnsure the tank can receive water.`,
      );
      if (!confirmed) return;
    }

    // Client-side spacing to match the server's 2s rate limit.
    if (!silent && Date.now() - rateLimited.current < 2000) {
      setFeedback({ ok: false, text: "Please wait a moment between commands." });
      return;
    }
    rateLimited.current = Date.now();

    setPending(mode);
    if (!silent) setFeedback(null);
    try {
      const res = await fetch("/api/pump-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode, mode, pump }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        error?: string;
        mode?: string;
        pump?: string;
        updated_at?: string;
        expires_at?: string | null;
      };

      if (!res.ok || !data.ok) {
        const errors: Record<string, string> = {
          not_signed_in: "Session expired — sign in again.",
          unauthorized_device: "You don't have access to this device.",
          rate_limited: "Too many commands — wait a couple of seconds.",
          server_not_configured:
            "Server missing SUPABASE_SERVICE_ROLE_KEY — add it in Vercel env vars.",
          storage_failed: "Could not save the command — try again.",
        };
        setFeedback({
          ok: false,
          text: errors[data.error ?? ""] ?? "Could not save the command.",
        });
        return;
      }

      // Success = the command was SAVED. This is not yet the pump running —
      // the actual state below comes only from the device's next reading.
      if (!silent) {
        setFeedback({
          ok: true,
          text:
            pump === "ON"
              ? "Command saved — waiting for device acknowledgement."
              : `Command saved (${mode === "AUTO" ? "AUTO" : "MANUAL OFF"}).`,
        });
      }
      setSaved({
        mode: (data.mode as ControlMode) ?? mode,
        pump: (data.pump as PumpState) ?? pump,
        updated_at: data.updated_at ?? null,
        expires_at: data.expires_at ?? null,
        acknowledged_at: null,
        updated_by: null,
      });
    } catch {
      if (!silent) setFeedback({ ok: false, text: "Network error — try again." });
    } finally {
      setPending(null);
    }
  }

  /* Keep-alive (spec §3.A.7): while MANUAL ON is active and the user is
     viewing the dashboard, renew the short expiry window so the pump
     keeps running with intent. Closing this tab stops renewing — the
     device then stops the pump after its own 30 s no-poll timeout. */
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });
  useEffect(() => {
    const t = setInterval(() => {
      const c = shownRef.current;
      const left = c?.expires_at
        ? new Date(c.expires_at).getTime() - Date.now()
        : Infinity;
      if (c && c.mode === "MANUAL" && c.pump === "ON" && left > 0 && left <= 15_000) {
        void sendRef.current("MANUAL", "ON", { silent: true });
      }
    }, 6_000);
    return () => clearInterval(t);
  }, []);

  const secondsLeft = shown?.expires_at
    ? Math.max(0, Math.round((new Date(shown.expires_at).getTime() - now) / 1000))
    : null;
  const manualActive = shown?.mode === "MANUAL" && shown.pump === "ON";
  const acknowledged = Boolean(shown?.acknowledged_at);
  const modeMismatch = Boolean(actualMode && shown && actualMode !== shown.mode);

  return (
    <div>
      {/* Three actions */}
      <div className="grid grid-cols-3 gap-2">
        <button
          disabled={pending !== null}
          onClick={() => send("AUTO", "OFF")}
          className={`rounded-xl px-3 py-2.5 text-sm font-semibold ring-1 ring-inset transition-colors disabled:opacity-60 ${
            actualMode === "AUTO"
              ? "bg-emerald-600 text-white ring-emerald-600 hover:bg-emerald-500"
              : "bg-stone-50 text-stone-700 ring-stone-300 hover:bg-stone-100"
          }`}
        >
          {pending === "AUTO" ? "Saving…" : "AUTO"}
        </button>
        <button
          disabled={pending !== null}
          onClick={() => send("MANUAL", "ON")}
          className={`rounded-xl px-3 py-2.5 text-sm font-semibold ring-1 ring-inset transition-colors disabled:opacity-60 ${
            manualActive && actualMode === "MANUAL"
              ? "bg-sky-600 text-white ring-sky-600 hover:bg-sky-500"
              : "bg-amber-500 text-white ring-amber-500 hover:bg-amber-400"
          }`}
        >
          {pending === "MANUAL" ? "Saving…" : "Manual ON"}
        </button>
        <button
          disabled={pending !== null}
          onClick={() => send("MANUAL", "OFF")}
          className="rounded-xl bg-stone-800 px-3 py-2.5 text-sm font-semibold text-white ring-1 ring-inset ring-stone-800 transition-colors hover:bg-stone-700 disabled:opacity-60"
        >
          Manual OFF
        </button>
      </div>

      {/* Device waiting / lockout banners */}
      {systemStarted === false && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">
          Waiting for OK on device — press OK on the ESP32 to choose AUTO (1×) or MANUAL (2×) before the pump can run.
        </p>
      )}
      {pumpLocked === true && (
        <p className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
          Pump locked by RESET or max runtime — press RESET on the ESP32 to unlock.
        </p>
      )}

      {/* Command state vs reported device state */}
      {(shown || actualMode) && (
        <div className="mt-3 space-y-1 rounded-xl border border-stone-200/80 bg-stone-50/90 px-3.5 py-2.5 text-xs text-stone-600">
          {shown && (
            <div>
              Saved command:{" "}
              <strong className="text-stone-900">
                {shown.mode}
                {shown.mode === "MANUAL" ? ` + ${shown.pump}` : ""}
              </strong>
              {shownFromDevice && (
                <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-700 ring-1 ring-inset ring-emerald-600/20">
                  set on device
                </span>
              )}
              {manualActive && (
                <>
                  {" "}· expires in{" "}
                  <span className="font-mono font-medium text-stone-900">
                    {secondsLeft !== null && secondsLeft > 0
                      ? `${secondsLeft}s`
                      : "expired"}
                  </span>
                  {" "}·{" "}
                  {acknowledged ? (
                    <span className="font-medium text-emerald-700">
                      device acknowledged ✓
                    </span>
                  ) : (
                    <span className="font-medium text-amber-700">
                      waiting for device acknowledgement
                    </span>
                  )}
                </>
              )}
              {!deviceOnline && " · device offline — it will apply the command on reconnect (AUTO keeps working locally)"}
            </div>
          )}
          <div>
            Device mode (reported):{" "}
            <strong className="text-stone-900">
              {actualMode ?? "—"}
            </strong>
          </div>
          {modeMismatch && shown && actualMode && (
            <div className="font-medium text-amber-800">
              ⚠ Saved command ({shown.mode}) differs from device&apos;s reported mode ({actualMode}) — changed locally on device or awaiting sync.
            </div>
          )}
        </div>
      )}

      {/* Feedback */}
      {feedback && (
        <p
          className={`mt-3 rounded-xl border px-3 py-2 text-sm ${
            feedback.ok
              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
              : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {feedback.text}
        </p>
      )}

      {/* Safety warning */}
      <p className="mt-3 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900">
        ⚠ Safety cutoffs stop the pump even in MANUAL mode: invalid sensor,
        tank full ({autoOffPercent}%), max runtime (15 min), pump locked by
        RESET, or system not started. AUTO turns the pump on at ≤ {autoOnPercent}%.
        Commands are requests, not overrides.
      </p>
    </div>
  );
}
