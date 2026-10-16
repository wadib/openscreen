import { useEffect, useRef, useState } from "react";
import { loadFileAsArrayBuffer } from "@/lib/exporter/streamingDecoder";

let _audioCtx: AudioContext | null = null;
/** Returns the shared AudioContext, creating it lazily on first call. */
function getAudioCtx(): AudioContext {
	if (!_audioCtx) _audioCtx = new AudioContext();
	return _audioCtx;
}

/**
 * Offloads peak computation to a Web Worker (zero-copy via Transferable).
 * On abort, the worker is terminated and the promise rejects with AbortError.
 */
function computePeaksInWorker(
	audioBuffer: AudioBuffer,
	signal?: AbortSignal,
): Promise<Float32Array> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new DOMException("Aborted", "AbortError"));
			return;
		}

		const worker = new Worker(new URL("./audioPeaksWorker.ts", import.meta.url), {
			type: "module",
		});

		const onAbort = () => {
			worker.terminate();
			reject(new DOMException("Aborted", "AbortError"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		// slice() creates an owned copy so the transfer is safe and the
		// AudioBuffer remains valid if anything else holds a reference.
		const channels: Float32Array[] = [];
		for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
			channels.push(audioBuffer.getChannelData(c).slice());
		}

		worker.onmessage = (e: MessageEvent<Float32Array>) => {
			signal?.removeEventListener("abort", onAbort);
			worker.terminate();
			resolve(e.data);
		};

		worker.onerror = (e) => {
			signal?.removeEventListener("abort", onAbort);
			worker.terminate();
			reject(e);
		};

		worker.postMessage(
			{ channels, duration: audioBuffer.duration },
			channels.map((ch) => ch.buffer),
		);
	});
}

/**
 * Decodes audio from `videoUrl` into paired [min, max] peaks (length = 2 * N
 * blocks). Returns `null` while decoding, and stays `null` on no audio track or
 * decode failure (silent degradation). Results are cached in a ref scoped to the
 * hook instance, so they survive re-renders and waveform toggles but not unmount.
 */
export function useAudioPeaks(videoUrl?: string): Float32Array | null {
	return useAudioWaveform(videoUrl)?.peaks ?? null;
}

export interface AudioWaveform {
	peaks: Float32Array;
	/** Length of the decoded audio, which the peaks span. */
	durationMs: number;
}

/** `useAudioPeaks` plus the decoded duration, for audio that does not span the whole video. */
export function useAudioWaveform(videoUrl?: string): AudioWaveform | null {
	const cacheRef = useRef<Map<string, AudioWaveform>>(new Map());
	const [waveform, setWaveform] = useState<AudioWaveform | null>(() =>
		videoUrl ? (cacheRef.current.get(videoUrl) ?? null) : null,
	);

	useEffect(() => {
		if (!videoUrl) {
			setWaveform(null);
			return;
		}

		const cached = cacheRef.current.get(videoUrl);
		if (cached) {
			setWaveform(cached);
			return;
		}

		setWaveform(null);
		let cancelled = false;
		const controller = new AbortController();

		(async () => {
			try {
				const { data: arrayBuffer } = await loadFileAsArrayBuffer(videoUrl);
				if (cancelled) return;
				const audioBuffer = await getAudioCtx().decodeAudioData(arrayBuffer);
				if (cancelled) return;
				const p = await computePeaksInWorker(audioBuffer, controller.signal);
				if (cancelled) return;
				const decoded = { peaks: p, durationMs: audioBuffer.duration * 1000 };
				cacheRef.current.set(videoUrl, decoded);
				setWaveform(decoded);
			} catch (err) {
				// AbortError means the effect cleaned up, so no state update needed.
				if (err instanceof DOMException && err.name === "AbortError") return;
				// No audio track or unsupported format: degrade to no waveform, but log
				// so an unexpectedly-missing waveform is diagnosable.
				console.warn("useAudioPeaks: could not decode audio for waveform:", err);
				if (!cancelled) setWaveform(null);
			}
		})();

		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [videoUrl]);

	return waveform;
}
