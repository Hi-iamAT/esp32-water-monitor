/**
 * Shared water-level math — the single source of truth for the
 * server-side ingest API (the ESP32 firmware mirrors this in
 * `SmartFill.ino` with `SENSOR_TO_RIM_OFFSET_CM`).
 *
 * Conventions (identical on device and server):
 *  - `emptyDistanceCm` (D0): sensor → water-surface distance measured during
 *    calibration with the container EMPTY. It is the reference plane, not
 *    necessarily the physical container height.
 *  - `distanceCm` (d): current sensor → water-surface distance.
 *  - The top 2 cm directly below the sensor can never be measured (HC-SR04
 *    blind zone / sensor-to-rim offset), so the usable fill height is
 *    `D0 − 2 cm` — NOT `D0`.
 *  - water_height_cm = D0 − d        (0 when empty, D0−2 at the blind zone)
 *  - percent         = (D0 − d)/(D0 − 2) × 100, clamped 0…100
 *  - free_space_cm   = max(0, d − 2)  (surface up to the blind-zone edge)
 *
 * Example: D0 = 27.0, d = 8.6
 *   → height 18.4 cm, percent 73.6 %, free space 6.6 cm
 */

/** HC-SR04 style sensor: echoes closer than ~2 cm are unreliable. */
export const SENSOR_MIN_DISTANCE_CM = 2
/** HC-SR04 style sensor: max unobstructed range (~4 m). */
export const SENSOR_MAX_DISTANCE_CM = 400

/**
 * Blind zone / sensor-to-rim offset, in cm. Must match the firmware's
 * `SENSOR_TO_RIM_OFFSET_CM` (2.0f): the percentage is measured against the
 * usable height `D0 − 2` and the free space excludes the top 2 cm.
 */
export const SENSOR_BLIND_OFFSET_CM = 2

/** A distance this far beyond the calibration reference is treated as invalid. */
export const DISTANCE_OVERFLOW_MARGIN_FACTOR = 1.2

export type LevelSummary = {
  distanceCm: number
  waterHeightCm: number
  waterLevelPercent: number
  freeSpaceCm: number
  sensorValid: boolean
}

export function round(value: number, digits: number): number {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

/** Clamp a number into [min, max]; returns NaN as min. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/**
 * Check whether a raw sensor distance is physically plausible for
 * a container calibrated at `emptyDistanceCm`.
 */
export function isDistancePlausible(
  distanceCm: number,
  emptyDistanceCm: number,
): boolean {
  return (
    Number.isFinite(distanceCm) &&
    Number.isFinite(emptyDistanceCm) &&
    emptyDistanceCm > 0 &&
    distanceCm >= SENSOR_MIN_DISTANCE_CM &&
    distanceCm <= Math.max(
      SENSOR_MAX_DISTANCE_CM,
      emptyDistanceCm * DISTANCE_OVERFLOW_MARGIN_FACTOR,
    )
  )
}

/**
 * Derive the full level summary from a raw sensor distance.
 * Invalid readings are reported with `sensorValid: false` and zeros elsewhere
 * — invalid readings are still worth storing (see `device_events.sensor_error`).
 */
export function computeLevel(
  distanceCm: number,
  emptyDistanceCm: number,
): LevelSummary {
  if (!isDistancePlausible(distanceCm, emptyDistanceCm)) {
    return {
      distanceCm: Number.isFinite(distanceCm) ? round(distanceCm, 2) : 0,
      waterHeightCm: 0,
      waterLevelPercent: 0,
      freeSpaceCm: 0,
      sensorValid: false,
    }
  }
  // Usable fill height ends 2 cm below the sensor (blind zone) — matches
  // the firmware: percent = height / (D0 − 2) × 100.
  const usableHeightCm = Math.max(
    emptyDistanceCm - SENSOR_BLIND_OFFSET_CM,
    0.01,
  )
  const waterHeightCm = Math.min(
    Math.max(0, emptyDistanceCm - distanceCm),
    usableHeightCm,
  )
  const percent = clamp((waterHeightCm / usableHeightCm) * 100, 0, 100)
  return {
    distanceCm: round(distanceCm, 2),
    waterHeightCm: round(waterHeightCm, 2),
    waterLevelPercent: round(percent, 1),
    // Free space excludes the unmeasurable 2 cm below the sensor.
    freeSpaceCm: round(Math.max(0, distanceCm - SENSOR_BLIND_OFFSET_CM), 2),
    sensorValid: true,
  }
}

export type LevelStatus =
  | 'empty'
  | 'low'
  | 'medium'
  | 'high'
  | 'very-high'
  | 'overflow-risk'

export function levelStatus(percent: number): LevelStatus {
  if (percent >= 90) return 'overflow-risk'
  if (percent >= 75) return 'very-high'
  if (percent >= 50) return 'high'
  if (percent >= 25) return 'medium'
  if (percent >= 5) return 'low'
  return 'empty'
}

export const LEVEL_STATUS_LABEL: Record<LevelStatus, string> = {
  empty: 'Empty',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  'very-high': 'Very high',
  'overflow-risk': 'Near overflow',
}
