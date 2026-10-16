import { ArrowRightToLine, Music, Trash2, Volume2, VolumeX } from "lucide-react";
import { useEffect, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { useAudioWaveform } from "@/hooks/useAudioPeaks";
import BackgroundWaveform from "./BackgroundWaveform";
import Row, { type CutSpan } from "./Row";

export interface AttachedAudioTimelineTrack {
	id: string;
	url: string;
	name: string;
	startMs: number;
	gain: number;
	muted?: boolean;
}

export type AttachedAudioPatch = Partial<
	Pick<AttachedAudioTimelineTrack, "startMs" | "gain" | "muted">
>;

const controlClass =
	"flex h-7 items-center gap-1 rounded border border-white/10 bg-black/50 px-2 hover:bg-white/10";

/** One lane per attached sound file: its waveform at its start time, plus level controls. */
export function AttachedAudioRow({
	track,
	videoDurationMs,
	currentTimeMs,
	cutSpans,
	onChange,
	onRemove,
}: {
	track: AttachedAudioTimelineTrack;
	videoDurationMs: number;
	currentTimeMs: number;
	cutSpans?: readonly CutSpan[];
	onChange?: (id: string, patch: AttachedAudioPatch) => void;
	onRemove?: (id: string) => void;
}) {
	const t = useScopedT("timeline");
	const waveform = useAudioWaveform(track.url);
	// Typed text stays as-is until it parses, so "1." or "-" can be typed on the way to a value.
	const [startText, setStartText] = useState(() => formatSeconds(track.startMs));
	useEffect(
		() =>
			setStartText((text) =>
				Math.round(Number(text) * 1000) === track.startMs ? text : formatSeconds(track.startMs),
			),
		[track.startMs],
	);

	return (
		<Row
			id={`row-attached-audio-${track.id}`}
			label={t("lanes.audio")}
			cutSpans={cutSpans}
			background={
				<BackgroundWaveform
					peaks={waveform?.peaks ?? null}
					videoDurationMs={videoDurationMs}
					offsetMs={track.startMs}
					sourceDurationMs={waveform?.durationMs}
					topInset={3}
					bottomInset={3}
				/>
			}
		>
			<div
				className="absolute inset-y-0 left-2 z-20 flex items-center gap-2 text-[11px] text-white/80"
				onPointerDown={(event) => event.stopPropagation()}
				onClick={(event) => event.stopPropagation()}
			>
				<Music className="h-3.5 w-3.5 shrink-0 text-[#34B27B]" aria-hidden="true" />
				<span className="max-w-40 truncate font-medium" title={track.name}>
					{track.name}
				</span>
				<button
					type="button"
					className="inline-flex h-7 w-7 items-center justify-center rounded border border-white/10 bg-black/50 hover:bg-white/10"
					onClick={() => onChange?.(track.id, { muted: !track.muted })}
					aria-label={track.muted ? t("attachedAudio.unmute") : t("attachedAudio.mute")}
					title={track.muted ? t("attachedAudio.unmute") : t("attachedAudio.mute")}
				>
					{track.muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
				</button>
				<label className={controlClass} title={t("attachedAudio.startHint")}>
					<span>{t("attachedAudio.start")}</span>
					<input
						type="number"
						step={0.1}
						value={startText}
						onChange={(event) => {
							setStartText(event.target.value);
							const seconds = Number(event.target.value);
							if (event.target.value.trim() && Number.isFinite(seconds)) {
								onChange?.(track.id, { startMs: Math.round(seconds * 1000) });
							}
						}}
						onBlur={() => setStartText(formatSeconds(track.startMs))}
						className="w-14 bg-transparent text-right tabular-nums outline-none"
						aria-label={t("attachedAudio.startHint")}
					/>
					<span className="text-white/45">s</span>
				</label>
				<button
					type="button"
					className={controlClass}
					onClick={() => onChange?.(track.id, { startMs: Math.round(currentTimeMs) })}
					title={t("attachedAudio.toPlayhead")}
					aria-label={t("attachedAudio.toPlayhead")}
				>
					<ArrowRightToLine className="h-3.5 w-3.5" />
				</button>
				<label className={controlClass}>
					<span>{t("attachedAudio.level")}</span>
					<input
						type="range"
						min={0}
						max={2}
						step={0.05}
						value={track.gain}
						onChange={(event) => onChange?.(track.id, { gain: Number(event.target.value) })}
						className="w-20 accent-[#34B27B]"
						aria-label={t("attachedAudio.level")}
					/>
				</label>
				<button
					type="button"
					className="inline-flex h-7 w-7 items-center justify-center rounded border border-white/10 bg-black/50 text-white/70 hover:bg-red-500/20 hover:text-red-300"
					onClick={() => onRemove?.(track.id)}
					title={t("attachedAudio.remove")}
					aria-label={t("attachedAudio.remove")}
				>
					<Trash2 className="h-3.5 w-3.5" />
				</button>
			</div>
		</Row>
	);
}

function formatSeconds(ms: number): string {
	return String(Math.round(ms) / 1000);
}
