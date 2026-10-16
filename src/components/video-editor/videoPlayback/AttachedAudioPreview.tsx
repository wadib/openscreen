import { type RefObject, useEffect, useRef } from "react";
import { syncAudibleMedia } from "./syncAudibleMedia";

export interface AttachedAudioPreviewTrack {
	id: string;
	url: string;
	startMs: number;
	gain: number;
	muted?: boolean;
}

/**
 * Plays one attached sound file in step with the preview video, the same way the separate
 * microphone track follows it. The video stays the clock; this element only follows.
 */
export function AttachedAudioPreview({
	track,
	videoRef,
}: {
	track: AttachedAudioPreviewTrack;
	videoRef: RefObject<HTMLVideoElement | null>;
}) {
	const audioRef = useRef<HTMLAudioElement | null>(null);

	useEffect(() => {
		const video = videoRef.current;
		const audio = audioRef.current;
		if (!video || !audio) return;

		// Element volume tops out at 1; levels above that only apply in the export mix.
		audio.volume = Math.max(0, Math.min(1, track.gain));
		audio.muted = Boolean(track.muted);
		let buffering = false;
		// play() on an ended element restarts it, so stay paused once the file has run out.
		const pastEnd = () =>
			Number.isFinite(audio.duration) && video.currentTime - track.startMs / 1000 >= audio.duration;
		const follow = (forceSeek: boolean) => {
			if (pastEnd()) {
				audio.pause();
				return;
			}
			syncAudibleMedia(video, audio, track.startMs, forceSeek);
		};
		const synchronize = () => {
			if (!buffering) follow(false);
		};
		const seek = () => follow(true);
		const wait = () => {
			buffering = true;
			audio.pause();
		};
		const resume = () => {
			buffering = false;
			synchronize();
		};
		seek();
		const timer = window.setInterval(synchronize, 100);
		for (const event of ["play", "pause", "ended"]) video.addEventListener(event, synchronize);
		for (const event of ["seeking", "seeked"]) video.addEventListener(event, seek);
		video.addEventListener("waiting", wait);
		video.addEventListener("playing", resume);
		audio.addEventListener("loadedmetadata", seek);
		return () => {
			window.clearInterval(timer);
			for (const event of ["play", "pause", "ended"]) video.removeEventListener(event, synchronize);
			for (const event of ["seeking", "seeked"]) video.removeEventListener(event, seek);
			video.removeEventListener("waiting", wait);
			video.removeEventListener("playing", resume);
			audio.removeEventListener("loadedmetadata", seek);
			audio.pause();
		};
	}, [videoRef, track.startMs, track.gain, track.muted]);

	return <audio ref={audioRef} src={track.url} preload="auto" />;
}
