"use client";

import { useEffect, useRef } from "react";
import type { PluginComposerProps, PluginStandardComposerProps } from "@/src/core";
import { Composer } from "@/components/composer";
import { PluginModelPicker, PluginThinkingPicker, type PickerCommand } from "@/components/plugin-model-picker";

type Extra = { onError?: (error: unknown) => void; signal?: AbortSignal };

const reportDefault = (error: unknown) => console.error("Plugin UI callback failed", error);
function run(callback: () => void | Promise<void>, report: (error: unknown) => void) {
	try {
		void Promise.resolve(callback()).catch(report);
	} catch (error) {
		report(error);
	}
}

export function PluginComposer({
	value,
	onChange,
	onSend,
	busy = false,
	onStop,
	canSend,
	placeholder = "Message…",
	autoFocus,
	onError = reportDefault,
}: PluginComposerProps & Extra) {
	return (
		<Composer
			value={value}
			onChange={(next) => run(() => onChange(next), onError)}
			onSend={() => run(onSend, onError)}
			onStop={() => run(() => onStop?.(), onError)}
			busy={busy}
			canSend={canSend ?? value.trim().length > 0}
			placeholder={placeholder}
			autoFocus={autoFocus}
			defaultDropTarget={false}
			fileInsertion={false}
		/>
	);
}

export function PluginStandardComposer({
	composer,
	model,
	thinking,
	onError = reportDefault,
}: PluginStandardComposerProps & Extra) {
	const root = useRef<HTMLDivElement>(null);
	const latest = useRef({ composer });
	latest.current = { composer };
	const modelCommand = useRef<PickerCommand | null>(null);
	const thinkingCommand = useRef<PickerCommand | null>(null);
	useEffect(() => {
		// Keyboard model/thinking cycling hooks can be attached here when needed.
	}, []);
	return (
		<div ref={root} data-plugin-standard-composer="">
			<div className="overflow-hidden rounded-2xl border bg-card shadow-lg">
				<PluginComposer
					{...composer}
					canSend={composer.canSend ?? composer.value.trim().length > 0}
					onSend={async () => {
						await latest.current.composer.onSend();
					}}
					onError={onError}
				/>
			</div>
			<div className="flex items-center gap-1.5 px-3 pt-2 font-ui text-xs text-muted-foreground">
				<PluginModelPicker {...model} commandRef={modelCommand} onError={onError} />
				<PluginThinkingPicker {...thinking} commandRef={thinkingCommand} onError={onError} />
			</div>
		</div>
	);
}
