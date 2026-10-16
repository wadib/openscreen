import { AudioSample } from "mediabunny";
import { WebDemuxer } from "web-demuxer";
import type { SpeedRegion, TrimRegion } from "@/components/video-editor/types";
import {
	type AudioEnhancement,
	enhanceAudioBuffer,
	hasAudioEnhancement,
	NO_AUDIO_ENHANCEMENT,
} from "@/lib/audio/audioEnhance";
import { decodeAudioTimeline } from "@/lib/audio/decodeAudioTimeline";
import { type AudioTimelineLayer, renderAudioTimeline } from "./audioTimeline";
import type { ExportAudioMuxerCodec, VideoMuxer } from "./muxer";

const AUDIO_BITRATE = 128_000;
const DECODE_BACKPRESSURE_LIMIT = 20;
const MIN_SPEED_REGION_DELTA_MS = 0.0001;
const SEEK_TIMEOUT_MS = 5_000;

/** A sound file mixed into the export on the recording timeline (microphone or attached). */
export interface ExportAudioLayer {
	url: string;
	offsetMs: number;
	gain: number;
	muted?: boolean;
}

export interface ExportAudioCodec {
	encoderCodec: string;
	muxerCodec: ExportAudioMuxerCodec;
	label: string;
	sampleRate: number;
	numberOfChannels: number;
	/** Encoded by the bundled WebAssembly AAC encoder (via the muxer) instead of WebCodecs. */
	software?: boolean;
}

type ExportAudioCodecCandidate = Omit<ExportAudioCodec, "sampleRate" | "numberOfChannels">;

const EXPORT_AUDIO_CODECS: ExportAudioCodecCandidate[] = [
	{ encoderCodec: "mp4a.40.2", muxerCodec: "aac", label: "AAC" },
	{ encoderCodec: "opus", muxerCodec: "opus", label: "Opus" },
];

const SOFTWARE_AAC_SAMPLE_RATES = [
	96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];
const SOFTWARE_AAC_MAX_CHANNELS = 2;

let softwareAacRegistration: Promise<boolean> | null = null;

/**
 * Chromium has no AAC encoder on Linux, which left Linux exports with Opus-in-MP4 (unplayable
 * in some editors and players). Load Mediabunny's WebAssembly AAC encoder there instead. It is
 * only registered when WebCodecs cannot encode AAC, so native encoders keep priority.
 */
export function ensureSoftwareAacEncoder(): Promise<boolean> {
	softwareAacRegistration ??= import("@mediabunny/aac-encoder")
		.then(({ registerAacEncoder }) => {
			registerAacEncoder();
			return true;
		})
		.catch((error) => {
			console.warn("[AudioProcessor] Software AAC encoder unavailable:", error);
			softwareAacRegistration = null;
			return false;
		});
	return softwareAacRegistration;
}

type ExportAudioEncoder = Pick<
	AudioEncoder,
	"state" | "encodeQueueSize" | "configure" | "encode" | "flush" | "close"
>;

/** WebCodecs-shaped encoder that hands raw audio to a muxer which encodes it in software. */
class MuxerSampleEncoder implements ExportAudioEncoder {
	state: CodecState = "unconfigured";
	encodeQueueSize = 0;
	private writes: Promise<void> = Promise.resolve();

	constructor(
		private readonly muxer: VideoMuxer,
		private readonly onError: (error: Error) => void,
	) {}

	configure() {
		this.state = "configured";
	}

	encode(data: AudioData) {
		// Callers close their AudioData right after encode(); keep our own reference.
		const sample = new AudioSample(data.clone());
		this.encodeQueueSize++;
		this.writes = this.writes
			.then(() => this.muxer.addAudioSample(sample))
			.catch((error: Error) => {
				sample.close();
				this.onError(error);
			})
			.finally(() => {
				this.encodeQueueSize--;
			});
	}

	async flush() {
		await this.writes;
	}

	close() {
		this.state = "closed";
	}
}

function createExportAudioEncoder(muxer: VideoMuxer, init: AudioEncoderInit): ExportAudioEncoder {
	return muxer.acceptsAudioSamples
		? new MuxerSampleEncoder(muxer, (error) => init.error(error as DOMException))
		: new AudioEncoder(init);
}

/** Resample and remix a buffer to the export format. */
async function resampleBuffer(
	buffer: AudioBuffer,
	sampleRate: number,
	channels: number,
): Promise<AudioBuffer> {
	if (buffer.sampleRate === sampleRate && buffer.numberOfChannels === channels) return buffer;
	const length = Math.max(1, Math.round(buffer.duration * sampleRate));
	const context = new OfflineAudioContext(channels, length, sampleRate);
	const source = context.createBufferSource();
	source.buffer = buffer;
	source.connect(context.destination);
	source.start(0);
	return context.startRendering();
}

function averageChannels(sourcePlanes: Float32Array[], frame: number) {
	let mixed = 0;
	for (const plane of sourcePlanes) {
		mixed += plane[frame] ?? 0;
	}
	return mixed / Math.max(1, sourcePlanes.length);
}

function weightedSample(
	sourcePlanes: Float32Array[],
	frame: number,
	weights: Array<[channel: number, weight: number]>,
) {
	let mixed = 0;
	let weightSum = 0;
	for (const [channel, weight] of weights) {
		const sample = sourcePlanes[channel]?.[frame];
		if (typeof sample !== "number") {
			continue;
		}
		mixed += sample * weight;
		weightSum += weight;
	}
	return weightSum > 0 ? mixed / weightSum : averageChannels(sourcePlanes, frame);
}

function getStereoDownmixWeights(sourceChannels: number) {
	const centerWeight = Math.SQRT1_2;
	const surroundWeight = Math.SQRT1_2;
	const lfeWeight = 0.5;

	if (sourceChannels >= 8) {
		// Windows 7.1 order: FL, FR, FC, LFE, BL, BR, SL, SR.
		return {
			left: [
				[0, 1],
				[2, centerWeight],
				[3, lfeWeight],
				[4, surroundWeight],
				[6, surroundWeight],
			] satisfies Array<[number, number]>,
			right: [
				[1, 1],
				[2, centerWeight],
				[3, lfeWeight],
				[5, surroundWeight],
				[7, surroundWeight],
			] satisfies Array<[number, number]>,
		};
	}

	if (sourceChannels >= 6) {
		// Windows 5.1 order: FL, FR, FC, LFE, BL, BR.
		return {
			left: [
				[0, 1],
				[2, centerWeight],
				[3, lfeWeight],
				[4, surroundWeight],
			] satisfies Array<[number, number]>,
			right: [
				[1, 1],
				[2, centerWeight],
				[3, lfeWeight],
				[5, surroundWeight],
			] satisfies Array<[number, number]>,
		};
	}

	if (sourceChannels >= 4) {
		return {
			left: [
				[0, 1],
				[2, surroundWeight],
			] satisfies Array<[number, number]>,
			right: [
				[1, 1],
				[3, surroundWeight],
			] satisfies Array<[number, number]>,
		};
	}

	return {
		left: [
			[0, 1],
			[2, centerWeight],
		] satisfies Array<[number, number]>,
		right: [
			[1, 1],
			[2, centerWeight],
		] satisfies Array<[number, number]>,
	};
}

export function downmixPlanarChannelsForExport(
	sourcePlanes: Float32Array[],
	targetChannels: number,
): Float32Array {
	const frameCount = sourcePlanes[0]?.length ?? 0;
	const output = new Float32Array(frameCount * targetChannels);

	if (targetChannels === 1) {
		for (let frame = 0; frame < frameCount; frame++) {
			output[frame] = averageChannels(sourcePlanes, frame);
		}
		return output;
	}

	if (targetChannels !== 2) {
		throw new Error(`Unsupported target channel count: ${targetChannels}`);
	}

	if (sourcePlanes.length === 1) {
		output.set(sourcePlanes[0], 0);
		output.set(sourcePlanes[0], frameCount);
		return output;
	}

	if (sourcePlanes.length === 2) {
		output.set(sourcePlanes[0], 0);
		output.set(sourcePlanes[1], frameCount);
		return output;
	}

	const weights = getStereoDownmixWeights(sourcePlanes.length);
	for (let frame = 0; frame < frameCount; frame++) {
		output[frame] = weightedSample(sourcePlanes, frame, weights.left);
		output[frameCount + frame] = weightedSample(sourcePlanes, frame, weights.right);
	}
	return output;
}

export class AudioProcessor {
	private cancelled = false;

	static async selectSupportedExportCodec(
		sampleRate: number,
		numberOfChannels: number,
	): Promise<ExportAudioCodec | null> {
		const channelOptions = [numberOfChannels];
		if (numberOfChannels > 2) {
			channelOptions.push(2);
		}

		if (!channelOptions.includes(1)) {
			channelOptions.push(1);
		}

		for (const codec of EXPORT_AUDIO_CODECS) {
			for (const channels of channelOptions) {
				const support = await AudioEncoder.isConfigSupported({
					codec: codec.encoderCodec,
					sampleRate,
					numberOfChannels: channels,
					bitrate: AUDIO_BITRATE,
				});
				if (support.supported) {
					return { ...codec, sampleRate, numberOfChannels: channels };
				}
			}
			if (codec.muxerCodec === "aac") {
				const software = await AudioProcessor.selectSoftwareAacCodec(sampleRate, channelOptions);
				if (software) return software;
			}
		}

		return null;
	}

	private static async selectSoftwareAacCodec(
		sampleRate: number,
		channelOptions: number[],
	): Promise<ExportAudioCodec | null> {
		if (!SOFTWARE_AAC_SAMPLE_RATES.includes(sampleRate)) return null;
		const channels = channelOptions.find((count) => count <= SOFTWARE_AAC_MAX_CHANNELS);
		if (!channels || !(await ensureSoftwareAacEncoder())) return null;
		return {
			encoderCodec: "mp4a.40.2",
			muxerCodec: "aac",
			label: "AAC (software)",
			sampleRate,
			numberOfChannels: channels,
			software: true,
		};
	}

	static async selectSupportedExportCodecForSource(
		demuxer: WebDemuxer,
	): Promise<ExportAudioCodec | null> {
		let audioConfig: AudioDecoderConfig;
		try {
			audioConfig = await demuxer.getDecoderConfig("audio");
		} catch {
			return null;
		}

		const codecCheck = await AudioDecoder.isConfigSupported(audioConfig);
		if (!codecCheck.supported) {
			console.warn("[AudioProcessor] Audio codec not supported:", audioConfig.codec);
			return null;
		}

		return AudioProcessor.selectSupportedExportCodec(
			audioConfig.sampleRate || 48000,
			audioConfig.numberOfChannels || 2,
		);
	}

	/**
	 * Two modes: no speed regions uses the fast WebCodecs trim-only pipeline; speed
	 * regions use the pitch-preserving rendered timeline pipeline.
	 */
	async process(
		demuxer: WebDemuxer,
		muxer: VideoMuxer,
		videoUrl: string,
		trimRegions: TrimRegion[] | undefined,
		speedRegions: SpeedRegion[] | undefined,
		validatedDurationSec: number,
		exportCodec: ExportAudioCodec,
		microphoneAudioUrl?: string,
		microphoneOffsetMs = 0,
		microphoneGain = 1,
		microphoneMuted = false,
		options: {
			enhancement?: AudioEnhancement;
			crossfadeSec?: number;
			attachedAudio?: ExportAudioLayer[];
		} = {},
	): Promise<void> {
		const sortedTrims = trimRegions ? [...trimRegions].sort((a, b) => a.startMs - b.startMs) : [];
		const sortedSpeedRegions = speedRegions
			? [...speedRegions]
					.filter((region) => region.endMs - region.startMs > MIN_SPEED_REGION_DELTA_MS)
					.sort((a, b) => a.startMs - b.startMs)
			: [];

		const enhancement = options.enhancement ?? NO_AUDIO_ENHANCEMENT;
		const enhance = hasAudioEnhancement(enhancement);
		const crossfadeSec = Math.max(0, options.crossfadeSec ?? 0);
		const attachedAudio = (options.attachedAudio ?? []).filter(
			(layer) => !layer.muted && layer.gain > 0,
		);
		const hasAttachedAudio = attachedAudio.length > 0;

		// Mixing, crossfades and enhancement all need the whole timeline as one AudioBuffer.
		if (
			sortedSpeedRegions.length === 0 &&
			(microphoneAudioUrl || hasAttachedAudio || enhance || crossfadeSec > 0)
		) {
			const decodeOptions = { isCancelled: () => this.cancelled };
			const info = await demuxer.getMediaInfo();
			const system = info.streams.some((stream) => stream.codec_type_string === "audio")
				? await decodeAudioTimeline(videoUrl, decodeOptions)
				: null;
			const microphone =
				microphoneAudioUrl && !microphoneMuted
					? await decodeAudioTimeline(microphoneAudioUrl, decodeOptions)
					: null;
			if (microphoneAudioUrl && !microphoneMuted && !microphone) {
				throw new Error("Microphone source has no audio track");
			}
			const layers: AudioTimelineLayer[] = [];
			for (const layer of attachedAudio) {
				const buffer = await decodeAudioTimeline(layer.url, decodeOptions);
				if (!buffer) throw new Error(`Attached audio has no audio track: ${layer.url}`);
				layers.push({ buffer, offsetMs: layer.offsetMs, gain: layer.gain });
			}
			let rendered = await renderAudioTimeline(system, microphone, {
				durationSec: validatedDurationSec,
				sampleRate: exportCodec.sampleRate,
				channels: exportCodec.numberOfChannels,
				trimRegions: sortedTrims,
				microphoneOffsetMs,
				microphoneGain,
				microphoneMuted,
				layers,
				crossfadeSec,
			});
			if (rendered && enhance && !this.cancelled) {
				rendered = await enhanceAudioBuffer(rendered, enhancement);
			}
			if (rendered && !this.cancelled) await this.encodeAudioBuffer(rendered, muxer, exportCodec);
			return;
		}

		// Speed edits need timeline playback to preserve pitch.
		if (sortedSpeedRegions.length > 0 || microphoneAudioUrl || hasAttachedAudio) {
			const renderedAudioBlob = await this.renderPitchPreservedTimelineAudio(
				videoUrl,
				sortedTrims,
				sortedSpeedRegions,
				validatedDurationSec,
				[
					...(microphoneAudioUrl
						? [
								{
									url: microphoneAudioUrl,
									offsetMs: microphoneOffsetMs,
									gain: microphoneGain,
									muted: microphoneMuted,
								},
							]
						: []),
					...attachedAudio,
				],
			);
			if (!this.cancelled && renderedAudioBlob.size > 0 && enhance) {
				const decoded = await decodeAudioTimeline(renderedAudioBlob, {
					isCancelled: () => this.cancelled,
				});
				if (decoded && !this.cancelled) {
					const resampled = await resampleBuffer(
						decoded,
						exportCodec.sampleRate,
						exportCodec.numberOfChannels,
					);
					const enhanced = await enhanceAudioBuffer(resampled, enhancement);
					if (!this.cancelled) await this.encodeAudioBuffer(enhanced, muxer, exportCodec);
				}
				return;
			}
			if (!this.cancelled && renderedAudioBlob.size > 0) {
				await this.muxRenderedAudioBlob(renderedAudioBlob, muxer, exportCodec);
				return;
			}
			return;
		}

		// No speed edits: demux/decode/encode with trim timestamp remap. The +0.5s mirrors
		// streamingDecoder.decodeAll's read window so both paths read the same distance past
		// the validated duration boundary.
		const readEndSec = validatedDurationSec + 0.5;
		await this.processTrimOnlyAudio(demuxer, muxer, sortedTrims, readEndSec, exportCodec);
	}

	private async encodeAudioBuffer(buffer: AudioBuffer, muxer: VideoMuxer, codec: ExportAudioCodec) {
		let encodingError: Error | null = null;
		let writes = Promise.resolve();
		const encoder = createExportAudioEncoder(muxer, {
			output: (chunk, metadata) => {
				writes = writes
					.then(() => muxer.addAudioChunk(chunk, metadata))
					.catch((error: Error) => {
						encodingError = error;
					});
			},
			error: (error) => {
				encodingError = error;
			},
		});
		try {
			encoder.configure({
				codec: codec.encoderCodec,
				sampleRate: buffer.sampleRate,
				numberOfChannels: buffer.numberOfChannels,
				bitrate: AUDIO_BITRATE,
			});
			for (let position = 0; position < buffer.length && !this.cancelled; position += 4096) {
				if (encodingError) throw encodingError;
				const frames = Math.min(4096, buffer.length - position);
				const data = new Float32Array(frames * buffer.numberOfChannels);
				for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
					data.set(
						buffer.getChannelData(channel).subarray(position, position + frames),
						channel * frames,
					);
				}
				const audio = new AudioData({
					format: "f32-planar",
					sampleRate: buffer.sampleRate,
					numberOfChannels: buffer.numberOfChannels,
					numberOfFrames: frames,
					timestamp: Math.round((position * 1_000_000) / buffer.sampleRate),
					data,
				});
				try {
					encoder.encode(audio);
				} finally {
					audio.close();
				}
				// Wait for the queue to drain instead of flushing: a mid-stream flush pads the
				// encoder's partial frame and resets it, so the next chunk starts before the
				// padded one ends and the muxer rejects the non-monotonic timestamps.
				while (
					encoder.encodeQueueSize > DECODE_BACKPRESSURE_LIMIT &&
					!this.cancelled &&
					!encodingError
				) {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
			}
			if (encoder.state === "configured") await encoder.flush();
			await writes;
			if (encodingError) throw encodingError;
		} finally {
			if (encoder.state !== "closed") encoder.close();
		}
	}

	// Trim-only path, used for projects without speed regions.
	private async processTrimOnlyAudio(
		demuxer: WebDemuxer,
		muxer: VideoMuxer,
		sortedTrims: TrimRegion[],
		readEndSec?: number,
		exportCodec?: ExportAudioCodec,
	): Promise<void> {
		let audioConfig: AudioDecoderConfig;
		try {
			audioConfig = await demuxer.getDecoderConfig("audio");
		} catch {
			console.warn("[AudioProcessor] No audio track found, skipping");
			return;
		}

		const codecCheck = await AudioDecoder.isConfigSupported(audioConfig);
		if (!codecCheck.supported) {
			console.warn("[AudioProcessor] Audio codec not supported:", audioConfig.codec);
			return;
		}

		// Phase 1: decode, skipping trimmed regions.
		const decodedFrames: AudioData[] = [];

		const decoder = new AudioDecoder({
			output: (data: AudioData) => decodedFrames.push(data),
			error: (e: DOMException) => console.error("[AudioProcessor] Decode error:", e),
		});
		decoder.configure(audioConfig);

		const safeReadEndSec =
			typeof readEndSec === "number" && Number.isFinite(readEndSec)
				? Math.max(0, readEndSec)
				: undefined;
		const audioStream =
			safeReadEndSec !== undefined
				? demuxer.read("audio", 0, safeReadEndSec)
				: demuxer.read("audio");
		const reader = audioStream.getReader();

		try {
			while (!this.cancelled) {
				const { done, value: chunk } = await reader.read();
				if (done || !chunk) break;

				const timestampMs = chunk.timestamp / 1000;
				if (this.isInTrimRegion(timestampMs, sortedTrims)) continue;

				decoder.decode(chunk);

				while (decoder.decodeQueueSize > DECODE_BACKPRESSURE_LIMIT && !this.cancelled) {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
			}
		} finally {
			try {
				await reader.cancel();
			} catch {
				/* reader already closed */
			}
		}

		if (decoder.state === "configured") {
			await decoder.flush();
			decoder.close();
		}

		if (this.cancelled || decodedFrames.length === 0) {
			for (const frame of decodedFrames) frame.close();
			return;
		}

		// Phase 2: re-encode with timestamps adjusted for trim gaps.
		const encodedChunks: { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[] = [];

		const encoder = createExportAudioEncoder(muxer, {
			output: (chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => {
				encodedChunks.push({ chunk, meta });
			},
			error: (e: DOMException) => console.error("[AudioProcessor] Encode error:", e),
		});

		const sampleRate = audioConfig.sampleRate || 48000;
		const channels = audioConfig.numberOfChannels || 2;
		const selectedCodec =
			exportCodec ?? (await AudioProcessor.selectSupportedExportCodec(sampleRate, channels));
		if (!selectedCodec) {
			console.warn("[AudioProcessor] No supported audio export codec, skipping audio");
			for (const frame of decodedFrames) frame.close();
			return;
		}

		const outputSampleRate = selectedCodec.sampleRate || sampleRate;
		const outputChannels = selectedCodec.numberOfChannels || channels;
		const encodeConfig: AudioEncoderConfig = {
			codec: selectedCodec.encoderCodec,
			sampleRate: outputSampleRate,
			numberOfChannels: outputChannels,
			bitrate: AUDIO_BITRATE,
		};

		const encodeSupport = selectedCodec.software
			? { supported: muxer.acceptsAudioSamples }
			: await AudioEncoder.isConfigSupported(encodeConfig);
		if (!encodeSupport.supported) {
			console.warn(
				`[AudioProcessor] ${selectedCodec.label} encoding not supported, skipping audio`,
			);
			for (const frame of decodedFrames) frame.close();
			return;
		}

		encoder.configure(encodeConfig);

		for (const audioData of decodedFrames) {
			if (this.cancelled) {
				audioData.close();
				continue;
			}

			const timestampMs = audioData.timestamp / 1000;
			const trimOffsetMs = this.computeTrimOffset(timestampMs, sortedTrims);
			const adjustedTimestampUs = audioData.timestamp - trimOffsetMs * 1000;

			const adjusted = this.cloneForEncoding(
				audioData,
				Math.max(0, adjustedTimestampUs),
				outputChannels,
			);
			audioData.close();

			encoder.encode(adjusted);
			adjusted.close();
		}

		if (encoder.state === "configured") {
			await encoder.flush();
			encoder.close();
		}

		// Phase 3: flush encoded chunks to muxer.
		for (const { chunk, meta } of encodedChunks) {
			if (this.cancelled) break;
			await muxer.addAudioChunk(chunk, meta);
		}

		console.log(
			`[AudioProcessor] Processed ${decodedFrames.length} audio frames, encoded ${encodedChunks.length} chunks`,
		);
	}

	// Speed-aware path mirroring preview semantics (trim skipping + playbackRate). Relies on
	// browser media playback to preserve pitch and avoid the chipmunk effect.
	private async renderPitchPreservedTimelineAudio(
		videoUrl: string,
		trimRegions: TrimRegion[],
		speedRegions: SpeedRegion[],
		validatedDurationSec: number,
		audioLayers: ExportAudioLayer[] = [],
	): Promise<Blob> {
		const media = document.createElement("audio");
		media.src = videoUrl;
		media.preload = "auto";
		// Microphone and attached sound files play alongside the recording, each at its offset.
		const layers = audioLayers.map((layer) => {
			const element = document.createElement("audio");
			element.src = layer.url;
			element.preload = "auto";
			return { ...layer, media: element };
		});

		const pitchMedia = media as HTMLMediaElement & {
			preservesPitch?: boolean;
			mozPreservesPitch?: boolean;
			webkitPreservesPitch?: boolean;
		};
		pitchMedia.preservesPitch = true;
		pitchMedia.mozPreservesPitch = true;
		pitchMedia.webkitPreservesPitch = true;

		await this.waitForLoadedMetadata(media);
		for (const layer of layers) await this.waitForLoadedMetadata(layer.media);
		if (this.cancelled) {
			throw new Error("Export cancelled");
		}

		const audioContext = new AudioContext();
		const sourceNode = audioContext.createMediaElementSource(media);
		const destinationNode = audioContext.createMediaStreamDestination();
		sourceNode.connect(destinationNode);
		const layerNodes = layers.map((layer) => {
			const source = audioContext.createMediaElementSource(layer.media);
			const gain = audioContext.createGain();
			gain.gain.value = layer.muted ? 0 : Math.max(0, Math.min(2, layer.gain));
			source.connect(gain);
			gain.connect(destinationNode);
			return { source, gain };
		});
		const syncLayers = async (videoTime: number, shouldPlay: boolean) => {
			for (const layer of layers) {
				const targetTime = videoTime - layer.offsetMs / 1000;
				if (targetTime < 0 || targetTime >= layer.media.duration) {
					layer.media.pause();
					if (targetTime < 0) layer.media.currentTime = 0;
					continue;
				}
				if (Math.abs(layer.media.currentTime - targetTime) > 0.05) {
					await this.seekTo(layer.media, targetTime);
				}
				layer.media.playbackRate = media.playbackRate;
				if (shouldPlay && layer.media.paused) await layer.media.play();
			}
		};
		const pauseLayers = () => {
			for (const layer of layers) layer.media.pause();
		};

		let rafId: number | null = null;
		let recorder: MediaRecorder | null = null;
		let recordedBlobPromise: Promise<Blob> | null = null;

		try {
			if (audioContext.state === "suspended") {
				await audioContext.resume();
			}

			// Skip initial trim region(s) before recording so the first rAF frames don't
			// capture trimmed audio. Loops to handle back-to-back/overlapping trims at t=0.
			const effectiveEnd = validatedDurationSec;
			let startPosition = 0;
			for (let i = 0; i <= trimRegions.length; i++) {
				const activeTrim = this.findActiveTrimRegion(startPosition * 1000, trimRegions);
				if (!activeTrim) break;
				startPosition = activeTrim.endMs / 1000;
				if (startPosition >= effectiveEnd) break;
			}

			if (startPosition >= effectiveEnd) {
				// Everything is trimmed; return a silent blob.
				return new Blob([], { type: "audio/webm" });
			}

			await this.seekTo(media, startPosition);

			// Set initial playback rate for the starting position.
			const initialSpeedRegion = this.findActiveSpeedRegion(startPosition * 1000, speedRegions);
			if (initialSpeedRegion) {
				media.playbackRate = initialSpeedRegion.speed;
			}
			await syncLayers(startPosition, false);

			// Start recording only after seeking past trims.
			const recording = this.startAudioRecording(destinationNode.stream);
			recorder = recording.recorder;
			recordedBlobPromise = recording.recordedBlobPromise;
			await media.play();
			await syncLayers(startPosition, true);

			await new Promise<void>((resolve, reject) => {
				const cleanup = () => {
					if (rafId !== null) {
						cancelAnimationFrame(rafId);
						rafId = null;
					}
					media.removeEventListener("error", onError);
					media.removeEventListener("ended", onEnded);
				};

				const onError = () => {
					cleanup();
					reject(new Error("Failed while rendering speed-adjusted audio timeline"));
				};

				const onEnded = () => {
					cleanup();
					resolve();
				};

				const tick = () => {
					if (this.cancelled) {
						cleanup();
						resolve();
						return;
					}

					// Stop at validated duration; media.duration can be inflated by bad
					// container metadata.
					if (media.currentTime >= validatedDurationSec) {
						media.pause();
						pauseLayers();
						cleanup();
						resolve();
						return;
					}

					const currentTimeMs = media.currentTime * 1000;
					const activeTrimRegion = this.findActiveTrimRegion(currentTimeMs, trimRegions);

					if (activeTrimRegion && !media.paused && !media.ended) {
						const skipToTime = activeTrimRegion.endMs / 1000;
						if (skipToTime >= media.duration || skipToTime >= validatedDurationSec) {
							media.pause();
							cleanup();
							resolve();
							return;
						}
						// Pause recording during the seek so we don't capture silence/noise.
						media.pause();
						if (recorder?.state === "recording") recorder.pause();
						const onSeeked = () => {
							clearTimeout(seekTimer);
							if (this.cancelled) {
								cleanup();
								resolve();
								return;
							}
							if (recorder?.state === "paused") recorder.resume();
							void syncLayers(skipToTime, true).catch(() => undefined);
							media
								.play()
								.then(() => {
									if (!this.cancelled) rafId = requestAnimationFrame(tick);
								})
								.catch((err) => {
									cleanup();
									reject(
										new Error(
											`Failed to resume playback after trim seek: ${err instanceof Error ? err.message : String(err)}`,
										),
									);
								});
						};
						const seekTimer = window.setTimeout(() => {
							media.removeEventListener("seeked", onSeeked);
							cleanup();
							reject(new Error("Audio seek timed out while skipping trim region"));
						}, SEEK_TIMEOUT_MS);
						media.addEventListener("seeked", onSeeked, { once: true });
						media.currentTime = skipToTime;
						return;
					}

					const activeSpeedRegion = this.findActiveSpeedRegion(currentTimeMs, speedRegions);
					const playbackRate = activeSpeedRegion ? activeSpeedRegion.speed : 1;
					if (Math.abs(media.playbackRate - playbackRate) > 0.0001) {
						media.playbackRate = playbackRate;
						for (const layer of layers) layer.media.playbackRate = playbackRate;
					}
					for (const layer of layers) {
						const layerTarget = media.currentTime - layer.offsetMs / 1000;
						if (layerTarget >= 0 && layerTarget < layer.media.duration) {
							if (Math.abs(layer.media.currentTime - layerTarget) > 0.15) {
								layer.media.currentTime = layerTarget;
							}
							if (layer.media.paused && !media.paused) {
								void layer.media.play().catch(() => undefined);
							}
						} else {
							layer.media.pause();
						}
					}

					if (!media.paused && !media.ended) {
						rafId = requestAnimationFrame(tick);
					} else {
						cleanup();
						resolve();
					}
				};

				media.addEventListener("error", onError, { once: true });
				media.addEventListener("ended", onEnded, { once: true });
				rafId = requestAnimationFrame(tick);
			});
		} finally {
			if (rafId !== null) {
				cancelAnimationFrame(rafId);
			}
			media.pause();
			pauseLayers();
			if (recorder && recorder.state !== "inactive") {
				recorder.stop();
			}
			destinationNode.stream.getTracks().forEach((track) => track.stop());
			sourceNode.disconnect();
			for (const node of layerNodes) {
				node.source.disconnect();
				node.gain.disconnect();
			}
			destinationNode.disconnect();
			await audioContext.close();
			media.src = "";
			media.load();
			for (const layer of layers) {
				layer.media.src = "";
				layer.media.load();
			}
		}

		if (!recordedBlobPromise) {
			// Either an early return fired or startAudioRecording set this before playback
			// resolved. Reaching here means that broke; fail loud rather than return silence.
			throw new Error("Audio recorder finished without assigning recordedBlobPromise");
		}
		const recordedBlob = await recordedBlobPromise;
		if (this.cancelled) {
			throw new Error("Export cancelled");
		}
		return recordedBlob;
	}

	// Demux the rendered speed-adjusted blob and feed its chunks into the MP4 muxer.
	private async muxRenderedAudioBlob(
		blob: Blob,
		muxer: VideoMuxer,
		exportCodec: ExportAudioCodec,
	): Promise<void> {
		if (this.cancelled) return;

		const file = new File([blob], "speed-audio.webm", { type: blob.type || "audio/webm" });
		const wasmUrl = new URL("./wasm/web-demuxer.wasm", window.location.href).href;
		const demuxer = new WebDemuxer({ wasmFilePath: wasmUrl });

		try {
			await demuxer.load(file);
			await this.processTrimOnlyAudio(demuxer, muxer, [], undefined, exportCodec);
		} finally {
			try {
				demuxer.destroy();
			} catch {
				/* ignore */
			}
		}
	}

	private startAudioRecording(stream: MediaStream): {
		recorder: MediaRecorder;
		recordedBlobPromise: Promise<Blob>;
	} {
		const mimeType = this.getSupportedAudioMimeType();
		const options: MediaRecorderOptions = {
			audioBitsPerSecond: AUDIO_BITRATE,
			...(mimeType ? { mimeType } : {}),
		};

		const recorder = new MediaRecorder(stream, options);
		const chunks: Blob[] = [];

		const recordedBlobPromise = new Promise<Blob>((resolve, reject) => {
			recorder.ondataavailable = (event: BlobEvent) => {
				if (event.data && event.data.size > 0) {
					chunks.push(event.data);
				}
			};
			recorder.onerror = () => {
				reject(new Error("MediaRecorder failed while capturing speed-adjusted audio"));
			};
			recorder.onstop = () => {
				const type = mimeType || chunks[0]?.type || "audio/webm";
				resolve(new Blob(chunks, { type }));
			};
		});

		recorder.start();
		return { recorder, recordedBlobPromise };
	}

	private getSupportedAudioMimeType(): string | undefined {
		const candidates = ["audio/webm;codecs=opus", "audio/webm"];
		for (const candidate of candidates) {
			if (MediaRecorder.isTypeSupported(candidate)) {
				return candidate;
			}
		}
		return undefined;
	}

	private waitForLoadedMetadata(media: HTMLMediaElement): Promise<void> {
		if (Number.isFinite(media.duration) && media.readyState >= HTMLMediaElement.HAVE_METADATA) {
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const onLoaded = () => {
				cleanup();
				resolve();
			};
			const onError = () => {
				cleanup();
				reject(new Error("Failed to load media metadata for speed-adjusted audio"));
			};
			const cleanup = () => {
				media.removeEventListener("loadedmetadata", onLoaded);
				media.removeEventListener("error", onError);
			};

			media.addEventListener("loadedmetadata", onLoaded);
			media.addEventListener("error", onError, { once: true });
		});
	}

	private seekTo(media: HTMLMediaElement, targetSec: number): Promise<void> {
		if (Math.abs(media.currentTime - targetSec) < 0.0001) {
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const onSeeked = () => {
				cleanup();
				resolve();
			};
			const onError = () => {
				cleanup();
				reject(new Error("Failed to seek media for speed-adjusted audio"));
			};
			const cleanup = () => {
				media.removeEventListener("seeked", onSeeked);
				media.removeEventListener("error", onError);
			};

			media.addEventListener("seeked", onSeeked, { once: true });
			media.addEventListener("error", onError, { once: true });
			media.currentTime = targetSec;
		});
	}

	private findActiveTrimRegion(
		currentTimeMs: number,
		trimRegions: TrimRegion[],
	): TrimRegion | null {
		return (
			trimRegions.find(
				(region) => currentTimeMs >= region.startMs && currentTimeMs < region.endMs,
			) || null
		);
	}

	private findActiveSpeedRegion(
		currentTimeMs: number,
		speedRegions: SpeedRegion[],
	): SpeedRegion | null {
		return (
			speedRegions.find(
				(region) => currentTimeMs >= region.startMs && currentTimeMs < region.endMs,
			) || null
		);
	}

	private cloneForEncoding(
		src: AudioData,
		newTimestamp: number,
		targetChannels: number,
	): AudioData {
		if (targetChannels !== src.numberOfChannels) {
			return this.downmixWithTimestamp(src, newTimestamp, targetChannels);
		}

		if (!src.format) {
			throw new Error("AudioData format is required for cloning");
		}
		const isPlanar = src.format.includes("planar");
		const numPlanes = isPlanar ? src.numberOfChannels : 1;

		let totalSize = 0;
		for (let planeIndex = 0; planeIndex < numPlanes; planeIndex++) {
			totalSize += src.allocationSize({ planeIndex });
		}

		const buffer = new ArrayBuffer(totalSize);
		let offset = 0;
		for (let planeIndex = 0; planeIndex < numPlanes; planeIndex++) {
			const planeSize = src.allocationSize({ planeIndex });
			src.copyTo(new Uint8Array(buffer, offset, planeSize), { planeIndex });
			offset += planeSize;
		}

		return new AudioData({
			format: src.format,
			sampleRate: src.sampleRate,
			numberOfFrames: src.numberOfFrames,
			numberOfChannels: src.numberOfChannels,
			timestamp: newTimestamp,
			data: buffer,
		});
	}

	private downmixWithTimestamp(
		src: AudioData,
		newTimestamp: number,
		targetChannels: number,
	): AudioData {
		const sourceChannels = src.numberOfChannels;
		const frameCount = src.numberOfFrames;
		if (targetChannels < 1 || targetChannels > 2) {
			throw new Error(`Unsupported target channel count: ${targetChannels}`);
		}

		const sourcePlanes = Array.from({ length: sourceChannels }, () => new Float32Array(frameCount));
		for (let channel = 0; channel < sourceChannels; channel++) {
			src.copyTo(sourcePlanes[channel], {
				format: "f32-planar",
				planeIndex: channel,
			});
		}

		const output = downmixPlanarChannelsForExport(sourcePlanes, targetChannels);

		return new AudioData({
			format: "f32-planar",
			sampleRate: src.sampleRate,
			numberOfFrames: frameCount,
			numberOfChannels: targetChannels,
			timestamp: newTimestamp,
			data: output.buffer instanceof ArrayBuffer ? output.buffer : output.slice().buffer,
		});
	}

	private isInTrimRegion(timestampMs: number, trims: TrimRegion[]): boolean {
		return trims.some((trim) => timestampMs >= trim.startMs && timestampMs < trim.endMs);
	}

	private computeTrimOffset(timestampMs: number, trims: TrimRegion[]): number {
		let offset = 0;
		for (const trim of trims) {
			if (trim.endMs <= timestampMs) {
				offset += trim.endMs - trim.startMs;
			}
		}
		return offset;
	}

	cancel(): void {
		this.cancelled = true;
	}
}
