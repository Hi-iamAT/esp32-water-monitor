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
 *  - The top `O` cm directly below the sensor can never be measured (HC-SR04
 *    blind zone / sensor-to-rim offset), so the usable fill height is
 *    `D0 − O` — NOT `D0`. `O` comes from the firmware's
 *    `SENSOR_TO_RIM_OFFSET_CM`; the device reports it implicitly through
 *    `free_space_cm`, so `inferBlindOffset()` can recover it per reading.
 *  - water_height_cm = D0 − d        (0 when empty, D0−O at the blind zone)
 *  - percent         = (D0 − d)/(D0 − O) × 100, clamped 0…100
 *  - free_space_cm   = max(0, d − O)  (surface up to the blind-zone edge)
 *
 * Example: D0 = 27.0, d = 8.6, O = 2.5
 *   → height 18.4 cm, percent 75.1 %, free space 6.1 cm
 */

/** HC-SR04 style sensor: echoes closer than ~2 cm are unreliable. */
export const SENSOR_MIN_DISTANCE_CM = 2
/** HC-SR04 style sensor: max unobstructed range (~4 m). */
export const SENSOR_MAX_DISTANCE_CM = 400

/**
 * Fallback blind zone / sensor-to-rim offset, in cm. The firmware's
 * `SENSOR_TO_RIM_OFFSET_CM` is authoritative (currently 2.5f) and the ingest
 * recovers it from the device's reported `free_space_cm`; this constant is
 * only used when that cannot be recovered (near-full / legacy readings).
 */
export const SENSOR_BLIND_OFFSET_CM = 2.5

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
 *
 * `blindOffsetCm` is the device's own sensor-to-rim offset (see
 * `inferBlindOffset`), so the site always matches the firmware's math.
 * Defaults to `SENSOR_BLIND_OFFSET_CM` when it cannot be recovered.
 */
export function computeLevel(
  distanceCm: number,
  emptyDistanceCm: number,
  blindOffsetCm: number = SENSOR_BLIND_OFFSET_CM,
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
  const blindOffset =
    Number.isFinite(blindOffsetCm) && blindOffsetCm > 0 && blindOffsetCm < 20
      ? blindOffsetCm
      : SENSOR_BLIND_OFFSET_CM
  // Usable fill height ends `blindOffset` cm below the sensor (blind zone) —
  // matches the firmware: percent = height / (D0 − offset) × 100.
  const usableHeightCm = Math.max(emptyDistanceCm - blindOffset, 0.01)
  const waterHeightCm = Math.min(
    Math.max(0, emptyDistanceCm - distanceCm),
    usableHeightCm,
  )
  const percent = clamp((waterHeightCm / usableHeightCm) * 100, 0, 100)
  return {
    distanceCm: round(distanceCm, 2),
    waterHeightCm: round(waterHeightCm, 2),
    waterLevelPercent: round(percent, 1),
    // Free space excludes the unmeasurable blind zone below the sensor.
    freeSpaceCm: round(Math.max(0, distanceCm - blindOffset), 2),
    sensorValid: true,
  }
}

/**
 * Recover the sensor-to-rim offset (`O`) a reading was computed with.
 *
 * The firmware uploads `free_space_cm = max(0, d − O)` and the server stores
 * exactly that, so `d − free_space` is `O` whenever free space is positive.
 * Returns null for near-full readings (free space clamped to 0) where the
 * offset is not observable.
 */
export function inferBlindOffset(
  distanceCm: number,
  freeSpaceCm: number,
): number | null {
  if (!(freeSpaceCm > 0)) return null
  const offset = distanceCm - freeSpaceCm
  return Number.isFinite(offset) && offset > 0 && offset < 20
    ? round(offset, 1)
    : null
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
