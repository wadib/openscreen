import type { Range, ResizeEndEvent, Span } from "dnd-timeline";
import { useTimelineContext } from "dnd-timeline";
import {
	createContext,
	type PointerEvent as ReactPointerEvent,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { type ResizeEdge, resizeSpan } from "./resizeSpan";

interface EdgeResizeContextValue {
	totalMs: number;
	minItemDurationMs: number;
	/** Scrolls the visible window without changing the zoom level. */
	panBy: (ms: number) => void;
}

export const EdgeResizeContext = createContext<EdgeResizeContextValue>({
	totalMs: 0,
	minItemDurationMs: 100,
	panBy: () => undefined,
});

/** A press that moves less than this is a click, not a resize. */
const CLICK_TOLERANCE_PX = 3;
/** Larger when the real edge is off screen, as a slip would pull it all the way in. */
const OFFSCREEN_TOLERANCE_PX = 10;
/** Pulling a handle this close to the side of the timeline scrolls it. */
const PAN_ZONE_PX = 20;
/** Visible widths scrolled per second while a handle is held at the side. */
const PAN_SPEED = 0.6;

interface ActiveResize {
	edge: ResizeEdge;
	pointerId: number;
	startX: number;
	x: number;
	/** Time between the pointer and the edge it grabbed, kept for the whole drag. */
	grabOffsetMs: number;
	tolerancePx: number;
	moved: boolean;
	/** The edge cannot follow the pointer any further. */
	pinned: boolean;
	original: Span;
	live: Span;
}

/**
 * Resize handles for a timeline item. dnd-timeline only reacts at an item's real edges, so
 * an item running past the visible timeline could not be resized. Here the handle at the
 * visible side works too: it pulls the off-screen edge to the pointer. Holding a handle at
 * the side of the timeline scrolls it, so an item can also be stretched out of view.
 */
export function useEdgeResize(id: string, span: Span) {
	const timeline = useTimelineContext();
	const { totalMs, minItemDurationMs, panBy } = useContext(EdgeResizeContext);
	const [liveSpan, setLiveSpan] = useState<Span | null>(null);
	const [isResizing, setIsResizing] = useState(false);
	const activeRef = useRef<ActiveResize | null>(null);
	const latest = useRef({ timeline, totalMs, minItemDurationMs, panBy, span });
	latest.current = { timeline, totalMs, minItemDurationMs, panBy, span };

	const eventFor = (active: ActiveResize, result: Range | null): ResizeEndEvent => ({
		activatorEvent: new MouseEvent("pointermove", { clientX: active.x }),
		delta: { x: 0 },
		direction: active.edge,
		active: {
			id,
			data: { current: { span, getSpanFromResizeEvent: () => result } },
		},
	});

	const update = () => {
		const active = activeRef.current;
		if (!active?.moved) return;
		const now = latest.current;
		const value = now.timeline.getValueFromScreenX(active.x) + active.grabOffsetMs;
		const next = resizeSpan(now.span, active.edge, value, now.minItemDurationMs, now.totalMs);
		active.pinned = next[active.edge] !== value;
		if (next.start === active.live.start && next.end === active.live.end) return;
		active.live = next;
		setLiveSpan(next);
		now.timeline.onResizeMove?.(eventFor(active, next));
	};
	const updateRef = useRef(update);
	updateRef.current = update;

	useEffect(() => {
		if (!isResizing) return;
		let last = performance.now();
		let frame = 0;
		const tick = (time: number) => {
			const active = activeRef.current;
			const { timeline: tl, panBy: pan } = latest.current;
			const rect = tl.timelineRef.current?.getBoundingClientRect();
			const elapsedMs = Math.min(Math.max(0, time - last), 100);
			last = time;
			if (active?.moved && rect) {
				const rtl = tl.direction === "rtl";
				const left = rect.left + (rtl ? 0 : tl.sidebarWidth);
				const right = rect.right - (rtl ? tl.sidebarWidth : 0);
				// Only scroll towards the side the handle is being pulled to, so grabbing a
				// handle that already sits at the side and pulling it inwards stays put.
				let side = 0;
				if (active.x >= right - PAN_ZONE_PX && active.x > active.startX) side = 1;
				else if (active.x <= left + PAN_ZONE_PX && active.x < active.startX) side = -1;
				if (side !== 0 && !active.pinned) {
					const visibleMs = tl.range.end - tl.range.start;
					pan((rtl ? -side : side) * visibleMs * PAN_SPEED * (elapsedMs / 1000));
				}
				updateRef.current();
			}
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [isResizing]);

	const finish = (commit: boolean) => {
		const active = activeRef.current;
		if (!active) return;
		activeRef.current = null;
		setIsResizing(false);
		setLiveSpan(null);
		// A null span clears the resize guides without changing anything.
		const { live, original } = active;
		const changed = live.start !== original.start || live.end !== original.end;
		if (active.moved) timeline.onResizeEnd(eventFor(active, commit && changed ? live : null));
	};

	const handleProps = (edge: ResizeEdge) => ({
		onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
			if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
			event.stopPropagation();
			event.currentTarget.setPointerCapture(event.pointerId);
			const { start, end } = timeline.range;
			const visibleEdge = edge === "start" ? Math.max(span.start, start) : Math.min(span.end, end);
			activeRef.current = {
				edge,
				pointerId: event.pointerId,
				startX: event.clientX,
				x: event.clientX,
				grabOffsetMs: visibleEdge - timeline.getValueFromScreenX(event.clientX),
				tolerancePx: visibleEdge === span[edge] ? CLICK_TOLERANCE_PX : OFFSCREEN_TOLERANCE_PX,
				moved: false,
				pinned: false,
				original: span,
				live: span,
			};
			setIsResizing(true);
		},
		onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
			const active = activeRef.current;
			if (!active || active.pointerId !== event.pointerId) return;
			active.x = event.clientX;
			if (Math.abs(active.x - active.startX) >= active.tolerancePx) active.moved = true;
			update();
		},
		onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
			if (activeRef.current?.pointerId === event.pointerId) finish(true);
		},
		onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
			if (activeRef.current?.pointerId === event.pointerId) finish(false);
		},
		onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => {
			if (activeRef.current?.pointerId === event.pointerId) finish(false);
		},
	});

	return { liveSpan: liveSpan ?? span, handleProps };
}
