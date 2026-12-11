import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { showOpenDialog, showSaveDialog } = vi.hoisted(() => ({
	showOpenDialog: vi.fn(),
	showSaveDialog: vi.fn(),
}));
vi.mock("electron", () => ({ dialog: { showOpenDialog, showSaveDialog } }));

import { showOpenPicker, showSavePicker } from "./fileDialogs";

const window = (state: { destroyed?: boolean; visible?: boolean } = {}) =>
	({
		isDestroyed: () => state.destroyed ?? false,
		isVisible: () => state.visible ?? true,
	}) as BrowserWindow;

beforeEach(() => {
	showOpenDialog.mockReset().mockResolvedValue({ canceled: false, filePaths: ["/a"] });
	showSaveDialog.mockReset().mockResolvedValue({ canceled: false, filePath: "/b" });
});

describe("file pickers", () => {
	it("attach to the window, so they cannot open behind it", async () => {
		const owner = window();
		await showOpenPicker(owner, { title: "open" });
		await showSavePicker(owner, { title: "save" });
		expect(showOpenDialog).toHaveBeenCalledWith(owner, { title: "open" });
		expect(showSaveDialog).toHaveBeenCalledWith(owner, { title: "save" });
	});

	it("open without an owner when the window is gone or hidden", async () => {
		for (const owner of [null, window({ destroyed: true }), window({ visible: false })]) {
			await showOpenPicker(owner, { title: "open" });
			expect(showOpenDialog).toHaveBeenLastCalledWith({ title: "open" });
		}
	});

	it("do not stack: a second request is canceled until the first closes", async () => {
		let close: (value: unknown) => void = () => undefined;
		showSaveDialog.mockReturnValueOnce(new Promise((resolve) => (close = resolve)));
		const first = showSavePicker(window(), {});
		expect(await showSavePicker(window(), {})).toEqual({ canceled: true, filePath: "" });
		expect(await showOpenPicker(window(), {})).toEqual({ canceled: true, filePaths: [] });
		close({ canceled: false, filePath: "/b" });
		expect(await first).toEqual({ canceled: false, filePath: "/b" });
		expect(showSaveDialog).toHaveBeenCalledTimes(1);
		expect(await showSavePicker(window(), {})).toEqual({ canceled: false, filePath: "/b" });
	});

	it("block a second request while the first is still preparing", async () => {
		let ready: (value: object) => void = () => undefined;
		const first = showOpenPicker(window(), () => new Promise((resolve) => (ready = resolve)));
		const prepareSecond = vi.fn();
		expect(await showOpenPicker(window(), prepareSecond)).toEqual({
			canceled: true,
			filePaths: [],
		});
		expect(prepareSecond).not.toHaveBeenCalled();
		ready({ title: "open" });
		expect(await first).toEqual({ canceled: false, filePaths: ["/a"] });
		expect(showOpenDialog).toHaveBeenCalledTimes(1);
	});

	it("do not open if the window closes while preparing, and unlock", async () => {
		const state = { destroyed: false };
		const result = await showSavePicker(window(state), async () => {
			state.destroyed = true;
			return {};
		});
		expect(result).toEqual({ canceled: true, filePath: "" });
		expect(showSaveDialog).not.toHaveBeenCalled();
		await expect(showSavePicker(window(), () => Promise.reject(new Error("no")))).rejects.toThrow(
			"no",
		);
		expect(await showSavePicker(window(), {})).toEqual({ canceled: false, filePath: "/b" });
	});

	it("recover after a picker fails", async () => {
		showOpenDialog.mockRejectedValueOnce(new Error("no"));
		await expect(showOpenPicker(window(), {})).rejects.toThrow("no");
		expect(await showOpenPicker(window(), {})).toEqual({ canceled: false, filePaths: ["/a"] });
	});
});
