"use client";

import { useEffect, useRef, useState } from "react";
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
  /** True once the realtime socket has successfully delivered anything. */
  realtimeOn: boolean;
};

/**
 * Live dashboard shell:
 *  - subscribes to Supabase Realtime INSERTs on `readings` and UPDATEs on
 *    `devices` (RLS-filtered automatically, only own rows are delivered),
 *  - keeps a ticking clock for friendly "last seen" strings,
 *  - falls back to a full server refresh (polling) if the socket drops.
 */
export function DashboardLive({ initial }: { initial: DashboardSnapshot }) {
  const router = useRouter();

  // State bundle; the "adopt refreshed server data" adjustment happens
  // during render (React-sanctioned pattern) — not inside an effect.
  const [co, setCo] = useState<CoState>(() => ({
    initial: initial,
    snap: initial,
    now: new Date(initial.now),
    realtimeOn: false,
  }));
  if (co.initial !== initial) {
    // Adopt the fresh snapshot unless realtime already has newer data — but
    // always adopt when the active container changed (device calibration).
    const containerChanged =
      co.snap.activeContainer?.id !== initial.activeContainer?.id;
    setCo({
      initial: initial,
      snap: co.realtimeOn && !containerChanged ? co.snap : initial,
      now: new Date(
        Math.max(co.now.getTime(), new Date(initial.now).getTime()),
      ),
      realtimeOn: co.realtimeOn,
    });
  }

  // Track the active container outside the realtime callbacks so a reading
  // for a newly-calibrated container can trigger a fresh snapshot.
  const activeContainerIdRef = useRef<string | null>(
    initial.activeContainer?.id ?? null,
  );
  useEffect(() => {
    activeContainerIdRef.current = co.snap.activeContainer?.id ?? null;
  }, [co.snap.activeContainer?.id]);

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
          // A reading for another container means the device was recalibrated
          // and a new container became active — reload the whole snapshot.
          if (activeContainerIdRef.current !== reading.container_id) {
            router.refresh();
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
            return { ...prev, now: new Date(), realtimeOn: true, snap: merged };
          });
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
            return { ...prev, now: new Date(), realtimeOn: true, snap: merged };
          });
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
            return { ...prev, now: new Date(), realtimeOn: true, snap: merged };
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
            return { ...prev, now: new Date(), realtimeOn: true, snap: merged };
          });
        },
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setCo((prev) => ({ ...prev, realtimeOn: true }));
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setCo((prev) => ({ ...prev, realtimeOn: false }));
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
    // Re-subscribe when the snapshot turns live (demo → configured).
  }, [co.initial.source, router]);

  // Polling fallback while nothing flows through the socket.
  useEffect(() => {
    if (co.realtimeOn) return;
    const t = setInterval(() => router.refresh(), 30_000);
    return () => clearInterval(t);
  }, [co.realtimeOn, router]);

  return <DashboardView snap={co.snap} now={co.now} />;
}
