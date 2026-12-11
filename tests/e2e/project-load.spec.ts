import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_JS = path.join(__dirname, "../../dist-electron/main.js");
const TEST_VIDEO = path.join(__dirname, "../fixtures/sample.webm");

test("the start screen explains a failed load and asks before using videos elsewhere", async () => {
	test.setTimeout(120_000);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-project-load-"));
	const elsewhere = path.join(dir, "elsewhere");
	const projects = path.join(dir, "projects");
	for (const folder of [elsewhere, projects]) fs.mkdirSync(folder);
	const video = path.join(elsewhere, "clip.webm");
	fs.copyFileSync(TEST_VIDEO, video);
	const write = (name: string, screenVideoPath: string) => {
		const file = path.join(projects, name);
		fs.writeFileSync(file, JSON.stringify({ version: 2, media: { screenVideoPath }, editor: {} }));
		return file;
	};
	const missing = write("missing.openscreen", path.join(elsewhere, "gone.mp4"));
	const broken = path.join(projects, "broken.openscreen");
	fs.writeFileSync(broken, "{");
	const outside = write("outside.openscreen", video);

	const app = await electron.launch({
		args: [
			MAIN_JS,
			"--no-sandbox",
			"--enable-unsafe-swiftshader",
			`--user-data-dir=${path.join(dir, "user-data")}`,
		],
		env: { ...process.env, HEADLESS: process.env["HEADLESS"] ?? "true" },
	});
	try {
		const hud = await app.firstWindow({ timeout: 60_000 });
		await hud.waitForLoadState("domcontentloaded");
		const opened = app.waitForEvent("window", {
			predicate: (window) => window.url().includes("windowType=editor"),
			timeout: 30_000,
		});
		await hud.evaluate(() => window.electronAPI.switchToEditor()).catch(() => undefined);
		const editor = await opened;
		const load = editor.getByRole("button", { name: "Load Project…" });
		const answer = (file: string, button: number) =>
			app.evaluate(
				({ dialog }, reply) => {
					const state = globalThis as Record<string, unknown>;
					state["__asked"] = null;
					dialog.showOpenDialog = (async () => ({
						canceled: false,
						filePaths: [reply.file],
					})) as typeof dialog.showOpenDialog;
					dialog.showMessageBox = (async (...args: unknown[]) => {
						state["__asked"] = (args[args.length - 1] as { detail: string }).detail;
						return { response: reply.button, checkboxChecked: false };
					}) as typeof dialog.showMessageBox;
				},
				{ file, button },
			);
		const asked = () => app.evaluate(() => (globalThis as Record<string, unknown>)["__asked"]);

		await answer(missing, 1);
		await load.click();
		await expect(editor.getByText("gone.mp4")).toBeVisible({ timeout: 10_000 });
		expect(await asked()).toBeNull();
		await editor.getByRole("button", { name: "Close" }).last().click();

		await answer(broken, 1);
		await load.click();
		await expect(editor.getByText("Failed to load project file:")).toContainText("JSON");
		await editor.getByRole("button", { name: "Close" }).last().click();

		await answer(outside, 0);
		await load.click();
		await expect.poll(asked).toContain("clip.webm");
		await expect(load).toBeVisible();

		await answer(outside, 1);
		await load.click();
		await expect(load).toBeHidden({ timeout: 15_000 });
		await expect(editor.locator("video").first()).toBeAttached({ timeout: 15_000 });
	} finally {
		await app.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
