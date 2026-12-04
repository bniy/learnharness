import { Type } from "typebox";
import type { AgentTool, Usage } from "../../core/agent-types.ts";
import { processImage } from "../image-processing/index.ts";
import { resolveSourcePath } from "../tools/fs-shared.ts";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { healToolRecord } from "../tools/heal.ts";
import type { PdfResult, PdfToolInput } from "../../core/contracts.ts";
import { getHeadless, type HeadlessApi } from "./headless.ts";
import { pdfExtract, pdfInfo, pdfProbe, pdfSearch, type PdfSearchHit } from "./pdf-ops.ts";
import { runSubagent, type SubagentEngine } from "./agy-run.ts";

const INSTRUCTIONS = `You are a PDF reading specialist. You work for a teacher agent inside a learning
application: given a PDF path and a question, read the document on the teacher's behalf and
produce a focused brief that the teacher can teach from, with page citations.

You operate in an isolated context. The task gives you the PDF path and the question — that is
everything you know.

Reading doctrine — always in this order:
1. TRIAGE FIRST: call pdf_info. It returns page count plus per-page signals (text_length,
   image_count, math_density). Never read or render anything before this.
2. Pick a strategy by document size:
   - SHORT (<= 10 pages): extract the full text; render every page that has meaningful
     math_density or images (you read equations and diagrams visually, not as extracted text).
   - MEDIUM (11-40 pages): extract promising pages; render only flagged pages (math- or
     image-heavy, or where extraction looks thin).
   - LONG (> 40 pages): pdf_search for the question's key terms first; extract and render only
     the pages that hit. Never read a long document front-to-back.
3. When the extracted text of a page looks math- or diagram-heavy, or garbled, RENDER that
   page and read it visually before drawing conclusions from it.
4. Render DPI guidance: 100 for text-dominant pages, 150 the default, 200 for dense small
   print (math details, fine diagrams).

Your FINAL assistant message is your entire deliverable — it must stand alone, in this format:
2-6 sentences (or short sections) answering the teacher's question from the document, each
claim cited as (p. N). End with a line "Pages consulted: N, N, ..." listing every page you
extracted or rendered.`;

const RENDER_BATCH_CAP = 6;
const EXTRACT_CAP = 24_000;

export interface PdfReaderOptions {
	engine?: SubagentEngine;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	onActivity?: (line: string) => void;
	headless?: HeadlessApi;
	maxIterations?: number;
	chatId?: string;
}

export interface PdfReaderInput extends PdfToolInput {}

async function probeReadable(pdfPath: string): Promise<string | null> {
	try {
		await pdfProbe(pdfPath);
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

async function pdfInfoText(pdfPath: string): Promise<string> {
	const info = await pdfInfo(pdfPath);
	const lines = [
		`File: ${info.path}`,
		`Pages: ${info.page_count} (mean text length/page: ${info.mean_text_length})`,
		...info.pages.map(
			(p) => `p${p.page}: len=${p.text_length} img=${p.image_count} math=${p.math_density.toFixed(2)}`,
		),
	];
	return lines.join("\n");
}

async function pdfExtractText(pdfPath: string, pages: string): Promise<string> {
	const text = await pdfExtract(pdfPath, pages);
	if (text.length > EXTRACT_CAP) {
		return `${text.slice(0, EXTRACT_CAP)}\n\n[Output truncated at ${EXTRACT_CAP} chars — narrow the page spec and extract in smaller batches.]`;
	}
	return text;
}

function parsePageSpec(spec: string, totalPages: number): number[] {
	const trimmed = spec.trim().toLowerCase();
	if (trimmed === "all") return Array.from({ length: totalPages }, (_, i) => i + 1);
	const out = new Set<number>();
	for (const part of trimmed.split(",")) {
		const p = part.trim();
		if (!p) continue;
		const range = /^(\d+)\s*-\s*(\d+)$/.exec(p);
		if (range) {
			const start = Math.max(1, Number(range[1]));
			const end = Math.min(totalPages, Number(range[2]));
			for (let i = start; i <= end; i++) out.add(i);
		} else if (/^\d+$/.test(p)) {
			const n = Number(p);
			if (n >= 1 && n <= totalPages) out.add(n);
		}
	}
	return [...out].sort((a, b) => a - b);
}

function formatSearchHits(hits: PdfSearchHit[]): string {
	if (hits.length === 0) return "No matches found.";
	return hits
		.slice(0, 40)
		.map((h) => `--- p.${h.page} ---\n${h.context}`)
		.join("\n\n");
}

const pdfInfoSchema = Type.Object({});
const pdfExtractSchema = Type.Object({
	pages: Type.String({ description: "Page spec, e.g. 'all', '1-5', '1,3,7'" }),
});
const pdfRenderSchema = Type.Object({
	pages: Type.String({ description: "Page spec, e.g. '1-3' or '2,5,8'" }),
	dpi: Type.Optional(
		Type.Integer({ minimum: 72, maximum: 300, description: "Render DPI (100 text / 150 default / 200 dense)" }),
	),
});
const pdfSearchSchema = Type.Object({
	query: Type.String({ description: "Keyword or regex" }),
	context_lines: Type.Optional(
		Type.Integer({ minimum: 0, maximum: 8, description: "Context lines around each hit (default 3)" }),
	),
	literal: Type.Optional(Type.Boolean({ description: "true = treat query literally (no regex; default false)" })),
});

export function createPdfTools(
	pdfPath: string,
	deps?: {
		headless?: HeadlessApi;
		consulted?: Set<number>;
		read?: Set<number>;
		onActivity?: (line: string) => void;
		resizeOptions?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number };
	},
): Record<string, AgentTool<any>> {
	const headless = deps?.headless ?? getHeadless();
	const consulted = deps?.consulted ?? new Set<number>();
	const read = deps?.read ?? new Set<number>();

	return healToolRecord({
		pdf_info: {
			name: "pdf_info",
			label: "pdf_info",
			description: "Metadata + per-page triage signals for the PDF (page count, text length, image count, math density). ALWAYS call this first.",
			parameters: pdfInfoSchema,
			execute: serverExecute("pdf_info", pdfInfoSchema, async () => {
				deps?.onActivity?.("pdf_info");
				return pdfInfoText(pdfPath);
			}),
		},
		pdf_extract: {
			name: "pdf_extract",
			label: "pdf_extract",
			description: "Extract text from pages (spec: 'all', '1-5', '1,3,7', '3'). Use pdf_info first; narrow the spec for big documents.",
			parameters: pdfExtractSchema,
			execute: serverExecute("pdf_extract", pdfExtractSchema, async ({ pages }) => {
				deps?.onActivity?.(`pdf_extract: ${pages}`);
				const info = await pdfInfo(pdfPath);
				for (const p of parsePageSpec(pages, info.page_count)) {
					consulted.add(p);
					read.add(p);
				}
				return pdfExtractText(pdfPath, pages);
			}),
		},
		pdf_render: {
			name: "pdf_render",
			label: "pdf_render",
			description: "Render pages to images for visual reading (equations, diagrams, layout). Max 6 pages per call.",
			parameters: pdfRenderSchema,
			execute: serverExecute("pdf_render", pdfRenderSchema, async ({ pages, dpi }): Promise<ImageFileResult | string> => {
				deps?.onActivity?.(`pdf_render: ${pages}`);
				const info = await pdfInfo(pdfPath);
				const pageNums = parsePageSpec(pages, info.page_count);
				if (pageNums.length === 0) return `ERROR: no valid pages in "${pages}" (document has ${info.page_count} pages).`;
				const capped = pageNums.slice(0, RENDER_BATCH_CAP);
				const rendered = await headless.renderPdfPages(pdfPath, capped, { dpi: dpi ?? 150 });
				const images: { data: string; mimeType: string }[] = [];
				for (const page of rendered) {
					consulted.add(page.page);
					read.add(page.page);
					const processed = await processImage(page.png, "image/png", { resizeOptions: deps?.resizeOptions });
					if (processed.ok) {
						images.push({ data: processed.data, mimeType: processed.mimeType });
					}
				}
				const capNote = pageNums.length > RENDER_BATCH_CAP
					? ` (capped to first ${RENDER_BATCH_CAP} pages of ${pageNums.length} requested)`
					: "";
				return {
					text: `Rendered pages ${capped.join(", ")}${capNote}.`,
					images,
				};
			}),
		},
		pdf_search: {
			name: "pdf_search",
			label: "pdf_search",
			description: "Search the PDF's text by keyword or regex (case-insensitive); returns hits with context lines.",
			parameters: pdfSearchSchema,
			execute: serverExecute("pdf_search", pdfSearchSchema, async ({ query, context_lines, literal }) => {
				deps?.onActivity?.(`pdf_search: "${query}"`);
				const { hits } = await pdfSearch(pdfPath, query, {
					contextLines: context_lines ?? 3,
					literal: literal ?? false,
				});
				for (const h of hits) consulted.add(h.page);
				return formatSearchHits(hits);
			}),
		},
	});
}

export async function runPdfReaderAgent(
	input: PdfReaderInput,
	opts: PdfReaderOptions = {},
): Promise<PdfResult> {
	let pdfPath = input.path;
	let openError: string | null;
	try {
		pdfPath = resolveSourcePath(input.path);
		openError = await probeReadable(pdfPath);
	} catch (err) {
		openError = err instanceof Error ? err.message : String(err);
	}
	if (openError) {
		return { path: pdfPath, question: input.question, brief: `PDF failed: ${openError}`, pagesRead: [], pagesConsulted: [] };
	}

	const consulted = new Set<number>();
	const read = new Set<number>();
	const tools = createPdfTools(pdfPath, {
		headless: opts.headless,
		consulted,
		read,
		onActivity: opts.onActivity,
		resizeOptions: opts.engine?.model.inputLimits?.images?.resize,
	});

	const prompt = [
		`PDF path: ${pdfPath}`,
		`Question (what the teacher needs from this document): ${input.question || "(no question — give a structural overview)"}`,
		"",
		"Read the document per your doctrine, then produce your final brief in the required format.",
	].join("\n");

	try {
		const { text } = await runSubagent(Object.values(tools), {
			role: "pdfReader",
			engine: opts.engine,
			systemPrompt: INSTRUCTIONS,
			prompt,
			maxTurns: opts.maxIterations,
			abortSignal: opts.abortSignal,
			chatId: opts.chatId,
			onUsage: opts.onUsage,
		});
		const pagesRead = [...read].sort((a, b) => a - b);
		const pagesConsulted = [...consulted].sort((a, b) => a - b);
		const brief = text.trim();
		if (!brief) {
			return { path: pdfPath, question: input.question, brief: "PDF failed: reader produced no brief.", pagesRead, pagesConsulted };
		}
		return { path: pdfPath, question: input.question, brief, pagesRead, pagesConsulted };
	} catch (err) {
		if (opts.abortSignal?.aborted) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		return {
			path: pdfPath,
			question: input.question,
			brief: `PDF failed: ${msg}`,
			pagesRead: [...read].sort((a, b) => a - b),
			pagesConsulted: [...consulted].sort((a, b) => a - b),
		};
	}
}