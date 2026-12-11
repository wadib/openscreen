import { cleanup, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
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

// biome-ignore lint/suspicious/noExplicitAny: the harness stores every region kind alike
type AnyRegion = any;

function Harness({ currentTime }: { currentTime: number }) {
	const [regions, setRegions] = useState<Record<string, AnyRegion[]>>({});
	const add = (kind: string, extra: object) => (span: { start: number; end: number }) =>
		setRegions((prev) => ({
			...prev,
			[kind]: [
				...(prev[kind] ?? []),
				{ id: `${kind}-1`, startMs: span.start, endMs: span.end, ...extra },
			],
		}));
	const noop = () => undefined;
	return (
		<I18nProvider>
			<ShortcutsProvider>
				<div style={{ width: 1200, height: 500, display: "flex", flexDirection: "column" }}>
					<TimelineEditor
						videoDuration={3600}
						currentTime={currentTime}
						zoomRegions={regions.zoom ?? []}
						onZoomAdded={add("zoom", { depth: 3, focus: { cx: 0.5, cy: 0.5 } })}
						onZoomSpanChange={noop}
						onZoomDelete={noop}
						selectedZoomId={null}
						onSelectZoom={noop}
						trimRegions={regions.trim ?? []}
						onTrimAdded={add("trim", {})}
						speedRegions={regions.speed ?? []}
						onSpeedAdded={add("speed", { speed: 1.5 })}
						annotationRegions={regions.annotation ?? []}
						onAnnotationAdded={add("annotation", { type: "text", content: "x" })}
						aspectRatio="16:9"
						onAspectRatioChange={noop}
					/>
				</div>
			</ShortcutsProvider>
		</I18nProvider>
	);
}

afterEach(cleanup);

describe("adding a region on a zoomed-in timeline", () => {
	it.each([0, 1800])("keeps it inside the visible timeline (playhead at %is)", async (time) => {
		const { container } = render(<Harness currentTime={time} />);
		const timeline = container.querySelector<HTMLElement>(".min-h-\\[190px\\]");
		if (!timeline) throw new Error("timeline not found");
		const box = timeline.getBoundingClientRect();
		// Ctrl+scroll at the left edge, zooming in far from the 1800s playhead.
		for (let i = 0; i < 40; i++) {
			timeline.dispatchEvent(
				new WheelEvent("wheel", {
					bubbles: true,
					cancelable: true,
					ctrlKey: true,
					deltaY: -100,
					clientX: box.left + 90,
					clientY: box.top + 20,
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}

		for (const [key, kind] of [
			["z", "zoom"],
			["t", "trim"],
			["a", "annotation"],
			["s", "speed"],
		]) {
			window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
			await waitFor(() => {
				const item = container.querySelector(`[data-timeline-item-id="${kind}-1"]`);
				expect(item, kind).not.toBeNull();
				const rect = (item as HTMLElement).getBoundingClientRect();
				expect(rect.width, kind).toBeLessThan(box.width * 0.3);
				expect(rect.left, kind).toBeGreaterThanOrEqual(box.left + 84 - 1);
				expect(rect.right, kind).toBeLessThanOrEqual(box.right + 1);
			});
		}
	});
});
