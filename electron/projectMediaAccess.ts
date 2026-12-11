import fs from "node:fs/promises";

export type ProjectMediaAccess =
	| { status: "ok"; approve: string[] }
	| { status: "missing"; files: string[] }
	| { status: "denied" };

async function findMissing(files: string[]): Promise<string[]> {
	const missing: string[] = [];
	for (const file of files) {
		const stats = await fs.stat(file).catch(() => null);
		if (!stats?.isFile()) missing.push(file);
	}
	return missing;
}

/**
 * Whether a project's videos may be read. Files outside the trusted folders are readable only
 * after the user agrees to those exact files, so a project from someone else cannot quietly
 * point the app at other folders.
 */
export async function checkProjectMediaAccess(
	files: string[],
	isTrusted: (file: string) => boolean,
	confirm: (files: string[]) => Promise<boolean>,
): Promise<ProjectMediaAccess> {
	const missing = await findMissing(files);
	if (missing.length) return { status: "missing", files: missing };
	const outside = files.filter((file) => !isTrusted(file));
	if (outside.length) {
		if (!(await confirm(outside))) return { status: "denied" };
		// The question can stay open for long; a file may be gone by the time it is answered.
		const removed = await findMissing(files);
		if (removed.length) return { status: "missing", files: removed };
	}
	return { status: "ok", approve: outside };
}
