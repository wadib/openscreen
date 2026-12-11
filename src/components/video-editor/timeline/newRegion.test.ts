import { describe, expect, it } from "vitest";
import { newRegionDurationMs, revealSpan } from "./newRegion";

const HOUR = 3_600_000;

describe("newRegionDurationMs", () => {
	it("takes 5% of the timeline when the whole video is visible", () => {
		expect(newRegionDurationMs({ start: 0, end: HOUR }, HOUR, 100)).toBe(180_000);
	});

	it("follows the visible window, not the video length, when zoomed in", () => {
		expect(newRegionDurationMs({ start: 60_000, end: 120_000 }, HOUR, 100)).toBe(3000);
		expect(newRegionDurationMs({ start: 0, end: 10_000 }, HOUR, 100)).toBe(1000);
	});

	it("never outgrows the window at any zoom level", () => {
		for (const visible of [300, 1000, 5000, 30_000, 600_000, HOUR]) {
			const duration = newRegionDurationMs({ start: 0, end: visible }, HOUR, 100);
			expect(duration).toBeGreaterThanOrEqual(100);
			expect(duration).toBeLessThanOrEqual(visible / 3 + 1);
		}
	});
});

describe("revealSpan", () => {
	const range = { start: 10_000, end: 20_000 };

	it("keeps the view when the span is already visible", () => {
		expect(revealSpan(range, { start: 12_000, end: 13_000 }, HOUR)).toBe(range);
	});

	it("moves the view, at the same zoom, when the span crosses the right edge or is off screen", () => {
		for (const start of [19_800, 50_000, 2000]) {
			const span = { start, end: start + 1000 };
			const next = revealSpan(range, span, HOUR);
			expect(next.end - next.start).toBe(10_000);
			expect(next.start).toBeLessThanOrEqual(span.start);
			expect(next.end).toBeGreaterThanOrEqual(span.end);
		}
	});

	it("stays inside the video", () => {
		expect(revealSpan(range, { start: 24_500, end: 25_000 }, 25_000)).toEqual({
			start: 15_000,
			end: 25_000,
		});
		expect(revealSpan(range, { start: 0, end: 1000 }, 25_000)).toEqual({ start: 0, end: 10_000 });
	});
});
