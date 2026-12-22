import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");

async function testExtension(relPath, configPath) {
	const fullPath = path.join(ROOT, relPath);
	if (configPath) {
		process.env.FRESH_CRITIC_CONFIG = configPath;
	} else {
		delete process.env.FRESH_CRITIC_CONFIG;
	}

	const src = fs.readFileSync(fullPath, "utf8");
	const js = stripTypeScriptTypes(src, { mode: "strip" });
	const mod = new vm.SourceTextModule(js, { identifier: `${relPath}:${configPath || "default"}` });

	await mod.link(async (specifier) => {
		if (specifier.startsWith("node:")) {
			const m = await import(specifier);
			const keys = Object.keys(m);
			return new vm.SyntheticModule(keys, function () {
				for (const k of keys) this.setExport(k, m[k]);
			});
		}
		return new vm.SyntheticModule(["Text"], function () {
			this.setExport("Text", class Text {});
		});
	});
	await mod.evaluate();

	const cmds = {};
	const notices = [];
	const statuses = [];
	const fakePi = {
		on() {},
		registerEntryRenderer() {},
		registerMessageRenderer() {},
		registerCommand(name, def) {
			cmds[name] = def;
		},
		getThinkingLevel() {
			return "high";
		},
		sendUserMessage() {},
		sendMessage() {},
	};

	mod.namespace.default(fakePi);
	assert.ok(cmds.critic, `${relPath}: /critic command must register`);
	assert.ok(cmds["deep-plan"], `${relPath}: /deep-plan command must register`);

	const ctx = {
		hasUI: true,
		cwd: ROOT,
		model: { provider: "test", id: "main-model" },
		thinkingLevel: "high",
		ui: {
			setStatus(_k, v) {
				statuses.push(v);
			},
			notify(m) {
				notices.push(m);
			},
			theme: {
				fg(_c, s) {
					return s;
				},
			},
		},
	};

	await cmds.critic.handler("", ctx);
	await cmds.critic.handler("model", ctx);
	await cmds.critic.handler("rounds 2", ctx);
	await cmds.critic.handler("rounds 1", ctx);
	await cmds.critic.handler("turns", ctx);
	assert.match(notices.at(-1), /16/, `${relPath}: default turns should be 16`);
	await cmds.critic.handler("turns 24", ctx);
	assert.match(notices.at(-1), /24/, `${relPath}: /critic turns 24 should confirm 24`);
	assert.match(statuses.at(-1), /,t24\)/, `${relPath}: status should show ,t24`);
	await cmds.critic.handler("turns 0", ctx);
	assert.match(notices.at(-1), /Invalid turns value/, `${relPath}: /critic turns 0 should warn`);
	await cmds.critic.handler("turns 12abc", ctx);
	assert.match(notices.at(-1), /Invalid turns value/, `${relPath}: /critic turns 12abc should warn`);
	await cmds.critic.handler("now --turns bad", ctx);
	assert.match(notices.at(-1), /Invalid --turns value/, `${relPath}: /critic now --turns bad should warn`);
	await cmds.critic.handler("turns default", ctx);
	assert.match(notices.at(-1), /16/, `${relPath}: /critic turns default should reset to 16`);
	await cmds.critic.handler("max-turns 8", ctx);
	assert.match(statuses.at(-1), /,t8\)/, `${relPath}: /critic max-turns 8 should show ,t8`);
	await cmds.critic.handler("reload", ctx);
	assert.match(notices.at(-1), /turns: 16/, `${relPath}: /critic reload should restore turns: 16`);
	await cmds.critic.handler("off", ctx);
	await cmds.critic.handler("auto", ctx);

	assert.ok(notices.length >= 14, `${relPath}: expected notices from /critic commands`);
	assert.match(notices[0], /Turns: 16/, `${relPath}: bare /critic status should include Turns: 16`);
	if (configPath.includes("local-coresident")) {
		assert.match(notices[0], /Muse-30B/, `${relPath}: local config should select Muse-30B`);
		assert.equal(statuses.at(-1), "critic:auto(muse)");
	} else {
		await cmds["deep-plan"].handler("test task", ctx);
		assert.match(notices.at(-1), /No deepModel configured/, `${relPath}: unconfigured deep-plan should warn cleanly`);
		assert.equal(statuses.at(-1), "critic:auto(self)");
	}
	console.log(`PASS ${relPath} (${configPath.includes("local-coresident") ? "local-config" : "zero-config"})`);
}

const localExample = path.join(ROOT, "examples", "fresh-critic.local-coresident.json");
const nonexistent = path.join(ROOT, "examples", "does-not-exist.json");

for (const ext of ["extensions/pi/fresh-critic.ts", "extensions/omp/fresh-critic.ts"]) {
	await testExtension(ext, localExample);
	await testExtension(ext, nonexistent);
}

// Verify OMP todo deferral, baseline preservation across "Continue", and mid-todo manual Fixer prompt
async function testOmpTodoDeferral() {
	process.env.FRESH_CRITIC_CONFIG = localExample;
	const fullPath = path.join(ROOT, "extensions/omp/fresh-critic.ts");
	const src = fs.readFileSync(fullPath, "utf8");
	const js = stripTypeScriptTypes(src, { mode: "strip" });
	const mod = new vm.SourceTextModule(js, { identifier: "extensions/omp/fresh-critic.ts:todo-deferral" });

	await mod.link(async (specifier) => {
		if (specifier.startsWith("node:")) {
			const m = await import(specifier);
			const keys = Object.keys(m);
			return new vm.SyntheticModule(keys, function () {
				for (const k of keys) this.setExport(k, m[k]);
			});
		}
		return new vm.SyntheticModule(["Text"], function () {
			this.setExport("Text", class Text {});
		});
	});
	await mod.evaluate();

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-smoke-todo-"));
	const fakeOmp = path.join(tmpDir, "fake-omp.sh");
	fs.writeFileSync(
		fakeOmp,
		`#!/bin/sh
echo '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"VERDICT: FAIL\\n- a.ts:1 concrete bug"}]}}'
`,
		{ mode: 0o755 },
	);

	const handlers = new Map();
	const cmds = {};
	const notices = [];
	const statuses = [];
	const fixerMsgs = [];
	let branch = [];
	let pendingMessages = false;

	const fakePi = {
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		registerCommand(name, def) {
			cmds[name] = def;
		},
		getThinkingLevel: () => "medium",
		async sendUserMessage(text) {
			fixerMsgs.push(text);
		},
		sendMessage() {},
	};

	mod.namespace.default(fakePi);

	const ctx = {
		hasUI: true,
		cwd: tmpDir,
		model: { provider: "test", id: "main-model" },
		hasPendingMessages: () => pendingMessages,
		sessionManager: { getBranch: () => branch },
		ui: {
			setStatus(_k, v) {
				statuses.push(v);
			},
			notify(m) {
				notices.push(m);
			},
			theme: { fg: (_c, s) => s },
		},
	};
	const emit = async (name, ev) => {
		for (const fn of handlers.get(name) || []) await fn(ev, ctx);
	};

	const prevOmpBin = process.env.OMP_BIN;
	try {
		await emit("before_agent_start", { reason: "prompt", prompt: "Implement milestones 1-3" });
		fs.writeFileSync(path.join(tmpDir, "a.ts"), "export const a = 1;\n");
		await emit("tool_execution_start", { toolName: "write", args: { path: "a.ts" } });

		branch = [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "todo",
					isError: false,
					details: {
						op: "done",
						phases: [
							{
								name: "Milestones",
								tasks: [
									{ content: "Milestone 1", status: "completed" },
									{ content: "Milestone 2", status: "in_progress" },
									{ content: "Milestone 3", status: "pending" },
								],
							},
						],
					},
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "todo",
					isError: false,
					details: { op: "view", phases: [] },
				},
			},
		];

		await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: "Done with 1" } });
		await emit("agent_end", { messages: [], willContinue: false });
		assert.ok(
			notices.some((n) => n.includes("Critic deferred (2 open to-dos remaining)")),
			`Expected todo deferral notice, got: ${JSON.stringify(notices)}`,
		);
		assert.equal(statuses.at(-1), "critic:wait(2 todo)");

		// Manual /critic now while todos remain open should tell Fixer to preserve & continue todos
		process.env.OMP_BIN = fakeOmp;
		await cmds.critic.handler("now", ctx);
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(fixerMsgs.length, 1, "Expected manual FAIL to launch Fixer");
		assert.match(fixerMsgs[0], /Do NOT overwrite or reset the existing to-do list/);
		assert.match(fixerMsgs[0], /Milestone 2/);
		assert.match(fixerMsgs[0], /Milestone 3/);

		// Continuing after deferral preserves earlier file (a.ts) in baseline diff
		await emit("before_agent_start", { reason: "prompt", prompt: fixerMsgs[0] });
		await emit("before_agent_start", { reason: "prompt", prompt: "Continue" });
		fs.writeFileSync(path.join(tmpDir, "b.ts"), "export const b = 2;\n");
		await emit("tool_execution_start", { toolName: "write", args: { path: "b.ts" } });

		branch.push({
			type: "custom",
			customType: "user_todo_edit",
			data: {
				phases: [
					{
						name: "Milestones",
						tasks: [
							{ content: "Milestone 1", status: "completed" },
							{ content: "Milestone 2", status: "completed" },
							{ content: "Milestone 3", status: "completed" },
						],
					},
				],
			},
		});

		notices.length = 0;
		pendingMessages = true;
		await emit("agent_end", { messages: [], willContinue: false });
		assert.equal(notices.length, 0, "Expected critic skip when pending messages exist");
		pendingMessages = false;

		process.env.OMP_BIN = "/usr/bin/true";
		await emit("agent_end", { messages: [], willContinue: false });
		assert.ok(
			notices.some((n) => n.includes("Critic reviewing 2 files")),
			`Expected full-diff review of 2 files after todos close, got: ${JSON.stringify(notices)}`,
		);
		await new Promise((r) => setTimeout(r, 150));
		await emit("session_shutdown", {});
		console.log("PASS extensions/omp/fresh-critic.ts (todo-deferral)");
	} finally {
		if (prevOmpBin === undefined) delete process.env.OMP_BIN;
		else process.env.OMP_BIN = prevOmpBin;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

await testOmpTodoDeferral();

// Verify /critic turns and --turns actually enforce the reviewer subprocess turn limit
async function testTurnLimitControl() {
	process.env.FRESH_CRITIC_CONFIG = localExample;
	const fullPath = path.join(ROOT, "extensions/omp/fresh-critic.ts");
	const src = fs.readFileSync(fullPath, "utf8");
	const js = stripTypeScriptTypes(src, { mode: "strip" });
	const mod = new vm.SourceTextModule(js, { identifier: "extensions/omp/fresh-critic.ts:turn-limit" });

	await mod.link(async (specifier) => {
		if (specifier.startsWith("node:")) {
			const m = await import(specifier);
			const keys = Object.keys(m);
			return new vm.SyntheticModule(keys, function () {
				for (const k of keys) this.setExport(k, m[k]);
			});
		}
		return new vm.SyntheticModule(["Text"], function () {
			this.setExport("Text", class Text {});
		});
	});
	await mod.evaluate();

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-smoke-turns-"));
	const fakeOmp = path.join(tmpDir, "fake-omp-turns.sh");
	fs.writeFileSync(
		fakeOmp,
		`#!/bin/sh
for i in 1 2 3 4 5; do
  echo '{"type":"message_end","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"text","text":"probing turn '$i'"}]}}'
  sleep 0.05
done
`,
		{ mode: 0o755 },
	);

	const handlers = new Map();
	const cmds = {};
	const notices = [];
	const statuses = [];
	const fakePi = {
		on(name, fn) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(fn);
		},
		registerCommand(name, def) {
			cmds[name] = def;
		},
		getThinkingLevel: () => "medium",
		async sendUserMessage() {},
		sendMessage() {},
	};

	mod.namespace.default(fakePi);

	const ctx = {
		hasUI: true,
		cwd: tmpDir,
		model: { provider: "test", id: "main-model" },
		ui: {
			setStatus(_k, v) {
				statuses.push(v);
			},
			notify(m) {
				notices.push(m);
			},
			theme: { fg: (_c, s) => s },
		},
	};
	const emit = async (name, ev) => {
		for (const fn of handlers.get(name) || []) await fn(ev, ctx);
	};

	const prevOmpBin = process.env.OMP_BIN;
	try {
		process.env.OMP_BIN = fakeOmp;
		await cmds.critic.handler("turns 2", ctx);
		notices.length = 0;
		statuses.length = 0;
		await cmds.critic.handler("now", ctx);
		await new Promise((r) => setTimeout(r, 400));
		assert.ok(
			statuses.some((s) => s.includes("(t2/2)")),
			`Expected status to track t2/2, got: ${JSON.stringify(statuses)}`,
		);
		assert.ok(
			notices.some((n) => n.includes("INCOMPLETE") && n.includes("after 2t") && n.includes("hit 2t limit")),
			`Expected INCOMPLETE at 2t limit, got: ${JSON.stringify(notices)}`,
		);

		notices.length = 0;
		statuses.length = 0;
		await cmds.critic.handler("now --turns 3", ctx);
		await new Promise((r) => setTimeout(r, 500));
		assert.ok(
			statuses.some((s) => s.includes("(t3/3)")),
			`Expected one-shot --turns 3 status t3/3, got: ${JSON.stringify(statuses)}`,
		);
		assert.ok(
			notices.some((n) => n.includes("INCOMPLETE") && n.includes("after 3t") && n.includes("hit 3t limit")),
			`Expected INCOMPLETE at 3t limit, got: ${JSON.stringify(notices)}`,
		);

		await emit("session_shutdown", {});
		console.log("PASS extensions/omp/fresh-critic.ts (turn-limit-control)");
	} finally {
		if (prevOmpBin === undefined) delete process.env.OMP_BIN;
		else process.env.OMP_BIN = prevOmpBin;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

await testTurnLimitControl();
console.log("All smoke tests passed.");
