import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: { getVersion: () => "1.0.0", on: vi.fn() },
	ipcMain: { handle: vi.fn() },
}));

import { formatEventJson } from "./batchExportEvents";
import { parseCliExportArgs } from "./cliExport";
import {
	buildCleanupScript,
	buildProbeScript,
	buildRenderScript,
	checkProbe,
	isValidSshHost,
	parseProbe,
	type RemoteExportRequest,
	type RunCommand,
	runRemoteExport,
	stageProject,
	upstreamVersion,
} from "./remoteExport";
import { parseRenderSettings } from "./renderSettings";

const render = {
	cursorScale: 3,
	cursorSmoothing: 0.6,
	cursorMotionBlur: 0.3,
	cursorClickBounce: 1,
	cursorClipToBounds: false,
	previewWidth: 900,
	previewHeight: 500,
};
const probeText = (lines: Record<string, string> = {}, files: string[] = []) =>
	[
		"Welcome!",
		...Object.entries({
			HOME: "/home/me",
			BIN: "/opt/Openscreen/openscreen",
			VERSION: "1.2.3-1",
			WAYLAND: "wayland-1",
			POWER: "ac",
			...lines,
		}).map(([key, value]) => `OSR ${key} ${value}`),
		...files,
	].join("\n");

describe("host and version checks", () => {
	it("accepts aliases and refuses options and shell syntax", () => {
		expect(isValidSshHost("omarchy")).toBe(true);
		expect(isValidSshHost("me@10.0.0.2")).toBe(true);
		for (const bad of ["", "-oProxyCommand=x", "a b", "a;b", "$(x)", "host:path"]) {
			expect(isValidSshHost(bad)).toBe(false);
		}
	});

	it("reads distro package versions", () => {
		expect(upstreamVersion("1:1.10.40-1")).toBe("1.10.40");
		expect(upstreamVersion("1.10.40")).toBe("1.10.40");
	});

	it.each([
		[{ BIN: "" }, "notReady"],
		[{ WAYLAND: "" }, "notReady"],
		[{ HOME: "/home/it's" }, "notReady"],
		[{ VERSION: "1.2.2-1" }, "versionMismatch"],
		[{ POWER: "battery" }, "onBattery"],
	])("refuses %o as %s", (lines, reason) => {
		expect(() =>
			checkProbe(parseProbe(probeText(lines)), { version: "1.2.3", requireAcPower: true }),
		).toThrow(expect.objectContaining({ reason }));
	});

	it("allows battery when power is not required", () => {
		const probe = parseProbe(probeText({ POWER: "battery" }));
		expect(() => checkProbe(probe, { version: "1.2.3", requireAcPower: false })).not.toThrow();
	});
});

it("quotes nothing from the project into the remote scripts", () => {
	expect(buildProbeScript("abc")).toContain("${Version}");
	const script = buildRenderScript({
		probe: { binary: "/opt/Openscreen/openscreen", wayland: "wayland-1" },
		stageDir: "/home/me/.cache/openscreen-remote/k",
		profileDir: "/home/me/.cache/openscreen-remote/profile",
		runId: "r1",
		quality: "good",
		stale: ["old.mp4"],
	});
	expect(script).toContain("rm -f 'old.mp4'");
	expect(script).toContain("--render-settings 'render-r1.json'");
});

// Windows has no `sh` outside Git Bash.
it.skipIf(spawnSync("sh", ["-c", "exit 0"]).status !== 0)("sends valid shell scripts", () => {
	const scripts = [
		buildProbeScript("k"),
		buildCleanupScript("/s", "r1"),
		buildRenderScript({
			probe: { binary: "/b", wayland: "wayland-1" },
			stageDir: "/s",
			profileDir: "/p",
			runId: "r1",
			quality: "good",
			stale: ["webcam.mp4"],
		}),
	];
	for (const script of scripts) {
		const { status, stderr } = spawnSync("sh", ["-n"], { input: script, encoding: "utf-8" });
		expect(stderr).toBe("");
		expect(status).toBe(0);
	}
});

it("validates render settings", () => {
	expect(parseRenderSettings({ ...render, extra: 1 })).toEqual(render);
	expect(() => parseRenderSettings({ ...render, cursorScale: "3" })).toThrow("cursorScale");
	expect(() => parseRenderSettings({ ...render, previewWidth: 0 })).toThrow("previewWidth");
});

it("parses --render-settings", () => {
	const request = parseCliExportArgs(
		["--export", "a.openscreen", "b.mp4", "--render-settings", "r.json"],
		"/w",
	);
	expect(request?.renderSettings).toBe(path.resolve("/w", "r.json"));
});

describe("runRemoteExport", () => {
	let dir: string;
	let request: RemoteExportRequest;
	let calls: Array<{ command: string; args: string[]; stdin?: string }>;
	let probeReply: string;
	let events: string[];
	let renderCode: number;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(os.tmpdir(), "remote-export-test-"));
		const screen = path.join(dir, "my 'recording'.mp4");
		await writeFile(screen, "screen");
		await writeFile(`${screen}.cursor.json`, "{}");
		request = {
			host: "box",
			requireAcPower: true,
			project: {
				version: 2,
				media: { screenVideoPath: screen, relativePaths: { screenVideoPath: "x" } },
				editor: {},
			},
			renderSettings: render,
			quality: "good",
			targetPath: path.join(dir, "out.mp4"),
		};
		calls = [];
		probeReply = probeText();
		renderCode = 0;
		events = [
			formatEventJson({ type: "start", total: 1, skipped: [], renderSettings: true }),
			formatEventJson({ type: "progress", index: 0, percentage: 40 }),
			formatEventJson({ type: "jobDone", index: 0, success: true, seconds: 1 }),
			"OSR SIZE 5",
		];
	});
	afterEach(() => rm(dir, { recursive: true, force: true }));

	const run: RunCommand = async (command, args, options) => {
		calls.push({ command, args, stdin: options.stdin });
		const reply = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false });
		if (command === "scp") {
			const target = args[args.length - 1];
			if (!target.startsWith("box:")) await writeFile(target, "video");
			return reply("");
		}
		if (options.stdin?.includes("OSR HOME")) return reply(probeReply);
		if (options.stdin?.includes("--export")) {
			for (const line of events) {
				options.onLine?.(line);
				if (options.signal?.aborted) return reply("", 255);
			}
			return reply(events.join("\n"), renderCode);
		}
		return reply("");
	};
	const start = (controller = new AbortController(), progress: string[] = []) =>
		runRemoteExport(request, {
			version: "1.2.3",
			run,
			signal: controller.signal,
			onProgress: ({ phase }) => progress.push(phase),
		});
	const uploads = () =>
		calls
			.filter((call) => call.command === "scp")
			.map((call) => call.args[call.args.length - 1])
			.filter((target) => target.startsWith("box:"));

	it("uploads, renders and brings the video back, then cleans up", async () => {
		const progress: string[] = [];
		expect(await start(undefined, progress)).toEqual({
			status: "done",
			path: request.targetPath,
		});
		expect(await readFile(request.targetPath, "utf-8")).toBe("video");
		expect([...new Set(progress)]).toEqual(["connecting", "uploading", "rendering", "downloading"]);
		expect(
			uploads()
				.map((target) => path.posix.basename(target))
				.slice(0, 2),
		).toEqual(["screen.mp4", "screen.mp4.cursor.json"]);
		expect(calls[calls.length - 1].stdin).toContain("kill");
		expect((await readdir(dir)).filter((name) => name.endsWith(".part"))).toEqual([]);
	});

	it("does not copy media that is already there", async () => {
		const screen = (request.project as { media: { screenVideoPath: string } }).media
			.screenVideoPath;
		const { size, mtimeMs } = await stat(screen);
		probeReply = probeText({}, [
			`OSR FILE ${size} ${Math.floor(mtimeMs / 1000)} /home/me/.cache/openscreen-remote/k/screen.mp4`,
		]);
		await start();
		expect(uploads().some((target) => target.endsWith("/screen.mp4"))).toBe(false);
	});

	it("reports a failed render and leaves an existing video alone", async () => {
		await writeFile(request.targetPath, "previous");
		renderCode = 1;
		events[2] = formatEventJson({
			type: "jobDone",
			index: 0,
			success: false,
			seconds: 1,
			error: "no encoder",
		});
		expect(await start()).toEqual({ status: "failed", reason: "failed", detail: "no encoder" });
		expect(await readFile(request.targetPath, "utf-8")).toBe("previous");
	});

	it("refuses an exporter that would ignore the render settings", async () => {
		events[0] = formatEventJson({ type: "start", total: 1, skipped: [] });
		expect(await start()).toMatchObject({ status: "failed", reason: "versionMismatch" });
	});

	it("rejects an incomplete copy", async () => {
		events[3] = "OSR SIZE 999";
		expect(await start()).toMatchObject({ status: "failed", reason: "failed" });
		await expect(stat(request.targetPath)).rejects.toThrow();
	});

	it("reports an unreachable computer", async () => {
		const result = await runRemoteExport(request, {
			version: "1.2.3",
			run: async () => ({ code: 255, stdout: "", stderr: "timed out\n", timedOut: false }),
			signal: new AbortController().signal,
			onProgress: () => undefined,
		});
		expect(result).toEqual({ status: "failed", reason: "offline", detail: "timed out" });
	});

	it("cancels while rendering and stops the other computer", async () => {
		const controller = new AbortController();
		const result = await runRemoteExport(request, {
			version: "1.2.3",
			run,
			signal: controller.signal,
			onProgress: ({ phase, percentage }) => {
				if (phase === "rendering" && percentage > 0) controller.abort();
			},
		});
		expect(result).toEqual({ status: "canceled" });
		expect(calls[calls.length - 1].stdin).toContain("kill");
	});

	it("never uploads files that are not media", async () => {
		request.project = { media: { screenVideoPath: path.join(dir, "id_ed25519") } };
		expect(await start()).toMatchObject({ status: "failed", reason: "failed" });
		expect(calls).toEqual([]);
	});

	it("gives each file its own safe name", () => {
		const { project, files } = stageProject(
			{
				media: {
					screenVideoPath: path.join(dir, "a.mp4"),
					webcamVideoPath: path.join(dir, "cam", "a.mp4"),
					attachedAudio: [{ id: "1", path: path.join(dir, "a.MP3"), relativePath: "a.MP3" }],
				},
			},
			"/stage",
		);
		expect(files.map((file) => file.name)).toEqual([
			"screen.mp4",
			"screen.mp4.cursor.json",
			"webcam.mp4",
			"audio-0.mp3",
		]);
		expect(project).toEqual({
			media: {
				screenVideoPath: "/stage/screen.mp4",
				webcamVideoPath: "/stage/webcam.mp4",
				attachedAudio: [{ id: "1", path: "/stage/audio-0.mp3" }],
			},
		});
	});
});
