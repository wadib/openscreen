import fs from "node:fs/promises";

/**
 * Export settings that live in the editor window instead of the project file. When another
 * computer renders a project, it needs these to produce the same video.
 */
export interface RenderSettings {
	/** Drawn cursor size; 0 means the cursor is not drawn. */
	cursorScale: number;
	cursorSmoothing: number;
	cursorMotionBlur: number;
	cursorClickBounce: number;
	cursorClipToBounds: boolean;
	/** Preview size in the editor, which annotation text and blur are scaled against. */
	previewWidth: number;
	previewHeight: number;
}

const NUMBER_KEYS = [
	"cursorScale",
	"cursorSmoothing",
	"cursorMotionBlur",
	"cursorClickBounce",
	"previewWidth",
	"previewHeight",
] as const;

/** Validate parsed JSON; throws with the name of the first bad field. */
export function parseRenderSettings(value: unknown): RenderSettings {
	if (!value || typeof value !== "object") throw new Error("Render settings must be an object");
	const source = value as Record<string, unknown>;
	const numbers = {} as Record<(typeof NUMBER_KEYS)[number], number>;
	for (const key of NUMBER_KEYS) {
		const entry = source[key];
		if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) {
			throw new Error(`Invalid render setting: ${key}`);
		}
		numbers[key] = entry;
	}
	if (numbers.previewWidth <= 0) throw new Error("Invalid render setting: previewWidth");
	if (numbers.previewHeight <= 0) throw new Error("Invalid render setting: previewHeight");
	if (typeof source.cursorClipToBounds !== "boolean") {
		throw new Error("Invalid render setting: cursorClipToBounds");
	}
	return { ...numbers, cursorClipToBounds: source.cursorClipToBounds };
}

export async function readRenderSettings(file: string): Promise<RenderSettings> {
	return parseRenderSettings(JSON.parse(await fs.readFile(file, "utf-8")));
}
