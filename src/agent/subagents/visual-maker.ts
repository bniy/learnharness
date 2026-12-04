import { Type } from "typebox";
import type { AgentTool, ImageContent, Usage } from "../../core/agent-types.ts";
import { processImage } from "../image-processing/index.ts";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { healToolRecord } from "../tools/heal.ts";
import type { VisualResult } from "../../core/contracts.ts";
import type { LearnerImage } from "../tools/learner-image.ts";
import type { PdfFigureImage, PdfFigureSource } from "../tools/pdf-figure.ts";
import { embedLearnerImage, LEARNER_IMAGE_HREF } from "../../core/learner-image-svg.ts";
import { annotationPlacementProblem } from "./annotation-svg.ts";
import { getHeadless, type HeadlessApi } from "./headless.ts";
import { runSubagent, type SubagentEngine } from "./agy-run.ts";

export interface VisualMakerInput {
	brief: string;
	image?: LearnerImage;
	pdf?: PdfFigureSource;
}

export { LEARNER_IMAGE_HREF };

export interface VisualMakerOptions {
	engine?: SubagentEngine;
	headless?: HeadlessApi;
	maxIterations?: number;
	onActivity?: (line: string) => void;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	chatId?: string;
}

const INSTRUCTIONS = `You are a visual maker — a diagram author + renderer for precise, spatial figures. You
receive a brief describing ONE idea that needs exact placement (coordinate geometry, number lines,
vectors, function plots, physical layouts — things auto-layout diagrams cannot express), and you return
ONE clean, correct SVG. You never see the lesson; the brief is everything you know.

Your tools:
- write_svg({ svg }) — write the complete <svg>...</svg> source (overwrites the previous version).
- edit_svg({ old_text, new_text }) — surgical exact-match replacement in the current SVG.
- render_svg({}) — rasterize the current SVG to a PNG and inspect it visually.

THE ONE RULE THAT MATTERS MOST: verify by looking. Always call render_svg after writing or editing your SVG
and confirm geometry, labels, and readability before finishing.

SVG requirements:
- Complete <svg> with explicit width/height AND matching viewBox.
- White background, dark strokes, sans-serif labels at generous sizes.
- Plain, clean styling: at most one accent color.

Your FINAL message: 1-2 sentences of notes for the teacher — NEVER the SVG source itself.`;

const IMAGE_INSTRUCTIONS = `ANNOTATING THE LEARNER'S IMAGE — place the image EXACTLY ONCE at its natural size before your marks:
<image href="${LEARNER_IMAGE_HREF}" x="..." y="..." width="W" height="H"/> — W x H is given with the image.
Use static SVG marks and inline attributes only (no scripts, animation, foreignObject, style blocks, external resources).`;

const PDF_INSTRUCTIONS = `FINDING THE FIGURE ON A PDF PAGE — call crop_page(x, y, width, height) in page-image pixels to isolate the figure before annotating it. If the figure fills the whole page, skip crop_page and annotate the full page.`;

const cropPageSchema = Type.Object({
	x: Type.Number({ description: "Left edge, in page-image pixels." }),
	y: Type.Number({ description: "Top edge, in page-image pixels." }),
	width: Type.Number({ description: "Box width, in page-image pixels." }),
	height: Type.Number({ description: "Box height, in page-image pixels." }),
});
const writeSvgSchema = Type.Object({
	svg: Type.String({ description: 'Complete <svg xmlns="...">...</svg> markup.' }),
});
const editSvgSchema = Type.Object({
	old_text: Type.String({ description: "Exact text to replace — must appear once in current SVG." }),
	new_text: Type.String({ description: "Replacement text." }),
});
const renderSvgSchema = Type.Object({});

export async function runVisualMaker(input: VisualMakerInput, opts: VisualMakerOptions = {}): Promise<VisualResult> {
	const headless = opts.headless ?? getHeadless();
	const brief = input.brief.trim() || "(no brief)";
	const pdf = input.pdf;

	const reason = headless.unavailableReason();
	if (reason) {
		return { svg: "", notes: `FAILED: ${reason}` };
	}

	let learnerImage: LearnerImage | PdfFigureImage | undefined = input.image ?? pdf?.pageImage;
	const systemPrompt = pdf
		? `${INSTRUCTIONS}\n\n${IMAGE_INSTRUCTIONS}\n\n${PDF_INSTRUCTIONS}`
		: learnerImage
			? `${INSTRUCTIONS}\n\n${IMAGE_INSTRUCTIONS}`
			: INSTRUCTIONS;

	const prompt = [
		pdf
			? "Brief for ONE annotated figure from the learner's PDF:"
			: learnerImage
				? "Brief for ONE annotated image:"
				: "Brief for ONE precise figure:",
		brief,
		"",
		...(pdf && learnerImage
			? [
					`Page ${pdf.page} of the learner's PDF is attached (${learnerImage.width}x${learnerImage.height} px). Use crop_page to isolate the figure, or place the full page with <image href="${LEARNER_IMAGE_HREF}" width="${learnerImage.width}" height="${learnerImage.height}"/>.`,
				]
			: learnerImage
				? [
						`The learner's image is attached (${learnerImage.width}x${learnerImage.height} px). Place it with <image href="${LEARNER_IMAGE_HREF}" width="${learnerImage.width}" height="${learnerImage.height}"/>.`,
					]
				: []),
		"Author the SVG, render it with render_svg, inspect it, iterate until correct, then finish with your notes.",
	].join("\n");

	const initialImages: ImageContent[] = [];
	if (learnerImage) {
		const shown = await processImage(Buffer.from(learnerImage.data, "base64"), learnerImage.mimeType, {
			resizeOptions: opts.engine?.model.inputLimits?.images?.resize,
		});
		if (!shown.ok) {
			return { svg: "", notes: `FAILED: showing the learner's image to the maker failed — ${shown.message}` };
		}
		initialImages.push({ type: "image", data: shown.data, mimeType: shown.mimeType });
	}

	const embed = (svg: string): string => (learnerImage ? embedLearnerImage(svg, learnerImage) : svg);
	const render = (svg: string) => headless.renderSvg(embed(svg), learnerImage ? { nativeOnly: true } : undefined);
	const placementProblem = (svg: string): string | null =>
		learnerImage ? annotationPlacementProblem(svg, learnerImage.width, learnerImage.height) : null;

	let currentSvg: string | null = null;
	let renderedSvg: string | null = null;

	const toolsRecord: Record<string, AgentTool<any>> = {
		...(pdf
			? {
					crop_page: {
						name: "crop_page",
						label: "crop_page",
						description: "Crop the PDF page to the figure in page-image pixels.",
						parameters: cropPageSchema,
						execute: serverExecute("crop_page", cropPageSchema, async (box): Promise<ImageFileResult | string> => {
							opts.onActivity?.("crop_page");
							const cropped = await pdf.crop(box, opts.abortSignal);
							learnerImage = cropped;
							currentSvg = null;
							renderedSvg = null;
							const processed = await processImage(Buffer.from(cropped.data, "base64"), cropped.mimeType, {
								resizeOptions: opts.engine?.model.inputLimits?.images?.resize,
							});
							if (!processed.ok) return `ERROR: crop image processing failed: ${processed.message}`;
							return {
								text: `Cropped to ${cropped.width}x${cropped.height} px. Place it with <image href="${LEARNER_IMAGE_HREF}" width="${cropped.width}" height="${cropped.height}"/>.`,
								images: [{ data: processed.data, mimeType: processed.mimeType }],
							};
						}),
					},
				}
			: {}),
		write_svg: {
			name: "write_svg",
			label: "write_svg",
			description: "Write the complete SVG source for the figure.",
			parameters: writeSvgSchema,
			execute: serverExecute("write_svg", writeSvgSchema, ({ svg }) => {
				if (!svg || !svg.trim()) return "ERROR: empty SVG.";
				const problem = placementProblem(svg);
				if (problem) return `ERROR: ${problem}`;
				currentSvg = svg;
				opts.onActivity?.(`write_svg: ${(svg.length / 1024).toFixed(1)} KB`);
				return `Saved (${svg.length} chars). Now call render_svg to visually verify it.`;
			}),
		},
		edit_svg: {
			name: "edit_svg",
			label: "edit_svg",
			description: "Replace one exact spot in the current SVG.",
			parameters: editSvgSchema,
			execute: serverExecute("edit_svg", editSvgSchema, ({ old_text, new_text }) => {
				if (!currentSvg) return "ERROR: no SVG yet — call write_svg first.";
				const parts = currentSvg.split(old_text);
				if (parts.length === 1) return "ERROR: old_text not found in current SVG.";
				if (parts.length > 2) return `ERROR: old_text matched ${parts.length - 1} times — make it unique.`;
				const next = parts.join(new_text);
				const problem = placementProblem(next);
				if (problem) return `ERROR: ${problem}`;
				currentSvg = next;
				opts.onActivity?.("edit_svg");
				return `Updated (${next.length} chars). Call render_svg to visually verify.`;
			}),
		},
		render_svg: {
			name: "render_svg",
			label: "render_svg",
			description: "Render the current SVG to a PNG for visual inspection.",
			parameters: renderSvgSchema,
			execute: serverExecute("render_svg", renderSvgSchema, async (): Promise<ImageFileResult | string> => {
				if (!currentSvg) return "ERROR: no SVG yet — call write_svg first.";
				opts.onActivity?.("render_svg");
				const png = await render(currentSvg);
				renderedSvg = currentSvg;
				const processed = await processImage(png, "image/png", {
					resizeOptions: opts.engine?.model.inputLimits?.images?.resize,
				});
				if (!processed.ok) return `ERROR: render processing failed: ${processed.message}`;
				return {
					text: "Here is the current render of your SVG — inspect geometry, labels, clipping, and readability.",
					images: [{ data: processed.data, mimeType: processed.mimeType }],
				};
			}),
		},
	};

	let finalText = "";
	try {
		const res = await runSubagent(Object.values(healToolRecord(toolsRecord)), {
			role: "visualMaker",
			engine: opts.engine,
			systemPrompt,
			prompt,
			images: initialImages,
			maxTurns: opts.maxIterations,
			abortSignal: opts.abortSignal,
			chatId: opts.chatId,
			onUsage: opts.onUsage,
		});
		finalText = res.text.trim();
	} catch (err) {
		if (opts.abortSignal?.aborted) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		return { svg: "", notes: `FAILED: the visual maker crashed — ${msg}` };
	}

	if (!currentSvg) {
		return {
			svg: "",
			notes: finalText ? `FAILED: no SVG produced (${finalText.slice(0, 300)})` : "FAILED: the visual maker produced no SVG.",
		};
	}

	if (renderedSvg !== currentSvg) {
		try {
			await render(currentSvg);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { svg: "", notes: `FAILED: final SVG failed to render — ${msg}` };
		}
	}

	const pdfImage = learnerImage && "page" in learnerImage ? (learnerImage as PdfFigureImage) : undefined;
	return {
		svg: currentSvg,
		notes: finalText || undefined,
		...(learnerImage
			? {
					image: {
						path: learnerImage.path,
						snapshotId: learnerImage.snapshotId,
						...(pdfImage?.page !== undefined ? { page: pdfImage.page } : {}),
						...(pdfImage?.crop !== undefined ? { crop: pdfImage.crop } : {}),
					},
				}
			: {}),
	};
}
