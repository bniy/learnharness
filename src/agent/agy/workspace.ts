/**
 * Custom Antigravity (`agy`) agent workspace generator.
 *
 * Generates isolated workspace directories containing `.agents/agents/<role>.md`
 * (and optional `.agents/mcp_config.json` for headless `agy -p` runs).
 *
 * Google ToS Section 6 compliance:
 * - Uses Antigravity's officially documented Custom Agents Markdown + YAML
 *   frontmatter extension format and MCP configuration.
 * - Restricts built-in shell/edit tools on tutoring/practice/side-chat roles
 *   so `agy` calls LearnHarness's declared MCP tools within its own native loop.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type AgyCustomRoleId =
	| "learnharness-prober"
	| "learnharness-teacher"
	| "learnharness-practice"
	| "learnharness-side-chat"
	| "learnharness-researcher"
	| "learnharness-demo-builder"
	| "learnharness-visual-maker"
	| "learnharness-pdf-reader"
	| "learnharness-extractor"
	| "learnharness-auditor"
	| `learnharness-plugin-${string}`;

export interface AgyMcpServerSpec {
	name: string;
	url: string;
	headers?: Record<string, string>;
}

export interface AgyWorkspaceSpec {
	roleId: AgyCustomRoleId;
	description: string;
	instructions: string;
	/** Built-in `agy` tools explicitly permitted (e.g. `["search_web", "read_url_content"]`
	 *  for the researcher, or `[]` for tutoring roles that use LearnHarness MCP tools). */
	builtinTools?: readonly string[];
	/** Optional HTTP MCP server(s) to register in `.agents/mcp_config.json` (used by `agy -p`
	 *  headless runs; `agy acp` also receives `mcpServers` via `session/new`). */
	mcpServers?: readonly AgyMcpServerSpec[];
	/** Parent directory for temporary workspaces (defaults to `os.tmpdir()`). */
	parentDir?: string;
}

export interface AgyWorkspaceHandle {
	readonly directory: string;
	readonly agentName: AgyCustomRoleId;
	readonly agentFilePath: string;
	/** Update the custom agent's instructions in place (e.g. if user prompt overrides change between turns). */
	updateInstructions(instructions: string): void;
	/** Remove the temporary workspace directory. */
	cleanup(): Promise<void>;
}

function escapeYamlString(value: string): string {
	return JSON.stringify(value);
}

function formatCustomAgentMarkdown(spec: {
	name: string;
	description: string;
	builtinTools: readonly string[];
	hasMcp: boolean;
	instructions: string;
}): string {
	const toolsYaml = spec.builtinTools.length === 0
		? "tools: []"
		: `tools:\n${spec.builtinTools.map((t) => `  - ${escapeYamlString(t)}`).join("\n")}`;

	const frontmatter = [
		"---",
		`name: ${escapeYamlString(spec.name)}`,
		`description: ${escapeYamlString(spec.description)}`,
		"mainAgent: true",
		"subagent: false",
		"commandExecutionPolicy: off",
		toolsYaml,
		`inheritMcp: ${spec.hasMcp ? "true" : "false"}`,
		"---",
	].join("\n");

	return `${frontmatter}\n\n${spec.instructions.trim()}\n`;
}

export function createAgyWorkspace(spec: AgyWorkspaceSpec): AgyWorkspaceHandle {
	const base = spec.parentDir ?? os.tmpdir();
	fs.mkdirSync(base, { recursive: true });
	const dir = fs.mkdtempSync(path.join(base, "lh-agy-ws-"));
	const agentsDir = path.join(dir, ".agents", "agents");
	fs.mkdirSync(agentsDir, { recursive: true });

	const builtinTools = spec.builtinTools ?? [];
	const hasMcp = Boolean(spec.mcpServers && spec.mcpServers.length > 0);
	const agentFilePath = path.join(agentsDir, `${spec.roleId}.md`);

	const writeAgent = (instructions: string) => {
		const content = formatCustomAgentMarkdown({
			name: spec.roleId,
			description: spec.description,
			builtinTools,
			hasMcp: true,
			instructions,
		});
		fs.writeFileSync(agentFilePath, content, { mode: 0o600 });
	};

	writeAgent(spec.instructions);

	if (hasMcp && spec.mcpServers) {
		const mcpServersObj: Record<string, { type: "http"; url: string; headers?: Record<string, string> }> = {};
		for (const srv of spec.mcpServers) {
			mcpServersObj[srv.name] = {
				type: "http",
				url: srv.url,
				...(srv.headers ? { headers: srv.headers } : {}),
			};
		}
		fs.writeFileSync(
			path.join(dir, ".agents", "mcp_config.json"),
			JSON.stringify({ mcpServers: mcpServersObj }, null, 2),
			{ mode: 0o600 },
		);
	}

	return {
		directory: dir,
		agentName: spec.roleId,
		agentFilePath,
		updateInstructions: writeAgent,
		cleanup: async () => {
			await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
		},
	};
}
