import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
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
	await cmds.critic.handler("off", ctx);
	await cmds.critic.handler("auto", ctx);

	assert.ok(notices.length >= 6, `${relPath}: expected notices from /critic commands`);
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
console.log("All smoke tests passed.");
