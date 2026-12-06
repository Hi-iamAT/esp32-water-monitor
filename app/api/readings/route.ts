import crypto from "node:crypto";

import { NextRequest } from "next/server";

import { createSupabaseServiceClient } from "@/lib/supabase/service";
import {
  computeLevel,
  isDistancePlausible,
  levelStatus,
} from "@/lib/level";
import type { Container, Device, Reading } from "@/types/database";

/**
 * Device ingest endpoint: ESP32 → Next.js API → Supabase.
 *
 * Auth:  `X-API-Key: wm_…` (or `Authorization: Bearer wm_…`), matched by
 *        SHA-256 hash against the device row. One credential per device.
 * Trust: the device's height/percent/free-space fields are sanity checks;
 *        the server recomputes everything from `empty_distance_cm` and is
 *        authoritative.
 *
 * The response doubles as a config channel — the device adopts the
 * returned interval/thresholds/reference so Settings take effect on the
 * next request without a second endpoint.
 */

type Payload = {
  device_code?: string;
  container_id?: string;
  distance_cm?: number | string;
  water_height_cm?: number | string;
  water_level_percent?: number | string;
  free_space_cm?: number | string;
  sensor_valid?: boolean;
  firmware_version?: string;
  wifi_rssi?: number;
  mode?: "reading" | "calibration";
  empty_distance_cm?: number | string;

  /* SmartFill 2.0 — ACTUAL pump state reported by the device. */
  pump_status?: boolean;
  control_mode?: string;
  pump_runtime_seconds?: number | string;
  system_started?: boolean;
  pump_locked?: boolean;
  /** Sensor-to-rim blind-zone offset used by the device (cm, e.g. 2.5). */
  sensor_offset_cm?: number | string;
  /** True when the user just picked AUTO/MANUAL on the ESP32 and wants device_commands synced. */
  sync_command?: boolean;
  /** Firmware-supplied reason (e.g. AUTO_LOW, MANUAL_CMD, TANK_FULL, MAX_RUNTIME). */
  stop_reason?: string;
  reason?: string;
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-api-key, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: object, status = 200) {
  const text = JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json",
      // Never cache device ingest responses; every POST carries new state.
      "Cache-Control": "no-store",
    },
  });
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(request: NextRequest) {
  let body: Payload;
  try {
    body = (await request.json()) as Payload;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }

  /* ── 1. Authentication ─────────────────────────────────── */
  const apiKey = extractApiKey(request);
  if (!apiKey || !body.device_code) {
    return json({ ok: false, error: "missing_credentials" }, 401);
  }

  const apiKeyHash = crypto
    .createHash("sha256")
    .update(apiKey)
    .digest("hex");

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return json(
      { ok: false, error: "server_not_configured", hint: "set SUPABASE env vars" },
      503,
    );
  }
  const supabase = createSupabaseServiceClient();

  const deviceRow = await supabase
    .from("devices")
    .select("*")
    .eq("device_code", body.device_code)
    .eq("api_key_hash", apiKeyHash)
    .maybeSingle();
  const device = (deviceRow.data ?? null) as Device | null;

  if (!device) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  /* ── 2. Resolve container (must belong to this device) ─── */
  let container: Container | null = null;
  if (body.container_id) {
    const containerRow = await supabase
      .from("containers")
      .select("*")
      .eq("id", body.container_id)
      .eq("device_id", device.id)
      .maybeSingle();
    container = (containerRow.data ?? null) as Container | null;
  } else {
    const activeRow = await supabase
      .from("containers")
      .select("*")
      .eq("device_id", device.id)
      .eq("is_active", true)
      .order("calibrated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    container = (activeRow.data ?? null) as Container | null;
  }

  if (!container) {
    // Allow auto-creating the first container when the device reports empty_distance_cm.
    const reportedEmpty = toNumber(body.empty_distance_cm);
    if (reportedEmpty === null || reportedEmpty <= 0 || reportedEmpty > 400) {
      return json(
        { ok: false, error: "no_container", hint: "calibrate a container or send container_id" },
        404,
      );
    }
  }

  /* ── 2b. Auto-create a new container on new device calibration ── */
  const reportedEmpty = toNumber(body.empty_distance_cm);
  if (
    reportedEmpty !== null &&
    reportedEmpty > 0 &&
    reportedEmpty <= 400
  ) {
    const roundedEmpty = Math.round(reportedEmpty * 10) / 10;
    const currentEmpty = container ? Number(container.empty_distance_cm) : null;
    const heightChanged =
      currentEmpty === null || Math.abs(currentEmpty - roundedEmpty) >= 0.3;

    if (body.mode === "calibration" || heightChanged) {
      const inserted = await supabase
        .from("containers")
        .insert({ device_id: device.id, empty_distance_cm: roundedEmpty })
        .select("*")
        .single();

      if (!inserted.error && inserted.data) {
        const newContainer = inserted.data as Container;
        await supabase
          .from("containers")
          .update({ is_active: false })
          .eq("device_id", device.id)
          .neq("id", newContainer.id);
        await supabase
          .from("containers")
          .update({ is_active: true })
          .eq("id", newContainer.id);
        await supabase
          .from("devices")
          .update({ calibration_pending: false })
          .eq("id", device.id);

        await supabase.from("device_events").insert([
          {
            device_id: device.id,
            container_id: newContainer.id,
            event_type: "calibration_completed",
            message: `Auto-calibrated ${newContainer.container_name} at ${roundedEmpty.toFixed(1)} cm reference from device.`,
          },
          {
            device_id: device.id,
            container_id: newContainer.id,
            event_type: "container_changed",
            message: `Active container switched to ${newContainer.container_name}.`,
          },
        ]);

        container = newContainer;
      }
    }
  }

  if (!container) {
    return json(
      { ok: false, error: "no_container", hint: "calibrate a container or send container_id" },
      404,
    );
  }

  /* ── 3. Validate & recompute (server is authoritative) ─── */
  const distance = toNumber(body.distance_cm);
  if (distance === null) {
    return json({ ok: false, error: "invalid_distance" }, 400);
  }

  const emptyDistance = Number(container.empty_distance_cm);
  const plausible = isDistancePlausible(distance, emptyDistance);

  // Mirror the device's own math. The firmware uses SENSOR_TO_RIM_OFFSET_CM
  // for the usable height and free space but does not send the offset
  // directly. It does send `free_space_cm = max(0, d − offset)`, so the
  // offset is recoverable exactly — and follows future firmware changes.
  const reportedOffset = toNumber(body.sensor_offset_cm);
  const reportedFree = toNumber(body.free_space_cm);
  const inferredOffset =
    reportedFree !== null && reportedFree > 0
      ? Math.round((distance - reportedFree) * 10) / 10
      : null;
  const sensorOffsetCm =
    reportedOffset !== null && reportedOffset > 0 && reportedOffset < 20
      ? Math.round(reportedOffset * 10) / 10
      : inferredOffset !== null && inferredOffset > 0 && inferredOffset < 20
        ? inferredOffset
        : null;

  const level = computeLevel(
    distance,
    emptyDistance,
    sensorOffsetCm ?? undefined,
  );

  // Reduced validity: ESP32's own sensor_valid + physical plausibility.
  const sensorValid = (body.sensor_valid ?? true) && plausible;

  /* ── 4. Threshold-crossing bookkeeping (before insert) ─── */
  const prevReadingRow = await supabase
    .from("readings")
    // `*` keeps this working before/after the pump migration: missing optional
    // columns are simply absent instead of making the whole query fail.
    .select("*")
    .eq("container_id", container.id)
    .order("recorded_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const previous = (prevReadingRow.data ?? null) as
    | Pick<
        Reading,
        | "water_level_percent"
        | "sensor_valid"
        | "pump_status"
        | "control_mode"
        | "system_started"
      >
    | null;

  const threshold = Number(device.threshold_buzzer);
  const crossed90 =
    sensorValid &&
    level.waterLevelPercent >= threshold &&
    (previous == null || previous.water_level_percent < threshold);

  /* ── 5. Insert the reading ─────────────────────────────── */

  // Pump fields: validate types / allowed values; store the ACTUAL state
  // reported by the ESP32 (never a website-requested command).
  const controlMode =
    body.control_mode === "AUTO" || body.control_mode === "MANUAL"
      ? body.control_mode
      : null;
  if (body.control_mode !== undefined && !controlMode) {
    return json({ ok: false, error: "invalid_control_mode" }, 400);
  }
  const pumpRuntime = toNumber(body.pump_runtime_seconds);
  const pumpRuntimeSeconds =
    pumpRuntime === null ? null : Math.max(0, Math.round(pumpRuntime));
  const systemStarted =
    typeof body.system_started === "boolean" ? body.system_started : null;

  const reading: Reading = {
    id: 0,
    device_id: device.id,
    container_id: container.id,
    distance_cm: level.distanceCm,
    water_height_cm: level.waterHeightCm,
    water_level_percent: level.waterLevelPercent,
    free_space_cm: level.freeSpaceCm,
    sensor_valid: sensorValid,
    pump_status: body.pump_status ?? null,
    control_mode: controlMode,
    pump_runtime_seconds: pumpRuntimeSeconds,
    system_started: systemStarted,
    pump_locked: typeof body.pump_locked === "boolean" ? body.pump_locked : null,
    recorded_at: new Date().toISOString(),
  };

  const baseRow = {
    device_id: reading.device_id,
    container_id: reading.container_id,
    distance_cm: reading.distance_cm,
    water_height_cm: reading.water_height_cm,
    water_level_percent: reading.water_level_percent,
    free_space_cm: reading.free_space_cm,
    sensor_valid: reading.sensor_valid,
    pump_status: reading.pump_status,
    control_mode: reading.control_mode,
    pump_runtime_seconds: reading.pump_runtime_seconds,
  };

  const extraFields =
    reading.system_started !== null || reading.pump_locked !== null
      ? {
          ...(reading.system_started !== null ? { system_started: reading.system_started } : {}),
          ...(reading.pump_locked !== null ? { pump_locked: reading.pump_locked } : {}),
        }
      : {};

  let insertResult = await supabase
    .from("readings")
    .insert({ ...baseRow, ...extraFields });

  // Graceful fallback if schema-pump.sql hasn't been re-run for system_started/pump_locked.
  if (insertResult.error && Object.keys(extraFields).length > 0) {
    insertResult = await supabase.from("readings").insert(baseRow);
  }
  if (insertResult.error) {
    return json({ ok: false, error: "storage_failed" }, 500);
  }

  /* ── 5b. Actual pump transition → one pump_events row ─────
     Only when the reported state differs from the previous actual
     state — never per reading, never on button clicks. Without a
     previous pump status (first reading ever) we don't guess. */
  const prevPump = previous?.pump_status ?? null;
  const reportedPump = body.pump_status ?? null;
  if (reportedPump !== null && prevPump !== null && reportedPump !== prevPump) {
    const eventReason = body.stop_reason ?? body.reason ?? null;
    if (reportedPump) {
      await supabase.from("pump_events").insert({
        device_code: device.device_code,
        event_type: "STARTED",
        stop_reason: eventReason,
      });
    } else {
      // Device reports 0 once the pump is off; compute runtime from the
      // matching STARTED row when no positive runtime was provided.
      let durationSeconds: number | null =
        pumpRuntimeSeconds !== null && pumpRuntimeSeconds > 0
          ? pumpRuntimeSeconds
          : null;
      if (durationSeconds === null) {
        const { data: lastStarted } = await supabase
          .from("pump_events")
          .select("occurred_at")
          .eq("device_code", device.device_code)
          .eq("event_type", "STARTED")
          .order("occurred_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (lastStarted?.occurred_at) {
          durationSeconds = Math.max(
            0,
            Math.round(
              (Date.now() - new Date(lastStarted.occurred_at).getTime()) / 1000,
            ),
          );
        }
      }
      await supabase.from("pump_events").insert({
        device_code: device.device_code,
        event_type: "STOPPED",
        runtime_seconds: durationSeconds ?? undefined,
        stop_reason: eventReason,
      });
    }
  }

  /* ── 6. Device heartbeat + events ──────────────────────── */
  const wasOnline = device.is_online && deriveRecentlyOnline(device);

  await supabase
    .from("devices")
    .update({
      last_seen: reading.recorded_at,
      is_online: true,
      ...(device.firmware_version !== body.firmware_version && body.firmware_version
        ? { firmware_version: body.firmware_version }
        : {}),
      ...(typeof body.wifi_rssi === "number"
        ? { last_wifi_rssi: Math.round(body.wifi_rssi) }
        : {}),
    })
    .eq("id", device.id);

  const events: Array<Record<string, unknown>> = [];

  if (!wasOnline) {
    events.push({
      device_id: device.id,
      event_type: "device_connected",
      message:
        device.last_seen
          ? `${device.device_code} came back online.`
          : `${device.device_code} is online for the first time.`,
    });
  }

  if (!sensorValid) {
    // Throttled: at most one sensor_error event per 5 minutes per device.
    const recent = await supabase
      .from("device_events")
      .select("id")
      .eq("device_id", device.id)
      .eq("event_type", "sensor_error")
      .gte(
        "created_at",
        new Date(Date.now() - 5 * 60_000).toISOString(),
      )
      .limit(1);
    if (!recent.data || recent.data.length === 0) {
      events.push({
        device_id: device.id,
        container_id: container.id,
        event_type: "sensor_error",
        message: `Invalid reading (distance ${body.distance_cm} cm, reference ${emptyDistance} cm).`,
      });
    }
  }

  if (crossed90) {
    events.push({
      device_id: device.id,
      container_id: container.id,
      event_type: "water_level_90",
      message: `Water reached ${level.waterLevelPercent}% in ${container.container_name} — buzzer alerted locally.`,
    });
  }

  if (events.length > 0) {
    await supabase.from("device_events").insert(events);
  }

  /* ── 7. Config ack + command channel ─────────────────────
     The ESP32 chooses its mode only when the user presses OK after boot:
     system_started flips false → true (1× OK = AUTO, 2× OK = MANUAL).
     Mirror that choice into device_commands so the website shows the
     device's mode. Website commands are never overwritten here: the device
     applies them without flipping system_started. `sync_command` is an
     optional fast-path for firmware that asks for an immediate sync. */
  const startedNow =
    controlMode !== null &&
    systemStarted === true &&
    previous?.system_started === false;
  if ((startedNow || body.sync_command === true) && controlMode) {
    // Never clobber a fresh website MANUAL/ON that is still waiting for the
    // device to apply it (for example, a click that happened while the device
    // was booting). Only a stale/device-originated row gets overwritten.
    const { data: existingCommand } = await supabase
      .from("device_commands")
      .select("mode, pump, expires_at, updated_by")
      .eq("device_code", device.device_code)
      .maybeSingle();

    const freshWebsiteManual =
      existingCommand?.updated_by != null &&
      existingCommand.mode === "MANUAL" &&
      existingCommand.pump === "ON" &&
      (existingCommand.expires_at === null ||
        new Date(existingCommand.expires_at).getTime() > Date.now());

    if (!freshWebsiteManual) {
      const nowIso = new Date().toISOString();
      await supabase.from("device_commands").upsert(
        {
          device_code: device.device_code,
          mode: controlMode,
          pump: "OFF",
          updated_at: nowIso,
          expires_at: null,
          updated_by: null,
          acknowledged_at: nowIso,
        },
        { onConflict: "device_code" },
      );
    }
  }

  /* The response doubles as a config channel, and now ALSO carries
     the current pump command — so a device that POSTs regularly
     doesn't need a separate GET /api/device-command poll. */
  const { data: commandRow } = await supabase
    .from("device_commands")
    .select("mode, pump, updated_at, expires_at")
    .eq("device_code", device.device_code)
    .maybeSingle();

  return json({
    ok: true,
    container_id: container.id,
    container_name: container.container_name,
    empty_distance_cm: emptyDistance,
    interval_seconds: device.interval_seconds,
    thresholds: {
      led25: Number(device.threshold_led25),
      led50: Number(device.threshold_led50),
      led75: Number(device.threshold_led75),
      buzzer: threshold,
    },
    computed: {
      water_height_cm: level.waterHeightCm,
      water_level_percent: level.waterLevelPercent,
      free_space_cm: level.freeSpaceCm,
      status: levelStatus(level.waterLevelPercent),
    },
    command: (commandRow ?? null) as
      | {
          mode: "AUTO" | "MANUAL";
          pump: "ON" | "OFF";
          updated_at: string;
          expires_at: string | null;
        }
      | null,
  });
}

/* ── helpers ───────────────────────────────────────────────── */

function extractApiKey(request: NextRequest): string | null {
  const header = request.headers.get("x-api-key");
  if (header) return header.trim();

  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

function toNumber(v: number | string | undefined): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** `is_online` alone is not enough — the grace window double-checks it. */
function deriveRecentlyOnline(device: Device): boolean {
  if (!device.last_seen) return false;
  const ageMs = Date.now() - new Date(device.last_seen).getTime();
  return ageMs <= Math.max(60, device.interval_seconds * 2) * 1000;
}
