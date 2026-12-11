import { describe, expect, it, vi } from "vitest";
import type { AnnotationRegion } from "@/components/video-editor/types";
import { loadAnnotationFonts, remoteExportBlocker } from "./remoteExport";

const text = (content: string, fontFamily = "Inter") =>
	({
		id: content,
		type: "text",
		content,
		style: { fontFamily, fontStyle: "normal", fontWeight: "bold" },
	}) as unknown as AnnotationRegion;
const check = (wallpaper: string, ...annotationRegions: AnnotationRegion[]) =>
	remoteExportBlocker({ wallpaper, annotationRegions });

describe("remoteExportBlocker", () => {
	it("allows bundled, color, gradient and embedded backgrounds", () => {
		for (const wallpaper of ["/wallpapers/wallpaper1.jpg", "#fff", "data:image/png;base64,AA"]) {
			expect(check(wallpaper)).toBeNull();
		}
	});

	it("keeps projects with a background file on this PC local", () => {
		expect(check("file:///C:/pictures/me.jpg")).toBe("wallpaper");
	});

	it("allows the bundled web fonts and plain Latin text", () => {
		expect(check("#fff", text("Hello – café", '"DM Sans", sans-serif'))).toBeNull();
	});

	it("keeps system fonts, added fonts, emoji and other scripts local", () => {
		expect(check("#fff", text("Hi", "Georgia, serif"))).toBe("font");
		expect(check("#fff", text("Hi", "My Font"))).toBe("font");
		expect(check("#fff", text("Hi 🎉"))).toBe("font");
		expect(check("#fff", text("مرحبا"))).toBe("font");
		// Outside the Latin subset that every shared font covers.
		expect(check("#fff", text("ř", "Permanent Marker"))).toBe("font");
	});
});

describe("loadAnnotationFonts", () => {
	it("loads each font and fails when one is unavailable", async () => {
		const load = vi.fn(async (font: string) => (font.includes("Inter") ? [{} as FontFace] : []));
		await loadAnnotationFonts([text("Hi")], { load });
		expect(load).toHaveBeenCalledWith("normal bold 16px Inter", "Hi");
		await expect(loadAnnotationFonts([text("Hi", "Nope")], { load })).rejects.toThrow("Nope");
	});
});
