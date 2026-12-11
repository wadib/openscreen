import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, ipcMain } from "electron";
import { type BatchExportEvent, parseEventLine } from "./batchExportEvents";
import type { CliExportQuality } from "./cliExport";
import { parseRenderSettings, type RenderSettings } from "./renderSettings";

/**
 * Export on another computer: copies the open project and its media to a Linux machine over
 * SSH, runs the command-line exporter of the Openscreen installed there, and copies the MP4
 * back. Uses the system `ssh`/`scp`, so the host, user and key come from the SSH config.
 */

export interface RemoteExportRequest {
	/** SSH host name or alias. */
	host: string;
	/** Refuse when the other computer runs on battery. */
	requireAcPower: boolean;
	project: unknown;
	renderSettings: RenderSettings;
	quality: CliExportQuality;
	targetPath: string;
}

export type RemoteExportFailure =
	| "offline"
	| "onBattery"
	| "versionMismatch"
	| "notReady"
	| "failed";

export type RemoteExportResult =
	| { status: "done"; path: string }
	| { status: "canceled" }
	| { status: "failed"; reason: RemoteExportFailure; detail?: string };

export interface RemoteExportProgress {
	phase: "connecting" | "uploading" | "rendering" | "downloading";
	percentage: number;
}

export class RemoteExportError extends Error {
	constructor(
		readonly reason: RemoteExportFailure,
		detail?: string,
	) {
		super(detail ?? reason);
	}
}

const SSH_OPTIONS = [
	"-o",
	"BatchMode=yes",
	"-o",
	"ConnectTimeout=5",
	"-o",
	"ServerAliveInterval=5",
	"-o",
	"ServerAliveCountMax=3",
];
const PROBE_TIMEOUT_MS = 20_000;
/**
 * No progress from the other computer for this long means the export is stuck. Progress comes
 * once per percent, so this must outlast 1% of a very long video. A dropped connection is
 * noticed within seconds by SSH itself.
 */
const RENDER_STALL_MS = 10 * 60_000;
const COPY_TIMEOUT_MS = 60 * 60 * 1000;
const REPLY_PREFIX = "OSR ";
const CACHE_DAYS = 14;

/** An SSH host or alias; must not look like an option or contain shell or path syntax. */
export function isValidSshHost(host: string): boolean {
	return /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/.test(host);
}

/** Remote values are only ever used unquoted-safe, so anything unusual is refused. */
const SAFE_REMOTE_PATH = /^\/[A-Za-z0-9._/@+-]+$/;

export interface RemoteProbe {
	home: string;
	binary: string;
	version: string;
	wayland: string;
	onBattery: boolean;
	/** Files already in the project's folder there: name -> size and modified time (seconds). */
	files: Map<string, { size: number; mtime: number }>;
}

/** POSIX script that reports what the export needs to know about the other computer. */
export function buildProbeScript(key: string): string {
	return `base="$HOME/.cache/openscreen-remote"
stage="$base/${key}"
if [ -L "$base" ] || [ -L "$stage" ]; then exit 3; fi
mkdir -p "$stage" && chmod 700 "$base" || exit 3
find "$base" -mindepth 1 -maxdepth 1 -type d ! -name profile ! -name '${key}' -mtime +${CACHE_DAYS} -exec rm -rf {} + </dev/null >/dev/null 2>&1 &
# Leftovers of interrupted exports; recent ones may belong to one still running.
find "$stage" -maxdepth 1 -type f '(' -name 'out-*' -o -name 'project-*' -o -name 'render-*' -o -name 'run-*' -o -name 'stop-*' ')' -mtime +0 -exec rm -f {} +
if [ -x /opt/Openscreen/openscreen ]; then bin=/opt/Openscreen/openscreen; else bin=$(command -v openscreen 2>/dev/null); fi
version=$(pacman -Q openscreen 2>/dev/null | cut -d' ' -f2)
[ -n "$version" ] || version=$(dpkg-query -W -f '\${Version}' openscreen 2>/dev/null)
wayland=
for s in "/run/user/$(id -u)"/wayland-*; do
  if [ -S "$s" ]; then wayland=$(basename "$s"); break; fi
done
power=none
for s in /sys/class/power_supply/*; do
  type=$(cat "$s/type" 2>/dev/null)
  case "$type" in
    Mains|USB)
      if [ "$(cat "$s/online" 2>/dev/null)" = 1 ]; then power=ac; break; fi
      power=battery ;;
    Battery)
      # "Device" batteries belong to a mouse or pen, not to the computer.
      if [ "$(cat "$s/scope" 2>/dev/null)" != Device ] && [ "$(cat "$s/status" 2>/dev/null)" = Discharging ]; then power=battery; fi ;;
  esac
done
echo "${REPLY_PREFIX}HOME $HOME"
echo "${REPLY_PREFIX}BIN $bin"
echo "${REPLY_PREFIX}VERSION $version"
echo "${REPLY_PREFIX}WAYLAND $wayland"
echo "${REPLY_PREFIX}POWER $power"
for f in "$stage"/*; do
  [ -f "$f" ] && stat -c '${REPLY_PREFIX}FILE %s %Y %n' "$f"
done
exit 0
`;
}

export function parseProbe(stdout: string): RemoteProbe {
	const values = new Map<string, string>();
	const files: RemoteProbe["files"] = new Map();
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.startsWith(REPLY_PREFIX)) continue;
		const rest = line.slice(REPLY_PREFIX.length);
		const space = rest.indexOf(" ");
		const name = space < 0 ? rest : rest.slice(0, space);
		const value = space < 0 ? "" : rest.slice(space + 1).trim();
		if (name === "FILE") {
			const match = /^(\d+) (\d+) (.+)$/.exec(value);
			if (match) {
				files.set(path.posix.basename(match[3]), {
					size: Number(match[1]),
					mtime: Number(match[2]),
				});
			}
		} else {
			values.set(name, value);
		}
	}
	return {
		home: values.get("HOME") ?? "",
		binary: values.get("BIN") ?? "",
		version: values.get("VERSION") ?? "",
		wayland: values.get("WAYLAND") ?? "",
		onBattery: values.get("POWER") === "battery",
		files,
	};
}

/** Upstream version of a distro package version: `1:1.10.40-1` -> `1.10.40`. */
export function upstreamVersion(version: string): string {
	return version.replace(/^\d+:/, "").replace(/-[^-]*$/, "");
}

/** Throws the reason the other computer cannot take this export, if there is one. */
export function checkProbe(
	probe: RemoteProbe,
	wanted: { version: string; requireAcPower: boolean },
): void {
	if (!probe.binary) throw new RemoteExportError("notReady", "Openscreen is not installed there");
	if (!SAFE_REMOTE_PATH.test(probe.home) || !SAFE_REMOTE_PATH.test(probe.binary)) {
		throw new RemoteExportError("notReady", "Unsupported folder name on the other computer");
	}
	if (!/^wayland-\d+$/.test(probe.wayland)) {
		throw new RemoteExportError("notReady", "Nobody is logged in to a desktop there");
	}
	if (upstreamVersion(probe.version) !== wanted.version) {
		throw new RemoteExportError(
			"versionMismatch",
			`${probe.version ? upstreamVersion(probe.version) : "unknown"} there, ${wanted.version} here`,
		);
	}
	if (wanted.requireAcPower && probe.onBattery) throw new RemoteExportError("onBattery");
}

export interface StagedFile {
	local: string;
	name: string;
	optional?: boolean;
}

const MEDIA_EXTENSIONS =
	/^\.(webm|mp4|mov|avi|mkv|m4v|wmv|flv|ts|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba)$/i;

function localMediaPath(value: unknown): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	const local = value.startsWith("file:") ? fileURLToPath(value) : value;
	if (!path.isAbsolute(local) || !MEDIA_EXTENSIONS.test(path.extname(local))) {
		throw new RemoteExportError("failed", `Unsupported media file: ${path.basename(local)}`);
	}
	return local;
}

/** Folder name there for this PC's recording, so its media is copied only once. */
export function stageKey(project: unknown): string {
	const media = (project as { media?: { screenVideoPath?: unknown } } | null)?.media;
	const screen = localMediaPath(media?.screenVideoPath);
	if (!screen) throw new RemoteExportError("failed", "The project has no recording");
	return createHash("sha256")
		.update(`${os.hostname()}
${screen}`)
		.digest("hex")
		.slice(0, 16);
}

/**
 * Files to copy and the project rewritten to use them. Copies get fixed names (screen.mp4,
 * audio-0.mp3) so no local file name ever reaches the remote shell.
 */
export function stageProject(
	project: unknown,
	stageDir: string,
): { project: unknown; files: StagedFile[] } {
	const source = project as { media: Record<string, unknown> };
	const files: StagedFile[] = [];
	const { relativePaths: _relative, ...media } = source.media;
	const add = (value: unknown, base: string): string | null => {
		const local = localMediaPath(value);
		if (!local) return null;
		const name = `${base}${path.extname(local).toLowerCase()}`;
		files.push({ local, name });
		return path.posix.join(stageDir, name);
	};
	const screen = add(media.screenVideoPath, "screen");
	if (!screen) throw new RemoteExportError("failed", "The project has no recording");
	files.push({
		local: `${files[0].local}.cursor.json`,
		name: `${files[0].name}.cursor.json`,
		optional: true,
	});
	media.screenVideoPath = screen;
	for (const [key, base] of [
		["webcamVideoPath", "webcam"],
		["microphoneAudioPath", "microphone"],
	] as const) {
		const staged = add(media[key], base);
		if (staged) media[key] = staged;
	}
	if (Array.isArray(media.attachedAudio)) {
		media.attachedAudio = media.attachedAudio.map((entry: Record<string, unknown>, index) => {
			const { relativePath: _stale, ...track } = entry;
			return { ...track, path: add(track.path, `audio-${index}`) ?? track.path };
		});
	}
	return { project: { ...source, media }, files };
}

/** POSIX script that renders the staged project and reports its process id and output size. */
export function buildRenderScript(options: {
	probe: Pick<RemoteProbe, "binary" | "wayland">;
	stageDir: string;
	profileDir: string;
	runId: string;
	quality: CliExportQuality;
	stale: string[];
}): string {
	const { probe, stageDir, profileDir, runId, quality, stale } = options;
	const remove = stale.length ? `rm -f ${stale.map((name) => `'${name}'`).join(" ")}\n` : "";
	return `cd '${stageDir}' || exit 3
${remove}export XDG_RUNTIME_DIR="/run/user/$(id -u)" WAYLAND_DISPLAY='${probe.wayland}' XDG_SESSION_TYPE=wayland
'${probe.binary}' --ozone-platform=wayland '--user-data-dir=${profileDir}' --export 'project-${runId}.openscreen' 'out-${runId}.mp4' --quality ${quality} --overwrite --progress-json --render-settings 'render-${runId}.json' </dev/null &
pid=$!
echo "$pid" > 'run-${runId}.pid'
# Canceled before the id was written: the cleanup had nothing to stop.
[ -f 'stop-${runId}' ] && kill "$pid" 2>/dev/null
wait "$pid"
code=$?
rm -f 'run-${runId}.pid'
[ -f 'out-${runId}.mp4' ] && stat -c '${REPLY_PREFIX}SIZE %s' 'out-${runId}.mp4'
exit "$code"
`;
}

/** Stop a running render (if any) and remove this run's files; the media stays for next time. */
export function buildCleanupScript(stageDir: string, runId: string): string {
	return `cd '${stageDir}' || exit 0
: > 'stop-${runId}'
if [ -f 'run-${runId}.pid' ]; then
  pid=$(cat 'run-${runId}.pid')
  kill "$pid" 2>/dev/null
  sleep 2
  kill -9 "$pid" 2>/dev/null
elif [ -f 'project-${runId}.openscreen' ] && [ ! -f 'out-${runId}.mp4' ]; then
  sleep 5
fi
rm -f 'run-${runId}.pid' 'stop-${runId}' 'out-${runId}.mp4' 'project-${runId}.openscreen' 'render-${runId}.json'
`;
}

export interface RunOptions {
	stdin?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Kill the process when it prints nothing for this long. */
	stallMs?: number;
	onLine?: (line: string) => void;
}

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export type RunCommand = (
	command: "ssh" | "scp",
	args: string[],
	options: RunOptions,
) => Promise<RunResult>;

/** Windows' own OpenSSH: another `scp` on PATH (Git's) reads `C:\file` as a host name. */
function commandPath(command: "ssh" | "scp"): string {
	if (process.platform !== "win32") return command;
	const system = path.join(
		process.env.SystemRoot ?? "C:\\Windows",
		"System32",
		"OpenSSH",
		`${command}.exe`,
	);
	return existsSync(system) ? system : command;
}

export const runCommand: RunCommand = (command, args, options) =>
	new Promise((resolve) => {
		const child = spawn(commandPath(command), args, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let buffer = "";
		let timedOut = false;
		let settled = false;
		let stall: NodeJS.Timeout | undefined;
		const expire = () => {
			timedOut = true;
			child.kill();
		};
		const overall = options.timeoutMs ? setTimeout(expire, options.timeoutMs) : undefined;
		const touch = () => {
			if (!options.stallMs) return;
			clearTimeout(stall);
			stall = setTimeout(expire, options.stallMs);
		};
		const abort = () => child.kill();
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(overall);
			clearTimeout(stall);
			options.signal?.removeEventListener("abort", abort);
			if (buffer) options.onLine?.(buffer);
			resolve({ code, stdout, stderr, timedOut });
		};
		touch();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout = (stdout + chunk).slice(-200_000);
			buffer += chunk;
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				// Only real progress counts as life: the app's own log lines do not.
				if (parseEventLine(line)) touch();
				options.onLine?.(line);
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-4000);
		});
		child.on("error", (error) => {
			stderr += error.message;
			finish(null);
		});
		child.on("close", finish);
		// The process may exit before reading its input.
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.stdin ?? "");
		if (options.signal?.aborted) abort();
		else options.signal?.addEventListener("abort", abort);
	});

class CanceledError extends Error {}

export async function runRemoteExport(
	request: RemoteExportRequest,
	context: {
		version: string;
		run: RunCommand;
		signal: AbortSignal;
		onProgress: (progress: RemoteExportProgress) => void;
	},
): Promise<RemoteExportResult> {
	const { run, signal, onProgress } = context;
	const runId = randomUUID();
	if (!["medium", "good", "source"].includes(request.quality)) {
		return { status: "failed", reason: "failed", detail: "Invalid quality" };
	}
	const localPart = `${request.targetPath}.${runId.slice(0, 8)}.part`;
	let localTemp: string | null = null;
	let stageDir: string | null = null;

	const ssh = (script: string, options: RunOptions = {}) =>
		run("ssh", [...SSH_OPTIONS, "-T", "--", request.host, "sh", "-s"], {
			...options,
			stdin: script,
		});
	const throwIfCanceled = () => {
		if (signal.aborted) throw new CanceledError();
	};
	const copy = async (args: string[]) => {
		const result = await run("scp", [...SSH_OPTIONS, "-q", "-p", "--", ...args], {
			signal,
			timeoutMs: COPY_TIMEOUT_MS,
		});
		throwIfCanceled();
		if (result.code !== 0) {
			throw new RemoteExportError("failed", result.stderr.trim() || "Copying failed");
		}
	};

	try {
		if (!isValidSshHost(request.host)) throw new RemoteExportError("offline", "Invalid host name");
		if (!path.isAbsolute(request.targetPath) || !/\.mp4$/i.test(request.targetPath)) {
			throw new RemoteExportError("failed", "Invalid output path");
		}
		const renderSettings = parseRenderSettings(request.renderSettings);
		const key = stageKey(request.project);

		onProgress({ phase: "connecting", percentage: 0 });
		const probed = await ssh(buildProbeScript(key), { signal, timeoutMs: PROBE_TIMEOUT_MS });
		throwIfCanceled();
		if (probed.code !== 0) {
			throw new RemoteExportError("offline", probed.stderr.trim().split("\n").pop());
		}
		const probe = parseProbe(probed.stdout);
		checkProbe(probe, { version: context.version, requireAcPower: request.requireAcPower });

		const base = path.posix.join(probe.home, ".cache/openscreen-remote");
		stageDir = path.posix.join(base, key);
		const staged = stageProject(request.project, stageDir);

		// Copy the media the other computer does not already have.
		const wanted = new Set<string>();
		const uploads: Array<StagedFile & { size: number }> = [];
		for (const file of staged.files) {
			const stats = await fs.stat(file.local).catch(() => null);
			if (!stats?.isFile()) {
				if (file.optional) continue;
				throw new RemoteExportError("failed", `Missing file: ${path.basename(file.local)}`);
			}
			wanted.add(file.name);
			const there = probe.files.get(file.name);
			if (there?.size === stats.size && there.mtime === Math.floor(stats.mtimeMs / 1000)) continue;
			uploads.push({ ...file, size: stats.size });
		}
		const stale = [...probe.files.keys()].filter(
			(name) =>
				!wanted.has(name) && /^(screen|webcam|microphone|audio-\d+)\.[a-z0-9.]+$/.test(name),
		);
		const totalBytes = uploads.reduce((sum, file) => sum + file.size, 0);
		let sentBytes = 0;
		for (const file of uploads) {
			onProgress({
				phase: "uploading",
				percentage: totalBytes ? (sentBytes / totalBytes) * 100 : 0,
			});
			await copy([file.local, `${request.host}:${stageDir}/${file.name}`]);
			sentBytes += file.size;
		}
		localTemp = await fs.mkdtemp(path.join(os.tmpdir(), "openscreen-remote-"));
		const projectFile = path.join(localTemp, `project-${runId}.openscreen`);
		const renderFile = path.join(localTemp, `render-${runId}.json`);
		await fs.writeFile(projectFile, JSON.stringify(staged.project), "utf-8");
		await fs.writeFile(renderFile, JSON.stringify(renderSettings), "utf-8");
		await copy([projectFile, renderFile, `${request.host}:${stageDir}/`]);

		onProgress({ phase: "rendering", percentage: 0 });
		let jobDone: Extract<BatchExportEvent, { type: "jobDone" }> | null = null;
		let errorMessage: string | null = null;
		let unsupported = false;
		const stop = new AbortController();
		const onCancel = () => stop.abort();
		signal.addEventListener("abort", onCancel);
		const rendered = await ssh(
			buildRenderScript({
				probe,
				stageDir,
				profileDir: path.posix.join(base, "profile"),
				runId,
				quality: request.quality,
				stale,
			}),
			{
				signal: stop.signal,
				stallMs: RENDER_STALL_MS,
				onLine: (line) => {
					const event = parseEventLine(line);
					if (event?.type === "start" && !event.renderSettings) {
						// An exporter that ignores the settings would produce a different video.
						unsupported = true;
						stop.abort();
					} else if (event?.type === "progress") {
						onProgress({ phase: "rendering", percentage: event.percentage });
					} else if (event?.type === "jobDone") jobDone = event;
					else if (event?.type === "error") errorMessage = event.message;
				},
			},
		);
		signal.removeEventListener("abort", onCancel);
		throwIfCanceled();
		if (unsupported) {
			throw new RemoteExportError("versionMismatch", "That Openscreen cannot render for others");
		}
		const done = jobDone as Extract<BatchExportEvent, { type: "jobDone" }> | null;
		const size = Number(new RegExp(`^${REPLY_PREFIX}SIZE (\\d+)`, "m").exec(rendered.stdout)?.[1]);
		if (rendered.code !== 0 || !done?.success || !size) {
			throw new RemoteExportError(
				"failed",
				rendered.timedOut
					? "It stopped responding"
					: (done?.error ??
							errorMessage ??
							(rendered.stderr.trim().split("\n").pop() || undefined)),
			);
		}

		onProgress({ phase: "downloading", percentage: 100 });
		const received = path.join(localTemp, "out.mp4");
		await copy([`${request.host}:${stageDir}/out-${runId}.mp4`, received]);
		if ((await fs.stat(received)).size !== size) {
			throw new RemoteExportError("failed", "The video did not copy back completely");
		}
		// Into place in one step, so an existing video is never left half overwritten.
		await fs.mkdir(path.dirname(request.targetPath), { recursive: true });
		await fs.copyFile(received, localPart);
		throwIfCanceled();
		await fs.rename(localPart, request.targetPath);
		return { status: "done", path: path.normalize(request.targetPath) };
	} catch (error) {
		if (signal.aborted) return { status: "canceled" };
		return {
			status: "failed",
			reason: error instanceof RemoteExportError ? error.reason : "failed",
			detail:
				error instanceof RemoteExportError && error.message === error.reason
					? undefined
					: error instanceof Error
						? error.message
						: String(error),
		};
	} finally {
		// Not awaited: canceling or falling back should not wait for the other computer.
		if (stageDir) void ssh(buildCleanupScript(stageDir, runId), { timeoutMs: PROBE_TIMEOUT_MS });
		await fs.rm(localPart, { force: true }).catch(() => undefined);
		if (localTemp) await fs.rm(localTemp, { recursive: true, force: true }).catch(() => undefined);
	}
}

let active: AbortController | null = null;

export function registerRemoteExportHandlers() {
	ipcMain.handle(
		"remote-export-run",
		async (event, request: RemoteExportRequest): Promise<RemoteExportResult> => {
			if (active) return { status: "failed", reason: "failed", detail: "Already exporting" };
			const controller = new AbortController();
			active = controller;
			const sender = event.sender;
			const onGone = () => controller.abort();
			sender.once("destroyed", onGone);
			try {
				return await runRemoteExport(request, {
					version: app.getVersion(),
					run: runCommand,
					signal: controller.signal,
					onProgress: (progress) => {
						if (!sender.isDestroyed()) sender.send("remote-export-progress", progress);
					},
				});
			} finally {
				sender.removeListener("destroyed", onGone);
				active = null;
			}
		},
	);

	ipcMain.handle("remote-export-cancel", () => {
		active?.abort();
		return true;
	});

	app.on("before-quit", () => active?.abort());
}
