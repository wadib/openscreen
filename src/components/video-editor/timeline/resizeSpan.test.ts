import { describe, expect, it } from "vitest";
import { resizeSpan } from "./resizeSpan";

const span = { start: 4000, end: 8000 };

describe("resizeSpan", () => {
	it("moves only the dragged edge", () => {
		expect(resizeSpan(span, "start", 1000, 100, 10_000)).toEqual({ start: 1000, end: 8000 });
		expect(resizeSpan(span, "end", 9000, 100, 10_000)).toEqual({ start: 4000, end: 9000 });
	});

	it("keeps the other edge in place when pulled past the video", () => {
		expect(resizeSpan(span, "start", -5000, 100, 10_000)).toEqual({ start: 0, end: 8000 });
		expect(resizeSpan(span, "end", 15_000, 100, 10_000)).toEqual({ start: 4000, end: 10_000 });
	});

	it("keeps the other edge in place when the edges would cross", () => {
		expect(resizeSpan(span, "start", 9000, 100, 10_000)).toEqual({ start: 7900, end: 8000 });
		expect(resizeSpan(span, "end", 1000, 100, 10_000)).toEqual({ start: 4000, end: 4100 });
	});
});
