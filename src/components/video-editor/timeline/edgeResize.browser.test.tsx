import { cleanup, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import { I18nProvider } from "@/contexts/I18nContext";
import { ShortcutsProvider } from "@/contexts/ShortcutsContext";
import TimelineEditor from "./TimelineEditor";
import "@/index.css";

// The contexts talk to Electron, which a plain browser does not have.
(window as unknown as { electronAPI: object }).electronAPI = {
	getPlatform: async () => "win32",
	getShortcuts: async () => null,
	onShortcutsChanged: () => () => undefined,
};

const TOTAL = 3_600_000;
const LABELS = 84;

interface TestSpan {
	start: number;
	end: number;
}
let current: TestSpan;
let commits = 0;

function Harness({ initial }: { initial: TestSpan }) {
	const [span, setSpan] = useState(initial);
	current = span;
	const noop = () => undefined;
	return (
		<I18nProvider>
			<ShortcutsProvider>
				<div style={{ width: 1200, height: 500, display: "flex", flexDirection: "column" }}>
					<TimelineEditor
						videoDuration={TOTAL / 1000}
						currentTime={0}
						zoomRegions={[]}
						onZoomAdded={noop}
						onZoomSpanChange={noop}
						onZoomDelete={noop}
						selectedZoomId={null}
						onSelectZoom={noop}
						trimRegions={[{ id: "trim-1", startMs: span.start, endMs: span.end }]}
						onTrimSpanChange={(_, next) => {
							commits++;
							setSpan(next);
						}}
						aspectRatio="16:9"
						onAspectRatioChange={noop}
					/>
				</div>
			</ShortcutsProvider>
		</I18nProvider>
	);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function mouse(type: "mouseMoved" | "mousePressed" | "mouseReleased", x: number, y: number) {
	// CDP works in page coordinates; the test runs in a frame that may be offset and scaled.
	const frame = window.frameElement?.getBoundingClientRect() ?? new DOMRect(0, 0, innerWidth, 0);
	const scale = frame.width / innerWidth;
	// biome-ignore lint/suspicious/noExplicitAny: the CDP session type has no domain methods
	await (cdp() as any).send("Input.dispatchMouseEvent", {
		type,
		x: frame.left + x * scale,
		y: frame.top + y * scale,
		button: "left",
		buttons: type === "mouseReleased" ? 0 : 1,
		clickCount: 1,
	});
}

async function drag(from: { x: number; y: number }, toX: number, holdMs = 0) {
	await mouse("mouseMoved", from.x, from.y);
	await mouse("mousePressed", from.x, from.y);
	for (let i = 1; i <= 8; i++) {
		await mouse("mouseMoved", from.x + ((toX - from.x) * i) / 8, from.y);
		await pause(16);
	}
	await pause(holdMs);
	await mouse("mouseReleased", toX, from.y);
	await pause(100);
}

async function setup(initial: TestSpan, zoomIn: boolean) {
	const { container } = render(<Harness initial={initial} />);
	const timeline = container.querySelector<HTMLElement>(".min-h-\\[190px\\]");
	if (!timeline) throw new Error("timeline not found");
	const item = container.querySelector<HTMLElement>('[data-timeline-item-id="trim-1"]');
	if (!item) throw new Error("item not found");
	await pause(100);
	const box = timeline.getBoundingClientRect();
	const left = box.left + LABELS;
	if (zoomIn) {
		for (let i = 0; i < 8; i++) {
			timeline.dispatchEvent(
				new WheelEvent("wheel", {
					bubbles: true,
					cancelable: true,
					ctrlKey: true,
					deltaY: -100,
					clientX: (left + box.right) / 2,
					clientY: box.top + 20,
				}),
			);
			await pause(20);
		}
	}
	await pause(100);
	return {
		item,
		left,
		right: box.right,
		width: box.right - left,
		y: item.getBoundingClientRect().top + 12,
	};
}

beforeEach(async () => {
	commits = 0;
	await page.viewport(1300, 700);
});
afterEach(cleanup);

describe("resizing at the edges of the timeline", () => {
	it("pulls the end of a block that runs past both sides back into view", async () => {
		const { item, left, right, width, y } = await setup({ start: 0, end: TOTAL }, true);
		expect(item.getBoundingClientRect().right).toBeGreaterThan(right + 50);
		await drag({ x: right - 4, y }, right - 304);
		await waitFor(() => expect(commits).toBe(1));
		expect(current.start).toBe(0);
		expect(Math.abs(item.getBoundingClientRect().right - (right - 300))).toBeLessThan(
			width * 0.011 + 2,
		);

		await drag({ x: left + 4, y }, left + 204);
		await waitFor(() => expect(commits).toBe(2));
		expect(Math.abs(item.getBoundingClientRect().left - (left + 200))).toBeLessThan(
			width * 0.011 + 2,
		);
	});

	it("scrolls while a handle is held at the side, stretching the block out of view", async () => {
		const { item, right, y } = await setup({ start: 1_700_000, end: 1_850_000 }, true);
		const rect = item.getBoundingClientRect();
		await drag({ x: rect.right - 4, y }, right - 2, 600);
		await waitFor(() => expect(commits).toBe(1));
		const msPerPx = 150_000 / rect.width;
		expect(current.start).toBe(1_700_000);
		expect(current.end).toBeGreaterThan(1_850_000 + (right - rect.right + 100) * msPerPx);
	});

	it("does not change a block when a handle at the side is only clicked", async () => {
		const { right, y } = await setup({ start: 0, end: TOTAL }, true);
		await drag({ x: right - 4, y }, right - 4);
		expect(commits).toBe(0);
	});

	it("ignores a small slip on the handle of an off-screen edge", async () => {
		const { right, y } = await setup({ start: 0, end: TOTAL }, true);
		await drag({ x: right - 4, y }, right - 10);
		expect(commits).toBe(0);
	});

	it("does not commit a resize that changes nothing", async () => {
		const { right, y } = await setup({ start: 1_000_000, end: TOTAL }, false);
		await drag({ x: right - 4, y }, right + 40);
		expect(commits).toBe(0);
	});

	it("stops scrolling once the handle is pulled past the other end of the block", async () => {
		const { item, left, y } = await setup({ start: 1_700_000, end: 1_850_000 }, true);
		const before = item.getBoundingClientRect();
		await drag({ x: before.right - 4, y }, left + 2, 800);
		await waitFor(() => expect(commits).toBe(1));
		expect(Math.abs(item.getBoundingClientRect().left - before.left)).toBeLessThan(2);
	});

	it("keeps the other edge in place when pulled past the end or start of the video", async () => {
		const { item, left, right, y } = await setup({ start: 1_000_000, end: 2_000_000 }, false);
		await drag({ x: item.getBoundingClientRect().right - 4, y }, right + 60);
		await waitFor(() => expect(commits).toBe(1));
		expect(current).toEqual({ start: 1_000_000, end: TOTAL });
		await drag({ x: item.getBoundingClientRect().left + 4, y }, left - 60);
		await waitFor(() => expect(commits).toBe(2));
		expect(current).toEqual({ start: 0, end: TOTAL });
		// And back off both edges again.
		await drag({ x: right - 4, y }, right - 104);
		await drag({ x: left + 4, y }, left + 104);
		expect(current.start).toBeGreaterThan(200_000);
		expect(current.end).toBeLessThan(TOTAL - 200_000);
	});

	it("leaves a block where it is dropped near an edge, without snapping to it", async () => {
		const { item, left, right, y } = await setup({ start: 1_000_000, end: 2_000_000 }, false);
		let rect = item.getBoundingClientRect();
		await drag({ x: rect.right - 4, y }, right - 10); // 6px short of the end
		expect(commits).toBe(1);
		expect(current.end).toBeLessThan(TOTAL - 10_000);

		rect = item.getBoundingClientRect();
		await drag({ x: rect.right - 4, y }, rect.right - 204);
		rect = item.getBoundingClientRect();
		const middle = (rect.left + rect.right) / 2;
		await drag({ x: middle, y }, middle + (right - 6 - rect.right));
		expect(commits).toBe(3);
		expect(current.end).toBeLessThan(TOTAL - 10_000);
		expect(current.end).toBeGreaterThan(TOTAL - 40_000);
		expect(left).toBeGreaterThan(0);
	});
});
