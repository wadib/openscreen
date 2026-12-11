import {
	type BrowserWindow,
	dialog,
	type OpenDialogOptions,
	type OpenDialogReturnValue,
	type SaveDialogOptions,
	type SaveDialogReturnValue,
} from "electron";

/**
 * File pickers attached to their window, one at a time. Electron takes the owner window as the
 * first argument; a picker without one is not modal and can open behind the app. Picking a
 * network or slow folder can delay the picker, so a second click while one is opening is
 * treated as canceled instead of stacking another.
 */
let pickerOpen = false;

async function showOne<T>(show: () => Promise<T>, busy: T): Promise<T> {
	if (pickerOpen) return busy;
	pickerOpen = true;
	try {
		return await show();
	} finally {
		pickerOpen = false;
	}
}

function usableOwner(owner: BrowserWindow | null): BrowserWindow | null {
	return owner && !owner.isDestroyed() && owner.isVisible() ? owner : null;
}

export function showOpenPicker(
	owner: BrowserWindow | null,
	options: OpenDialogOptions,
): Promise<OpenDialogReturnValue> {
	const window = usableOwner(owner);
	return showOne(
		() => (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options)),
		{ canceled: true, filePaths: [] },
	);
}

export function showSavePicker(
	owner: BrowserWindow | null,
	options: SaveDialogOptions,
): Promise<SaveDialogReturnValue> {
	const window = usableOwner(owner);
	return showOne(
		() => (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options)),
		{ canceled: true, filePath: "" },
	);
}
