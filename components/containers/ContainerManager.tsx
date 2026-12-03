"use client";

import { useState, useTransition } from "react";
import {
  calibrateContainer,
  renameContainer,
  retireContainer,
  setContainerActive,
} from "@/app/actions";
import type { Device } from "@/types/database";
import type { ContainersData } from "@/lib/view-types";
import { levelStatus, SENSOR_BLIND_OFFSET_CM } from "@/lib/level";
import { StatusChip, LevelStatusChip } from "@/components/StatusChip";

export function ContainerManager({
  devices,
  containers,
  source,
}: {
  devices: ContainersData["devices"];
  containers: ContainersData["containers"];
  source: "live" | "mock";
}) {
  return (
    <div className="space-y-6">
      {source === "mock" && (
        <p className="rounded-xl bg-amber-50 dark:bg-amber-900/20 px-4 py-2.5 text-sm text-amber-800 dark:text-amber-400 ring-1 ring-inset ring-amber-600/20">
          Demo data — run <code className="font-mono">supabase/schema.sql</code>{" "}
          to enable persistence.
        </p>
      )}
      <CalibrateForm devices={devices} />
      <ContainerGrid containers={containers} />
    </div>
  );
}

/* ── Calibration ──────────────────────────────────────────── */

function CalibrateForm({ devices }: { devices: Device[] }) {
  const [pending, startTransition] = useTransition();
  const [deviceId, setDeviceId] = useState(devices[0]?.id ?? "");
  const [distance, setDistance] = useState("");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  if (devices.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-[#d6d1c7] bg-[#fffefa] p-6 text-center text-sm text-[#5b7083]">
        Register a device first (Devices page), then calibrate containers here.
      </div>
    );
  }

  return (
    <section className="rounded-2xl border border-[#e3dfd7] bg-[#fffefa] p-5 shadow-[0_1px_3px_rgba(19,42,62,0.05)]">
      <h2 className="text-base font-semibold text-[#132a3e]">
        Calibrate a new container
      </h2>
      <p className="mt-1 max-w-xl text-xs text-[#5b7083]">
        With the container <strong className="text-[#132a3e]">empty</strong>, measure the distance from the
        ultrasonic sensor to the water surface. That reference (D0) defines 0%.
        100% is reached {SENSOR_BLIND_OFFSET_CM} cm below the sensor — the
        HC-SR04 blind zone is excluded from the usable height (matching the
        device firmware).
      </p>

      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const value = parseFloat(distance);
          setFeedback(null);
          startTransition(async () => {
            const res = await calibrateContainer({
              deviceId,
              emptyDistanceCm: value,
            });
            if (res.error) {
              setFeedback({ ok: false, text: res.error });
            } else {
              setFeedback({
                ok: true,
                text: `Saved — assigned "${res.container_name}" and set it active.`,
              });
              setDistance("");
            }
          });
        }}
      >
        {devices.length > 1 && (
          <div>
            <label className="mb-1 block text-xs font-medium text-[#42586b]">
              Device
            </label>
            <select
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="rounded-lg border border-[#d6d1c7] bg-white px-3 py-2 text-sm text-[#132a3e] outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-200"
            >
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.device_name} ({d.device_code})
                </option>
              ))}
            </select>
          </div>
        )}
        <div>
          <label className="mb-1 block text-xs font-medium text-[#42586b]">
            Empty-reference distance (cm)
          </label>
          <input
            type="number"
            step="0.1"
            min="0.1"
            max="400"
            required
            value={distance}
            onChange={(e) => setDistance(e.target.value)}
            placeholder="e.g. 27.0"
            className="w-44 rounded-lg border border-[#d6d1c7] bg-white px-3 py-2 text-sm text-[#132a3e] placeholder:text-[#8294a5] outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-200"
          />
        </div>
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-500 disabled:opacity-60"
        >
          {pending ? "Saving…" : "Calibrate container"}
        </button>
      </form>

      {feedback && (
        <p
          className={`mt-3 rounded-lg border px-3 py-2 text-sm ${
            feedback.ok
              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
              : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {feedback.text}
        </p>
      )}
    </section>
  );
}

/* ── Container cards ──────────────────────────────────────── */

function ContainerGrid({
  containers,
}: {
  containers: ContainersData["containers"];
}) {
  if (containers.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-[#d6d1c7] bg-[#fffefa] p-10 text-center text-sm text-[#5b7083]">
        No containers calibrated yet.
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {containers.map((c) => (
        <ContainerCard key={c.id} container={c} />
      ))}
    </div>
  );
}

function ContainerCard({
  container: c,
}: {
  container: ContainersData["containers"][number];
}) {
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(c.container_name);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const current = c.current_reading;
  const percent = current?.sensor_valid ? current.water_level_percent : null;
  const status = percent !== null ? levelStatus(percent) : null;

  function saveName() {
    startTransition(async () => {
      const res = await renameContainer({
        containerId: c.id,
        name: draftName,
      });
      if (res.error) setError(res.error);
      else {
        setError(null);
        setEditing(false);
      }
    });
  }

  return (
    <article
      className={`rounded-2xl border bg-[#fffefa] p-5 shadow-[0_1px_3px_rgba(19,42,62,0.05)] ${
        c.is_active ? "border-sky-300 ring-1 ring-sky-200" : "border-[#e3dfd7]"
      } ${!c.is_active ? "opacity-85" : ""}`}
    >
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {editing ? (
            <div className="flex items-center gap-2">
              <input
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                maxLength={60}
                className="w-40 rounded-lg border border-[#d6d1c7] bg-white px-2 py-1 text-sm text-[#132a3e] outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-200"
                autoFocus
              />
              <button
                onClick={saveName}
                disabled={pending}
                className="rounded-lg bg-emerald-600 px-2 py-1 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Save
              </button>
              <button
                onClick={() => {
                  setEditing(false);
                  setDraftName(c.container_name);
                  setError(null);
                }}
                className="rounded-lg bg-[#f2efe8] px-2 py-1 text-xs font-medium text-[#42586b]"
              >
                ✕
              </button>
            </div>
          ) : (
            <h3 className="truncate text-base font-semibold text-[#132a3e]">
              {c.container_name}
            </h3>
          )}
          <p className="mt-0.5 text-xs text-[#5b7083]">
            #{c.container_number} · calibrated{" "}
            {new Date(c.calibrated_at).toLocaleDateString()} · ref{" "}
            {c.empty_distance_cm} cm
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {c.is_active ? (
            <StatusChip variant="online">Active</StatusChip>
            ) : (
            <StatusChip variant="neutral">Inactive</StatusChip>
          )}
        </div>
      </header>

      <div className="mt-4 flex items-center justify-between rounded-xl border border-[#e3dfd7]/80 bg-[#f6f4ef] px-4 py-3">
        <div>
          <p className="text-2xl font-bold text-[#132a3e]">
            {percent !== null ? `${percent}%` : "—"}
          </p>
          <p className="text-xs text-[#5b7083]">
            {current
              ? `${current.water_height_cm} cm water · ${current.free_space_cm} cm free`
              : "No readings yet"}
          </p>
        </div>
        {status && <LevelStatusChip status={status} />}
      </div>

      <footer className="mt-4 flex flex-wrap items-center gap-2">
        {!editing && (
          <button
            onClick={() => setEditing(true)}
            className="rounded-lg border border-[#d6d1c7] bg-white px-2.5 py-1.5 text-xs font-medium text-[#42586b] hover:border-[#b8b1a5]"
          >
            Rename
          </button>
        )}
        {!c.is_active && (
          <button
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                const res = await setContainerActive({ containerId: c.id });
                if (res.error) setError(res.error);
              })
            }
            className="rounded-lg border border-sky-300 bg-sky-50 px-2.5 py-1.5 text-xs font-medium text-sky-700 hover:bg-sky-100"
          >
            Set active
          </button>
        )}
        {c.is_active && (
          <button
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                const res = await retireContainer({ containerId: c.id });
                if (res.error) setError(res.error);
              })
            }
            className="rounded-lg border border-[#d6d1c7] bg-white px-2.5 py-1.5 text-xs font-medium text-[#42586b] hover:border-[#b8b1a5]"
          >
            Deactivate
          </button>
        )}
        <a
          href={`/history?container=${c.id}`}
          className="ml-auto rounded-lg bg-sky-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-sky-500"
        >
          View history →
        </a>
      </footer>

      {error && (
        <p className="mt-2 rounded-lg border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700">
          {error}
        </p>
      )}
    </article>
  );
}
