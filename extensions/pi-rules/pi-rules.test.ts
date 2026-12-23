import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerPiRules from "./index.ts";

interface HandlerMap {
	[event: string]: Array<(event: any, ctx: any) => unknown>;
}

function createHarness(cwd: string, options: { trusted?: boolean; model?: any; confirmTrust?: boolean } = {}) {
	const handlers: HandlerMap = {};
	const messages: any[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const widgets = new Map<string, string[] | undefined>();
	const renderers = new Map<string, unknown>();
	const entries: any[] = [];
	const sendOptions: any[] = [];
	const steeringMessages: any[] = [];
	const nextTurnMessages: any[] = [];
	const triggeredTurns: any[] = [];
	let streaming = false;
	let pendingMessages = false;
	let confirmations = 0;
	const busHandlers = new Map<string, Set<(data: unknown) => unknown>>();

	const sessionManager = {
		getBranch: () => entries,
	};
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		model: options.model ?? { provider: "openai", id: "gpt-5" },
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			setWidget(key: string, content: string[] | undefined) {
				widgets.set(key, content);
			},
			setStatus() {},
			confirm: async () => {
				confirmations++;
				return options.confirmTrust ?? true;
			},
		},
		isProjectTrusted: () => options.trusted ?? false,
		isIdle: () => !streaming,
		hasPendingMessages: () => pendingMessages,
		sessionManager,
	};

	function deliverMessage(message: any) {
		messages.push(message);
		entries.push({ type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details, id: `entry-${entries.length}`, parentId: entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() });
	}

	const api = {
		on(event: string, handler: (event: any, ctx: any) => unknown) {
			(handlers[event] ??= []).push(handler);
			return () => {
				handlers[event] = (handlers[event] ?? []).filter((candidate) => candidate !== handler);
			};
		},
		registerMessageRenderer(type: string, renderer: unknown) {
			renderers.set(type, renderer);
		},
		registerEntryRenderer() {},
		sendMessage(message: any, options?: any) {
			sendOptions.push(options);
			if (!streaming && options?.triggerTurn !== false) triggeredTurns.push(message);
			if (options?.deliverAs === "nextTurn") {
				nextTurnMessages.push(message);
			} else if (streaming) {
				steeringMessages.push(message);
			} else {
				deliverMessage(message);
			}
		},
		appendEntry(type: string, data: unknown) {
			entries.push({ type: "custom", customType: type, data });
		},
		registerCommand() {},
		registerShortcut() {},
		registerFlag() {},
		getFlag() {},
		registerTool() {},
		registerMarkdownTransformer() {},
		registerToolRenderer() {},
		appendUsage() {},
		getSettings: () => ({}),
		registerMcpServer() {},
		unregisterMcpServer() {},
		getMcpServers: () => [],
		registerVirtualModel() {},
		unregisterVirtualModel() {},
		sendUserMessage() {},
		setSessionName() {},
		getSessionName() {},
		setLabel() {},
		exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false, truncated: false }),
		getActiveTools: () => [],
		getAllTools: () => [],
		getCommands: () => [],
		setActiveTools() {},
		setModel: async () => true,
		getThinkingLevel: () => "off",
		setThinkingLevel() {},
		registerProvider() {},
		unregisterProvider() {},
		// Same observable behaviour as Pi's bus: emit reaches handlers synchronously, up to their first await.
		events: {
			on(channel: string, handler: (data: unknown) => unknown) {
				const handlers = busHandlers.get(channel) ?? new Set();
				busHandlers.set(channel, handlers);
				handlers.add(handler);
				return () => { handlers.delete(handler); };
			},
			emit(channel: string, data: unknown) {
				for (const handler of [...(busHandlers.get(channel) ?? [])]) {
					try { void Promise.resolve(handler(data)).catch(() => {}); } catch { /* Pi reports handler errors without failing the emitter */ }
				}
			},
		},
	} satisfies ExtensionAPI;

	return {
		api,
		ctx,
		messages,
		notifications,
		renderers,
		entries,
		widgets,
		sendOptions,
		nextTurnMessages,
		steeringMessages,
		triggeredTurns,
		confirmations,
		handlers,
		setStreaming(value: boolean) { streaming = value; },
		setPendingMessages(value: boolean) { pendingMessages = value; },
		deliverSteering() {
			if (steeringMessages.length > 0) deliverMessage(steeringMessages.shift());
		},
	};
}

async function dispatch(harness: ReturnType<typeof createHarness>, event: string, payload: any) {
	if (event === "agent_start" || event === "tool_result" || event === "turn_end") harness.setStreaming(true);
	if (event === "model_select") harness.ctx.model = payload.model;
	for (const handler of harness.handlers[event] ?? []) {
		const result = await handler(payload, harness.ctx);
		const message = (result as { message?: any } | undefined)?.message;
		if (event === "before_agent_start" && message) deliverHarnessMessage(harness, message);
	}
	if (event === "session_start") {
		// Pi emits resources_discover once every session_start handler has completed.
		await dispatch(harness, "resources_discover", { type: "resources_discover", cwd: harness.ctx.cwd, reason: payload.reason === "reload" ? "reload" : "startup" });
	}
	if (event === "turn_end") {
		harness.deliverSteering();
		harness.setStreaming(false);
	}
}

function deliverHarnessMessage(harness: ReturnType<typeof createHarness>, message: any): void {
	harness.messages.push(message);
	harness.entries.push({ type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details, id: `entry-${harness.entries.length}`, parentId: harness.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString() });
}

test("loads and activates an unconditional user Rule at session startup", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "editor.md"), "Prefer the editor tool.");

	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	assert.equal(harness.messages.length, 0);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/editor.md"]);
	assert.ok(harness.renderers.has("pi-rules"));
	assert.equal(harness.notifications.at(-1)?.type, "info");
	assert.equal(harness.triggeredTurns.length, 0);

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].content, /<system-reminder>/);
	assert.match(harness.messages[0].content, new RegExp(`Contents of ${join(rulesDir, "editor.md")}:`));
	assert.match(harness.messages[0].content, /Prefer the editor tool\./);
	assert.equal(harness.messages[0].display, true);
	assert.equal(harness.widgets.get("pi-rules"), undefined);
});

test("commits all pending Rules before the first provider call of an extension-started turn", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always use the project conventions.");
	writeFileSync(join(rulesDir, "model.md"), "---\nmodels: openai/gpt-*\n---\nUse model guidance.");

	const harness = createHarness(homeDir, { model: { provider: "openai", id: "gpt-5" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/always.md", "Loaded .pi/agent/rules/model.md"]);

	await dispatch(harness, "agent_start", { type: "agent_start" });
	assert.equal(harness.messages.length, 0);
	harness.deliverSteering();

	assert.match(harness.messages.map((message) => message.content).join("\n"), /Always use the project conventions\.[\s\S]*Use model guidance\./);
	assert.equal(harness.steeringMessages.length, 0, "Rules must not remain queued for an extra model turn");
	assert.equal(harness.triggeredTurns.length, 0);
	assert.equal(harness.widgets.get("pi-rules"), undefined);
	const renderer = harness.renderers.get("pi-rules") as any;
	assert.deepEqual(renderer(harness.messages[0], { outputPad: 0 }, {
		fg: (_color: string, value: string) => value, bold: (value: string) => value,
	}).render(80), ["Loaded .pi/agent/rules/always.md", "Loaded .pi/agent/rules/model.md"]);

	harness.setStreaming(false);
	await dispatch(harness, "session_start", { type: "session_start", reason: "resume" });
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "continue" });
	assert.equal(harness.messages.length, 1, "Resumed batches deduplicate every committed Rule");
});

test("real Pi delivers all pending Rules in one provider call for an extension-started turn", { timeout: 15_000 }, async () => {
	// Resolve Pi's own installed AI dependency rather than adding a second copy.
	const searchPaths = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve.paths("@earendil-works/pi-ai") ?? [];
	const fauxPath = searchPaths.map((path) => join(path, "@earendil-works/pi-ai/dist/providers/faux.js")).find(existsSync);
	assert.ok(fauxPath, "Pi's AI dependency must be installed");
	const { fauxProvider, fauxAssistantMessage } = await import(pathToFileURL(fauxPath).href);
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-sdk-"));
	const agentDir = join(homeDir, ".pi", "agent");
	const rulesDir = join(agentDir, "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always use the project conventions.");
	writeFileSync(join(rulesDir, "faux.md"), "---\nmodels: faux/model-a\n---\nUse model guidance.");
	const faux = fauxProvider({ models: [{ id: "model-a" }], tokensPerSecond: Infinity });
	const contexts: string[] = [];
	faux.setResponses([(context: any) => {
		contexts.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("Done.");
	}, fauxAssistantMessage("Unexpected extra turn.")]);
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const errors: unknown[] = [];
	const resourceLoader = new DefaultResourceLoader({
		cwd: homeDir, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		agentsFilesOverride: () => ({ agentsFiles: [] }),
		extensionFactories: [
			(pi) => registerPiRules(pi, { homeDir }),
			(pi) => pi.registerCommand("kickoff", {
				description: "Start a turn without user prompt submission",
				handler: async () => { pi.sendMessage({ customType: "kickoff", content: "Begin.", display: true }, { triggerTurn: true }); },
			}),
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: homeDir, agentDir, modelRuntime, model: faux.getModel(),
		resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(homeDir), tools: [],
	});
	try {
		await session.bindExtensions({ onError: (error) => errors.push(error) });
		assert.equal(session.messages.filter((message) => message.role === "custom").length, 0);
		// The command returns before the turn it triggered begins, so wait for that turn's end rather than for idleness.
		const turnEnded = new Promise<void>((resolve) => {
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "agent_end") { unsubscribe(); resolve(); }
			});
		});
		await session.prompt("/kickoff");
		await turnEnded;
		assert.deepEqual(errors, []);
		assert.equal(faux.state.callCount, 1, "Pending Rules must not cause an extra provider call");
		assert.match(contexts[0], /Always use the project conventions\.[\s\S]*Use model guidance\./);
		const committed = session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === "pi-rules");
		assert.equal(committed.length, 1);
		assert.ok(committed[0].type === "custom_message");
		assert.match(String(committed[0].content), /Always use the project conventions\.[\s\S]*Use model guidance\./);
	} finally {
		session.dispose();
	}
});

test("commits restored Rules before a queued continuation after threshold compaction", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always use the project conventions.");
	writeFileSync(join(rulesDir, "model.md"), "---\nmodels: openai/gpt-*\n---\nUse model guidance.");

	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	harness.setStreaming(true);
	harness.setPendingMessages(true);
	await dispatch(harness, "session_compact", { type: "session_compact", willRetry: false });

	assert.equal(harness.messages.length, 0);
	harness.deliverSteering();
	assert.match(harness.messages[0].content, /Always use the project conventions\.[\s\S]*Use model guidance\./);
	assert.equal(harness.steeringMessages.length, 0);
	assert.deepEqual(harness.sendOptions, [{ deliverAs: "steer" }]);
});

test("keeps model-gated Rules provisional until the submitted prompt", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "codex.md"), "---\nmodels: openai-codex/**\n---\nUse Codex guidance.");

	const harness = createHarness(homeDir, { model: { provider: "openai-codex", id: "gpt-5" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	assert.equal(harness.messages.length, 0);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/codex.md"]);

	await dispatch(harness, "model_select", { model: { provider: "anthropic", id: "claude-opus" } });
	assert.equal(harness.messages.length, 0);
	assert.equal(harness.entries.length, 0);
	assert.equal(harness.widgets.get("pi-rules"), undefined);

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.equal(harness.messages.length, 0);
	assert.equal(harness.entries.length, 0);
});

test("commits only the currently matching provisional Rules once at prompt submission", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "codex.md"), "---\nmodels: openai-codex/**\n---\nUse Codex guidance.");

	const harness = createHarness(homeDir, { model: { provider: "openai-codex", id: "gpt-5" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "model_select", { model: { provider: "anthropic", id: "claude-opus" } });
	await dispatch(harness, "model_select", { model: { provider: "openai-codex", id: "gpt-5" } });

	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.entries.length, 1);
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["codex.md"]);
	assert.equal(harness.widgets.get("pi-rules"), undefined);

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "again" });
	assert.equal(harness.messages.length, 1);
});

test("does not withdraw Rules committed before the last assistant message", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always keep this guidance.");
	writeFileSync(join(rulesDir, "codex.md"), "---\nmodels: openai-codex/**\n---\nUse Codex guidance.");

	const harness = createHarness(homeDir, { model: { provider: "anthropic", id: "claude-opus" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	harness.entries.push({ type: "message", message: { role: "assistant" } });

	await dispatch(harness, "model_select", { model: { provider: "openai-codex", id: "gpt-5" } });
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/codex.md"]);
	await dispatch(harness, "model_select", { model: { provider: "anthropic", id: "claude-opus" } });
	assert.equal(harness.widgets.get("pi-rules"), undefined);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "continue" });

	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["always.md"]);
});

test("discovers trusted project Rules recursively with deterministic precedence and collision-before-condition resolution", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project", "packages", "app");
	const projectRules = join(homeDir, "project", ".pi", "rules");
	const ancestorRules = join(homeDir, "project", "packages", ".claude", "rules");
	const userRules = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(projectRules, { recursive: true });
	mkdirSync(join(ancestorRules, "nested"), { recursive: true });
	mkdirSync(userRules, { recursive: true });
	writeFileSync(join(projectRules, "same.md"), "project wins");
	writeFileSync(join(userRules, "same.md"), "user loses");
	writeFileSync(join(projectRules, "conditional.md"), "---\nos: windows\n---\nproject condition does not match");
	writeFileSync(join(userRules, "conditional.md"), "user fallback must not activate");
	writeFileSync(join(ancestorRules, "nested/ancestor.md"), "ancestor rule");
	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	assert.equal(harness.messages.length, 0);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded ../.claude/rules/nested/ancestor.md", "Loaded ../../.pi/rules/same.md"]);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["nested/ancestor.md", "same.md"]);
	assert.match(harness.messages.find((message) => message.details.identity === "same.md").content, /project wins/);
	assert.ok(!harness.messages.some((message) => message.content.includes("fallback")));
});

test("parses scalar and list conditions, canonicalizes OS/model matches, and strips non-code metadata", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(
		join(rulesDir, "selected.md"),
		"---\nos: macos\nmodels:\n- openai/gpt-5*\ndescription: >\n  shared metadata\nunknown: [true, 42]\n---\n<!-- remove this -->\nKeep this instruction.\n\n```ts\n<!-- preserve this code comment -->\n```",
	);
	writeFileSync(join(rulesDir, "wrong-os.md"), "---\nos: windows\n---\nwrong OS");
	writeFileSync(join(rulesDir, "wrong-model.md"), "---\nmodels: anthropic/**\n---\nwrong model");
	writeFileSync(join(rulesDir, "invalid.md"), "---\npaths: []\n---\ninvalid");
	writeFileSync(join(rulesDir, "empty.md"), "<!-- only a comment -->");
	writeFileSync(join(rulesDir, "malformed.md"), "---\npaths: [\n---\nmalformed");
	writeFileSync(join(rulesDir, "invalid-type.md"), "---\npaths: 42\n---\ninvalid type");
	writeFileSync(join(rulesDir, "invalid-os.md"), "---\nos: mac\n---\ninvalid OS");
	writeFileSync(join(rulesDir, "empty-os.md"), "---\nos: []\n---\nempty list");
	writeFileSync(join(rulesDir, "invalid-glob.md"), "---\npaths: '['\n---\ninvalid glob");
	writeFileSync(join(rulesDir, "invalid-brace.md"), "---\npaths: 'src/{*.ts,}'\n---\ninvalid brace");

	const harness = createHarness(homeDir, { model: { provider: "openai", id: "gpt-5-mini" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].content, /Keep this instruction/);
	assert.match(harness.messages[0].content, /preserve this code comment/);
	assert.doesNotMatch(harness.messages[0].content, /remove this/);
	assert.equal(harness.notifications.filter((notification) => notification.type === "warning").length, 8);
});

test("activates path Rules only after successful matching reads", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "source.md"), "---\npaths:\n  - src/{*.ts,*.tsx}\n---\nUse TypeScript conventions.");

	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(harness.messages.length, 0);

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/FILE.TS" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.equal(harness.messages.length, 1);
	assert.equal(harness.widgets.get("pi-rules"), undefined);
	assert.deepEqual(harness.sendOptions, [{ deliverAs: "steer" }]);
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/deep/file.ts" }, isError: false });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/failed.ts" }, isError: true });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "bash", input: { command: "cat src/other.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.equal(harness.messages.length, 1);
});

test("drops a provisional path Rule when its model stops matching before commit", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "codex.md"), "---\npaths: '*.ts'\nmodels: openai-codex/**\n---\nUse Codex TypeScript guidance.");

	const harness = createHarness(cwd, { trusted: true, model: { provider: "openai-codex", id: "gpt-5" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "file.ts" }, isError: false });
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/rules/codex.md"]);

	await dispatch(harness, "model_select", { model: { provider: "anthropic", id: "claude-opus" } });
	assert.equal(harness.widgets.get("pi-rules"), undefined);
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.equal(harness.messages.length, 0);
});

test("matches ignore path semantics across separators, depth, terminal directories, and bases", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const project = join(homeDir, "project");
	const cwd = join(project, "packages", "app");
	const rulesDir = join(cwd, ".pi", "rules");
	const outside = join(project, "src", "outside.ts");
	mkdirSync(rulesDir, { recursive: true });
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(outside, "outside");
	writeFileSync(join(rulesDir, "a-basename.md"), "---\npaths: '*.ts'\n---\nbasename");
	writeFileSync(join(rulesDir, "b-direct.md"), "---\npaths: 'src/*.ts'\n---\ndirect child");
	writeFileSync(join(rulesDir, "c-terminal.md"), "---\npaths: 'docs/**'\n---\ndocs tree");
	writeFileSync(join(rulesDir, "d-windows.md"), "---\nos: windows\npaths: 'win/*.ps1'\n---\nWindows");

	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "win32" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src\\deep\\file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["a-basename.md"]);
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "other\\docs\\guide.md" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["a-basename.md"]);

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src\\file.TS" }, isError: false });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "docs\\nested\\guide.md" }, isError: false });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: outside }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.flatMap((message) => (message.details.rules ?? [message.details]).map((rule: any) => rule.identity)), ["a-basename.md", "b-direct.md", "c-terminal.md"]);

	const windowsHarness = createHarness(cwd, { trusted: true });
	registerPiRules(windowsHarness.api, { homeDir, platform: "darwin" });
	await dispatch(windowsHarness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(windowsHarness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "win\\SETUP.PS1" }, isError: false });
	await dispatch(windowsHarness, "turn_end", { type: "turn_end" });
	assert.equal(windowsHarness.messages.length, 0);

	const injectedWindowsHarness = createHarness(cwd, { trusted: true });
	registerPiRules(injectedWindowsHarness.api, { homeDir, platform: "win32" });
	await dispatch(injectedWindowsHarness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(injectedWindowsHarness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "win\\SETUP.PS1" }, isError: false });
	await dispatch(injectedWindowsHarness, "turn_end", { type: "turn_end" });
	assert.deepEqual(injectedWindowsHarness.messages.map((message) => message.details.identity), ["d-windows.md"]);
	assert.match(injectedWindowsHarness.messages[0].content, /Contents of .*d-windows\.md:/);
});

test("gates project discovery by trust, follows symlinks, and gives Pi-native sources equal-scope precedence", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const piRules = join(cwd, ".pi", "rules");
	const claudeRules = join(cwd, ".claude", "rules");
	const externalRules = join(homeDir, "shared-rules");
	const userPiRules = join(homeDir, ".pi", "agent", "rules");
	const userClaudeRules = join(homeDir, ".claude", "rules");
	mkdirSync(piRules, { recursive: true });
	mkdirSync(claudeRules, { recursive: true });
	mkdirSync(externalRules, { recursive: true });
	mkdirSync(userPiRules, { recursive: true });
	mkdirSync(userClaudeRules, { recursive: true });
	mkdirSync(join(claudeRules, "shared"), { recursive: true });
	writeFileSync(join(externalRules, "shared.md"), "symlinked Pi rule");
	symlinkSync(externalRules, join(piRules, "shared"), "dir");
	writeFileSync(join(claudeRules, "shared/shared.md"), "Claude collision loses");
	writeFileSync(join(userPiRules, "user.md"), "user rule");
	writeFileSync(join(userClaudeRules, "user.md"), "Claude user collision loses");

	const trust = { trusted: false };
	const harness = createHarness(cwd, trust);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(harness.messages.length, 0);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded ../.pi/agent/rules/user.md"]);

	trust.trusted = true;
	await dispatch(harness, "session_start", { type: "session_start", reason: "reload" });
	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["shared/shared.md", "user.md"]);
	assert.match(harness.messages.find((message) => message.details.identity === "shared/shared.md").content, /symlinked Pi rule/);
});

test("derives deduplication from the active branch and compaction epoch", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always keep this guidance.");
	writeFileSync(join(rulesDir, "source.md"), "---\npaths: '*.ts'\n---\nUse TypeScript guidance.");

	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["always.md"]);
	assert.equal(harness.entries[0]?.type, "custom_message");
	await dispatch(harness, "session_start", { type: "session_start", reason: "resume" });
	assert.equal(harness.messages.length, 1);

	await dispatch(harness, "model_select", { model: { provider: "openai", id: "gpt-5" } });
	assert.equal(harness.messages.length, 1);
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["always.md", "source.md"]);

	harness.entries.push({ type: "compaction", id: `compaction-${harness.entries.length}`, parentId: harness.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), summary: "summary", firstKeptEntryId: "first", tokensBefore: 1 });
	await dispatch(harness, "session_compact", { type: "session_compact", willRetry: true });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["always.md", "source.md", "always.md"]);

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["always.md", "source.md", "always.md", "source.md"]);

	harness.entries.splice(0, harness.entries.length);
	await dispatch(harness, "session_tree", { type: "session_tree", newLeafId: "branch", oldLeafId: "old" });
	assert.equal(harness.messages.length, 4);
	await dispatch(harness, "model_select", { model: { provider: "openai", id: "gpt-5" } });
	assert.equal(harness.messages.length, 4);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "continue" });
	assert.equal(harness.messages.length, 5);
});

test("uses the selected model at read time and restores model-only Rules on model changes", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "model-only.md"), "---\nmodels: openai/gpt-*\n---\nUse OpenAI guidance.");
	writeFileSync(join(rulesDir, "model-path.md"), "---\npaths: '*.ts'\nmodels: openai/gpt-*\n---\nUse OpenAI TypeScript guidance.");

	const harness = createHarness(cwd, { trusted: true, model: { provider: "anthropic", id: "claude" } });
	registerPiRules(harness.api, { homeDir, platform: "linux" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(harness.messages.length, 0);

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.equal(harness.messages.length, 0);

	await dispatch(harness, "model_select", { model: { provider: "openai", id: "gpt-5-mini" } });
	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["model-only.md"]);

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["model-only.md", "model-path.md"]);
});

test("classifies WSL as Linux and orders parallel path activations deterministically", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "a.md"), "---\npaths: '*.ts'\nos: linux\n---\nA");
	writeFileSync(join(rulesDir, "b.md"), "---\npaths: '*.ts'\nos: linux\n---\nB");
	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "linux", environment: { WSL_DISTRO_NAME: "Ubuntu" } });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "other.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(harness.messages.flatMap((message) => (message.details.rules ?? [message.details]).map((rule: any) => rule.identity)), ["a.md", "b.md"]);
	assert.equal(harness.steeringMessages.length, 0);
});

test("reload discovers new Rules without revising already activated messages", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	const existingPath = join(rulesDir, "existing.md");
	writeFileSync(existingPath, "old body");
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	writeFileSync(existingPath, "new body");
	writeFileSync(join(rulesDir, "new.md"), "new Rule");
	await dispatch(harness, "session_start", { type: "session_start", reason: "reload" });

	assert.equal(harness.messages.length, 1);
	assert.match(harness.messages[0].content, /old body/);
	assert.doesNotMatch(harness.messages[0].content, /new body/);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/new.md"]);
	assert.match(harness.notifications.at(-1)?.message ?? "", /discovered 2, pending 1, rejected 0/);

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "continue" });
	assert.equal(harness.messages.length, 2);
	assert.match(harness.messages[1].content, /new Rule/);

	const renderer = harness.renderers.get("pi-rules") as any;
	const component = renderer(harness.messages[1], { outputPad: 0 }, { fg: (_color: string, value: string) => value, bold: (value: string) => value });
	assert.deepEqual(component.render(80), ["Loaded .pi/agent/rules/new.md"]);
});

test("keeps user Rule paths relative to the current working directory under the home directory", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(homeDir, ".claude", "rules");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "typescript.md"), "---\npaths: src/*.ts\n---\nUse TypeScript guidance.");

	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });

	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["typescript.md"]);
	assert.match(harness.notifications.at(-1)?.message ?? "", /discovered 1/);
});

test("expands tilde read paths using the configured home directory", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "notes.md"), "---\npaths: notes/*.md\n---\nKeep notes private.");

	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "~/notes/today.md" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });

	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["notes.md"]);
});

test("uses Pi project trust state without a second Rules prompt", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "project.md"), "Project instructions.");

	const harness = createHarness(cwd, { trusted: false, confirmTrust: false });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });

	assert.equal(harness.messages.length, 0);
	assert.equal(harness.confirmations, 0);
});

test("refreshes project Rules when trust is granted without a reload", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "source.md"), "---\npaths: src/*.ts\n---\nProject source guidance.");

	const trust = { trusted: false };
	const harness = createHarness(cwd, trust);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	trust.trusted = true;
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "src/file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });

	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["source.md"]);
});

test("keeps model globs provider-aware and case-sensitive", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "single.md"), "---\nmodels: openai/*\n---\nSingle separator.");
	writeFileSync(join(rulesDir, "double.md"), "---\nmodels: openai/**\n---\nProvider family.");
	writeFileSync(join(rulesDir, "case.md"), "---\nmodels: openai/GPT-*\n---\nCase-sensitive.");

	const harness = createHarness(homeDir, { model: { provider: "openai", id: "gpt/5" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["double.md"]);

	await dispatch(harness, "model_select", { model: { provider: "openai", id: "gpt-5" } });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["double.md"]);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "continue" });
	assert.deepEqual(harness.messages.map((message) => message.details.identity), ["double.md", "single.md"]);
});

test("persists path activation during the current streaming turn", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	const rulesDir = join(cwd, ".pi", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "source.md"), "---\npaths: '*.ts'\n---\nStreaming-safe guidance.");

	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "file.ts" }, isError: false });
	assert.equal(harness.messages.length, 0);
	assert.equal(harness.entries.length, 0);
	await dispatch(harness, "turn_end", { type: "turn_end" });

	assert.equal(harness.messages.length, 1);
	assert.equal(harness.entries.at(-1)?.type, "custom_message");
	assert.deepEqual(harness.sendOptions, [{ deliverAs: "steer" }]);
});

test("reconsiders unconditional Rules for a fork session start", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const rulesDir = join(homeDir, ".pi", "agent", "rules");
	mkdirSync(rulesDir, { recursive: true });
	writeFileSync(join(rulesDir, "always.md"), "Always load this Rule.");

	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	harness.entries.splice(0, harness.entries.length);
	await dispatch(harness, "session_start", { type: "session_start", reason: "fork" });

	assert.equal(harness.messages.length, 0);
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.equal(harness.messages.length, 1);
});

// ---- Session filter contract v1 -------------------------------------------------------------------------------------

function writeRules(homeDir: string, rules: Record<string, string>, root = join(".pi", "agent", "rules")): string {
	const rulesDir = join(homeDir, root);
	for (const [identity, body] of Object.entries(rules)) {
		mkdirSync(join(rulesDir, identity, ".."), { recursive: true });
		writeFileSync(join(rulesDir, identity), body);
	}
	return rulesDir;
}

function requestFilter(harness: ReturnType<typeof createHarness>, filter: (identities: readonly string[]) => readonly string[], extra: { contract?: number; owner?: string } = {}) {
	const replies: any[] = [];
	harness.api.events.emit("pi-rules:session-filter", {
		contract: extra.contract ?? 1,
		owner: extra.owner ?? "test-integration",
		filter,
		reply: (reply: unknown) => replies.push(reply),
	});
	return replies;
}

const identitiesOf = (harness: ReturnType<typeof createHarness>): string[] => harness.messages.flatMap((message) =>
	message.details.rules ? message.details.rules.map((rule: { identity: string }) => rule.identity) : [message.details.identity]);

test("a registered session filter narrows startup activation and keeps catalog order", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A", "git/b.md": "B", "c.md": "C" });
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/a.md", "Loaded .pi/agent/rules/c.md", "Loaded .pi/agent/rules/git/b.md"]);

	const replies = requestFilter(harness, (identities) => {
		assert.deepEqual(identities, ["a.md", "c.md", "git/b.md"], "the filter receives the winning normalized identities in catalog order");
		return ["git/b.md", "a.md"];
	});
	assert.deepEqual(replies, [{ status: "accepted", contract: 1 }]);
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded .pi/agent/rules/a.md", "Loaded .pi/agent/rules/git/b.md"], "the selection order never changes activation order");
	assert.match(harness.notifications.at(-1)?.message ?? "", /excluded by session filter 1/);

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(harness), ["a.md", "git/b.md"]);
});

test("an empty filter result means no Rules while no filter keeps all", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A" });
	const none = createHarness(homeDir);
	registerPiRules(none.api, { homeDir, platform: "darwin" });
	await dispatch(none, "session_start", { type: "session_start", reason: "startup" });
	assert.deepEqual(requestFilter(none, () => []), [{ status: "accepted", contract: 1 }]);
	await dispatch(none, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(none), []);
	assert.equal(none.widgets.get("pi-rules"), undefined);

	const all = createHarness(homeDir);
	registerPiRules(all.api, { homeDir, platform: "darwin" });
	await dispatch(all, "session_start", { type: "session_start", reason: "startup" });
	await dispatch(all, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(all), ["a.md"]);
});

test("rejects a second session filter explicitly and keeps the first", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A", "b.md": "B" });
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(requestFilter(harness, () => ["a.md"], { owner: "first" })[0].status, "accepted");
	const [second] = requestFilter(harness, () => ["b.md"], { owner: "second" });
	assert.equal(second.status, "rejected");
	assert.equal(second.reason, "duplicate");
	assert.match(second.message, /first/);
	assert.deepEqual(second.supported, [1]);
	const [third] = requestFilter(harness, () => [], { owner: "third" });
	assert.equal(third.reason, "duplicate");

	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(harness), ["a.md"], "the first registration is intact; filters never chain and the last one never wins");
});

test("registration works before or after pi-rules starts, and no Rule activates in between", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A", "b.md": "B" });

	const early = createHarness(homeDir);
	registerPiRules(early.api, { homeDir, platform: "darwin" });
	const offered: Array<readonly string[]> = [];
	assert.equal(requestFilter(early, (identities) => { offered.push(identities); return ["b.md"]; })[0].status, "accepted", "a request before session_start is accepted");
	assert.deepEqual(offered, [], "the filter is not consulted before there are winners");
	await dispatch(early, "session_start", { type: "session_start", reason: "startup" });
	assert.deepEqual(offered, [["a.md", "b.md"]]);
	await dispatch(early, "before_agent_start", { type: "before_agent_start", prompt: "hello" });

	const late = createHarness(homeDir);
	registerPiRules(late.api, { homeDir, platform: "darwin" });
	await dispatch(late, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(late.messages.length, 0, "startup only makes Rules pending");
	requestFilter(late, () => ["b.md"]);
	await dispatch(late, "before_agent_start", { type: "before_agent_start", prompt: "hello" });

	assert.deepEqual(identitiesOf(early), ["b.md"]);
	assert.deepEqual(identitiesOf(late), ["b.md"]);
});

test("excluded Rules never activate after path reads, model changes, compaction, tree navigation or reload", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	mkdirSync(cwd, { recursive: true });
	writeRules(homeDir, {
		"keep.md": "---\nmodels: openai/gpt-*\n---\nKeep.",
		"private.md": "---\nmodels: openai/gpt-*\n---\nPrivate.",
		"ts.md": "---\npaths: '*.ts'\n---\nTypeScript.",
		"private-ts.md": "---\npaths: '*.ts'\n---\nPrivate TypeScript.",
	});
	const harness = createHarness(cwd, { model: { provider: "anthropic", id: "claude" } });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	const policy = (identities: readonly string[]) => identities.filter((identity) => !identity.startsWith("private"));
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	requestFilter(harness, policy);

	await dispatch(harness, "model_select", { model: { provider: "openai", id: "gpt-5" } });
	assert.deepEqual(harness.widgets.get("pi-rules"), ["Loaded ../.pi/agent/rules/keep.md"]);
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.deepEqual(identitiesOf(harness), ["keep.md", "ts.md"]);

	harness.entries.splice(0, harness.entries.length);
	harness.messages.splice(0, harness.messages.length);
	await dispatch(harness, "session_compact", { type: "session_compact", willRetry: true });
	await dispatch(harness, "session_tree", { type: "session_tree" });
	await dispatch(harness, "tool_result", { type: "tool_result", toolName: "read", input: { path: "file.ts" }, isError: false });
	await dispatch(harness, "turn_end", { type: "turn_end" });
	assert.ok(identitiesOf(harness).every((identity) => !identity.startsWith("private")), "compaction and branch changes only restore selected Rules");
	assert.deepEqual([...new Set(identitiesOf(harness))].sort(), ["keep.md", "ts.md"]);

	// Reload: a new extension instance on the same bus starts clean; the old registration neither leaks nor survives teardown.
	await dispatch(harness, "session_shutdown", { type: "session_shutdown", reason: "reload" });
	harness.messages.splice(0, harness.messages.length);
	harness.entries.splice(0, harness.entries.length);
	for (const event of Object.keys(harness.handlers)) harness.handlers[event] = [];
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "reload" });
	assert.equal(requestFilter(harness, policy)[0].status, "accepted", "the reloaded session accepts its own registration");
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "again" });
	assert.deepEqual(identitiesOf(harness), ["keep.md"]);
});

test("a teardown drops the registration and stops listening", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A" });
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	assert.equal(requestFilter(harness, () => [])[0].status, "accepted");
	await dispatch(harness, "session_shutdown", { type: "session_shutdown", reason: "quit" });
	assert.deepEqual(requestFilter(harness, () => []), [], "a stopped pi-rules does not answer");
});

test("a filter cannot add Rules, reveal lower-priority sources or bypass conditions", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	const cwd = join(homeDir, "project");
	writeRules(homeDir, { "shared.md": "User version.", "windows.md": "---\nos: windows\n---\nWindows only." });
	writeRules(cwd, { "shared.md": "Project version.", "extra.md": "Extra." }, join(".pi", "rules"));
	const harness = createHarness(cwd, { trusted: true });
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	requestFilter(harness, (identities) => {
		assert.deepEqual(identities, ["extra.md", "shared.md", "windows.md"], "collisions are resolved before filtering");
		return ["windows.md", "invented.md", "extra.md"];
	});
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(harness), ["extra.md"], "the dropped project winner does not expose the user Rule and conditions still apply");
});

test("fails closed on an incompatible contract, a throwing filter or an invalid result", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A" });
	const cases: Array<[string, (harness: ReturnType<typeof createHarness>) => any[], RegExp]> = [
		["contract", (harness) => requestFilter(harness, () => ["a.md"], { contract: 2, owner: "future-integration" }), /requires session filter contract v2.*supports v1/],
		["throw", (harness) => requestFilter(harness, () => { throw new Error("boom"); }), /failed \(the filter threw: boom\)/],
		["shape", (harness) => requestFilter(harness, () => "a.md" as never), /array of identity strings/],
	];
	for (const [name, register, message] of cases) {
		const harness = createHarness(homeDir);
		registerPiRules(harness.api, { homeDir, platform: "darwin" });
		await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
		const replies = register(harness);
		if (name === "contract") {
			assert.equal(replies[0].reason, "unsupported-contract");
			assert.deepEqual(replies[0].supported, [1]);
		}
		await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
		assert.deepEqual(identitiesOf(harness), [], `${name}: no Rule may activate`);
		assert.ok(harness.notifications.some((notification) => notification.type === "error" && message.test(notification.message)), `${name}: an actionable error is shown`);
	}
});

test("ignores malformed requests without replying", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A" });
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	await dispatch(harness, "session_start", { type: "session_start", reason: "startup" });
	harness.api.events.emit("pi-rules:session-filter", { contract: 1, filter: () => [] });
	harness.api.events.emit("pi-rules:session-filter", "nope");
	await dispatch(harness, "before_agent_start", { type: "before_agent_start", prompt: "hello" });
	assert.deepEqual(identitiesOf(harness), ["a.md"]);
});

test("real Pi isolates concurrent sessions and honours any extension load order", { timeout: 20_000 }, async () => {
	const searchPaths = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent")).resolve.paths("@earendil-works/pi-ai") ?? [];
	const fauxPath = searchPaths.map((path) => join(path, "@earendil-works/pi-ai/dist/providers/faux.js")).find(existsSync);
	assert.ok(fauxPath, "Pi's AI dependency must be installed");
	const { fauxProvider, fauxAssistantMessage } = await import(pathToFileURL(fauxPath).href);
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-sdk-"));
	const agentDir = join(homeDir, ".pi", "agent");
	writeRules(homeDir, { "one.md": "Rule one.", "two.md": "Rule two.", "nested/one.md": "Nested one." });

	async function run(keep: string[], integrationFirst: boolean) {
		const faux = fauxProvider({ models: [{ id: "model-a" }], tokensPerSecond: Infinity });
		faux.setResponses([fauxAssistantMessage("Done.")]);
		const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
		modelRuntime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const replies: any[] = [];
		const integration = (pi: ExtensionAPI) => {
			pi.on("session_start", () => {
				pi.events.emit("pi-rules:session-filter", { contract: 1, owner: "probe", filter: () => keep, reply: (reply: unknown) => replies.push(reply) });
			});
		};
		const rules = (pi: ExtensionAPI) => registerPiRules(pi, { homeDir });
		const resourceLoader = new DefaultResourceLoader({
			cwd: homeDir, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			agentsFilesOverride: () => ({ agentsFiles: [] }),
			extensionFactories: integrationFirst ? [integration, rules] : [rules, integration],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({ cwd: homeDir, agentDir, modelRuntime, model: faux.getModel(), resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(homeDir), tools: [] });
		const errors: unknown[] = [];
		await session.bindExtensions({ onError: (error) => errors.push(error) });
		return { session, replies, errors, faux };
	}

	const [first, second, third] = await Promise.all([run(["one.md"], true), run(["two.md", "nested/one.md"], false), run([], false)]);
	try {
		for (const { session } of [first, second, third]) await session.prompt("hello");
		const loaded = (session: typeof first.session) => session.sessionManager.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "pi-rules")
			.map((entry) => (entry.type === "custom_message" ? (entry.details as { identity: string }).identity : ""));
		assert.deepEqual(loaded(first.session), ["one.md"]);
		assert.deepEqual(loaded(second.session), ["nested/one.md", "two.md"]);
		assert.deepEqual(loaded(third.session), []);
		for (const result of [first, second, third]) {
			assert.deepEqual(result.errors, []);
			assert.deepEqual(result.replies, [{ status: "accepted", contract: 1 }]);
		}
	} finally {
		for (const { session } of [first, second, third]) session.dispose();
	}
});

test("holds commits until every session_start handler has finished, so an early extension-started turn cannot leak excluded Rules", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "pi-rules-home-"));
	writeRules(homeDir, { "a.md": "A", "b.md": "B" });
	const harness = createHarness(homeDir);
	registerPiRules(harness.api, { homeDir, platform: "darwin" });
	// pi-rules' own session_start has run, another extension starts a turn, the integration has not registered yet.
	for (const handler of harness.handlers.session_start ?? []) await handler({ type: "session_start", reason: "startup" }, harness.ctx);
	await dispatch(harness, "agent_start", { type: "agent_start" });
	harness.deliverSteering();
	assert.deepEqual(identitiesOf(harness), [], "nothing is committed while startup is still in progress");
	harness.setStreaming(false);

	requestFilter(harness, () => ["b.md"]);
	await dispatch(harness, "resources_discover", { type: "resources_discover", cwd: homeDir, reason: "startup" });
	await dispatch(harness, "agent_start", { type: "agent_start" });
	harness.deliverSteering();
	assert.deepEqual(identitiesOf(harness), ["b.md"]);
});
