import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkProjectMediaAccess } from "./projectMediaAccess";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-media-access-"));
const inside = path.join(dir, "inside.mp4");
const outside = path.join(dir, "outside.mp4");
const gone = path.join(dir, "gone.mp4");
fs.writeFileSync(inside, "");
fs.writeFileSync(outside, "");
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const check = (files: string[], answer = true) => {
	const confirm = vi.fn().mockResolvedValue(answer);
	const result = checkProjectMediaAccess(files, (file) => file === inside, confirm);
	return { confirm, result };
};

describe("checkProjectMediaAccess", () => {
	it("does not ask for trusted files", async () => {
		const { confirm, result } = check([inside]);
		expect(await result).toEqual({ status: "ok", approve: [] });
		expect(confirm).not.toHaveBeenCalled();
	});

	it("asks about, and approves, only the files outside the trusted folders", async () => {
		const { confirm, result } = check([inside, outside]);
		expect(await result).toEqual({ status: "ok", approve: [outside] });
		expect(confirm).toHaveBeenCalledWith([outside]);
	});

	it("approves nothing when the user says no", async () => {
		expect(await check([inside, outside], false).result).toEqual({ status: "denied" });
	});

	it("approves nothing if a file disappears while asking", async () => {
		const removed = path.join(dir, "removed.mp4");
		fs.writeFileSync(removed, "");
		const result = await checkProjectMediaAccess(
			[removed],
			() => false,
			async () => {
				fs.rmSync(removed);
				return true;
			},
		);
		expect(result).toEqual({ status: "missing", files: [removed] });
	});

	it("reports missing files and folders without asking", async () => {
		const { confirm, result } = check([outside, gone, dir]);
		expect(await result).toEqual({ status: "missing", files: [gone, dir] });
		expect(confirm).not.toHaveBeenCalled();
	});
});
