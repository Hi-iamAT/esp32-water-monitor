"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import type { DeviceCommand, PumpEvent, Reading } from "@/types/database";
import type { DashboardSnapshot, DeviceWithOnline } from "@/lib/view-types";
import { DashboardView } from "@/components/dashboard/DashboardView";

type CoState = {
  /** The server-sent snapshot the state object was built from. */
  initial: DashboardSnapshot;
  /** What the UI currently shows (server initial + realtime merges). */
  snap: DashboardSnapshot;
  /** Ticking clock for friendly relative times. */
  now: Date;
};

/** How often the dashboard falls back to a server refresh. */
const POLL_FALLBACK_MS = 12_000;
/** Skip the fallback while realtime is still delivering readings. */
const REALTIME_FRESH_MS = 25_000;

/**
 * Live dashboard shell:
 *  - subscribes to Supabase Realtime INSERTs on `readings` and merges the new
 *    row instantly (level, height, free space, pump state, mode, …),
 *  - refreshes the full server snapshot on every new reading, so derived
 *    values (runtime today, cycles, pump events, device telemetry) stay in
 *    step as well,
 *  - falls back to a server refresh every 12 s while the tab is visible, but
 *    only when the socket has not delivered a reading in the last 25 s (a
 *    socket can report SUBSCRIBED and still miss rows),
 *  - refreshes when the tab becomes visible again (mobile browsers suspend
 *    sockets in the background and miss events).
 */
export function DashboardLive({ initial }: { initial: DashboardSnapshot }) {
  const router = useRouter();

  // State bundle; the "adopt refreshed server data" adjustment happens
  // during render (React-sanctioned pattern) — not inside an effect.
  const [co, setCo] = useState<CoState>(() => ({
    initial: initial,
    snap: initial,
    now: new Date(initial.now),
  }));
  if (co.initial !== initial) {
    // Adopt the fresh snapshot unless realtime already delivered a newer
    // reading (a refresh can race an INSERT by a moment) — but always adopt
    // when the active container changed (device calibration).
    const containerChanged =
      co.snap.activeContainer?.id !== initial.activeContainer?.id;
    const serverAt = initial.latestReading
      ? Date.parse(initial.latestReading.recorded_at)
      : 0;
    const shownAt = co.snap.latestReading
      ? Date.parse(co.snap.latestReading.recorded_at)
      : 0;
    setCo({
      initial: initial,
      snap: containerChanged || serverAt >= shownAt ? initial : co.snap,
      now: new Date(
        Math.max(co.now.getTime(), new Date(initial.now).getTime()),
      ),
    });
  }

  // Coalesce refreshes: one reading INSERT also touches `devices` and often
  // `pump_events`, so a burst of events must not trigger a burst of renders.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      router.refresh();
    }, 750);
  }, [router]);

  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [],
  );

  // Track the active container outside the realtime callbacks so a reading
  // for a newly-calibrated container can trigger a fresh snapshot.
  const activeContainerIdRef = useRef<string | null>(
    initial.activeContainer?.id ?? null,
  );
  useEffect(() => {
    activeContainerIdRef.current = co.snap.activeContainer?.id ?? null;
  }, [co.snap.activeContainer?.id]);

  // Wall-clock time of the last reading delivered by the socket. Used to
  // decide whether the polling fallback is still needed.
  const lastRealtimeAtRef = useRef(0);

  // Ticking clock (client only, after hydration; async callback = allowed).
  useEffect(() => {
    const t = setInterval(() => {
      setCo((prev) => ({ ...prev, now: new Date() }));
    }, 15_000);
    return () => clearInterval(t);
  }, []);

  // Realtime subscription (only meaningful for live snapshots).
  useEffect(() => {
    if (co.initial.source !== "live") return;
    if (
      !process.env.NEXT_PUBLIC_SUPABASE_URL ||
      !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    )
      return;

    const supabase = createSupabaseBrowserClient();
    const channel = supabase
      .channel("dashboard-live")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "readings" },
        (payload) => {
          const reading = payload.new as Reading;
          lastRealtimeAtRef.current = Date.now();
          // A reading for another container means the device was recalibrated
          // and a new container became active — reload the whole snapshot.
          if (activeContainerIdRef.current !== reading.container_id) {
            refresh();
            return;
          }
          setCo((prev) => {
            const s = prev.snap;
            // Keep "runtime today" in step with the device's current run
            // (the snapshot already included the previous run duration).
            const prevRun = s.latestReading?.pump_status
              ? (s.latestReading.pump_runtime_seconds ?? 0)
              : 0;
            const nextRun = reading.pump_status
              ? (reading.pump_runtime_seconds ?? 0)
              : 0;
            const merged = {
              ...s,
              latestReading: reading,
              recentReadings: [
                reading,
                ...s.recentReadings.filter((r) => r.id !== reading.id),
              ].slice(0, 10),
              todayPumpSeconds:
                s.todayPumpSeconds === null
                  ? null
                  : Math.max(0, s.todayPumpSeconds - prevRun + nextRun),
            };
            return { ...prev, now: new Date(), snap: merged };
          });
          // Pull the complete snapshot so every derived field stays in step.
          refresh();
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "devices" },
        (payload) => {
          const updated = payload.new as DeviceWithOnline;
          setCo((prev) => {
            const s = prev.snap;
            const merged =
              s.device?.id === updated.id
                ? { ...s, device: { ...s.device, ...updated } }
                : s;
            return { ...prev, now: new Date(), snap: merged };
          });
          // `online` is derived from `last_seen` on the server, so pull a
          // fresh snapshot instead of keeping the stale derived flag.
          refresh();
        },
      )
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "pump_events" },
        (payload) => {
          const ev = payload.new as PumpEvent;
          setCo((prev) => {
            const s = prev.snap;
            const merged =
              s.device && ev.device_code === s.device.device_code
                ? {
                    ...s,
                    pumpEvents: [ev, ...s.pumpEvents].slice(0, 20),
                    todayPumpSeconds:
                      s.todayPumpSeconds === null
                        ? s.todayPumpSeconds
                        : s.todayPumpSeconds +
                          (ev.event_type === "STOPPED"
                            ? (ev.runtime_seconds ?? 0)
                            : 0),
                    cyclesToday:
                      s.cyclesToday === null
                        ? s.cyclesToday
                        : s.cyclesToday + (ev.event_type === "STARTED" ? 1 : 0),
                  }
                : s;
            return { ...prev, now: new Date(), snap: merged };
          });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "device_commands" },
        (payload) => {
          if (payload.eventType === "DELETE") return;
          const cmd = payload.new as DeviceCommand;
          setCo((prev) => {
            const s = prev.snap;
            const merged =
              s.device && cmd.device_code === s.device.device_code
                ? { ...s, command: cmd }
                : s;
            return { ...prev, now: new Date(), snap: merged };
          });
        },
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
    // Re-subscribe when the snapshot turns live (demo → configured).
  }, [co.initial.source, refresh, router]);

  // Server-side fallback: if the socket has not delivered a reading lately,
  // re-fetch the snapshot on a timer. Always refresh when the tab comes back
  // to the foreground (mobile browsers suspend sockets and miss rows).
  useEffect(() => {
    if (co.initial.source !== "live") return;
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const realtimeFresh =
        lastRealtimeAtRef.current > 0 &&
        Date.now() - lastRealtimeAtRef.current < REALTIME_FRESH_MS;
      if (!realtimeFresh) router.refresh();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const t = setInterval(tick, POLL_FALLBACK_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [co.initial.source, router]);

  return <DashboardView snap={co.snap} now={co.now} />;
}
