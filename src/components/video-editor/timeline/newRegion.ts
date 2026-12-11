import { PAGE_LEAD, type TimeRange } from "./followPlayhead";

/** Share of the visible timeline a newly added region takes up. */
const VISIBLE_SHARE = 0.05;
/** Preferred minimum, so a new region is long enough to be useful. */
const PREFERRED_MIN_MS = 1000;
/** The preferred minimum never takes more than this share of the visible timeline. */
const MAX_VISIBLE_SHARE = 0.25;

/**
 * Length of a newly added region. Sized from the visible window rather than the whole
 * video, so adding while zoomed in on a long video doesn't fill past the right edge.
 */
export function newRegionDurationMs(
	range: TimeRange,
	totalMs: number,
	minItemDurationMs: number,
): number {
	const visibleMs = Math.min(Math.max(range.end - range.start, 0), totalMs);
	const preferredMin = Math.min(PREFERRED_MIN_MS, visibleMs * MAX_VISIBLE_SHARE);
	return Math.round(Math.max(minItemDurationMs, preferredMin, visibleMs * VISIBLE_SHARE));
}

/**
 * Moves the visible window, without changing the zoom level, so `span` can be seen in full.
 * Returns the same object when it already can.
 */
export function revealSpan(range: TimeRange, span: TimeRange, totalMs: number): TimeRange {
	const visibleMs = range.end - range.start;
	if (visibleMs <= 0 || visibleMs >= totalMs) return range;
	if (span.start >= range.start && span.end <= range.end) return range;
	const start = Math.max(0, Math.min(totalMs - visibleMs, span.start - visibleMs * PAGE_LEAD));
	return { start, end: start + visibleMs };
}
