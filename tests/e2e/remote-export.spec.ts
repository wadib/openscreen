import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_JS = path.join(__dirname, "../../dist-electron/main.js");
const TEST_VIDEO = path.join(__dirname, "../fixtures/sample.webm");

/** Open the sample recording in the editor with the other computer stubbed in the main process. */
async function openEditor(reply: Record<string, unknown>) {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-remote-e2e-"));
	const outputPath = path.join(userDataDir, "out.mp4");
	const app = await electron.launch({
		args: [
			MAIN_JS,
			"--no-sandbox",
			"--enable-unsafe-swiftshader",
			`--user-data-dir=${userDataDir}`,
		],
		env: { ...process.env, HEADLESS: process.env["HEADLESS"] ?? "true" },
	});
	const hud = await app.firstWindow({ timeout: 60_000 });
	await hud.waitForLoadState("domcontentloaded");
	await app.evaluate(
		({ ipcMain }, { target, result }) => {
			const state = globalThis as Record<string, unknown>;
			for (const name of [
				"pick-export-save-path",
				"write-export-to-path",
				"remote-export-run",
				"remote-export-cancel",
			]) {
				ipcMain.removeHandler(name);
			}
			ipcMain.handle("pick-export-save-path", () => ({ success: true, path: target }));
			ipcMain.handle("write-export-to-path", (_event, _data, filePath: string) => {
				state["__localExport"] = filePath;
				return { success: true, path: filePath };
			});
			ipcMain.handle("remote-export-run", async (event, request) => {
				state["__request"] = request;
				event.sender.send("remote-export-progress", { phase: "rendering", percentage: 42 });
				if (result.status !== "hang") return result;
				return new Promise((resolve) => {
					state["__cancel"] = () => resolve({ status: "canceled" });
				});
			});
			ipcMain.handle("remote-export-cancel", () => (state["__cancel"] as () => void)());
		},
		{ target: outputPath, result: reply },
	);
	const recordings = path.join(userDataDir, "recordings");
	fs.mkdirSync(recordings, { recursive: true });
	const video = path.join(recordings, "test-sample.webm");
	fs.copyFileSync(TEST_VIDEO, video);
	await hud.evaluate((file: string) => window.electronAPI.setCurrentVideoPath(file), video);
	await hud.evaluate(() => window.electronAPI.switchToEditor()).catch(() => undefined);
	const editor = await app.waitForEvent("window", {
		predicate: (window) => window.url().includes("windowType=editor"),
		timeout: 15_000,
	});
	await editor.evaluate(() =>
		localStorage.setItem(
			"openscreen_user_preferences",
			JSON.stringify({ exportTarget: "auto", exportHost: "testbox" }),
		),
	);
	await editor.reload();
	await expect(editor.getByText("Loading video...")).not.toBeVisible({ timeout: 15_000 });
	await editor.getByTestId("testId-export-panel-button").click();
	await editor.getByTestId("testId-mp4-format-button").click();
	const state = (key: string) =>
		app.evaluate((_electron, name) => (globalThis as Record<string, unknown>)[name], key);
	const close = async () => {
		app.process().kill();
		await app.close().catch(() => undefined);
		fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	};
	return { editor, state, outputPath, close };
}

test("exports on the other computer without rendering here", async () => {
	const { editor, state, outputPath, close } = await openEditor({
		status: "done",
		path: "C:/o.mp4",
	});
	try {
		await editor.getByTestId("testId-export-button").click();
		await expect(editor.getByText("Video exported successfully")).toBeVisible({ timeout: 15_000 });
		expect(await state("__request")).toMatchObject({
			host: "testbox",
			requireAcPower: true,
			targetPath: outputPath,
		});
		expect(await state("__localExport")).toBeUndefined();
	} finally {
		await close();
	}
});

test("Auto falls back to this computer and says why", async () => {
	const { editor, state, outputPath, close } = await openEditor({
		status: "failed",
		reason: "onBattery",
	});
	try {
		await editor.getByTestId("testId-export-button").click();
		await expect(editor.getByText("Exporting on this PC instead of testbox")).toBeVisible();
		await expect(editor.getByText("It is running on battery.")).toBeVisible();
		await expect.poll(() => state("__localExport"), { timeout: 90_000 }).toBe(outputPath);
	} finally {
		await close();
	}
});

test("an explicit choice of the other computer does not fall back", async () => {
	const { editor, state, close } = await openEditor({ status: "failed", reason: "offline" });
	try {
		await editor.getByRole("button", { name: "testbox", exact: true }).click();
		await editor.getByTestId("testId-export-button").click();
		await expect(editor.getByText("Export on testbox failed")).toBeVisible();
		await editor.waitForTimeout(1500);
		expect(await state("__localExport")).toBeUndefined();
		expect(await state("__request")).toMatchObject({ requireAcPower: false });
	} finally {
		await close();
	}
});

test("shows progress and cancels", async () => {
	const { editor, state, close } = await openEditor({ status: "hang" });
	try {
		await editor.getByTestId("testId-export-button").click();
		await expect(editor.getByText("Rendering on testbox...")).toBeVisible();
		await expect(editor.getByText("42%")).toBeVisible();
		if (process.env["SHOT"]) await editor.screenshot({ path: process.env["SHOT"] });
		await editor.getByRole("button", { name: "Cancel Export" }).click();
		await expect(editor.getByText("Rendering on testbox...")).not.toBeVisible();
		await editor.waitForTimeout(1500);
		expect(await state("__localExport")).toBeUndefined();
	} finally {
		await close();
	}
});

test("This PC never contacts the other computer", async () => {
	const { editor, state, outputPath, close } = await openEditor({ status: "done", path: "x.mp4" });
	try {
		await editor.getByRole("button", { name: "This PC", exact: true }).click();
		await editor.getByTestId("testId-export-button").click();
		await expect.poll(() => state("__localExport"), { timeout: 90_000 }).toBe(outputPath);
		expect(await state("__request")).toBeUndefined();
	} finally {
		await close();
	}
});
