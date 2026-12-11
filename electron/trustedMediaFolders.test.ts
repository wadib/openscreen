import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
	addTrustedMediaFolder,
	commonFolder,
	confirmMediaFiles,
	isPathWithinDir,
	readTrustedMediaFolders,
} from "./trustedMediaFolders";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-trusted-folders-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const a = path.join(dir, "assets", "a");
const b = path.join(dir, "assets", "b");

describe("trusted media folders list", () => {
	it("remembers each folder once", async () => {
		const list = path.join(dir, "list.json");
		expect(await readTrustedMediaFolders(list)).toEqual([]);
		await addTrustedMediaFolder(list, a);
		await addTrustedMediaFolder(list, b);
		await addTrustedMediaFolder(list, a + path.sep);
		expect(await readTrustedMediaFolders(list)).toEqual([a, b]);
		expect(fs.readdirSync(dir)).toEqual(["list.json"]);
	});

	it("trusts nothing from a damaged list", async () => {
		const list = path.join(dir, "damaged.json");
		fs.writeFileSync(list, "{");
		expect(await readTrustedMediaFolders(list)).toEqual([]);
		fs.writeFileSync(list, JSON.stringify(["relative", 3, null, a]));
		expect(await readTrustedMediaFolders(list)).toEqual([a]);
	});
});

describe("isPathWithinDir", () => {
	it("accepts the folder and what is in it, but not a sibling or a whole drive", () => {
		const file = path.join(a, "1.mp4");
		expect(isPathWithinDir(file, a)).toBe(true);
		expect(isPathWithinDir(a, a)).toBe(true);
		expect(isPathWithinDir(file, b)).toBe(false);
		expect(isPathWithinDir(path.join(`${a}2`, "1.mp4"), a)).toBe(false);
		expect(isPathWithinDir(path.join(a, "..", "b", "1.mp4"), a)).toBe(false);
		expect(isPathWithinDir(file, path.parse(file).root)).toBe(false);
	});

	it.runIf(process.platform === "win32")("ignores case on Windows", () => {
		expect(isPathWithinDir("d:\\Videos\\1.mp4", "D:\\videos")).toBe(true);
		expect(isPathWithinDir("\\\\nas\\share\\v\\1.mp4", "\\\\nas\\share")).toBe(false);
	});
});

describe("commonFolder", () => {
	it("finds the deepest folder holding every file", () => {
		expect(commonFolder([path.join(a, "1.mp4")])).toBe(a);
		expect(commonFolder([path.join(a, "1.mp4"), path.join(b, "2.mp4")])).toBe(path.dirname(a));
		expect(commonFolder([path.join(a, "1.mp4"), path.join(a, "x", "2.mp4")])).toBe(a);
	});
});

describe("confirmMediaFiles", () => {
	const files = [path.join(a, "1.mp4"), path.join(b, "2.mp4")];
	const run = async (answers: string[], folders: (string | null)[]) => {
		const prompts = {
			ask: vi.fn(async () => answers.shift() as "cancel" | "allow" | "always"),
			pickFolder: vi.fn(async () => folders.shift() ?? null),
			explainUnsuitable: vi.fn(async () => undefined),
			trustFolder: vi.fn(async () => undefined),
		};
		return { result: await confirmMediaFiles(files, prompts), prompts };
	};

	it("trusts no folder when the files are allowed once or refused", async () => {
		for (const [answer, expected] of [
			["allow", true],
			["cancel", false],
		] as const) {
			const { result, prompts } = await run([answer], []);
			expect(result).toBe(expected);
			expect(prompts.trustFolder).not.toHaveBeenCalled();
		}
	});

	it("trusts a picked folder that holds every file", async () => {
		const { result, prompts } = await run(["always"], [path.dirname(a)]);
		expect(result).toBe(true);
		expect(prompts.trustFolder).toHaveBeenCalledWith(path.dirname(a));
	});

	it("asks again about files the picked folder does not hold", async () => {
		const { result, prompts } = await run(["always", "cancel"], [a]);
		expect(result).toBe(false);
		expect(prompts.ask).toHaveBeenLastCalledWith([files[1]]);
	});

	it("does not trust an unrelated folder, or any when the picker is canceled", async () => {
		const { result, prompts } = await run(
			["always", "always", "cancel"],
			[path.join(dir, "other"), null],
		);
		expect(result).toBe(false);
		expect(prompts.explainUnsuitable).toHaveBeenCalledTimes(1);
		expect(prompts.trustFolder).not.toHaveBeenCalled();
	});
});
