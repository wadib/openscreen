import { afterEach, describe, expect, it, vi } from "vitest";
import {
	EncoderConfigUnsupportedError,
	encoderPreferencesFor,
	getSourceCopyFastPathBlockers,
	h264CodecCandidates,
	isSourceCopyFastPathEligible,
	VideoExporter,
	type VideoExporterConfig,
} from "./videoExporter";

function createConfig(overrides: Partial<VideoExporterConfig> = {}): VideoExporterConfig {
	return {
		videoUrl: "recording.mp4",
		width: 1920,
		height: 1080,
		frameRate: 60,
		bitrate: 30_000_000,
		wallpaper: "#000000",
		zoomRegions: [],
		trimRegions: [],
		speedRegions: [],
		showShadow: false,
		shadowIntensity: 0,
		showBlur: false,
		cropRegion: { x: 0, y: 0, width: 1, height: 1 },
		...overrides,
	};
}

describe("isSourceCopyFastPathEligible", () => {
	it("allows a no-op MP4 export at source dimensions", () => {
		expect(
			isSourceCopyFastPathEligible(createConfig(), {
				width: 1920,
				height: 1080,
			}),
		).toBe(true);
	});

	it("rejects timeline edits and frame-level effects", () => {
		const videoInfo = { width: 1920, height: 1080 };

		expect(
			isSourceCopyFastPathEligible(
				createConfig({ trimRegions: [{ id: "trim", startMs: 100, endMs: 200 }] }),
				videoInfo,
			),
		).toBe(false);
		expect(
			isSourceCopyFastPathEligible(
				createConfig({
					speedRegions: [{ id: "speed", startMs: 100, endMs: 200, speed: 1.5 }],
				}),
				videoInfo,
			),
		).toBe(false);
		expect(
			isSourceCopyFastPathEligible(
				createConfig({
					zoomRegions: [
						{
							id: "zoom",
							startMs: 100,
							endMs: 200,
							depth: 2,
							focus: { cx: 0.5, cy: 0.5 },
						},
					],
				}),
				videoInfo,
			),
		).toBe(false);
		expect(isSourceCopyFastPathEligible(createConfig({ showBlur: true }), videoInfo)).toBe(false);
	});

	it("rejects resizing and overlays", () => {
		const videoInfo = { width: 1920, height: 1080 };

		expect(isSourceCopyFastPathEligible(createConfig({ width: 1280 }), videoInfo)).toBe(false);
		expect(
			isSourceCopyFastPathEligible(
				createConfig({
					cursorScale: 2,
				}),
				videoInfo,
			),
		).toBe(false);
		expect(
			isSourceCopyFastPathEligible(
				createConfig({
					cursorScale: 2,
					cursorRecordingData: {
						version: 2,
						provider: "native",
						assets: [
							{
								id: "cursor",
								platform: "win32",
								imageDataUrl: "data:image/png;base64,AA==",
								width: 32,
								height: 32,
								hotspotX: 0,
								hotspotY: 0,
							},
						],
						samples: [{ timeMs: 0, cx: 0.5, cy: 0.5, visible: true, assetId: "cursor" }],
					},
				}),
				videoInfo,
			),
		).toBe(false);
	});

	it("rejects source copy when a separate microphone track must be mixed", () => {
		expect(
			isSourceCopyFastPathEligible(
				createConfig({ microphoneAudioUrl: "recording-microphone.wav" }),
				{ width: 1920, height: 1080 },
			),
		).toBe(false);
	});
});

describe("getSourceCopyFastPathBlockers", () => {
	it("reports the source-size mismatch that blocks copy-only export", () => {
		expect(
			getSourceCopyFastPathBlockers(createConfig({ height: 1080 }), {
				width: 1920,
				height: 1032,
			}),
		).toContain("output-size 1920x1080 differs from source 1920x1032");
	});

	it("blocks copy-only export while attached audio is audible", () => {
		const source = { width: 1920, height: 1080 };
		const layer = { url: "file:///music.mp3", offsetMs: 0, gain: 1 };
		expect(
			getSourceCopyFastPathBlockers(createConfig({ attachedAudio: [layer] }), source),
		).toContain("attached audio is enabled");
		expect(
			getSourceCopyFastPathBlockers(
				createConfig({ attachedAudio: [{ ...layer, muted: true }] }),
				source,
			),
		).not.toContain("attached audio is enabled");
	});
});

describe("h264CodecCandidates", () => {
	it("tries the requested codec first, then lower levels and profiles without duplicates", () => {
		expect(h264CodecCandidates()).toEqual([
			"avc1.640033",
			"avc1.640032",
			"avc1.64002A",
			"avc1.4D402A",
			"avc1.42E02A",
		]);
		expect(h264CodecCandidates("avc1.4D4028")[0]).toBe("avc1.4D4028");
		expect(new Set(h264CodecCandidates("avc1.64002A")).size).toBe(
			h264CodecCandidates("avc1.64002A").length,
		);
	});
});

describe("VideoExporter.export failure reporting", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reports what broke the first attempt, not the fallback's unsupported encoder mode", async () => {
		const attempt = vi
			.spyOn(
				VideoExporter.prototype as unknown as {
					exportWithEncoderPreference: () => Promise<unknown>;
				},
				"exportWithEncoderPreference",
			)
			.mockRejectedValueOnce(new Error("Timestamps cannot be smaller than the largest timestamp"))
			.mockRejectedValueOnce(
				new EncoderConfigUnsupportedError(
					"Hardware video encoding is not supported on this system.",
				),
			);
		const result = await new VideoExporter(createConfig()).export();
		expect(attempt).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({
			success: false,
			error: "Timestamps cannot be smaller than the largest timestamp",
		});
	});
});

describe("encoderPreferencesFor", () => {
	it("tries software first on Windows and Linux, hardware first on macOS", () => {
		expect(encoderPreferencesFor("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toEqual([
			"prefer-software",
			"prefer-hardware",
		]);
		expect(encoderPreferencesFor("Mozilla/5.0 (X11; Linux x86_64) Electron/41")).toEqual([
			"prefer-software",
			"prefer-hardware",
		]);
		expect(encoderPreferencesFor("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)")).toEqual([
			"prefer-hardware",
			"prefer-software",
		]);
	});
});
