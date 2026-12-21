/**
 * Reading the parts of an `order preview` / `menu` response that say something
 * is wrong, or that the user has a choice to make. Pure functions: dd-cli often
 * reports `success: true` beside all of these, so they are checked explicitly.
 */

type Obj = Record<string, any>;

// ---------------------------------------------------------------------------
// Scheduled windows
// ---------------------------------------------------------------------------

export interface DeliveryWindow {
  /** YYYY-MM-DD as dd-cli dates it (the store's local day). */
  date?: string;
  /** Store-local label, e.g. "9:20 PM-9:40 PM". Quote verbatim. */
  display?: string;
  /** What to pass as scheduled_time: the window's midpoint, UTC. */
  scheduled_time: string;
}

type ParsedWindow = DeliveryWindow & { min: number; max: number };

function parseWindows(availability: Obj | null | undefined): ParsedWindow[] {
  const days = availability?.available_days;
  if (!Array.isArray(days)) return [];
  const out: ParsedWindow[] = [];
  for (const day of days) {
    const d = day?.day_timestamp;
    const date =
      d?.year && d?.month && d?.day
        ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`
        : undefined;
    for (const w of Array.isArray(day?.time_windows) ? day.time_windows : []) {
      const min = Date.parse(w?.range_min);
      const max = Date.parse(w?.range_max);
      const scheduled_time = w?.midpoint_timestamp ?? w?.range_min;
      if (Number.isNaN(min) || Number.isNaN(max) || !scheduled_time) continue;
      out.push({ date, display: w.display_string, scheduled_time, min, max });
    }
  }
  return out.sort((a, b) => a.min - b.min);
}

const publicWindow = ({ date, display, scheduled_time }: ParsedWindow): DeliveryWindow => ({
  date,
  display,
  scheduled_time,
});

/** Evenly spaced picks, always including the first and last. */
function sample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))]);
}

/**
 * A handful of windows per day. A real response can carry 170+ of them across
 * five days, far too much to hand the model on every preview; an exact time is
 * checked against the full list by checkScheduledTime instead.
 */
export function summarizeWindows(availability: Obj | null | undefined) {
  const byDay = new Map<string, ParsedWindow[]>();
  for (const w of parseWindows(availability)) {
    const key = w.date ?? "unknown";
    byDay.set(key, [...(byDay.get(key) ?? []), w]);
  }
  if (!byDay.size) return undefined;
  return [...byDay].map(([date, windows]) => ({
    date,
    window_count: windows.length,
    sample_windows: sample(windows, 4).map(({ display, scheduled_time }) => ({ display, scheduled_time })),
  }));
}

/** The three windows closest to a time, in chronological order. */
const nearestWindows = (windows: ParsedWindow[], t: number): DeliveryWindow[] =>
  [...windows]
    .sort((a, b) => Math.abs((a.min + a.max) / 2 - t) - Math.abs((b.min + b.max) / 2 - t))
    .slice(0, 3)
    .sort((a, b) => a.min - b.min)
    .map(publicWindow);

/** How DoorDash refuses a scheduled time it doesn't offer (seen live, 0.2.6). */
export const SCHEDULED_TIME_REFUSED = /CART_SCHEDULED_TIME_UNAVAILABLE/;

/** The answer when DoorDash refused the time: its word is final, so never valid. */
export function refusedScheduledTime(requested: string, availability: Obj | null | undefined) {
  const t = Date.parse(requested);
  // A window that contains the refused time is stale; don't offer it back.
  const open = parseWindows(availability).filter((w) => !(t >= w.min && t <= w.max));
  const nearest = Number.isNaN(t) ? [] : nearestWindows(open, t);
  return {
    requested,
    valid: false,
    ...(nearest.length ? { nearest_windows: nearest } : {}),
    note: nearest.length
      ? "DoorDash refused this delivery time, so there is no quote. Offer the user nearest_windows and preview again with the scheduled_time they pick."
      : "DoorDash refused this delivery time, so there is no quote, and no alternatives came back. Ask the user for another time or offer ASAP.",
  };
}

/**
 * Whether a requested time falls inside a window the store offers. DoorDash
 * has quoted unavailable times as if nothing were wrong, so a successful
 * preview is not proof; when it does refuse, see refusedScheduledTime.
 *
 * `valid: null` means it could not be checked — never that the time is fine.
 */
export function checkScheduledTime(requested: string, availability: Obj | null | undefined) {
  const windows = parseWindows(availability);
  const t = Date.parse(requested);
  if (Number.isNaN(t) || !/(z|[+-]\d{2}:?\d{2})$/i.test(requested.trim())) {
    return {
      requested,
      valid: false,
      note: "scheduled_time must be a full ISO 8601 timestamp in UTC (ending in Z). Preview again with one before going further.",
    };
  }
  if (!windows.length) {
    return {
      requested,
      valid: null,
      note: "The store returned no delivery windows, so this time could not be checked. Tell the user it is unconfirmed.",
    };
  }
  const hit = windows.find((w) => t >= w.min && t <= w.max);
  if (hit) return { requested, valid: true, window: publicWindow(hit) };
  return {
    requested,
    valid: false,
    nearest_windows: nearestWindows(windows, t),
    note: "The store offers no delivery window at this time, even though the preview succeeded. Do NOT submit. Offer the user nearest_windows and preview again with the scheduled_time they pick.",
  };
}

// ---------------------------------------------------------------------------
// Problems and payment split
// ---------------------------------------------------------------------------

const PROBLEM_FIELDS = ["placement_blocked", "warning", "error_type", "error_category", "error_message"];

/**
 * Problems reported beside a successful quote. Looked for at the top level and
 * on the quote, and omitted when empty — a clean preview returns undefined.
 */
export function previewProblems(raw: Obj): Obj | undefined {
  const out: Obj = {};
  for (const key of PROBLEM_FIELDS) {
    const value = raw?.[key] || raw?.quote?.[key];
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * How a work budget and a personal card divide the total. The server's own
 * `instructions` text is dropped, as everywhere else in Peckish: response data
 * informs the model, it does not direct it.
 */
export function paymentSplit(raw: Obj): Obj | undefined {
  const split = raw?.payment_split ?? raw?.quote?.payment_split;
  if (!split || typeof split !== "object") return undefined;
  const { instructions: _dropped, ...rest } = split;
  return rest;
}

// ---------------------------------------------------------------------------
// Menu completeness
// ---------------------------------------------------------------------------

/**
 * The store's full item count when DoorDash cut the menu short, from "Only the
 * first 150 of 232 items are listed". Null when the menu wasn't cut.
 *
 * The "Retrieved 251 items" count in the same message is not usable: live, it
 * exceeds the store's own total (251 vs 232), including on uncut menus.
 */
export function truncatedMenuTotal(message: unknown): number | null {
  const m =
    typeof message === "string" ? message.match(/first\s+[\d,]+\s+of\s+([\d,]+)\s+items/i) : null;
  return m ? Number(m[1].replace(/,/g, "")) : null;
}
