import type { ExtensionAPI, ExtensionContext, ExtensionMode } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_CONFIG,
	classifySettled,
	collapseText,
	isMuted,
	normalizeAgentLabel,
	normalizeConfig,
	normalizeTitleText,
	parseMuteUntil,
	resolveNotifyTitle,
	projectName,
	sessionKey,
	stripPrivateUse,
	type NotifyConfig,
	type NotifyStatus,
} from "./core.ts";
import { resultTitle, TerminalSignals, supportsWindowsTerminalSignals, type ResultIcon } from "./terminal-signals.ts";

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = join(homedir(), ".omp", "agent");
const CONFIG_PATH = join(AGENT_DIR, "notify.json");
const RUNTIME_DIR = join(AGENT_DIR, "notify-runtime");
const SESSION_MAP_DIR = join(RUNTIME_DIR, "sessions");
const LOG_PATH = join(RUNTIME_DIR, "notify.log");
const HELPER_PATH = join(EXTENSION_DIR, "notify-helper.ps1");
const ACTIVATION_PATH = join(EXTENSION_DIR, "activate.exe");
const MAX_LOG_BYTES = 1_000_000;
const DEDUPE_MS = 1_000;
const terminalSignals = new TerminalSignals(
	(value) => process.stdout.write(value),
	supportsWindowsTerminalSignals(),
);
const ASK_PROMPT_EVENT = "rpiv:ask-user:prompt";
const ASK_BLOCKED_EVENT = "rpiv:ask-user:blocked";
const SHARED_BLOCKED_EVENT = "omp-notify:blocked";
const SUBAGENT_CONTROL_EVENT = "subagent:control-event";
const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
const SUBAGENT_FOREGROUND_COMPLETE_EVENT = "subagent:foreground-complete";

type PromptPayload = { questions?: Array<{ question?: unknown }> };
type BlockedPayload = { active?: unknown; summary?: unknown };
type HelperResult = Record<string, unknown> & { ok?: boolean };

type SessionState = {
	ctx: ExtensionContext;
	lastPrompt: string;
	lastStatus?: NotifyStatus;
	lastSentAt: number;
	blockedSources: Set<string>;
	windowHandle?: string;
	resultIcon: ResultIcon;
};

type SessionRuntime = {
	ctx?: ExtensionContext;
	states: Map<string, SessionState>;
	sourceOwners: Map<string, string>;
	warnedErrors: Set<string>;
};

const runtime: SessionRuntime = {
	states: new Map(),
	sourceOwners: new Map(),
	warnedErrors: new Set(),
};

function stateFor(ctx: ExtensionContext): SessionState {
	const key = sessionKey(sessionId(ctx));
	let state = runtime.states.get(key);
	if (!state) {
		state = { ctx, lastPrompt: "", lastSentAt: 0, blockedSources: new Set(), resultIcon: null };
		runtime.states.set(key, state);
	} else {
		state.ctx = ctx;
	}
	return state;
}

async function loadConfig(): Promise<NotifyConfig> {
	try {
		return normalizeConfig(JSON.parse(await readFile(CONFIG_PATH, "utf8")));
	} catch {
		return { ...DEFAULT_CONFIG, enabledModes: [...DEFAULT_CONFIG.enabledModes] };
	}
}

async function saveConfig(config: NotifyConfig): Promise<void> {
	await mkdir(dirname(CONFIG_PATH), { recursive: true });
	const tempPath = `${CONFIG_PATH}.${process.pid}.tmp`;
	await writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	await rename(tempPath, CONFIG_PATH);
}

async function appendLog(sessionId: string, status: string, result: string, errorCode?: string): Promise<void> {
	try {
		await mkdir(RUNTIME_DIR, { recursive: true });
		try {
			if ((await stat(LOG_PATH)).size >= MAX_LOG_BYTES) {
				await rename(LOG_PATH, `${LOG_PATH}.1`).catch(async () => unlink(LOG_PATH).catch(() => undefined));
			}
		} catch {}
		const record = {
			time: new Date().toISOString(),
			session: sessionKey(sessionId),
			status,
			result,
			...(errorCode ? { errorCode } : {}),
		};
		await writeFile(LOG_PATH, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "a", mode: 0o600 });
	} catch {}
}

function notifyOnce(ctx: ExtensionContext, key: string, message: string): void {
	if (runtime.warnedErrors.has(key)) return;
	runtime.warnedErrors.add(key);
	ctx.ui.notify(message, "warning");
}

async function runHelper(pi: ExtensionAPI, ctx: ExtensionContext | undefined, action: string, args: string[] = []): Promise<HelperResult> {
	return terminalSignals.protectTitle(async () => {
		try {
			const result = await pi.exec("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-STA",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		HELPER_PATH,
		"-Action",
		action,
		...args,
			], { timeout: 15_000 });
			if (result.code !== 0) {
				const detail = collapseText(result.stderr || result.stdout, 240) || `exit_${result.code}`;
				throw new Error(detail);
			}
			const output = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
			if (!output) return { ok: true };
			try {
				return JSON.parse(output) as HelperResult;
			} catch {
				throw new Error("invalid_helper_response");
			}
		} finally {
			if (ctx?.mode === "tui" && ctx.hasUI) ctx.ui.setTitle(sessionTitle(pi, ctx, stateFor(ctx).resultIcon));
		}
	});
}

function sessionId(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId() || "ephemeral";
}

function sessionLabel(pi: ExtensionAPI, ctx: ExtensionContext): string {
	return collapseText(pi.getSessionName() || ctx.sessionManager.getSessionName() || "未命名会话", 60);
}

function currentMessages(ctx: ExtensionContext): unknown[] {
	return ctx.sessionManager.getBranch()
		.filter((entry): entry is typeof entry & { type: "message"; message: unknown } => entry.type === "message" && "message" in entry)
		.map((entry) => entry.message);
}

function latestUserText(messages: readonly unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as { role?: unknown; content?: unknown };
		if (message?.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		if (Array.isArray(message.content)) {
			return message.content
				.filter((part): part is { type: string; text: string } => Boolean(part) && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
				.map((part) => part.text)
				.join(" ");
		}
	}
	return "";
}

async function refreshWindowHandle(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	try {
		const result = await runHelper(pi, ctx, "CaptureWindow");
		if (typeof result.windowHandle === "string" && /^\d{1,20}$/.test(result.windowHandle)) {
			stateFor(ctx).windowHandle = result.windowHandle;
		}
	} catch {}
}

async function writeSessionMap(pi: ExtensionAPI, ctx: ExtensionContext, key: string): Promise<void> {
	await mkdir(SESSION_MAP_DIR, { recursive: true });
	const tokens = [pi.getSessionName(), ctx.sessionManager.getSessionName(), projectName(ctx.cwd)]
		.filter((value): value is string => typeof value === "string" && value.trim().length >= 2)
		.map((value) => stripPrivateUse(collapseText(value, 80)))
		.filter((value) => value.length >= 2);
	const windowHandle = stateFor(ctx).windowHandle;
	await writeFile(join(SESSION_MAP_DIR, `${key}.json`), `${JSON.stringify({
		version: 2,
		updatedAt: new Date().toISOString(),
		matchTokens: [...new Set(tokens)],
		...(windowHandle ? { windowHandle } : {}),
	}, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
}

function sessionTitle(pi: ExtensionAPI, ctx: ExtensionContext, icon: ResultIcon): string {
	// Windows Terminal 标题栏同样使用系统字体，Nerd Font 图标会显示为方块。
	const sessionName = stripPrivateUse(collapseText(pi.getSessionName() || ctx.sessionManager.getSessionName(), 120));
	const project = stripPrivateUse(projectName(ctx.cwd));
	const base = sessionName ? `π - ${sessionName} - ${project}` : `π - ${project}`;
	return resultTitle(base, icon);
}

function setResultIcon(pi: ExtensionAPI, ctx: ExtensionContext, icon: ResultIcon): void {
	const state = stateFor(ctx);
	state.resultIcon = icon;
	if (ctx.mode === "tui" && ctx.hasUI) ctx.ui.setTitle(sessionTitle(pi, ctx, icon));
}

async function removeNotification(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const key = sessionKey(sessionId(ctx));
	try {
		await runHelper(pi, ctx, "Remove", ["-SessionKey", key]);
		await appendLog(sessionId(ctx), "clear", "ok");
	} catch (error) {
		await appendLog(sessionId(ctx), "clear", "error", "helper_remove_failed");
		notifyOnce(ctx, "helper_remove_failed", `omp-notify 通知清除失败；运行 /notify doctor 查看诊断。`);
	}
}

async function sendNotification(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	status: NotifyStatus,
	summary: string,
	options: { force?: boolean } = {},
): Promise<boolean> {
	const config = await loadConfig();
	if (!options.force) {
		if (!config.enabled || isMuted(config) || !config.enabledModes.includes(ctx.mode as ExtensionMode)) return false;
		if (process.env.PI_SUBAGENT_CHILD === "1" && status !== "blocked") return false;
	}
	const now = Date.now();
	const state = stateFor(ctx);
	if (!options.force && state.lastStatus === status && now - state.lastSentAt < DEDUPE_MS) return false;
	const id = sessionId(ctx);
	const key = sessionKey(id);
	const body = stripPrivateUse(collapseText(summary, config.summaryLength))
		|| (status === "blocked" ? `${config.agentLabel}正在等待你的输入。` : `${config.agentLabel}已停止运行，等待你的下一步。`);
	// Windows Toast 使用系统字体渲染，会话名与摘要里的 Nerd Font 图标无法显示，先剥离再拼接。
	const subtitle = [sessionLabel(pi, ctx), projectName(ctx.cwd)]
		.map((part) => stripPrivateUse(part))
		.filter(Boolean)
		.join(" · ");
	try {
		if (!stateFor(ctx).windowHandle) await refreshWindowHandle(pi, ctx);
		await writeSessionMap(pi, ctx, key);
		const image = config.image
			? /^https?:\/\//i.test(config.image) ? config.image : resolve(ctx.cwd, config.image)
			: "";
		await runHelper(pi, ctx, "Show", [
			"-Title", resolveNotifyTitle(status, config),
			"-Subtitle", subtitle || config.agentLabel,
			"-Body", body,
			"-SessionKey", key,
			...(state.windowHandle ? ["-WindowHandle", state.windowHandle] : []),
			...(image ? ["-Image", image, "-ImagePlacement", config.imagePlacement] : []),
		]);
		state.lastStatus = status;
		state.lastSentAt = now;
		await appendLog(id, status, "ok");
		return true;
	} catch (error) {
		await appendLog(id, status, "error", "helper_show_failed");
		notifyOnce(ctx, "helper_show_failed", `omp-notify 通知发送失败；运行 /notify doctor 查看诊断。`);
		return false;
	}
}

async function handleBlocked(pi: ExtensionAPI, payload: BlockedPayload, source: string): Promise<void> {
	if (typeof payload?.active !== "boolean") return;
	if (payload.active) {
		const ctx = runtime.ctx;
		if (!ctx) return;
		const config = await loadConfig();
		if (!config.enabledModes.includes(ctx.mode as ExtensionMode)) return;
		const key = sessionKey(sessionId(ctx));
		const previousOwner = runtime.sourceOwners.get(source);
		if (previousOwner && previousOwner !== key) {
			const previousState = runtime.states.get(previousOwner);
			previousState?.blockedSources.delete(source);
			if (previousState?.lastStatus === "blocked" && previousState.blockedSources.size === 0) {
				await removeNotification(pi, previousState.ctx);
				previousState.lastStatus = undefined;
			}
		}
		const state = stateFor(ctx);
		runtime.sourceOwners.set(source, key);
		state.blockedSources.add(source);
		const summary = collapseText(payload.summary, 500) || state.lastPrompt || `${config.agentLabel}正在等待你的输入。`;
		const sent = await sendNotification(pi, ctx, "blocked", summary);
		if (sent) terminalSignals.attention();
		return;
	}

	const owner = runtime.sourceOwners.get(source);
	if (!owner) return;
	runtime.sourceOwners.delete(source);
	const state = runtime.states.get(owner);
	if (!state) return;
	state.blockedSources.delete(source);
	if (state.blockedSources.size === 0) {
		if (state.lastStatus === "blocked") {
			await removeNotification(pi, state.ctx);
			state.lastStatus = undefined;
		}
	}
}

function formatStatus(config: NotifyConfig, doctor?: HelperResult): string {
	const muted = isMuted(config)
		? config.muteUntil === "forever" ? "是（永久）" : `是（至 ${new Date(config.muteUntil!).toLocaleString("zh-CN")}）`
		: "否";
	const installed = doctor?.installed === true ? "是" : "否";
	const verified = doctor?.verified === true ? "是" : "否";
	return [
		`omp-notify：${config.enabled ? "已开启" : "已关闭"}`,
		`完成标题：${resolveNotifyTitle("complete", config)}`,
		`等待标题：${resolveNotifyTitle("blocked", config)}`,
		`未完整标题：${resolveNotifyTitle("incomplete", config)}`,
		`通知图片：${config.image ? `${config.image}（${config.imagePlacement === "logo" ? "图标" : "大图"}）` : "未设置"}`,
		`临时静音：${muted}`,
		`默认模式：${config.enabledModes.join(", ")}`,
		`后端已安装：${installed}`,
		`点击聚焦已验证：${verified}`,
		`最近点击映射：${doctor?.mappingFound === true ? "已找到" : "未找到"}`,
		`最近点击句柄：${doctor?.matchedHandle === true ? "已命中" : "未命中"}`,
		`最近前台确认：${doctor?.foregroundConfirmed === true ? "成功" : "失败"}`,
		`配置：${CONFIG_PATH}`,
	].join("\n");
}

export default function ompNotify(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		runtime.ctx = ctx;
		runtime.states.set(sessionKey(sessionId(ctx)), { ctx, lastPrompt: "", lastSentAt: 0, blockedSources: new Set(), resultIcon: null });
		runtime.warnedErrors.clear();
		if (ctx.mode !== "tui") return;
		const config = await loadConfig();
		if (config.setupHintShown) return;
		try {
			const doctor = await runHelper(pi, ctx, "Doctor", ["-RuntimeDir", RUNTIME_DIR, "-ActivationScript", ACTIVATION_PATH]);
			if (doctor.installed !== true) ctx.ui.notify("omp-notify 尚未安装。运行 /notify setup 完成一次性安装。", "info");
			config.setupHintShown = true;
			await saveConfig(config);
		} catch {
			notifyOnce(ctx, "startup_doctor_failed", "omp-notify 后端检查失败；运行 /notify doctor 查看诊断。");
		}
	});

	pi.on("session_info_changed", async (_event, ctx) => {
		runtime.ctx = ctx;
		await writeSessionMap(pi, ctx, sessionKey(sessionId(ctx))).catch(() => undefined);
		// omp 生成的会话名带 Nerd Font 图标；标题栏不支持时立即用剥离后的标题覆盖。
		if (ctx.mode === "tui" && ctx.hasUI) ctx.ui.setTitle(sessionTitle(pi, ctx, stateFor(ctx).resultIcon));
	});

	pi.on("input", async (event, ctx) => {
		if (event.source === "interactive") setResultIcon(pi, ctx, null);
	});

	pi.on("agent_start", async (_event, ctx) => {
		runtime.ctx = ctx;
		await refreshWindowHandle(pi, ctx);
	});

	// omp 兼容：omp 没有 pi 的 agent_settled，等价的终态事件是 agent_end。
	// willContinue / awaitingAsyncWork 为真时并非真正结束，跳过以免误报。
	pi.on("agent_end", async (event, ctx) => {
		const settleEvent = event as { willContinue?: boolean; awaitingAsyncWork?: boolean };
		if (settleEvent.willContinue || settleEvent.awaitingAsyncWork) return;
		runtime.ctx = ctx;
		const config = await loadConfig();
		if (!config.enabledModes.includes(ctx.mode as ExtensionMode)) return;
		const messages = currentMessages(ctx);
		const result = classifySettled(messages);
		if (result.status === "silent") return;
		const state = stateFor(ctx);
		for (const source of state.blockedSources) runtime.sourceOwners.delete(source);
		state.blockedSources.clear();
		const summary = result.summary || latestUserText(messages);
		const sent = await sendNotification(pi, ctx, result.status, summary);
		if (sent && (result.status === "complete" || result.status === "incomplete")) {
			setResultIcon(pi, ctx, result.status);
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const key = sessionKey(sessionId(ctx));
		const state = stateFor(ctx);
		if (state.lastStatus === "blocked") await removeNotification(pi, ctx);
		setResultIcon(pi, ctx, null);
		for (const source of state.blockedSources) runtime.sourceOwners.delete(source);
		runtime.states.delete(key);
		if (runtime.ctx && sessionKey(sessionId(runtime.ctx)) === key) runtime.ctx = undefined;
	});

	pi.events.on(ASK_PROMPT_EVENT, (data) => {
		const payload = data as PromptPayload;
		if (runtime.ctx) stateFor(runtime.ctx).lastPrompt = collapseText(payload?.questions?.[0]?.question, 500);
	});
	pi.events.on(ASK_BLOCKED_EVENT, (data) => void handleBlocked(pi, data as BlockedPayload, "rpiv"));
	pi.events.on(SHARED_BLOCKED_EVENT, (data) => {
		const payload = data as BlockedPayload & { source?: unknown };
		const source = typeof payload.source === "string" && payload.source.trim() ? `shared:${collapseText(payload.source, 80)}` : "shared:default";
		void handleBlocked(pi, payload, source);
	});
	pi.events.on(SUBAGENT_CONTROL_EVENT, (data) => {
		const payload = data as { reason?: unknown; runId?: unknown; message?: unknown; taskPreview?: unknown };
		if (payload.reason !== "supervisor_request" || typeof payload.runId !== "string") return;
		void handleBlocked(pi, {
			active: true,
			summary: typeof payload.message === "string" ? payload.message : payload.taskPreview,
		}, `subagent:${collapseText(payload.runId, 80)}`);
	});
	const clearSubagentBlock = (data: unknown) => {
		const payload = data as { runId?: unknown; id?: unknown };
		const runId = typeof payload.runId === "string" ? payload.runId : typeof payload.id === "string" ? payload.id : undefined;
		if (runId) void handleBlocked(pi, { active: false }, `subagent:${collapseText(runId, 80)}`);
	};
	pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, clearSubagentBlock);
	pi.events.on(SUBAGENT_FOREGROUND_COMPLETE_EVENT, clearSubagentBlock);

	pi.registerCommand("notify", {
		description: "管理 omp-notify（status/on/off/mute/unmute/label/title/image/setup/uninstall/doctor/test/repair-title）",
		getArgumentCompletions: (prefix) => {
			const values = ["status", "on", "off", "mute 30m", "mute 1h", "mute today", "mute forever", "unmute", "label", "label reset", "title", "title reset", "image", "image off", "setup", "uninstall", "doctor", "test", "repair-title"];
			const matches = values.filter((value) => value.startsWith(prefix.trimStart())).map((value) => ({ value, label: value }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			runtime.ctx = ctx;
			// 只去掉前导空白，保留参数尾部空白供 label 使用。
			const rawArgs = args.replace(/^\s+/, "");
			const [command = "status", ...rest] = rawArgs.trim().split(/\s+/).filter(Boolean);
			const config = await loadConfig();
			switch (command.toLowerCase()) {
				case "status": {
					let doctor: HelperResult | undefined;
					try { doctor = await runHelper(pi, ctx, "Doctor", ["-RuntimeDir", RUNTIME_DIR, "-ActivationScript", ACTIVATION_PATH]); } catch {}
					ctx.ui.notify(formatStatus(config, doctor), "info");
					break;
				}
				case "on":
					config.enabled = true;
					await saveConfig(config);
					ctx.ui.notify("omp-notify 已开启。", "info");
					break;
				case "off":
					config.enabled = false;
					await saveConfig(config);
					await removeNotification(pi, ctx);
					setResultIcon(pi, ctx, null);
					ctx.ui.notify("omp-notify 已关闭。", "info");
					break;
				case "mute": {
					const until = parseMuteUntil(rest.join(" "));
					if (!until) {
						ctx.ui.notify("用法：/notify mute 30m | 1h | today | forever", "warning");
						break;
					}
					config.muteUntil = until === "forever" ? "forever" : until.toISOString();
					await saveConfig(config);
					await removeNotification(pi, ctx);
					ctx.ui.notify(until === "forever" ? "omp-notify 已永久静音；运行 /notify unmute 解除。" : `omp-notify 已静音至 ${until.toLocaleString("zh-CN")}。`, "info");
					break;
				}
				case "unmute":
					config.muteUntil = null;
					await saveConfig(config);
					ctx.ui.notify("omp-notify 静音已解除。", "info");
					break;
				case "label": {
					const value = rawArgs.slice(command.length).replace(/^\s+/, "");
					if (!value) {
						ctx.ui.notify(`当前通知标题前缀：${config.agentLabel}`, "info");
						break;
					}
					if (value.toLowerCase() === "reset") {
						config.agentLabel = DEFAULT_CONFIG.agentLabel;
						await saveConfig(config);
						ctx.ui.notify(`通知标题前缀已恢复为默认：${config.agentLabel}`, "info");
						break;
					}
					const label = normalizeAgentLabel(value);
					config.agentLabel = label;
					await saveConfig(config);
					ctx.ui.notify(`通知标题前缀已设置为：${label}`, "info");
					break;
				}
				case "title": {
					const value = rawArgs.slice(command.length).replace(/^\s+/, "");
					const kindRaw = value.trimStart().split(/\s+/)[0] ?? "";
					const kind = kindRaw.toLowerCase();
					if (!kind) {
						ctx.ui.notify([
							`完成：${resolveNotifyTitle("complete", config)}`,
							`等待输入：${resolveNotifyTitle("blocked", config)}`,
							`未完整：${resolveNotifyTitle("incomplete", config)}`,
						].join("\n"), "info");
						break;
					}
					if (kind === "reset") {
						config.titleComplete = null;
						config.titleBlocked = null;
						config.titleIncomplete = null;
						await saveConfig(config);
						ctx.ui.notify("三个通知标题已恢复为默认拼接。", "info");
						break;
					}
					if (kind !== "complete" && kind !== "blocked" && kind !== "incomplete") {
						ctx.ui.notify("用法：/notify title [complete|blocked|incomplete] [文本|reset] | /notify title reset", "warning");
						break;
					}
					const titleValue = value.slice(kindRaw.length).replace(/^\s+/, "");
					const label = kind === "complete" ? "完成" : kind === "blocked" ? "等待" : "未完整";
					if (titleValue.toLowerCase() === "reset") {
						if (kind === "complete") config.titleComplete = null;
						else if (kind === "blocked") config.titleBlocked = null;
						else config.titleIncomplete = null;
						await saveConfig(config);
						ctx.ui.notify(`已恢复默认${label}标题。`, "info");
						break;
					}
					const title = normalizeTitleText(titleValue);
					if (!title) {
						ctx.ui.notify("标题不能为空。", "warning");
						break;
					}
					if (kind === "complete") config.titleComplete = title;
					else if (kind === "blocked") config.titleBlocked = title;
					else config.titleIncomplete = title;
					await saveConfig(config);
					ctx.ui.notify(`已设置${label}标题：${title}`, "info");
					break;
				}
				case "image": {
					if (rest.length === 0) {
						ctx.ui.notify(`通知图片：${config.image ?? "未设置"}${config.image ? `（${config.imagePlacement === "logo" ? "图标" : "大图"}）` : ""}`, "info");
						break;
					}
					const parts = [...rest];
					const tail = (parts.at(-1) ?? "").toLowerCase();
					let placement = config.imagePlacement;
					if (parts.length > 1 && (tail === "hero" || tail === "logo")) {
						placement = tail;
						parts.pop();
					}
					const value = parts.join(" ").trim();
					if (value.toLowerCase() === "off" || value.toLowerCase() === "reset") {
						config.image = null;
						await saveConfig(config);
						ctx.ui.notify("通知图片已关闭。", "info");
						break;
					}
					if (!value) {
						ctx.ui.notify("用法：/notify image <路径|URL|clipboard> [hero|logo] | /notify image off", "warning");
						break;
					}
					if (/^\[Image #\d+/.test(value)) {
						ctx.ui.notify("这是 omp 的图片占位符，扩展拿不到图片本体。请先把图片复制到剪贴板再用 /notify image clipboard，或直接在 ~/.omp/agent/notify.json 里填写文件路径。", "warning");
						break;
					}
					if (value.toLowerCase() === "clipboard") {
						try {
							const saved = await runHelper(pi, ctx, "SaveClipboardImage", ["-RuntimeDir", RUNTIME_DIR]);
							const savedPath = typeof saved.path === "string" ? saved.path : "";
							if (!savedPath) throw new Error("invalid_helper_response");
							config.image = savedPath;
							config.imagePlacement = placement;
							await saveConfig(config);
							ctx.ui.notify(`已从剪贴板保存图片：${savedPath}`, "info");
						} catch {
							ctx.ui.notify("剪贴板中没有可用图片，或读取失败。", "warning");
						}
						break;
					}
					config.image = value;
					config.imagePlacement = placement;
					await saveConfig(config);
					ctx.ui.notify(`通知图片已设置为：${value}（${placement === "logo" ? "图标" : "大图"}）`, "info");
					break;
				}
				case "setup": {
					if (ctx.mode !== "tui" || !ctx.hasUI) {
						ctx.ui.notify("/notify setup 只能在交互式 TUI 中运行。", "warning");
						break;
					}
					const confirmed = await ctx.ui.confirm(
						"安装 omp-notify",
						"这会在当前用户的 HKCU\\Software\\Classes 注册 omp-notify URI 协议，并允许点击通知后聚焦 Windows Terminal。是否继续？",
					);
					if (!confirmed) break;
					await runHelper(pi, ctx, "Setup", ["-ActivationScript", ACTIVATION_PATH, "-RuntimeDir", RUNTIME_DIR]);
					config.setupHintShown = true;
					await saveConfig(config);
					const sent = await sendNotification(pi, ctx, "blocked", "安装测试：请点击此通知，验证 Windows Terminal 聚焦。", { force: true });
					ctx.ui.notify(sent
						? "通知后端已安装，测试通知已发送。点击后运行 /notify doctor 查看验证结果。"
						: "通知后端已安装，但测试通知发送失败。请运行 /notify doctor。", sent ? "info" : "warning");
					break;
				}
				case "uninstall": {
					if (ctx.mode !== "tui" || !ctx.hasUI) {
						ctx.ui.notify("/notify uninstall 只能在交互式 TUI 中运行。", "warning");
						break;
					}
					const confirmed = await ctx.ui.confirm("卸载 omp-notify", "这会删除当前用户的 omp-notify URI 协议注册和验证状态。是否继续？");
					if (!confirmed) break;
					await runHelper(pi, ctx, "Uninstall", ["-RuntimeDir", RUNTIME_DIR, "-ActivationScript", ACTIVATION_PATH]);
					ctx.ui.notify("omp-notify 后端已卸载；扩展和配置文件仍保留。", "info");
					break;
				}
				case "doctor": {
					try {
						const doctor = await runHelper(pi, ctx, "Doctor", ["-RuntimeDir", RUNTIME_DIR, "-ActivationScript", ACTIVATION_PATH]);
						ctx.ui.notify(`${formatStatus(config, doctor)}\nWindows Terminal 进程：${String(doctor.terminalProcesses ?? 0)}\n最小日志：${LOG_PATH}`, doctor.installed === true ? "info" : "warning");
					} catch (error) {
						ctx.ui.notify(`omp-notify 诊断失败：${collapseText(error instanceof Error ? error.message : String(error), 240)}`, "error");
					}
					break;
				}
				case "test": {
					if (ctx.mode !== "tui" || !ctx.hasUI || process.env.PI_SUBAGENT_CHILD === "1") {
						ctx.ui.notify("/notify test 只能在主 omp 的交互式 TUI 中运行。", "warning");
						break;
					}
					const sent = await sendNotification(pi, ctx, "blocked", "测试通知：点击后应聚焦 Windows Terminal。", { force: true });
					ctx.ui.notify(sent ? "测试通知已发送。" : "测试通知发送失败；请运行 /notify doctor。", sent ? "info" : "warning");
					break;
				}
				case "repair-title": {
					if (ctx.mode !== "tui" || !ctx.hasUI) {
						ctx.ui.notify("/notify repair-title 只能在交互式 TUI 中运行。", "warning");
						break;
					}
					setResultIcon(pi, ctx, null);
					ctx.ui.notify("当前 Terminal 标题已按 omp 默认格式恢复；后续 Helper 调用会按当前未读结果状态自动恢复。", "info");
					break;
				}
				default:
					ctx.ui.notify("未知子命令。可用：status | on | off | mute 30m|1h|today|forever | unmute | label [文本|reset] | title [complete|blocked|incomplete] [文本|reset] | image [路径|URL|clipboard|off] [hero|logo] | setup | uninstall | doctor | test | repair-title", "warning");
			}
		},
	});
}
