import { normalizeRecordedBlurs, type RecordedBlur } from "./liveBlur";

export interface ProjectMedia {
	screenVideoPath: string;
	webcamVideoPath?: string;
	webcamOffsetMs?: number;
	microphoneAudioPath?: string;
	microphoneOffsetMs?: number;
	microphoneGain?: number;
	microphoneMuted?: boolean;
	/** Sound files the user attached in the editor (music, voice-over, effects). */
	attachedAudio?: AttachedAudioTrack[];
	cursorCaptureMode?: CursorCaptureMode;
}

/**
 * A sound file mixed into the recording. It sits on the recording's own timeline, like the
 * microphone track: trims cut it and speed regions change its rate.
 */
export interface AttachedAudioTrack {
	id: string;
	path: string;
	/** Where the file starts on the recording timeline (ms). Negative skips into the file. */
	startMs: number;
	/** Level multiplier, 0..2. */
	gain: number;
	muted?: boolean;
	/** Path relative to the project file, written on save so copied projects still find it. */
	relativePath?: string;
}

export const ATTACHED_AUDIO_EXTENSIONS = [
	"mp3",
	"wav",
	"m4a",
	"aac",
	"ogg",
	"oga",
	"opus",
	"flac",
	"weba",
	"webm",
] as const;
const ATTACHED_AUDIO_MAX_START_MS = 6 * 60 * 60 * 1000;
const ATTACHED_AUDIO_MAX_TRACKS = 32;

export function clampAttachedAudioStartMs(value: number): number {
	return Math.max(
		-ATTACHED_AUDIO_MAX_START_MS,
		Math.min(ATTACHED_AUDIO_MAX_START_MS, Math.round(value)),
	);
}

export function clampAttachedAudioGain(value: number): number {
	return Math.max(0, Math.min(2, value));
}

/** File name shown for an attached sound file; accepts Windows and POSIX paths. */
export function attachedAudioName(audioPath: string): string {
	return audioPath.split(/[\\/]/).filter(Boolean).pop() ?? audioPath;
}

export function normalizeAttachedAudio(candidate: unknown): AttachedAudioTrack[] | undefined {
	if (!Array.isArray(candidate)) return undefined;
	const tracks: AttachedAudioTrack[] = [];
	const ids = new Set<string>();
	for (const entry of candidate.slice(0, ATTACHED_AUDIO_MAX_TRACKS)) {
		if (!entry || typeof entry !== "object") continue;
		const raw = entry as Partial<AttachedAudioTrack>;
		const audioPath = normalizePath(raw.path);
		if (!audioPath) continue;
		let id = normalizePath(raw.id) ?? `audio-${tracks.length + 1}`;
		while (ids.has(id)) id = `${id}-${tracks.length + 1}`;
		ids.add(id);
		const relativePath = normalizePath(raw.relativePath);
		tracks.push({
			id,
			path: audioPath,
			startMs:
				typeof raw.startMs === "number" && Number.isFinite(raw.startMs)
					? clampAttachedAudioStartMs(raw.startMs)
					: 0,
			gain:
				typeof raw.gain === "number" && Number.isFinite(raw.gain)
					? clampAttachedAudioGain(raw.gain)
					: 1,
			...(raw.muted === true ? { muted: true } : {}),
			...(relativePath ? { relativePath } : {}),
		});
	}
	return tracks.length ? tracks : undefined;
}

export type CursorCaptureMode = "editable-overlay" | "system" | "hidden";

export interface RecordingSession extends ProjectMedia {
	createdAt: number;
	recordedBlurs?: RecordedBlur[];
}

export interface RecordedVideoAssetInput {
	fileName: string;
	videoData: ArrayBuffer;
}

export interface StoreRecordedSessionInput {
	screen: RecordedVideoAssetInput;
	webcam?: RecordedVideoAssetInput;
	webcamOffsetMs?: number;
	microphone?: RecordedVideoAssetInput;
	microphoneOffsetMs?: number;
	microphoneGain?: number;
	createdAt?: number;
	cursorCaptureMode?: CursorCaptureMode;
	/**
	 * Recording wall-clock duration (ms). The main process patches the WebM Duration
	 * header on streamed recordings (the renderer no longer holds the bytes). Browser
	 * MediaRecorder writes no/zero duration, which breaks the editor seek bar and
	 * timeline for anything that took the streaming path.
	 */
	durationMs?: number;
}

export function mergeRecordingSession(
	base: RecordingSession | null,
	update: RecordingSession,
): RecordingSession {
	return {
		...(base ?? {}),
		...update,
		...(update.recordedBlurs === undefined && base?.recordedBlurs
			? { recordedBlurs: base.recordedBlurs }
			: {}),
	};
}

export function normalizeCursorCaptureMode(value: unknown): CursorCaptureMode | undefined {
	return value === "editable-overlay" || value === "system" || value === "hidden"
		? value
		: undefined;
}

function normalizePath(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}

	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

export function normalizeProjectMedia(candidate: unknown): ProjectMedia | null {
	if (!candidate || typeof candidate !== "object") {
		return null;
	}

	const raw = candidate as Partial<ProjectMedia>;
	const screenVideoPath = normalizePath(raw.screenVideoPath);

	if (!screenVideoPath) {
		return null;
	}

	const webcamVideoPath = normalizePath(raw.webcamVideoPath);
	const microphoneAudioPath = normalizePath(raw.microphoneAudioPath);
	const webcamOffsetMs =
		typeof raw.webcamOffsetMs === "number" && Number.isFinite(raw.webcamOffsetMs)
			? Math.max(-30_000, Math.min(30_000, Math.round(raw.webcamOffsetMs)))
			: undefined;
	const cursorCaptureMode = normalizeCursorCaptureMode(raw.cursorCaptureMode);
	const microphoneOffsetMs =
		typeof raw.microphoneOffsetMs === "number" && Number.isFinite(raw.microphoneOffsetMs)
			? Math.max(-30_000, Math.min(30_000, Math.round(raw.microphoneOffsetMs)))
			: undefined;
	const microphoneGain =
		typeof raw.microphoneGain === "number" && Number.isFinite(raw.microphoneGain)
			? Math.max(0, Math.min(2, raw.microphoneGain))
			: undefined;
	const attachedAudio = normalizeAttachedAudio(raw.attachedAudio);

	return {
		screenVideoPath,
		...(webcamVideoPath ? { webcamVideoPath } : {}),
		...(webcamOffsetMs !== undefined ? { webcamOffsetMs } : {}),
		...(microphoneAudioPath ? { microphoneAudioPath } : {}),
		...(microphoneOffsetMs !== undefined ? { microphoneOffsetMs } : {}),
		...(microphoneGain !== undefined ? { microphoneGain } : {}),
		...(typeof raw.microphoneMuted === "boolean" ? { microphoneMuted: raw.microphoneMuted } : {}),
		...(attachedAudio ? { attachedAudio } : {}),
		...(cursorCaptureMode ? { cursorCaptureMode } : {}),
	};
}

export function normalizeRecordingSession(candidate: unknown): RecordingSession | null {
	if (!candidate || typeof candidate !== "object") {
		return null;
	}

	const raw = candidate as Partial<RecordingSession>;
	const media = normalizeProjectMedia(raw);
	if (!media) {
		return null;
	}

	return {
		...media,
		...(Array.isArray((candidate as RecordingSession).recordedBlurs)
			? { recordedBlurs: normalizeRecordedBlurs((candidate as RecordingSession).recordedBlurs) }
			: {}),
		createdAt:
			typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
				? raw.createdAt
				: Date.now(),
	};
}
