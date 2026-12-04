"use client";

import { useEffect, useRef, useState } from "react";
import { HostDialog } from "@/components/host-dialog";
import { useInteractionLayers } from "@/components/interaction-layers";
import { isAgyReady, type ModelCatalogEntry, type ModelSlotName, type ModelsSettings, type ThinkingLevel } from "@/src/core";
import { prettyModel } from "@/components/usage-format";
import { ModelMenuList, ThinkingMenuList } from "@/components/settings/model-menu";
import { MenuShell } from "@/components/menu-shell";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { useModelCatalog } from "@/components/model-catalog";
import { savedSlotsConfigured } from "@/components/setup-cta";
import { Hint } from "@/components/ui/hint";
import { AgySection } from "@/components/settings/agy-section";
import { populateLevel, THINKING_LABEL } from "@/components/thinking-default";

const SLOT_META: Record<ModelSlotName, { label: string; roster: string }> = {
	strong: { label: "Strong", roster: "Prober, teacher" },
	cheap: { label: "Cheap", roster: "Researcher, demo builder, extractor, auditor" },
	vision: { label: "Vision", roster: "Visual maker + PDF reader" },
};
const SLOT_ORDER: readonly ModelSlotName[] = ["strong", "cheap", "vision"];

interface ModelsBody {
	models: ModelCatalogEntry[];
	providers: { id: string; keyPresent: boolean }[];
	slots?: Record<ModelSlotName, { model: { provider: string; id: string }; thinkingLevel?: ThinkingLevel } | null>;
}

export function setupStage(
	providers: { id: string; keyPresent: boolean }[] | null,
): "loading" | "agy" | "pickers" {
	if (providers === null) return "loading";
	return providers.some((p) => p.keyPresent) ? "pickers" : "agy";
}

type ModelSelection = Pick<ModelCatalogEntry, "provider" | "id">;

export function prefillFromSlots(
	models: ModelCatalogEntry[],
	slots: Record<ModelSlotName, { model: { provider: string; id: string } } | null> | undefined,
): Partial<Record<ModelSlotName, ModelSelection>> {
	const pre: Partial<Record<ModelSlotName, ModelSelection>> = {};
	for (const slot of SLOT_ORDER) {
		const pin = slots?.[slot];
		const entry = pin?.model
			? models.find((m) => m.provider === pin.model!.provider && m.id === pin.model!.id)
			: undefined;
		if (pin?.model) pre[slot] = entry ?? pin.model;
	}
	return pre;
}

export function prefillLevelFromPin(
	entry: ModelCatalogEntry,
	pin: { thinkingLevel?: ThinkingLevel } | null | undefined,
): ThinkingLevel {
	return populateLevel(pin?.thinkingLevel, entry.supportedLevels);
}

function prefillLevels(body: ModelsBody | undefined): Partial<Record<ModelSlotName, ThinkingLevel>> {
	const levels: Partial<Record<ModelSlotName, ThinkingLevel>> = {};
	for (const slot of SLOT_ORDER) {
		const pin = body?.slots?.[slot];
		const entry = body?.models.find((m) => m.provider === pin?.model.provider && m.id === pin.model.id);
		if (pin?.thinkingLevel !== undefined) levels[slot] = pin.thinkingLevel;
		else if (entry) levels[slot] = prefillLevelFromPin(entry, pin);
	}
	return levels;
}

interface SetupDialogProps {
	open: boolean;
	onClose: () => void;
	onDone: (models: ModelsSettings) => void;
}

export function SetupDialog(props: SetupDialogProps) {
	return props.open ? <OpenSetupDialog {...props} /> : null;
}

function OpenSetupDialog({ onClose, onDone }: SetupDialogProps) {
	const controller = useInteractionLayers();
	const { catalog, failed, refresh } = useModelCatalog();
	const agyStageSeen = useRef(false);
	const connectionCloseRequested = useRef(false);
	const [picked, setPicked] = useState(() => prefillFromSlots(catalog?.models ?? [], catalog?.slots));
	const [levels, setLevels] = useState(() => prefillLevels(catalog));
	const editedSlots = useRef(new Set<ModelSlotName>());
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [openMenu, setOpenMenu] = useState<{ slot: ModelSlotName; kind: "model" | "thinking" } | null>(null);

	useSettingsSaved((section) => {
		if (section === "agy" || section === "models") refresh();
	});

	useEffect(() => {
		if (!catalog) return;
		const pre = prefillFromSlots(catalog.models, catalog.slots);
		const preLevels = prefillLevels(catalog);
		setPicked((prev) => {
			const next = { ...prev };
			for (const slot of SLOT_ORDER) {
				if (!editedSlots.current.has(slot)) {
					if (pre[slot]) next[slot] = pre[slot];
					else delete next[slot];
				}
			}
			return next;
		});
		setLevels((prev) => {
			const next = { ...prev };
			for (const slot of SLOT_ORDER) {
				if (!editedSlots.current.has(slot)) {
					if (preLevels[slot] !== undefined) next[slot] = preLevels[slot];
					else delete next[slot];
				}
			}
			return next;
		});
	}, [catalog]);

	const stage = setupStage(catalog?.providers ?? null);
	const closeAfterConnection = stage === "pickers" && agyStageSeen.current && savedSlotsConfigured(catalog?.slots);
	useEffect(() => {
		if (stage === "agy") agyStageSeen.current = true;
		if (closeAfterConnection && !connectionCloseRequested.current) {
			connectionCloseRequested.current = true;
			onClose();
		}
	}, [stage, closeAfterConnection, onClose]);

	useEffect(() => {
		const onPointerDown = (e: PointerEvent) => {
			if (!(e.target instanceof Element) || openMenu === null) return;
			const t = e.target;
			const menuTestid = openMenu.kind === "model" ? `setup-menu-${openMenu.slot}` : `setup-thinking-menu-${openMenu.slot}`;
			if (!controller.isElementEligible(document.querySelector(`[data-testid="${menuTestid}"]`))) return;
			const triggerTestid =
				openMenu.kind === "model" ? `setup-trigger-${openMenu.slot}` : `setup-thinking-${openMenu.slot}`;
			if (t.closest("[data-lh-menu]") || t.closest(`[data-testid="${triggerTestid}"]`)) return;
			setOpenMenu(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [controller, openMenu]);

	if (closeAfterConnection) return null;

	const allPicked = SLOT_ORDER.every((s) => picked[s]);

	async function save() {
		if (!allPicked || saving) return;
		setSaving(true);
		setError(null);
		const models: ModelsSettings = {};
		for (const slot of SLOT_ORDER) {
			const level = levels[slot];
			models[slot] = {
				model: { provider: picked[slot]!.provider, id: picked[slot]!.id },
				...(level ? { thinkingLevel: level } : {}),
			};
		}
		const res = await fetch("/api/settings/models", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(models),
		}).catch(() => null);
		if (!res || !res.ok) {
			setSaving(false);
			setError(
				res
					? `Save failed: ${(await res.json().catch(() => ({}))).error ?? res.status}`
					: "Save failed. Check your connection and try again.",
			);
			return;
		}
		notifySettingsSaved("models");
		onDone(models);
	}

	return (
		<HostDialog
			open
			onClose={() => {
				onClose();
				return "closed";
			}}
			aria-label="Set up your models"
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80",
				"data-testid": "setup-backdrop",
			}}
			frame={
				<div
					data-testid="setup-dialog"
					className="settings-dialog-pop flex max-h-[85vh] w-[640px] max-w-[90vw] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"
					onClick={(e) => e.stopPropagation()}
				/>
			}
		>
			<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
				<h2 className="font-title text-2xl tracking-tight">Set up Antigravity CLI</h2>
				<Hint label="Close" binding="escape" side="left">
					<button
						type="button"
						aria-label="Close setup"
						data-testid="setup-close"
						onClick={onClose}
						className="ml-auto text-muted-foreground transition-colors hover:text-foreground"
					>
						✕
					</button>
				</Hint>
			</header>

			{failed && (
				<p role="alert" data-testid="setup-catalog-error" className="px-6 py-3 text-sm text-foreground">
					Model catalog could not be loaded. Check the connection and retry.{" "}
					<button type="button" data-testid="setup-retry" className="underline" onClick={refresh}>
						Retry
					</button>
				</p>
			)}

			{stage === "loading" ? (
				!failed && (
					<p data-testid="setup-stage-loading" role="status" className="px-6 py-5 text-xs text-muted-foreground">
						Loading models…
					</p>
				)
			) : stage === "agy" ? (
				<div className="flex flex-col overflow-y-auto px-6 py-5" data-testid="setup-stage-agy">
					<p className="mb-4 text-xs text-muted-foreground">
						Install and sign in to the official Google Antigravity CLI. Once signed in, you’ll pick your models next.
					</p>
					<AgySection
						compact
						onStatusChange={(st) => {
							if (isAgyReady(st)) refresh();
						}}
					/>
				</div>
			) : (
				<div className="flex flex-col gap-4 overflow-y-auto px-6 py-5" data-testid="setup-stage-pickers">
					<p className="text-xs text-muted-foreground">
						Pick the model for each tier. All three are required before chats can start.
					</p>
					{SLOT_ORDER.map((slot) => {
						const entry = picked[slot];
						const level = levels[slot];
						const metadata = catalog?.models.find((m) => m.id === entry?.id && m.provider === entry.provider);
						const levelsForEntry = metadata?.supportedLevels ?? (entry ? Object.keys(THINKING_LABEL) : []);
						const available = catalog?.models ?? (failed ? [] : undefined);
						const slotCatalog =
							slot === "vision" ? available?.filter((m) => m.input.includes("image")) : available;
						return (
							<div key={slot} data-testid={`setup-slot-${slot}`} className="flex flex-col gap-1.5">
								<span className="flex items-center gap-1.5">
									<span className="font-ui text-sm text-foreground">{SLOT_META[slot].label}</span>
									{!catalog?.slots?.[slot]?.model && !picked[slot] && (
										<span
											data-testid={`setup-needed-${slot}`}
											className="rounded-sm border border-border px-1 py-0.5 text-[10px] font-normal tracking-wide text-muted-foreground"
										>
											needed
										</span>
									)}
								</span>
								<span className="text-xs text-muted-foreground/70">{SLOT_META[slot].roster}</span>
								<div className="flex items-center gap-2">
									<div className="relative flex-1">
										<Hint label={entry ? `${entry.provider}:${entry.id}` : "Pick a model…"}>
											<button
												type="button"
												aria-label={`${SLOT_META[slot].label} model`}
												data-testid={`setup-trigger-${slot}`}
												aria-expanded={openMenu?.slot === slot && openMenu.kind === "model"}
												onClick={() =>
													setOpenMenu(openMenu?.slot === slot && openMenu.kind === "model" ? null : { slot, kind: "model" })
												}
												className="flex h-7 min-w-40 w-full items-center gap-1 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50"
											>
												<span className="min-w-0 flex-1 truncate">{entry ? prettyModel(entry.id) : "Pick a model…"}</span>
												<span aria-hidden className="text-muted-foreground">
													▾
												</span>
											</button>
										</Hint>
										{openMenu?.slot === slot && openMenu.kind === "model" && (
											<MenuShell
												anchorTestid={`setup-trigger-${slot}`}
												testid={`setup-menu-${slot}`}
												onClose={() => {
													setOpenMenu(null);
													return "closed";
												}}
												preferredSide="down"
												align="left"
												menuClass="flex w-[22rem] flex-col rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
											>
												<ModelMenuList
													models={slotCatalog}
													effectiveId={entry?.id}
													effectiveProvider={entry?.provider}
													vision={slot === "vision"}
													onPick={(m) => {
														editedSlots.current.add(slot);
														setPicked((prev) => ({ ...prev, [slot]: m }));
														setLevels((prev) => ({
															...prev,
															[slot]: populateLevel(prev[slot], m.supportedLevels),
														}));
														setOpenMenu(null);
													}}
												/>
											</MenuShell>
										)}
									</div>
									<div className="relative">
										<button
											type="button"
											aria-label={`${SLOT_META[slot].label} thinking`}
											data-testid={`setup-thinking-${slot}`}
											aria-expanded={openMenu?.slot === slot && openMenu.kind === "thinking"}
											disabled={!entry}
											onClick={() =>
												setOpenMenu(openMenu?.slot === slot && openMenu.kind === "thinking" ? null : { slot, kind: "thinking" })
											}
											className="flex h-7 w-24 items-center gap-1 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:cursor-not-allowed disabled:opacity-40"
										>
											<span className="min-w-0 flex-1 truncate text-left">
												{entry ? (level ? THINKING_LABEL[level] ?? level : "…") : "—"}
											</span>
											<span aria-hidden className="text-muted-foreground">
												▾
											</span>
										</button>
										{openMenu?.slot === slot && openMenu.kind === "thinking" && (
											<MenuShell
												anchorTestid={`setup-thinking-${slot}`}
												testid={`setup-thinking-menu-${slot}`}
												onClose={() => {
													setOpenMenu(null);
													return "closed";
												}}
												preferredSide="down"
												align="left"
												menuClass="flex w-44 flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
											>
												<ThinkingMenuList
													levels={levelsForEntry.map(String)}
													effectiveLevel={level}
													onPick={(lv) => {
														editedSlots.current.add(slot);
														setLevels((prev) => ({ ...prev, [slot]: lv as ThinkingLevel }));
														setOpenMenu(null);
													}}
												/>
											</MenuShell>
										)}
									</div>
								</div>
							</div>
						);
					})}
					<div className="flex items-center gap-3">
						<button
							type="button"
							data-testid="setup-save"
							disabled={!allPicked || saving}
							onClick={() => void save()}
							className="rounded-sm border border-border bg-background px-3 py-1.5 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:cursor-not-allowed disabled:opacity-40"
						>
							{saving ? "Saving…" : "Save models"}
						</button>
						{error && <p className="text-xs text-error">{error}</p>}
					</div>
				</div>
			)}
		</HostDialog>
	);
}
