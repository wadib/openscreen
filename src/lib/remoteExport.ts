import type { AnnotationRegion } from "@/components/video-editor/types";

/** Where MP4 exports run: the other computer when it can, always here, or always there. */
export type ExportTarget = "auto" | "local" | "remote";

/** Web fonts that src/index.css loads, so every computer draws them the same. */
const SHARED_FONTS = new Set(
	[
		"Inter",
		"Plus Jakarta Sans",
		"Space Grotesk",
		"DM Sans",
		"Sora",
		"Manrope",
		"IBM Plex Sans",
		"Playfair Display",
		"Merriweather",
		"Lora",
		"IBM Plex Mono",
		"Fira Code",
		"Bebas Neue",
		"Oswald",
		"Caveat",
		"Permanent Marker",
	].map((name) => name.toLowerCase()),
);

/** Latin letters and punctuation that every shared font covers. Emoji and other scripts use each system's own fonts. */
function isSharedText(text: string): boolean {
	return [...text].every((char) => {
		const code = char.codePointAt(0) ?? 0;
		return (
			code < 0x100 ||
			(code >= 0x2000 && code < 0x2070) ||
			[0x131, 0x152, 0x153, 0x20ac, 0x2122].includes(code)
		);
	});
}

export type RemoteExportBlocker = "font" | "wallpaper";

/** Why a project would look different on another computer, or null when it would not. */
export function remoteExportBlocker(project: {
	wallpaper: string;
	annotationRegions: AnnotationRegion[];
}): RemoteExportBlocker | null {
	if (project.wallpaper.trim().toLowerCase().startsWith("file:")) return "wallpaper";
	for (const region of project.annotationRegions) {
		if (region.type !== "text") continue;
		const family = region.style.fontFamily
			.split(",")[0]
			.trim()
			.replace(/^["']|["']$/g, "");
		if (!SHARED_FONTS.has(family.toLowerCase()) || !isSharedText(region.content)) return "font";
	}
	return null;
}

/** Load the web fonts that text annotations use; throws when one cannot be loaded. */
export async function loadAnnotationFonts(
	regions: AnnotationRegion[],
	fonts: Pick<FontFaceSet, "load"> = document.fonts,
): Promise<void> {
	const wanted = new Map(
		regions
			.filter((region) => region.type === "text")
			.map(({ id, style, content }) => [
				id,
				{ font: `${style.fontStyle} ${style.fontWeight} 16px ${style.fontFamily}`, content },
			]),
	);
	for (const { font, content } of wanted.values()) {
		const faces = await fonts.load(font, content || " ");
		if (faces.length === 0) throw new Error(`Font not available: ${font}`);
	}
}
