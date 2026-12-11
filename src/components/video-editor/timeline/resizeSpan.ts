import type { TimeRange } from "./followPlayhead";

export type ResizeEdge = "start" | "end";

/**
 * Moves one edge of a span and leaves the other where it is, even when the moved edge is
 * pulled past the start or end of the video or past the opposite edge.
 */
export function resizeSpan(
	span: TimeRange,
	edge: ResizeEdge,
	value: number,
	minDurationMs: number,
	totalMs: number,
): TimeRange {
	if (edge === "start") {
		const latest = Math.max(0, span.end - minDurationMs);
		return { start: Math.max(0, Math.min(value, latest)), end: span.end };
	}
	const limit = totalMs > 0 ? totalMs : Number.POSITIVE_INFINITY;
	const earliest = Math.min(limit, span.start + minDurationMs);
	return { start: span.start, end: Math.min(limit, Math.max(value, earliest)) };
}
