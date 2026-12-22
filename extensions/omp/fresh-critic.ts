/**
 * Fresh-Context Critic + Deep Architect extension for OMP.
 *
 * Design highlights:
 *  1. Inline-First Context: embeds line-numbered changed non-test source files
 *     inline (bounded per model context budget) so the Critic skips redundant
 *     `read` turns and focuses on adversarial verification probes.
 *  2. Deterministic CPU Pre-Gate (<2s, 0 LLM tokens): syntax check (`py_compile`),
 *     fast zero-dep static bug-trap scanner (falsy-zero expiry, non-finite float,
 *     bool-as-int, non-constant-time secret compare, SQLite nullable partition IS,
 *     unclamped backoff), and optional `.venv/bin/ruff`, capped at <= 8 concise signals.
 *  3. Concise Prompt + Conditional Guard Hint: keeps the audit prompt concise
 *     (avoiding bloated checklists that trigger <think> spirals) and injects one
 *     15-word guard hint ONLY when auth/expiry/numeric code is touched.
 *  4. Turn-Cap Discipline & Honest Verdicts: default MAX_CRITIC_TURNS=16
 *     (configurable via `/critic turns`, `fresh-critic.json`, or `FRESH_CRITIC_MAX_TURNS`),
 *     explicit INCOMPLETE warning if the Critic hits its cap without VERDICT.
 *  5. Cross-Model / Co-Resident Review & On-Demand Deep Escalation:
 *     Configured via `~/.omp/agent/fresh-critic.json` (or `FRESH_CRITIC_*` env vars):
 *     - `/critic model <preset|spec>` Switch reviewer live (e.g. local co-resident or cloud model)
 *     - `/critic deep [paths...]`     Escalated deep audit using configured `deepModel`
 *     - `/deep-plan [--go] <task>`    Fresh-context architectural & invariant plan
 *
 * Guards:
 *  - No-ops in non-interactive / print / json / eval runs (`!ctx.hasUI` or `TUIEVAL_*`).
 *  - No-ops inside Critic/Architect child processes (`FRESH_CRITIC_SUBSTAGE=1`).
 *  - Prevents infinite Fixer -> Critic loops via configurable `maxRounds` (default: 1).
 *  - Aborts any in-flight subprocess on new prompt, `/critic stop`, or exit.
 *
 * Commands:
 *  /critic                               Show status, active reviewer, rounds, turns & last verdict
 *  /critic auto                          Review turns that modify files (default)
 *  /critic always                        Review every completed turn (including read-only analysis)
 *  /critic off                           Disable auto-review for this session
 *  /critic model [preset|spec]           Switch reviewer (configured preset, `self`, or `provider/id`)
 *  /critic rounds [1|2]                  Set max audit->fix rounds per turn (default: 1)
 *  /critic turns [N|default]             Set max reviewer turns per review (default: 16, range: 1-100)
 *  /critic now [--turns N] [paths...]    Run active reviewer immediately
 *  /critic deep [--turns N] [paths...]   Run Deep Critic on configured `deepModel`
 *  /critic stop                          Cancel an in-flight Critic or Deep Plan (keeps co-resident reviewer warm)
 *  /critic unload                        Cancel & unload reviewer model from optional switchboard
 *  /critic reload                        Reload `fresh-critic.json` config without restarting
 *  /deep-plan [--go] <task>              Run Deep Architect (`deepModel`) to produce a plan
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type CriticMode = "auto" | "always" | "off";

interface WorkspaceSnapshot {
	isGit: boolean;
	head?: string;
	gitDiff?: string;
	gitStagedDiff?: string;
	untracked?: Set<string>;
	files?: Map<string, string>;
}

interface DiffSummary {
	changed: string[];
	diffText: string;
	fileDiffs: Map<string, string>;
	newFiles: Set<string>;
}

interface InlineBundle {
	embeddedPaths: Set<string>;
	section: string;
	combinedText: string;
}

interface CriticResult {
	verdict: "PASS" | "FAIL" | "INCOMPLETE";
	explicit: boolean;
	report: string;
	turns: number;
	elapsedMs: number;
	error?: string;
	aborted?: boolean;
}

interface OpenTodoItem {
	phase: string;
	content: string;
	status: string;
}

const TRIVIAL_CONTINUE_RE = /^(continue|go on|keep going|proceed|resume|next|carry on|go ahead)[.!\s]*$/i;

function getOpenTodos(ctx: ExtensionContext): OpenTodoItem[] {
	try {
		const branch = ctx.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return [];
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as any;
			let phases: any;
			if (entry?.type === "custom" && entry.customType === "user_todo_edit") {
				phases = entry.data?.phases;
			} else if (entry?.type === "message") {
				const msg = entry.message;
				if (
					msg?.role === "toolResult" &&
					msg.toolName === "todo" &&
					!msg.isError &&
					msg.details?.op !== "view"
				) {
					phases = msg.details?.phases;
				}
			}
			if (!Array.isArray(phases)) continue;
			const open: OpenTodoItem[] = [];
			for (const ph of phases) {
				const phaseName = typeof ph?.name === "string" && ph.name.trim() ? ph.name.trim() : "Tasks";
				if (!Array.isArray(ph?.tasks)) continue;
				for (const task of ph.tasks) {
					const st = String(task?.status || "");
					if (st === "pending" || st === "in_progress" || st === "blocked") {
						const content = typeof task?.content === "string" ? task.content.trim() : "";
						if (content) open.push({ phase: phaseName, content, status: st === "blocked" ? "pending" : st });
					}
				}
			}
			return open;
		}
	} catch {
		// Fall back cleanly if sessionManager is unavailable.
	}
	return [];
}

const SKIP_DIRS = new Set([
	".git",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"node_modules",
	".venv",
	"venv",
	"dist",
	"build",
	".next",
	".turbo",
]);

const DEEP_PLAN_MSG_TYPE = "deep-plan-architect";
const CRITIC_TRACE_LOG = path.join(os.tmpdir(), "fresh-critic-last.log");
const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".omp", "agent", "fresh-critic.json");
const MAX_INLINE_CHARS = 120_000;
const DEFAULT_MAX_CRITIC_TURNS = 16;
const MIN_CRITIC_TURNS = 1;
const MAX_CRITIC_TURNS_LIMIT = 100;

function parseTurnsLimit(raw?: string | number | null): number | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = String(raw).trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const n = Number.parseInt(trimmed, 10);
	if (!Number.isFinite(n) || n < MIN_CRITIC_TURNS || n > MAX_CRITIC_TURNS_LIMIT) return null;
	return n;
}

interface CriticPresetConfig {
	spec: string;
	label?: string;
	coresident?: boolean;
	inlineChars?: number;
}

interface CriticConfig {
	defaultMode: CriticMode;
	defaultReviewer: string;
	maxRounds: number;
	maxTurns: number;
	deepModel: string;
	deepLabel: string;
	deepThinkingLevel: string;
	switchboardUrl: string;
	switchboardProviders: Set<string>;
	presets: Record<string, { spec: string; label: string; coresident: boolean; inlineChars: number }>;
}

interface CriticTarget {
	key: string;
	spec?: string;
	label: string;
	coresident: boolean;
	inlineChars: number;
}

function shortModelLabel(spec: string): string {
	return spec.split("/").pop() || spec;
}

function loadCriticConfig(): CriticConfig {
	const cfgPath = process.env.FRESH_CRITIC_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
	let raw: Record<string, any> = {};
	try {
		if (fs.existsSync(cfgPath)) {
			raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
		}
	} catch {
		raw = {};
	}

	const rawMode = String(raw.defaultMode || "auto").toLowerCase();
	const defaultMode: CriticMode = rawMode === "always" || rawMode === "off" ? rawMode : "auto";
	const rawRounds = Number.parseInt(String(process.env.FRESH_CRITIC_ROUNDS || raw.maxRounds || "1"), 10);
	const maxRounds = Number.isFinite(rawRounds) && rawRounds >= 1 && rawRounds <= 2 ? rawRounds : 1;
	const maxTurns =
		parseTurnsLimit(process.env.FRESH_CRITIC_MAX_TURNS ?? process.env.FRESH_CRITIC_TURNS ?? raw.maxTurns) ??
		DEFAULT_MAX_CRITIC_TURNS;

	const deepModel = String(process.env.FRESH_CRITIC_DEEP_MODEL || raw.deepModel || "").trim();
	const deepLabel = String(raw.deepLabel || (deepModel ? shortModelLabel(deepModel) : "Deep")).trim();
	const deepThinkingLevel = String(raw.deepThinkingLevel || "medium").trim() || "medium";

	const sb = raw.switchboard && typeof raw.switchboard === "object" ? raw.switchboard : {};
	const switchboardUrl = String(process.env.FRESH_CRITIC_SWITCHBOARD_URL || sb.url || "").trim().replace(/\/+$/, "");
	const switchboardProviders = new Set<string>(
		Array.isArray(sb.providers) ? sb.providers.map((p: unknown) => String(p).trim()).filter(Boolean) : [],
	);

	const presets: CriticConfig["presets"] = {};
	if (raw.presets && typeof raw.presets === "object") {
		for (const [key, val] of Object.entries(raw.presets as Record<string, CriticPresetConfig>)) {
			if (!val || typeof val.spec !== "string" || !val.spec.trim()) continue;
			const spec = val.spec.trim();
			presets[key.toLowerCase()] = {
				spec,
				label: (val.label || shortModelLabel(spec)).trim(),
				coresident: Boolean(val.coresident),
				inlineChars:
					typeof val.inlineChars === "number" && Number.isFinite(val.inlineChars) && val.inlineChars > 0
						? val.inlineChars
						: MAX_INLINE_CHARS,
			};
		}
	}

	const defaultReviewer = String(process.env.FRESH_CRITIC_MODEL || raw.defaultReviewer || "self").trim() || "self";

	return {
		defaultMode,
		defaultReviewer,
		maxRounds,
		maxTurns,
		deepModel,
		deepLabel,
		deepThinkingLevel,
		switchboardUrl,
		switchboardProviders,
		presets,
	};
}

let criticConfig: CriticConfig = loadCriticConfig();

function isCoresidentModelSpec(modelSpec?: string): boolean {
	if (!modelSpec) return false;
	return Object.values(criticConfig.presets).some((p) => p.coresident && p.spec === modelSpec);
}

function resolveCriticTarget(choice: string, currentModelSpec?: string): CriticTarget {
	const norm = choice.trim();
	const lower = norm.toLowerCase();
	if (!norm || lower === "self" || lower === "current") {
		return {
			key: "self",
			spec: currentModelSpec,
			label: "Self-Critic",
			coresident: true,
			inlineChars: MAX_INLINE_CHARS,
		};
	}
	const preset = criticConfig.presets[lower];
	if (preset) {
		return { key: lower, ...preset };
	}
	const shortName = shortModelLabel(norm);
	return {
		key: shortName,
		spec: norm,
		label: shortName,
		coresident: isCoresidentModelSpec(norm),
		inlineChars: MAX_INLINE_CHARS,
	};
}

const activeChildren = new Set<ChildProcess>();

function extractSwitchboardModelId(modelSpec?: string): string | null {
	if (!modelSpec || !criticConfig.switchboardUrl) return null;
	const slash = modelSpec.indexOf("/");
	if (slash <= 0) return null;
	const provider = modelSpec.slice(0, slash);
	if (criticConfig.switchboardProviders.size > 0 && !criticConfig.switchboardProviders.has(provider)) return null;
	const modelId = modelSpec.slice(slash + 1).trim();
	if (!modelId || modelId.includes("..") || !/^[A-Za-z0-9._:/-]+$/.test(modelId)) return null;
	return modelId;
}

function killProcessTree(child: ChildProcess, sig: NodeJS.Signals): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
		try {
			process.kill(-child.pid, sig);
			return;
		} catch {
			// Fall back to direct child kill if process group is already gone.
		}
	}
	try {
		child.kill(sig);
	} catch {
		// ignore
	}
}

async function unloadSwitchboardModel(modelSpec?: string): Promise<boolean> {
	const modelId = extractSwitchboardModelId(modelSpec);
	if (!modelId || !criticConfig.switchboardUrl) return false;
	try {
		const res = await fetch(`${criticConfig.switchboardUrl}/api/models/unload/${modelId}`, {
			method: "POST",
			signal: AbortSignal.timeout(2000),
		});
		return res.ok;
	} catch {
		return false;
	}
}

function unloadSwitchboardModelDetached(modelSpec?: string): void {
	const modelId = extractSwitchboardModelId(modelSpec);
	if (!modelId || !criticConfig.switchboardUrl) return;
	try {
		const p = spawn(
			"curl",
			["-s", "-m", "2", "-X", "POST", `${criticConfig.switchboardUrl}/api/models/unload/${modelId}`],
			{
				stdio: "ignore",
				detached: true,
			},
		);
		p.unref();
	} catch {
		// ignore
	}
}

const MAX_SNAPSHOT_FILES = 400;
const MAX_FILE_BYTES = 200_000;
const MAX_DIFF_CHARS = 18_000;
const MAX_INLINE_FILE_CHARS = 90_000;
const MAX_PREGATE_FINDINGS = 8;
const MAX_PLAN_TURNS = 12;
const CRITIC_TIMEOUT_MS = 600_000;
const DEEP_CRITIC_TIMEOUT_MS = 900_000;
const PLAN_TIMEOUT_MS = 900_000;
const CRITIC_TOOLS = "read,bash,glob,grep,eval";
const MUTATING_TOOLS = new Set(["write", "edit", "notebook_edit", "multi_edit", "patch", "apply_patch"]);

const TEST_PATH_RE = /(^|\/)(test_[^/]+|[^/]+_test\.[^/]+|[^/]+\.(test|spec)\.[^/]+|tests\/|__tests__\/)/i;
const CODE_EXT_RE = /\.(py|ts|tsx|js|jsx|mjs|cjs|html?|css|scss|vue|svelte|go|rs|c|cc|cpp|h|hpp|java|kt|rb|sh|sql|swift|cs|php)$/i;
const SKIP_INLINE_EXT_RE = /\.(lock|min\.js|min\.css|map|svg|png|jpe?g|gif|webp|ico|pdf|sqlite|db|bin|wasm|pyc)$/i;
const AUTH_NUMERIC_HINT_RE =
	/\b(expires_at|expire_at|ttl|timeout|tolerance|retry[-_]?after|hmac|token|secret|signature|auth|password|api_key)\b/i;

function isDisabledByEnv(): boolean {
	return (
		process.env.FRESH_CRITIC_SUBSTAGE === "1" ||
		Boolean(process.env.TUIEVAL_MODEL_ID) ||
		Boolean(process.env.TUIEVAL_PROMPT_FILE)
	);
}

function runGit(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | null {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			maxBuffer,
			timeout: 5000,
		});
	} catch {
		return null;
	}
}

function walkTextFiles(root: string): Map<string, string> {
	const files = new Map<string, string>();
	const stack = [root];
	while (stack.length > 0 && files.size < MAX_SNAPSHOT_FILES) {
		const dir = stack.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (files.size >= MAX_SNAPSHOT_FILES) break;
			if (SKIP_DIRS.has(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else if (entry.isFile()) {
				try {
					const st = fs.statSync(full);
					if (st.size > MAX_FILE_BYTES) continue;
					const buf = fs.readFileSync(full);
					if (buf.includes(0)) continue;
					files.set(path.relative(root, full), buf.toString("utf8"));
				} catch {
					continue;
				}
			}
		}
	}
	return files;
}

function captureSnapshot(cwd: string): WorkspaceSnapshot {
	const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside?.trim() === "true") {
		const head = runGit(cwd, ["rev-parse", "HEAD"])?.trim() ?? "";
		const gitDiff = runGit(cwd, ["diff"]) ?? "";
		const gitStagedDiff = runGit(cwd, ["diff", "--cached"]) ?? "";
		const untrackedRaw = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";
		const untracked = new Set(untrackedRaw.split("\n").map((s) => s.trim()).filter(Boolean));
		return { isGit: true, head, gitDiff, gitStagedDiff, untracked };
	}
	return { isGit: false, files: walkTextFiles(cwd) };
}

function formatNewFileDiff(rel: string, content: string): string {
	const lines = content.split("\n").map((l) => `+${l}`);
	return `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.join("\n")}\n`;
}

function computeSimpleDiff(rel: string, before: string, after: string): string {
	const bLines = before.split("\n");
	const aLines = after.split("\n");
	let start = 0;
	while (start < bLines.length && start < aLines.length && bLines[start] === aLines[start]) start++;
	let bEnd = bLines.length - 1;
	let aEnd = aLines.length - 1;
	while (bEnd >= start && aEnd >= start && bLines[bEnd] === aLines[aEnd]) {
		bEnd--;
		aEnd--;
	}
	const ctxStart = Math.max(0, start - 3);
	const bCtxEnd = Math.min(bLines.length - 1, bEnd + 3);
	const aCtxEnd = Math.min(aLines.length - 1, aEnd + 3);
	const out = [
		`--- a/${rel}`,
		`+++ b/${rel}`,
		`@@ -${ctxStart + 1},${bCtxEnd - ctxStart + 1} +${ctxStart + 1},${aCtxEnd - ctxStart + 1} @@`,
	];
	for (let i = ctxStart; i < start; i++) out.push(` ${bLines[i]}`);
	for (let i = start; i <= bEnd; i++) out.push(`-${bLines[i]}`);
	for (let i = start; i <= aEnd; i++) out.push(`+${aLines[i]}`);
	for (let i = bEnd + 1; i <= bCtxEnd; i++) out.push(` ${bLines[i]}`);
	return `${out.join("\n")}\n`;
}

function expandTargetPaths(cwd: string, rawTargets: string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawTargets) {
		const full = path.isAbsolute(raw) ? raw : path.join(cwd, raw);
		let st: fs.Stats;
		try {
			st = fs.statSync(full);
		} catch {
			continue;
		}
		if (st.isFile()) {
			const rel = path.relative(cwd, full);
			if (!seen.has(rel)) {
				seen.add(rel);
				out.push(rel);
			}
		} else if (st.isDirectory()) {
			for (const rel of walkTextFiles(full).keys()) {
				const joined = path.relative(cwd, path.join(full, rel));
				if (!seen.has(joined)) {
					seen.add(joined);
					out.push(joined);
				}
			}
		}
	}
	return out.sort();
}

function computeWorkspaceDiff(
	cwd: string,
	before: WorkspaceSnapshot | null,
	touchedFiles: Set<string>,
	explicitTargets?: string[],
): DiffSummary {
	const chunks: string[] = [];
	const changedSet = new Set<string>();
	const fileDiffs = new Map<string, string>();
	const newFiles = new Set<string>();

	const appendFileDiff = (rel: string, diff: string) => {
		if (!diff.trim()) return;
		const prev = fileDiffs.get(rel);
		fileDiffs.set(rel, prev ? `${prev}\n${diff}` : diff);
		chunks.push(diff);
	};

	if (explicitTargets && explicitTargets.length > 0) {
		const expanded = expandTargetPaths(cwd, explicitTargets);
		for (const rel of expanded) {
			changedSet.add(rel);
			const single = runGit(cwd, ["diff", "HEAD", "--", rel]) ?? "";
			if (single.trim()) appendFileDiff(rel, single);
			else newFiles.add(rel);
		}
		let diffText = chunks.join("\n").trim();
		if (diffText.length > MAX_DIFF_CHARS) {
			diffText = `${diffText.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated; read modified files directly] ...`;
		}
		return { changed: [...changedSet].sort(), diffText, fileDiffs, newFiles };
	}

	if (before?.isGit) {
		const postHead = runGit(cwd, ["rev-parse", "HEAD"])?.trim() ?? "";
		const postDiff = runGit(cwd, ["diff"]) ?? "";
		const postStaged = runGit(cwd, ["diff", "--cached"]) ?? "";
		const postUntrackedRaw = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";
		const postUntracked = postUntrackedRaw.split("\n").map((s) => s.trim()).filter(Boolean);

		if (before.head && postHead && before.head !== postHead) {
			const commitNames = runGit(cwd, ["diff", "--name-only", `${before.head}..${postHead}`]) ?? "";
			for (const f of commitNames.split("\n").map((s) => s.trim()).filter(Boolean)) changedSet.add(f);
			const commitDiff = runGit(cwd, ["diff", `${before.head}..${postHead}`]) ?? "";
			if (commitDiff.trim()) chunks.push(commitDiff);
		}

		if (postDiff !== (before.gitDiff ?? "") && postDiff.trim()) {
			const names = runGit(cwd, ["diff", "--name-only"]) ?? "";
			for (const f of names.split("\n").map((s) => s.trim()).filter(Boolean)) changedSet.add(f);
			chunks.push(postDiff);
		}

		if (postStaged !== (before.gitStagedDiff ?? "") && postStaged.trim()) {
			const names = runGit(cwd, ["diff", "--cached", "--name-only"]) ?? "";
			for (const f of names.split("\n").map((s) => s.trim()).filter(Boolean)) changedSet.add(f);
			chunks.push(postStaged);
		}

		for (const rel of postUntracked) {
			const isNew = !before.untracked?.has(rel) || touchedFiles.has(rel);
			if (!isNew) continue;
			changedSet.add(rel);
			newFiles.add(rel);
			try {
				const full = path.join(cwd, rel);
				const st = fs.statSync(full);
				if (st.size <= MAX_FILE_BYTES) {
					const buf = fs.readFileSync(full);
					if (!buf.includes(0)) {
						appendFileDiff(rel, formatNewFileDiff(rel, buf.toString("utf8")));
					}
				}
			} catch {
				// ignore unreadable untracked file
			}
		}

		for (const rel of touchedFiles) {
			if (!changedSet.has(rel)) {
				changedSet.add(rel);
				const singleDiff = runGit(cwd, ["diff", "--", rel]) ?? "";
				if (singleDiff.trim()) appendFileDiff(rel, singleDiff);
			}
		}
	} else if (before && !before.isGit && before.files) {
		const afterFiles = walkTextFiles(cwd);
		const allPaths = new Set([...before.files.keys(), ...afterFiles.keys()]);
		for (const rel of [...allPaths].sort()) {
			const b = before.files.get(rel);
			const a = afterFiles.get(rel);
			if (b === a) continue;
			changedSet.add(rel);
			if (b === undefined && a !== undefined) {
				newFiles.add(rel);
				appendFileDiff(rel, formatNewFileDiff(rel, a));
			} else if (b !== undefined && a === undefined) {
				appendFileDiff(rel, `--- a/${rel}\n+++ /dev/null\n[file deleted]\n`);
			} else if (b !== undefined && a !== undefined) {
				appendFileDiff(rel, computeSimpleDiff(rel, b, a));
			}
		}
	} else {
		// Fallback when invoked manually before any Actor turn (e.g. `/critic now` or `/critic deep` on dirty repo)
		for (const rel of touchedFiles) changedSet.add(rel);
		if (runGit(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true") {
			const wtDiff = runGit(cwd, ["diff"]) ?? "";
			const stagedDiff = runGit(cwd, ["diff", "--cached"]) ?? "";
			const untrackedRaw = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";
			const untracked = untrackedRaw.split("\n").map((s) => s.trim()).filter(Boolean);
			if (wtDiff.trim()) {
				for (const f of (runGit(cwd, ["diff", "--name-only"]) ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
					changedSet.add(f);
				}
				chunks.push(wtDiff);
			}
			if (stagedDiff.trim()) {
				for (const f of (runGit(cwd, ["diff", "--cached", "--name-only"]) ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
					changedSet.add(f);
				}
				chunks.push(stagedDiff);
			}
			for (const rel of untracked) {
				changedSet.add(rel);
				newFiles.add(rel);
			}
			if (changedSet.size === 0) {
				const lastCommitNames = runGit(cwd, ["diff", "--name-only", "HEAD~1..HEAD"]) ?? "";
				const names = lastCommitNames.split("\n").map((s) => s.trim()).filter(Boolean);
				if (names.length > 0) {
					for (const f of names) changedSet.add(f);
					const lastDiff = runGit(cwd, ["diff", "HEAD~1..HEAD"]) ?? "";
					if (lastDiff.trim()) chunks.push(lastDiff);
				}
			}
		}
	}

	let diffText = chunks.join("\n").trim();
	if (diffText.length > MAX_DIFF_CHARS) {
		diffText = `${diffText.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated; read modified files directly] ...`;
	}
	return { changed: [...changedSet].sort(), diffText, fileDiffs, newFiles };
}

function collectInlineChangedFiles(cwd: string, changed: string[], maxInlineChars = MAX_INLINE_CHARS): InlineBundle {
	const embeddedPaths = new Set<string>();
	const blocks: string[] = [];
	let totalChars = 0;

	// Prioritize non-test code files first, then config/docs, then tests if budget allows
	const tier = (p: string) => (TEST_PATH_RE.test(p) ? 2 : CODE_EXT_RE.test(p) ? 0 : 1);
	const sorted = [...changed].sort((a, b) => {
		const ta = tier(a);
		const tb = tier(b);
		if (ta !== tb) return ta - tb;
		return a.localeCompare(b);
	});

	const perFileLimit = Math.min(MAX_INLINE_FILE_CHARS, maxInlineChars);
	for (const rel of sorted) {
		if (SKIP_INLINE_EXT_RE.test(rel)) continue;
		const full = path.join(cwd, rel);
		let buf: Buffer;
		try {
			const st = fs.statSync(full);
			if (!st.isFile() || st.size === 0 || st.size > perFileLimit) continue;
			buf = fs.readFileSync(full);
		} catch {
			continue;
		}
		if (buf.includes(0)) continue;
		const text = buf.toString("utf8");
		const numbered = text
			.split("\n")
			.map((line, i) => `${i + 1}: ${line}`)
			.join("\n");
		const block = `### ${rel}\n\`\`\`\n${numbered}\n\`\`\``;
		if (totalChars + block.length > maxInlineChars && blocks.length > 0) continue;
		if (block.length > maxInlineChars) continue;
		blocks.push(block);
		embeddedPaths.add(rel);
		totalChars += block.length + 2;
	}

	const combinedText = blocks.join("\n\n");
	return {
		embeddedPaths,
		section: combinedText,
		combinedText,
	};
}

function runStaticPreGate(cwd: string, changed: string[]): string[] {
	const findings: string[] = [];
	const pushFinding = (msg: string) => {
		if (findings.length < MAX_PREGATE_FINDINGS && !findings.includes(msg)) {
			findings.push(msg);
		}
	};

	const existingPy: string[] = [];
	const nonTestPy: string[] = [];
	for (const rel of changed) {
		if (!rel.endsWith(".py")) continue;
		const full = path.join(cwd, rel);
		try {
			if (!fs.statSync(full).isFile()) continue;
		} catch {
			continue;
		}
		existingPy.push(rel);
		if (!TEST_PATH_RE.test(rel)) nonTestPy.push(rel);
	}

	// 1. Fast Python syntax compilation check
	if (existingPy.length > 0) {
		try {
			execFileSync("python3", ["-m", "py_compile", ...existingPy.slice(0, 30)], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 2000,
			});
		} catch (err: any) {
			const stderr = String(err?.stderr || err?.message || "").trim();
			const firstLine = stderr.split("\n").filter(Boolean).slice(-2).join(" | ");
			if (firstLine) pushFinding(`py_compile: ${firstLine.slice(0, 220)}`);
		}
	}

	// 2. Built-in zero-dep static bug-trap scanner on changed non-test Python files
	const falsyZeroRe =
		/^\s*(?:el)?if\s+(?:not\s+)?([A-Za-z0-9_.[\]"']*(?:expires_at|expire_at|ttl|timeout|tolerance|delay|max_retries|limit))\s*(?::|\band\b|\bor\b)/;
	const floatParseRe = /\bfloat\s*\(/;
	const floatContextRe = /retry|after|header|tolerance|timeout|delay|rate|amount|price|qty|limit|ttl|expire/i;
	const intFloatIsInstanceRe = /\bisinstance\s*\([^,]+,\s*\(\s*(?:int\s*,\s*float|float\s*,\s*int)\s*\)\)/;
	const secretEqRe =
		/\b[A-Za-z0-9_.]*(?:signature|sig|digest|hmac|token|api_key|secret)\b\s*[!=]=\s*(?!None\b|""|''|\s*$)/i;
	const sqlitePartitionIsRe = /\bpartition_key\s+IS\b/i;
	const unclampedBackoffRe = /(?:\*\*|pow\s*\()[^#\n]*(?:attempt|retries|retry_count)/i;

	for (const rel of nonTestPy) {
		if (findings.length >= MAX_PREGATE_FINDINGS) break;
		let text: string;
		try {
			const full = path.join(cwd, rel);
			if (fs.statSync(full).size > MAX_FILE_BYTES) continue;
			text = fs.readFileSync(full, "utf8");
		} catch {
			continue;
		}
		const lines = text.split("\n");
		for (let i = 0; i < lines.length && findings.length < MAX_PREGATE_FINDINGS; i++) {
			const line = lines[i];
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;

			const mFalsy = line.match(falsyZeroRe);
			if (mFalsy) {
				pushFinding(
					`${rel}:${i + 1} — truthiness check on \`${mFalsy[1]}\` (verify 0 is handled via \`is not None\`, not \`if x:\`)`,
				);
				continue;
			}

			if (floatParseRe.test(line)) {
				const win = lines.slice(Math.max(0, i - 10), Math.min(lines.length, i + 12)).join("\n");
				if (floatContextRe.test(win) && !/\bisfinite\b|\bisnan\b|\bisinf\b/i.test(win)) {
					pushFinding(
						`${rel}:${i + 1} — \`float()\` parse without nearby \`math.isfinite()\` check (verify NaN/Inf rejected)`,
					);
				}
			}

			if (intFloatIsInstanceRe.test(line)) {
				const win = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join("\n");
				if (!/\bbool\b/.test(win)) {
					pushFinding(
						`${rel}:${i + 1} — \`isinstance(..., (int, float))\` without \`bool\` guard (in Python \`isinstance(True, int)\` is True)`,
					);
				}
			}

			if (secretEqRe.test(line) && !/compare_digest/.test(line) && !/^\s*(?:assert|raise)\b/.test(line)) {
				pushFinding(
					`${rel}:${i + 1} — direct \`==\`/\`!=\` on secret/signature/token (verify \`hmac.compare_digest()\`)`,
				);
			}

			if (sqlitePartitionIsRe.test(line)) {
				pushFinding(
					`${rel}:${i + 1} — SQLite \`partition_key IS\` treats NULL == NULL (verify NULL keys are not serialized together)`,
				);
			}

			if (unclampedBackoffRe.test(line) && !/\bmin\s*\(/.test(line)) {
				pushFinding(
					`${rel}:${i + 1} — unclamped exponent in retry backoff (verify large attempts cannot OverflowError)`,
				);
			}
		}
	}

	// 3. Optional fast project ruff check (only if local .venv/bin/ruff exists)
	const localRuff = path.join(cwd, ".venv", "bin", "ruff");
	if (existingPy.length > 0 && findings.length < MAX_PREGATE_FINDINGS && fs.existsSync(localRuff)) {
		try {
			execFileSync(localRuff, ["check", "--no-fix", "--output-format", "concise", ...existingPy.slice(0, 20)], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 1500,
			});
		} catch (err: any) {
			const out = String(err?.stdout || "").trim();
			for (const l of out.split("\n").slice(0, 3)) {
				const clean = l.trim();
				if (clean && !clean.startsWith("Found ")) pushFinding(`ruff: ${clean.slice(0, 200)}`);
			}
		}
	}

	return findings;
}

function getProbeBudgetGuidance(maxTurns: number): { toolCap: number; suffix: string } {
	if (maxTurns <= 1) {
		return { toolCap: 0, suffix: " (hard limit: 1 turn — do not call tools)" };
	}
	if (maxTurns === DEFAULT_MAX_CRITIC_TURNS) {
		return { toolCap: 6, suffix: "" };
	}
	const toolCap =
		maxTurns < DEFAULT_MAX_CRITIC_TURNS
			? Math.max(1, Math.min(6, maxTurns - 1))
			: Math.max(6, Math.floor(maxTurns * 0.75));
	return { toolCap, suffix: `; hard limit: ${maxTurns} turns` };
}

function buildCriticPrompt(
	cwd: string,
	taskPrompt: string,
	diff: DiffSummary,
	actorAnswer: string,
	maxInlineChars = MAX_INLINE_CHARS,
	maxTurns = DEFAULT_MAX_CRITIC_TURNS,
): { prompt: string; preGateCount: number; inlineCount: number } {
	const boundedTask = taskPrompt.slice(0, 8_000);
	const { toolCap, suffix: turnLimitSuffix } = getProbeBudgetGuidance(maxTurns);
	if (diff.changed.length > 0) {
		const inline = collectInlineChangedFiles(cwd, diff.changed, maxInlineChars);
		const preGate = runStaticPreGate(cwd, diff.changed);
		const filesList = diff.changed
			.map((p) => `- ${p}${inline.embeddedPaths.has(p) ? " (inline below)" : ""}`)
			.join("\n");

		// Avoid duplicating full new-file contents when already embedded inline
		const allNewAndInline =
			diff.changed.length > 0 &&
			diff.changed.every((p) => diff.newFiles.has(p) && inline.embeddedPaths.has(p));

		const combinedForHint = `${diff.diffText}\n${inline.combinedText}`;
		const needsAuthNumericHint = AUTH_NUMERIC_HINT_RE.test(combinedForHint);

		const probeRule =
			toolCap === 0
				? inline.embeddedPaths.size > 0
					? "- Changed source files are embedded inline below with line numbers — do not call any tools (hard limit: 1 turn); produce your explicit VERDICT directly."
					: "- Do not call any tools (hard limit: 1 turn); evaluate from the diff and context below and produce your explicit VERDICT directly."
				: inline.embeddedPaths.size > 0
					? `- Changed source files are embedded inline below with line numbers — do not re-read them with tools. Keep bash verification probes focused (<= ${toolCap} tool ${toolCap === 1 ? "call" : "calls"}${turnLimitSuffix}) so you always finish with an explicit VERDICT before the turn limit.`
					: `- Read the modified files carefully against every requirement in the original task and keep probes focused (<= ${toolCap} tool ${toolCap === 1 ? "call" : "calls"}${turnLimitSuffix}).`;

		const rules = [
			"- Do NOT modify or create any repository files (run inline probes via bash if testing).",
			probeRule,
			"- Actively try to break the implementation on boundary inputs, state transitions, retries/duplicates, invalid/untrusted inputs, and concurrency/persistence.",
			"- Only report FAIL if you have an empirically verified failure or a clear, undeniable violation of the task spec.",
			"- Keep FAIL reports concise: at most 5 high-signal blockers (no style nits or filler) so the Fixer stays focused and does not overthink.",
			"- Begin your final message with EITHER `VERDICT: PASS` (if no concrete bug was found) OR `VERDICT: FAIL` followed by the exact file:line, function, failing reproduction/assertion, and minimal required fix.",
		];
		if (needsAuthNumericHint) {
			rules.push(
				"- Note: check falsy-zero (`if x:` vs `is not None`), `NaN`/`Inf`/`bool` guards, and `compare_digest`.",
			);
		}

		const sections: string[] = [
			"You are an independent, skeptical senior code reviewer starting in a fresh context.",
			"Your job is NOT to refactor working code or nitpick style. Your ONLY job is to find REAL, concrete bugs, missed requirements, security/auth flaws, or broken edge cases in the changes.",
			"",
			"Rules:",
			...rules,
			"",
			`## Original Task\n${boundedTask}`,
			"",
			`## Changed Files\n${filesList}`,
		];

		if (preGate.length > 0) {
			sections.push(
				"",
				`## Static Pre-Gate Signals (verify whether each is a real bug or benign)\n${preGate.map((s) => `- ${s}`).join("\n")}`,
			);
		}

		if (inline.section) {
			sections.push("", `## Changed Source Files (Inline, Line-Numbered)\n${inline.section}`);
		}

		if (!allNewAndInline && diff.diffText) {
			const boundedDiff =
				inline.embeddedPaths.size > 0 && diff.diffText.length > 10_000
					? `${diff.diffText.slice(0, 10_000)}\n... [diff truncated; full changed files inline above] ...`
					: diff.diffText;
			sections.push("", `## Unified Diff\n\`\`\`diff\n${boundedDiff}\n\`\`\``);
		}

		if (actorAnswer.trim()) {
			sections.push("", `## Actor's Summary\n${actorAnswer.slice(0, 2_500)}`);
		}

		return {
			prompt: sections.join("\n"),
			preGateCount: preGate.length,
			inlineCount: inline.embeddedPaths.size,
		};
	}

	const readOnlyToolLine =
		toolCap === 0
			? "Do NOT modify or create any files. Do not call tools (hard limit: 1 turn) and end directly with an explicit verdict."
			: `Do NOT modify or create any files. Keep tool calls focused (<= ${toolCap}${turnLimitSuffix}) and always end with an explicit verdict.`;

	return {
		prompt: [
			"You are an independent, skeptical reviewer starting in a fresh context.",
			"The task appears to be a read-only analysis/investigation with no code edits.",
			"Verify the key factual claims in the Actor's answer directly against the workspace files/logs.",
			readOnlyToolLine,
			"Begin your final message with `VERDICT: PASS` if all key claims are accurate and complete, or `VERDICT: FAIL` followed by the exact inaccuracies or omissions backed by file evidence.",
			"",
			`## Original Task\n${boundedTask}`,
			"",
			`## Actor's Answer\n${actorAnswer.slice(0, 6_000)}`,
		].join("\n"),
		preGateCount: 0,
		inlineCount: 0,
	};
}

function buildDeepPlanPrompt(task: string): string {
	return [
		"You are a principal software architect starting in a fresh read-only context.",
		"Inspect only the relevant files in the workspace (<= 6 tool calls, do NOT modify or create any files), then write a crisp, concrete implementation plan for a fast implementation engineer.",
		"",
		"Keep your plan concise and actionable with exactly these sections:",
		"1. **Files & Scope**: exact files/functions to create or modify.",
		"2. **Core Design & State Machine**: data structures, algorithms, and key state transitions.",
		"3. **Critical Invariants & Edge Cases**: exact boundary conditions, failure/recovery semantics, concurrency/persistence guards, and security/input validation traps to avoid.",
		"4. **Verification Plan**: minimal high-signal tests to prove every invariant.",
		"",
		`## Task\n${task}`,
	].join("\n");
}

function buildFixerPrompt(criticReport: string, hasCodeChanges: boolean, openTodos: OpenTodoItem[] = []): string {
	const hasOpenTodos = openTodos.length > 0;
	const todoLines = hasOpenTodos
		? [
				"- Do NOT overwrite or reset the existing to-do list (`todo(init)`); preserve all remaining open to-dos.",
				"- Immediately after verifying the critic fix(es), continue executing the remaining open to-do item(s) continuously until all are complete (do NOT stop and wait for the user to say continue):",
				...openTodos.slice(0, 12).map((t) => `  - [${t.status}] (${t.phase}) ${t.content}`),
				...(openTodos.length > 12 ? [`  - ... (${openTodos.length - 12} more open to-do item(s))`] : []),
			]
		: [];

	if (hasCodeChanges) {
		return [
			"An independent fresh-context code reviewer found concrete bug(s) in your solution.",
			"Instructions:",
			hasOpenTodos
				? "- First, fix the verified issue(s) reported below without breaking any existing working behavior."
				: "- Fix ONLY the verified issue(s) reported below without breaking any existing working behavior.",
			"- Reproduce and verify each reported issue passes after your fix, and re-run the relevant test suite.",
			"- Preserve all required written analysis/explanations from your previous answer; never drop prose sections when updating code.",
			"- Leave no temporary/throwaway test files behind.",
			...(hasOpenTodos ? todoLines : ["- End with a concise summary of what you fixed and verified."]),
			"",
			`## Fresh-Context Critic Findings\n${criticReport}`,
		].join("\n");
	}
	return [
		"An independent fresh-context reviewer found inaccuracies or omissions in your previous answer.",
		"Re-check the workspace files/logs to verify the reviewer's findings, then provide the corrected, complete answer (preserving all required written sections from your previous answer).",
		...todoLines,
		"",
		`## Fresh-Context Critic Findings\n${criticReport}`,
	].join("\n");
}

function parseVerdict(text: string): { verdict: "PASS" | "FAIL" | "INCOMPLETE"; explicit: boolean } {
	const m = text.match(/VERDICT\s*:\s*(PASS|FAIL)\b/i);
	if (m) return { verdict: m[1].toUpperCase() as "PASS" | "FAIL", explicit: true };
	return { verdict: "INCOMPLETE", explicit: false };
}

function extractTextFromMessage(msg: any): string {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content.trim();
	if (Array.isArray(msg.content)) {
		return msg.content
			.filter((c: any) => c && c.type === "text" && typeof c.text === "string")
			.map((c: any) => c.text)
			.join("")
			.trim();
	}
	return "";
}

function findExecutableInPath(binName: string): string | null {
	const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
	for (const dir of pathDirs) {
		const candidate = path.join(dir, binName);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			// continue
		}
	}
	return null;
}

function resolveOmpBinary(): string {
	if (process.env.OMP_BIN) return process.env.OMP_BIN;
	const inPath = findExecutableInPath("omp");
	if (inPath) return inPath;
	const bunBin = path.join(os.homedir(), ".bun", "bin", "omp");
	if (fs.existsSync(bunBin)) return bunBin;
	return "omp";
}

interface SubprocessOptions {
	cwd: string;
	modelSpec?: string;
	thinkingLevel?: string;
	prompt: string;
	maxTurns: number;
	timeoutMs: number;
	signal?: AbortSignal;
	onTurn?: (turn: number, maxTurns: number) => void;
}

async function runReadOnlySubprocess(opts: SubprocessOptions): Promise<CriticResult> {
	const startedAt = Date.now();
	const bin = resolveOmpBinary();
	const args: string[] = [
		"-p",
		"--mode",
		"json",
		"--no-session",
		"--auto-approve",
		"--no-extensions",
		"--no-skills",
		"--no-rules",
		"--no-context-files",
		"--no-lsp",
		"--no-title",
		"--no-judge",
		"--tools",
		CRITIC_TOOLS,
	];
	if (opts.modelSpec) {
		args.push(
			"--model",
			opts.modelSpec,
			"--smol",
			opts.modelSpec,
			"--slow",
			opts.modelSpec,
			"--plan",
			opts.modelSpec,
		);
	}
	if (opts.thinkingLevel && opts.thinkingLevel !== "auto") args.push("--thinking", opts.thinkingLevel);
	args.push("--", opts.prompt);

	const childEnv: NodeJS.ProcessEnv = {
		...process.env,
		FRESH_CRITIC_SUBSTAGE: "1",
		PI_TELEMETRY: "0",
	};
	if (opts.modelSpec) {
		childEnv.PI_SMOL_MODEL = opts.modelSpec;
		childEnv.PI_SLOW_MODEL = opts.modelSpec;
		childEnv.PI_PLAN_MODEL = opts.modelSpec;
	}

	const appendTrace = (line: string) => {
		try {
			fs.appendFileSync(CRITIC_TRACE_LOG, `[${new Date().toISOString()}] ${line}\n`);
		} catch {
			// ignore trace write failure
		}
	};
	try {
		fs.writeFileSync(
			CRITIC_TRACE_LOG,
			`[${new Date().toISOString()}] START model=${opts.modelSpec || "default"} thinking=${opts.thinkingLevel || "default"} prompt_chars=${opts.prompt.length} max_turns=${opts.maxTurns} timeout_ms=${opts.timeoutMs}\n`,
		);
	} catch {
		// ignore
	}

	return new Promise<CriticResult>((resolve) => {
		const child = spawn(bin, args, {
			cwd: opts.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: childEnv,
			detached: process.platform !== "win32",
		});
		activeChildren.add(child);

		let stdoutBuf = "";
		let stderrText = "";
		let finalText = "";
		let rawText = "";
		let turns = 0;
		let aborted = false;
		let timedOut = false;
		let hitTurnCap = false;
		let settled = false;
		let killStarted = false;

		const killChild = (force = false) => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			if (force) {
				killProcessTree(child, "SIGKILL");
				return;
			}
			if (killStarted) return;
			killStarted = true;
			killProcessTree(child, "SIGTERM");
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					killProcessTree(child, "SIGKILL");
				}
			}, 1000).unref();
		};

		const onAbort = () => {
			aborted = true;
			appendTrace("ABORTED");
			killChild(opts.signal?.reason === "force-exit");
		};
		if (opts.signal) {
			if (opts.signal.aborted) {
				onAbort();
			} else {
				opts.signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const timer = setTimeout(() => {
			timedOut = true;
			appendTrace(`TIMEOUT after ${opts.timeoutMs}ms (turns=${turns})`);
			killChild();
		}, opts.timeoutMs);
		timer.unref();

		const handleLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			rawText += `${trimmed}\n`;
			let ev: any;
			try {
				ev = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (ev?.type === "tool_execution_start") {
				const a = ev.args || ev.input || {};
				const what = String(a.command || a.path || a.pattern || "").slice(0, 120).replace(/\s+/g, " ");
				appendTrace(`  tool ${ev.toolName || "?"}: ${what}`);
			} else if (ev?.type === "message_end" && ev?.message?.role === "assistant") {
				turns += 1;
				opts.onTurn?.(turns, opts.maxTurns);
				const u = ev.message.usage || {};
				const txt = extractTextFromMessage(ev.message);
				if (txt) finalText = txt;
				appendTrace(
					`turn ${turns}: out=${u.output || 0} in=${(u.input || 0) + (u.cacheRead || 0)} stop=${ev.message.stopReason || ""} | ${txt.slice(0, 140).replace(/\s+/g, " ")}`,
				);
				if (turns >= opts.maxTurns && ev.message.stopReason === "toolUse") {
					hitTurnCap = true;
					appendTrace(`HIT_TURN_CAP (${opts.maxTurns})`);
					killChild();
				}
			}
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
			let idx = stdoutBuf.indexOf("\n");
			while (idx !== -1) {
				handleLine(stdoutBuf.slice(0, idx));
				stdoutBuf = stdoutBuf.slice(idx + 1);
				idx = stdoutBuf.indexOf("\n");
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrText += chunk.toString("utf8");
		});

		const finish = (code: number | null, errMsg?: string) => {
			if (settled) return;
			settled = true;
			activeChildren.delete(child);
			clearTimeout(timer);
			if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
			if (stdoutBuf.trim()) handleLine(stdoutBuf);
			const report = finalText || rawText.trim();
			const elapsedMs = Date.now() - startedAt;
			if (aborted) {
				resolve({ verdict: "INCOMPLETE", explicit: false, report: "", turns, elapsedMs, aborted: true });
				return;
			}
			if (timedOut) {
				resolve({
					verdict: "INCOMPLETE",
					explicit: false,
					report: finalText,
					turns,
					elapsedMs,
					error: `timed out after ${fmtSecs(opts.timeoutMs)} (${turns}t)`,
				});
				return;
			}
			if (hitTurnCap && !parseVerdict(report).explicit) {
				resolve({
					verdict: "INCOMPLETE",
					explicit: false,
					report: finalText,
					turns,
					elapsedMs,
				});
				return;
			}
			if (errMsg || (code !== 0 && !finalText)) {
				resolve({
					verdict: "INCOMPLETE",
					explicit: false,
					report: "",
					turns,
					elapsedMs,
					error: errMsg || stderrText.trim() || `subprocess exited with code ${code}`,
				});
				return;
			}
			const parsed = parseVerdict(report);
			resolve({
				verdict: parsed.verdict,
				explicit: parsed.explicit,
				report,
				turns,
				elapsedMs,
			});
		};

		child.on("error", (err) => finish(1, err.message));
		child.on("close", (code) => finish(code));
	});
}

function fmtSecs(ms: number): string {
	return `${Math.max(1, Math.round(ms / 1000))}s`;
}

export default function freshCriticExtension(pi: ExtensionAPI) {
	if (isDisabledByEnv()) return;

	criticConfig = loadCriticConfig();
	let mode: CriticMode = criticConfig.defaultMode;
	let criticChoice = criticConfig.defaultReviewer;
	let maxRounds = criticConfig.maxRounds;
	let maxCriticTurns = criticConfig.maxTurns;
	let roundCount = 0;
	let runGeneration = 0;
	let currentUserPrompt = "";
	let preSnapshot: WorkspaceSnapshot | null = null;
	let touchedFiles = new Set<string>();
	let lastAssistantText = "";
	let lastStopReason = "";
	let fixingThisTurn = false;
	let pendingFixerLaunch = false;
	let deferredForTodos = false;
	let lastDeferredTodoCount = 0;
	let activeAbort: AbortController | null = null;
	let activeKind: "critic" | "deep-critic" | "deep-plan" | null = null;
	let activeModelSpec: string | undefined;
	let lastResult: { verdict: string; elapsedMs: number; turns: number; summary: string; deep?: boolean; reviewer?: string } | null = null;

	const getModelSpec = (ctx: ExtensionContext): string | undefined => {
		const m = ctx.model;
		if (!m) return undefined;
		return m.provider ? `${m.provider}/${m.id}` : m.id;
	};

	const getActiveCriticTarget = (ctx: ExtensionContext, isDeep = false): CriticTarget => {
		if (isDeep) {
			return {
				key: "deep",
				spec: criticConfig.deepModel || undefined,
				label: criticConfig.deepLabel || "Deep",
				coresident: isCoresidentModelSpec(criticConfig.deepModel),
				inlineChars: MAX_INLINE_CHARS,
			};
		}
		return resolveCriticTarget(criticChoice, getModelSpec(ctx));
	};

	const updateStatus = (ctx: ExtensionContext, override?: string) => {
		if (!ctx.hasUI) return;
		if (override) {
			ctx.ui.setStatus("fresh-critic", ctx.ui.theme.fg("accent", override));
			return;
		}
		if (mode === "off") {
			ctx.ui.setStatus("fresh-critic", ctx.ui.theme.fg("dim", "critic:off"));
			return;
		}
		const target = getActiveCriticTarget(ctx);
		const roundTag = maxRounds > 1 ? `,r${maxRounds}` : "";
		const turnTag = maxCriticTurns !== DEFAULT_MAX_CRITIC_TURNS ? `,t${maxCriticTurns}` : "";
		ctx.ui.setStatus("fresh-critic", ctx.ui.theme.fg("dim", `critic:${mode}(${target.key}${roundTag}${turnTag})`));
	};

	const cancelActiveWork = (opts?: { force?: boolean; unload?: boolean; nextModelSpec?: string }): Promise<boolean> => {
		const hadWork = Boolean(activeAbort) || activeChildren.size > 0;
		const modelToCheck = activeModelSpec;
		const controller = activeAbort;
		activeAbort = null;
		activeKind = null;
		activeModelSpec = undefined;
		if (controller) {
			controller.abort(opts?.force ? "force-exit" : "cancelled");
		}
		if (opts?.force) {
			for (const ch of activeChildren) killProcessTree(ch, "SIGKILL");
			activeChildren.clear();
		}
		if (!hadWork) return Promise.resolve(false);
		// Keep co-resident reviewers warm in the switchboard unless explicitly unloaded (e.g. /critic unload).
		const shouldUnload =
			opts?.unload === true ||
			(opts?.unload !== false &&
				Boolean(modelToCheck) &&
				!isCoresidentModelSpec(modelToCheck) &&
				Boolean(opts?.nextModelSpec) &&
				modelToCheck !== opts?.nextModelSpec);
		if (shouldUnload && modelToCheck) {
			return unloadSwitchboardModel(modelToCheck);
		}
		return Promise.resolve(false);
	};

	const onProcessExit = () => {
		const modelToUnload = activeModelSpec;
		const hadWork = Boolean(activeAbort) || activeChildren.size > 0;
		for (const ch of activeChildren) killProcessTree(ch, "SIGKILL");
		activeChildren.clear();
		activeAbort = null;
		activeKind = null;
		activeModelSpec = undefined;
		if (hadWork && modelToUnload && !isCoresidentModelSpec(modelToUnload)) {
			unloadSwitchboardModelDetached(modelToUnload);
		}
	};
	process.on("exit", onProcessExit);

	const launchBackgroundCritic = (
		ctx: ExtensionContext,
		diff: DiffSummary,
		taskPrompt: string,
		actorSummary: string,
		options?: { deep?: boolean; thinkingOverride?: string; maxTurnsOverride?: number; manual?: boolean; round?: number },
	) => {
		const isDeep = Boolean(options?.deep);
		if (isDeep && !criticConfig.deepModel) {
			ctx.ui.notify(
				`No deepModel configured. Set "deepModel" in ${DEFAULT_CONFIG_PATH} or FRESH_CRITIC_DEEP_MODEL.`,
				"warning",
			);
			return;
		}
		const isManual = Boolean(options?.manual);
		const currentRound = options?.round ?? 1;
		const effectiveMaxTurns = options?.maxTurnsOverride ?? maxCriticTurns;
		const target = getActiveCriticTarget(ctx, isDeep);
		const modelSpec = target.spec;
		void cancelActiveWork({ nextModelSpec: modelSpec });
		const gen = runGeneration;
		const controller = new AbortController();
		activeAbort = controller;
		activeKind = isDeep ? "deep-critic" : "critic";
		activeModelSpec = modelSpec;
		const rawThinking = options?.thinkingOverride || (isDeep ? criticConfig.deepThinkingLevel : pi.getThinkingLevel());
		const thinkingLevel =
			!options?.thinkingOverride && (rawThinking === "xhigh" || rawThinking === "max") ? "high" : rawThinking;
		const { prompt: criticPrompt, preGateCount, inlineCount } = buildCriticPrompt(
			ctx.cwd,
			taskPrompt,
			diff,
			actorSummary,
			target.inlineChars,
			effectiveMaxTurns,
		);

		const fileWord = diff.changed.length === 1 ? "file" : "files";
		const roundPrefix = maxRounds > 1 && !isManual ? `r${currentRound}/${maxRounds} ` : "";
		const metaBits = [
			`${diff.changed.length} ${fileWord}`,
			inlineCount > 0 ? `${inlineCount} inline` : "",
			preGateCount > 0 ? `${preGateCount} pre-gate` : "",
			effectiveMaxTurns !== DEFAULT_MAX_CRITIC_TURNS ? `max ${effectiveMaxTurns}t` : "",
		]
			.filter(Boolean)
			.join(", ");

		if (isDeep) {
			updateStatus(ctx, `critic:deep (${diff.changed.length}f)…`);
			ctx.ui.notify(
				`🧠 Deep Critic: ${target.label} (${thinkingLevel}) reviewing ${metaBits}…`,
				"info",
			);
		} else {
			updateStatus(ctx, `critic:${target.key} ${roundPrefix}(${diff.changed.length}f)…`);
			ctx.ui.notify(`🔍 ${target.label} Critic ${roundPrefix}reviewing ${metaBits}…`, "info");
		}

		// Intentionally detached from the OMP event handler so reviews >30s never hit EXTENSION_HANDLER_TIMEOUT_MS.
		void runReadOnlySubprocess({
			cwd: ctx.cwd,
			modelSpec,
			thinkingLevel,
			prompt: criticPrompt,
			maxTurns: effectiveMaxTurns,
			timeoutMs: isDeep ? DEEP_CRITIC_TIMEOUT_MS : CRITIC_TIMEOUT_MS,
			signal: controller.signal,
			onTurn: (turn, max) => {
				if (activeAbort === controller) {
					updateStatus(
						ctx,
						isDeep
							? `critic:deep (t${turn}/${max})…`
							: `critic:${target.key} ${roundPrefix}(t${turn}/${max})…`,
					);
				}
			},
		})
			.then(async (result) => {
				if (activeAbort === controller) {
					activeAbort = null;
					activeKind = null;
					activeModelSpec = undefined;
				}
				updateStatus(ctx);

				if (result.aborted || gen !== runGeneration) return;
				const label = isDeep ? `Deep Critic (${target.label})` : `${target.label} Critic`;
				if (result.error) {
					ctx.ui.notify(`${label} skipped: ${result.error.slice(0, 140)}`, "warning");
					return;
				}

				lastResult = {
					verdict: result.verdict,
					elapsedMs: result.elapsedMs,
					turns: result.turns,
					summary: result.report.slice(0, 600),
					deep: isDeep,
					reviewer: target.label,
				};

				if (!result.explicit) {
					const incompleteHint =
						result.turns >= effectiveMaxTurns
							? `hit ${effectiveMaxTurns}t limit — raise with /critic turns <N> or run /critic now`
							: "run /critic now or /critic deep";
					ctx.ui.notify(
						`⚠ ${label}: INCOMPLETE (no explicit VERDICT after ${result.turns}t · ${fmtSecs(result.elapsedMs)}) — ${incompleteHint}`,
						"warning",
					);
					return;
				}

				if (result.verdict === "PASS") {
					ctx.ui.notify(
						`✓ ${label}: PASS (${fmtSecs(result.elapsedMs)} · ${result.turns}t · ${diff.changed.length} ${fileWord})`,
						"info",
					);
					return;
				}

				const openTodos = getOpenTodos(ctx);
				ctx.ui.notify(
					openTodos.length > 0
						? `✗ ${label}: FAIL (${fmtSecs(result.elapsedMs)} · ${result.turns}t) → launching Fixer (then resuming ${openTodos.length} open to-do${openTodos.length === 1 ? "" : "s"})`
						: `✗ ${label}: FAIL (${fmtSecs(result.elapsedMs)} · ${result.turns}t) → launching Fixer`,
					"warning",
				);
				if (openTodos.length > 0) {
					// Preserve end-of-todo-list auto-review once all remaining to-dos finish.
					deferredForTodos = true;
					roundCount = 0;
				} else {
					roundCount = isManual ? maxRounds : currentRound;
				}
				fixingThisTurn = true;
				pendingFixerLaunch = true;
				try {
					await pi.sendUserMessage(buildFixerPrompt(result.report, diff.changed.length > 0, openTodos), {
						deliverAs: "followUp",
					});
				} catch (err) {
					pendingFixerLaunch = false;
					fixingThisTurn = false;
					ctx.ui.notify(`${label} Fixer launch failed: ${String(err).slice(0, 120)}`, "warning");
				}
			})
			.catch((err) => {
				if (activeAbort === controller) {
					activeAbort = null;
					activeKind = null;
					activeModelSpec = undefined;
				}
				updateStatus(ctx);
				ctx.ui.notify(`Critic error: ${String(err).slice(0, 120)}`, "warning");
			});
	};

	const launchDeepPlan = (ctx: ExtensionContext, task: string, autoExecute: boolean) => {
		if (!criticConfig.deepModel) {
			ctx.ui.notify(
				`No deepModel configured. Set "deepModel" in ${DEFAULT_CONFIG_PATH} or FRESH_CRITIC_DEEP_MODEL.`,
				"warning",
			);
			return;
		}
		const deepModel = criticConfig.deepModel;
		const deepLabel = criticConfig.deepLabel;
		const deepThinking = criticConfig.deepThinkingLevel;
		void cancelActiveWork({ nextModelSpec: deepModel });
		const gen = runGeneration;
		const controller = new AbortController();
		activeAbort = controller;
		activeKind = "deep-plan";
		activeModelSpec = deepModel;

		updateStatus(ctx, `deep-plan:${deepLabel}…`);
		ctx.ui.notify(
			`🧠 Deep Architect (${deepLabel}, ${deepThinking}) drafting plan…`,
			"info",
		);

		void runReadOnlySubprocess({
			cwd: ctx.cwd,
			modelSpec: deepModel,
			thinkingLevel: deepThinking,
			prompt: buildDeepPlanPrompt(task),
			maxTurns: MAX_PLAN_TURNS,
			timeoutMs: PLAN_TIMEOUT_MS,
			signal: controller.signal,
			onTurn: (turn, max) => {
				if (activeAbort === controller) {
					updateStatus(ctx, `deep-plan (t${turn}/${max})…`);
				}
			},
		})
			.then(async (result) => {
				if (activeAbort === controller) {
					activeAbort = null;
					activeKind = null;
					activeModelSpec = undefined;
				}
				updateStatus(ctx);

				if (result.aborted || gen !== runGeneration) return;
				if (result.error || !result.report.trim()) {
					ctx.ui.notify(
						`Deep Architect failed: ${(result.error || "empty response").slice(0, 140)}`,
						"warning",
					);
					return;
				}

				const header = `## ${deepLabel} Architectural Plan (${fmtSecs(result.elapsedMs)} · ${result.turns}t)\n\n`;
				const body = `${header}${result.report}`;
				if (autoExecute) {
					ctx.ui.notify(
						`✓ Deep Architect plan ready (${fmtSecs(result.elapsedMs)} · ${result.turns}t) → handing off to main model`,
						"info",
					);
					await pi.sendUserMessage(
						`Implement the following architectural plan carefully, honoring every invariant and running the verification tests.\n\n${body}`,
						{ deliverAs: "followUp" },
					);
				} else {
					pi.sendMessage(
						{
							customType: DEEP_PLAN_MSG_TYPE,
							content: body,
							display: true,
							details: {
								elapsedMs: result.elapsedMs,
								turns: result.turns,
								task,
							},
						},
						{ triggerTurn: false },
					);
					ctx.ui.notify(
						`✓ Deep Architect plan ready (${fmtSecs(result.elapsedMs)} · ${result.turns}t) — review above, then say "go" to implement`,
						"info",
					);
				}
			})
			.catch((err) => {
				if (activeAbort === controller) {
					activeAbort = null;
					activeKind = null;
					activeModelSpec = undefined;
				}
				updateStatus(ctx);
				ctx.ui.notify(`Deep Architect error: ${String(err).slice(0, 120)}`, "warning");
			});
	};

	const resetTurnTracking = () => {
		runGeneration += 1;
		roundCount = 0;
		currentUserPrompt = "";
		preSnapshot = null;
		touchedFiles = new Set<string>();
		lastAssistantText = "";
		lastStopReason = "";
		fixingThisTurn = false;
		pendingFixerLaunch = false;
		deferredForTodos = false;
		lastDeferredTodoCount = 0;
	};

	pi.on("session_start", async (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		void cancelActiveWork({ unload: false });
		resetTurnTracking();
		updateStatus(ctx);
	});

	pi.on("session_clear", async (_event, ctx) => {
		void cancelActiveWork({ unload: false });
		resetTurnTracking();
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		process.off("exit", onProcessExit);
		await cancelActiveWork({ force: true, unload: false });
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		if (pendingFixerLaunch) {
			pendingFixerLaunch = false;
			fixingThisTurn = true;
			return;
		}
		if (event.reason === "prompt" && event.prompt?.trim()) {
			void cancelActiveWork({ nextModelSpec: getModelSpec(ctx) });
			const incomingPrompt = event.prompt.trim();
			const openTodos = getOpenTodos(ctx);
			if ((deferredForTodos || TRIVIAL_CONTINUE_RE.test(incomingPrompt)) && openTodos.length > 0 && preSnapshot && currentUserPrompt) {
				// Continuing a deferred multi-todo run: preserve baseline snapshot, touched files, and original task context.
				runGeneration += 1;
				lastAssistantText = "";
				lastStopReason = "";
				fixingThisTurn = false;
				if (!TRIVIAL_CONTINUE_RE.test(incomingPrompt)) {
					currentUserPrompt = `${currentUserPrompt}\n\nFollow-up instruction:\n${incomingPrompt}`.slice(0, 8_000);
				}
				updateStatus(ctx);
				return;
			}
			runGeneration += 1;
			roundCount = 0;
			deferredForTodos = false;
			lastDeferredTodoCount = 0;
			currentUserPrompt = incomingPrompt;
			touchedFiles = new Set<string>();
			lastAssistantText = "";
			lastStopReason = "";
			fixingThisTurn = false;
			preSnapshot = captureSnapshot(ctx.cwd);
			updateStatus(ctx);
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		const toolName = String((event as any).toolName || "");
		const args = (event as any).args || (event as any).input || {};
		if (MUTATING_TOOLS.has(toolName)) {
			const p = args.path || args.file_path || args.filePath;
			if (typeof p === "string" && p.trim()) {
				const rel = path.isAbsolute(p) ? path.relative(ctx.cwd, p) : p;
				touchedFiles.add(rel);
			}
		}
	});

	pi.on("message_end", async (event) => {
		const msg = (event as any).message;
		if (msg?.role === "assistant") {
			if (msg.stopReason) lastStopReason = String(msg.stopReason);
			const txt = extractTextFromMessage(msg);
			if (txt) lastAssistantText = txt;
		}
	});

	pi.on("agent_end", async (event, ctx) => {
		if (!ctx.hasUI || mode === "off") return;
		if (event.willContinue || event.awaitingAsyncWork) return;
		if (ctx.hasPendingMessages?.()) return;
		if (lastStopReason === "aborted" || lastStopReason === "error") return;

		const openTodos = getOpenTodos(ctx);
		if (openTodos.length > 0) {
			if (fixingThisTurn) fixingThisTurn = false;
			if (!currentUserPrompt) return;
			const diff = computeWorkspaceDiff(ctx.cwd, preSnapshot, touchedFiles);
			if (mode === "auto" && diff.changed.length === 0) return;
			const shouldNotify = !deferredForTodos || openTodos.length !== lastDeferredTodoCount;
			deferredForTodos = true;
			lastDeferredTodoCount = openTodos.length;
			updateStatus(ctx, `critic:wait(${openTodos.length} todo)`);
			if (shouldNotify) {
				ctx.ui.notify(
					`⏸ Critic deferred (${openTodos.length} open to-do${openTodos.length === 1 ? "" : "s"} remaining) — will review once all to-dos finish (or run /critic now)`,
					"info",
				);
			}
			return;
		}

		if (deferredForTodos) {
			deferredForTodos = false;
			lastDeferredTodoCount = 0;
			updateStatus(ctx);
		}

		if (fixingThisTurn) {
			fixingThisTurn = false;
			if (roundCount >= maxRounds) return;
		} else if (roundCount >= maxRounds) {
			return;
		}
		if (!currentUserPrompt) return;

		const diff = computeWorkspaceDiff(ctx.cwd, preSnapshot, touchedFiles);
		if (mode === "auto" && diff.changed.length === 0) return;

		launchBackgroundCritic(ctx, diff, currentUserPrompt, lastAssistantText, {
			round: roundCount + 1,
		});
	});

	pi.registerCommand("critic", {
		description: "Fresh-Context Critic: /critic [auto|always|off|model|rounds|turns|now|deep|stop|unload|reload]",
		handler: async (args, ctx) => {
			const tokens = (args || "").trim().split(/\s+/).filter(Boolean);
			const sub = (tokens[0] || "").toLowerCase();
			const rest = tokens.slice(1);

			if (sub === "auto" || sub === "always" || sub === "off") {
				mode = sub;
				updateStatus(ctx);
				ctx.ui.notify(
					`Critic mode: ${mode} (reviewer: ${getActiveCriticTarget(ctx).label}, rounds: ${maxRounds}, turns: ${maxCriticTurns})`,
					"info",
				);
				return;
			}
			if (sub === "reload") {
				criticConfig = loadCriticConfig();
				criticChoice = criticConfig.defaultReviewer;
				maxRounds = criticConfig.maxRounds;
				maxCriticTurns = criticConfig.maxTurns;
				updateStatus(ctx);
				const resolved = getActiveCriticTarget(ctx);
				ctx.ui.notify(
					`Reloaded fresh-critic config → reviewer: ${resolved.label} (${resolved.spec || "current"}), rounds: ${maxRounds}, turns: ${maxCriticTurns}`,
					"info",
				);
				return;
			}
			if (sub === "model") {
				const next = rest[0]?.trim();
				if (!next) {
					const cur = getActiveCriticTarget(ctx);
					const presetNames = [...Object.keys(criticConfig.presets), "self"].join(", ");
					ctx.ui.notify(
						`Reviewer: ${cur.label} (${cur.spec || "current"}) | Presets: ${presetNames} | Or pass provider/model-id`,
						"info",
					);
					return;
				}
				criticChoice = next;
				const resolved = getActiveCriticTarget(ctx);
				updateStatus(ctx);
				ctx.ui.notify(
					`Critic reviewer → ${resolved.label} (${resolved.spec || "current"}${resolved.coresident ? ", co-resident" : ""})`,
					"info",
				);
				return;
			}
			if (sub === "rounds") {
				const raw = rest[0]?.trim();
				if (!raw) {
					ctx.ui.notify(`Critic max rounds per turn: ${maxRounds} (usage: /critic rounds 1|2)`, "info");
					return;
				}
				const n = Number.parseInt(raw, 10);
				if (!Number.isFinite(n) || n < 1 || n > 2) {
					ctx.ui.notify("Invalid rounds value. Use `/critic rounds 1` or `/critic rounds 2`.", "warning");
					return;
				}
				maxRounds = n;
				updateStatus(ctx);
				ctx.ui.notify(`Critic max rounds per turn → ${maxRounds}`, "info");
				return;
			}
			if (sub === "turns" || sub === "max-turns") {
				const raw = rest[0]?.trim();
				if (!raw) {
					ctx.ui.notify(
						`Critic max turns per review: ${maxCriticTurns} (usage: /critic turns <${MIN_CRITIC_TURNS}-${MAX_CRITIC_TURNS_LIMIT}|default>)`,
						"info",
					);
					return;
				}
				if (raw.toLowerCase() === "default" || raw.toLowerCase() === "reset") {
					maxCriticTurns = criticConfig.maxTurns;
					updateStatus(ctx);
					ctx.ui.notify(`Critic max turns per review → ${maxCriticTurns} (default)`, "info");
					return;
				}
				const n = parseTurnsLimit(raw);
				if (n === null) {
					ctx.ui.notify(
						`Invalid turns value. Use \`/critic turns <${MIN_CRITIC_TURNS}-${MAX_CRITIC_TURNS_LIMIT}>\` or \`/critic turns default\`.`,
						"warning",
					);
					return;
				}
				maxCriticTurns = n;
				updateStatus(ctx);
				ctx.ui.notify(`Critic max turns per review → ${maxCriticTurns}`, "info");
				return;
			}
			if (sub === "stop") {
				if (activeAbort) {
					const kind = activeKind || "subprocess";
					const shouldUnload = Boolean(activeModelSpec) && !isCoresidentModelSpec(activeModelSpec);
					const unloaded = await cancelActiveWork({ unload: shouldUnload });
					updateStatus(ctx);
					ctx.ui.notify(
						unloaded
							? `Cancelled active ${kind} and unloaded model from Switchboard.`
							: `Cancelled active ${kind}.`,
						"info",
					);
				} else {
					ctx.ui.notify("No Critic or Deep Plan subprocess is running.", "info");
				}
				return;
			}
			if (sub === "unload") {
				const target = getActiveCriticTarget(ctx);
				const specToUnload = activeModelSpec || target.spec;
				if (activeAbort) {
					await cancelActiveWork({ unload: true });
				}
				if (!criticConfig.switchboardUrl) {
					updateStatus(ctx);
					ctx.ui.notify("No switchboard.url configured in fresh-critic.json.", "info");
					return;
				}
				const unloaded = specToUnload ? await unloadSwitchboardModel(specToUnload) : false;
				updateStatus(ctx);
				ctx.ui.notify(
					unloaded
						? `Unloaded ${specToUnload} from Switchboard (${criticConfig.switchboardUrl}).`
						: `No active reviewer unloaded (${specToUnload || "none"} may already be idle).`,
					"info",
				);
				return;
			}
			if (sub === "now" || sub === "deep") {
				let thinkingOverride: string | undefined;
				let maxTurnsOverride: number | undefined;
				const targets: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const tok = rest[i];
					if (tok === "--high") {
						thinkingOverride = "high";
					} else if (tok === "--low") {
						thinkingOverride = "low";
					} else if (tok === "--medium") {
						thinkingOverride = "medium";
					} else if (tok === "--turns" || tok.startsWith("--turns=")) {
						const rawVal = tok === "--turns" ? rest[++i] : tok.slice("--turns=".length);
						const parsed = parseTurnsLimit(rawVal);
						if (parsed === null) {
							ctx.ui.notify(
								`Invalid --turns value. Use an integer between ${MIN_CRITIC_TURNS} and ${MAX_CRITIC_TURNS_LIMIT}.`,
								"warning",
							);
							return;
						}
						maxTurnsOverride = parsed;
					} else {
						targets.push(tok);
					}
				}
				const diff = computeWorkspaceDiff(
					ctx.cwd,
					preSnapshot,
					touchedFiles,
					targets.length > 0 ? targets : undefined,
				);
				const promptText =
					targets.length > 0
						? `Audit ${targets.join(", ")} for real bugs, subtle edge cases, security/auth flaws, and state/concurrency issues.`
						: currentUserPrompt || "Review the current workspace changes for real bugs, edge cases, and spec violations.";
				launchBackgroundCritic(ctx, diff, promptText, lastAssistantText, {
					deep: sub === "deep",
					thinkingOverride,
					maxTurnsOverride,
					manual: true,
				});
				return;
			}
			const target = getActiveCriticTarget(ctx);
			const openTodos = getOpenTodos(ctx);
			const state = activeAbort
				? `${activeKind || "reviewing"}…`
				: deferredForTodos && openTodos.length > 0
					? `${mode} (deferred: ${openTodos.length} open todo${openTodos.length === 1 ? "" : "s"})`
					: mode;
			const lastLine = lastResult
				? `Last: ${lastResult.verdict}${lastResult.reviewer ? ` [${lastResult.reviewer}]` : ""} (${fmtSecs(lastResult.elapsedMs)}, ${lastResult.turns}t)`
				: "Last: none";
			ctx.ui.notify(
				`Critic: ${state} | Reviewer: ${target.label} (${target.spec || "current"}) | Rounds: ${maxRounds} | Turns: ${maxCriticTurns} | ${lastLine} | /critic [auto|always|off|model|rounds|turns|now|deep|stop|unload|reload]`,
				"info",
			);
		},
	});

	pi.registerCommand("deep-plan", {
		description: "Deep Architect: /deep-plan [--go] <task>",
		handler: async (args, ctx) => {
			let raw = (args || "").trim();
			let autoExecute = false;
			if (raw === "--go" || raw.startsWith("--go ")) {
				autoExecute = true;
				raw = raw.slice(4).trim();
			}
			if (!raw) {
				ctx.ui.notify("Usage: /deep-plan [--go] <task description>", "info");
				return;
			}
			launchDeepPlan(ctx, raw, autoExecute);
		},
	});
}
