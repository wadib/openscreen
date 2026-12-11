import {
	type BrowserWindow,
	dialog,
	type MessageBoxOptions,
	type OpenDialogOptions,
	type OpenDialogReturnValue,
	type SaveDialogOptions,
	type SaveDialogReturnValue,
} from "electron";

/**
 * File pickers attached to their window, one at a time. Electron takes the owner window as the
 * first argument; a picker without one is not modal and can open behind the app. Preparing or
 * showing a picker can be slow (network folders), so pass slow preparation as a function: the
 * guard and the owner are taken before it runs. A second click meanwhile is treated as canceled
 * instead of stacking another picker, and so is a picker whose window closed while preparing.
 */
let pickerOpen = false;

type Prepared<O> = O | (() => Promise<O>);

async function showOne<O, T>(
	owner: BrowserWindow | null,
	options: Prepared<O>,
	show: (owner: BrowserWindow | null, options: O) => Promise<T>,
	canceled: T,
): Promise<T> {
	if (pickerOpen) return canceled;
	pickerOpen = true;
	try {
		const window = owner && !owner.isDestroyed() && owner.isVisible() ? owner : null;
		const ready = typeof options === "function" ? await (options as () => Promise<O>)() : options;
		if (window?.isDestroyed()) return canceled;
		return await show(window, ready);
	} finally {
		pickerOpen = false;
	}
}

/** Ask a yes/no question in front of the app; `accept` is the button index that means yes. */
export async function showConfirm(
	owner: BrowserWindow | null,
	options: MessageBoxOptions,
	accept: number,
): Promise<boolean> {
	if (owner?.isDestroyed()) return false;
	const answer = await showOne<MessageBoxOptions, number | null>(
		owner,
		options,
		async (window, ready) =>
			(window ? await dialog.showMessageBox(window, ready) : await dialog.showMessageBox(ready))
				.response,
		null,
	);
	return answer === accept;
}

export function showOpenPicker(
	owner: BrowserWindow | null,
	options: Prepared<OpenDialogOptions>,
): Promise<OpenDialogReturnValue> {
	return showOne(
		owner,
		options,
		(window, ready) =>
			window ? dialog.showOpenDialog(window, ready) : dialog.showOpenDialog(ready),
		{ canceled: true, filePaths: [] },
	);
}

export function showSavePicker(
	owner: BrowserWindow | null,
	options: Prepared<SaveDialogOptions>,
): Promise<SaveDialogReturnValue> {
	return showOne(
		owner,
		options,
		(window, ready) =>
			window ? dialog.showSaveDialog(window, ready) : dialog.showSaveDialog(ready),
		{ canceled: true, filePath: "" },
	);
}
