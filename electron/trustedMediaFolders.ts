import fs from "node:fs/promises";
import path from "node:path";

/**
 * Folders the user chose to always allow project videos from, kept across restarts in a JSON
 * list. An unreadable list counts as empty, so the app goes back to asking.
 */
export async function readTrustedMediaFolders(listFile: string): Promise<string[]> {
	try {
		const value: unknown = JSON.parse(await fs.readFile(listFile, "utf8"));
		if (!Array.isArray(value)) return [];
		return value.filter(
			(folder): folder is string => typeof folder === "string" && path.isAbsolute(folder),
		);
	} catch {
		return [];
	}
}

export async function addTrustedMediaFolder(listFile: string, folder: string): Promise<void> {
	const folders = new Set(await readTrustedMediaFolders(listFile));
	folders.add(path.resolve(folder));
	// Replace the list in one step, so an interrupted save cannot lose the folders in it.
	const draft = `${listFile}.${process.pid}.tmp`;
	await fs.writeFile(draft, JSON.stringify([...folders], null, 2));
	await fs.rename(draft, listFile);
}

/**
 * Whether a path is a folder or inside it. Windows paths compare without case, as the same
 * folder can be spelled differently in a project and in a folder picker. Nothing counts as
 * inside a whole drive or network share, whose paths already end in a separator.
 */
export function isPathWithinDir(filePath: string, dirPath: string): boolean {
	const normalize = (value: string) => {
		const resolved = path.resolve(value);
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const file = normalize(filePath);
	const dir = normalize(dirPath);
	return file === dir || file.startsWith(dir + path.sep);
}

/** The deepest folder holding every file; that of the first file when they share none. */
export function commonFolder(files: string[]): string {
	const folders = files.map((file) => path.dirname(path.resolve(file)));
	const contains = (folder: string, other: string) => {
		const relative = path.relative(folder, other);
		return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	let folder = folders[0];
	while (!folders.every((other) => contains(folder, other))) {
		const parent = path.dirname(folder);
		if (parent === folder) return folders[0];
		folder = parent;
	}
	return folder;
}

interface MediaFolderPrompts {
	ask: (files: string[]) => Promise<"cancel" | "allow" | "always">;
	/** The folder picked for `files`, or null when the picker was canceled. */
	pickFolder: (files: string[]) => Promise<string | null>;
	/** The picked folder holds none of the files. */
	explainUnsuitable: () => Promise<void>;
	trustFolder: (folder: string) => Promise<void>;
}

/** Ask until every file is allowed, for this session or by an always-allowed folder. */
export async function confirmMediaFiles(
	files: string[],
	prompts: MediaFolderPrompts,
): Promise<boolean> {
	let remaining = files;
	while (remaining.length) {
		const answer = await prompts.ask(remaining);
		if (answer !== "always") return answer === "allow";
		const folder = await prompts.pickFolder(remaining);
		if (!folder) continue;
		const uncovered = remaining.filter((file) => !isPathWithinDir(file, folder));
		if (uncovered.length === remaining.length) {
			await prompts.explainUnsuitable();
			continue;
		}
		await prompts.trustFolder(folder);
		remaining = uncovered;
	}
	return true;
}
