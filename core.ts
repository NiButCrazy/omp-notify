import { createHash } from "node:crypto";
import { basename } from "node:path";

export type NotifyStatus = "blocked" | "complete" | "incomplete";

export interface NotifyConfig {
	version: 1;
	enabled: boolean;
	// "forever" 表示永久静音，其余为 ISO 时间戳或 null。
	muteUntil: string | null;
	enabledModes: Array<"tui" | "rpc" | "json" | "print">;
	summaryLength: number;
	setupHintShown: boolean;
	// 通知标题与兜底正文里的主体名称。
	agentLabel: string;
	// 三个状态标题；null 表示回退到 agentLabel 拼接。
	titleComplete: string | null;
	titleBlocked: string | null;
	titleIncomplete: string | null;
	// 通知图片：本地路径或 http(s) URL；null 表示不显示。
	image: string | null;
	imagePlacement: "hero" | "logo";
}

export interface SettledClassification {
	status: "complete" | "incomplete" | "silent";
	summary?: string;
}

export const DEFAULT_CONFIG: NotifyConfig = {
	version: 1,
	enabled: true,
	muteUntil: null,
	enabledModes: ["tui"],
	summaryLength: 120,
	setupHintShown: false,
	agentLabel: "Oh My Pi",
	titleComplete: null,
	titleBlocked: null,
	titleIncomplete: null,
	image: null,
	imagePlacement: "hero",
};

const VALID_MODES = new Set(["tui", "rpc", "json", "print"]);

export function normalizeConfig(value: unknown): NotifyConfig {
	const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
	const modes = Array.isArray(source.enabledModes)
		? source.enabledModes.filter((mode): mode is NotifyConfig["enabledModes"][number] => typeof mode === "string" && VALID_MODES.has(mode))
		: DEFAULT_CONFIG.enabledModes;
	const summaryLength = typeof source.summaryLength === "number" && Number.isInteger(source.summaryLength)
		? Math.min(500, Math.max(20, source.summaryLength))
		: DEFAULT_CONFIG.summaryLength;
	const muteUntil = source.muteUntil === "forever"
		? "forever"
		: typeof source.muteUntil === "string" && !Number.isNaN(Date.parse(source.muteUntil))
			? source.muteUntil
			: null;
	const agentLabel = normalizeAgentLabel(source.agentLabel);
	const image = typeof source.image === "string" ? source.image.trim() : "";
	const titleComplete = normalizeTitleText(source.titleComplete);
	const titleBlocked = normalizeTitleText(source.titleBlocked);
	const titleIncomplete = normalizeTitleText(source.titleIncomplete);
	return {
		version: 1,
		enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CONFIG.enabled,
		muteUntil,
		enabledModes: modes.length > 0 ? modes : DEFAULT_CONFIG.enabledModes,
		summaryLength,
		setupHintShown: typeof source.setupHintShown === "boolean" ? source.setupHintShown : false,
		agentLabel: agentLabel || DEFAULT_CONFIG.agentLabel,
		titleComplete,
		titleBlocked,
		titleIncomplete,
		image: image || null,
		imagePlacement: source.imagePlacement === "logo" ? "logo" : DEFAULT_CONFIG.imagePlacement,
	};
}

export function normalizeAgentLabel(value: unknown): string {
	if (typeof value !== "string") return DEFAULT_CONFIG.agentLabel;
	// 标题模板不自动补空格，这里必须保留用户输入的首尾空白；只移除控制字符并限制长度。
	const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
	const chars = Array.from(cleaned);
	const result = chars.length > 40 ? chars.slice(0, 40).join("") : cleaned;
	return result.trim().length > 0 ? result : DEFAULT_CONFIG.agentLabel;
}

export function normalizeTitleText(value: unknown): string | null {
	if (typeof value !== "string") return null;
	// 标题允许自定义空格，保留首尾空白；空标题回退默认。
	const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
	const chars = Array.from(cleaned);
	const result = chars.length > 80 ? chars.slice(0, 80).join("") : cleaned;
	return result.trim().length > 0 ? result : null;
}

export function resolveNotifyTitle(status: NotifyStatus, config: NotifyConfig): string {
	if (status === "complete") return config.titleComplete ?? `${config.agentLabel}已完成`;
	if (status === "blocked") return config.titleBlocked ?? `${config.agentLabel}需要你`;
	return config.titleIncomplete ?? `${config.agentLabel}未完整结束`;
}

export function collapseText(value: unknown, limit = 120): string {
	if (typeof value !== "string") return "";
	const normalized = value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const chars = Array.from(normalized);
	return chars.length <= limit ? normalized : `${chars.slice(0, Math.max(1, limit - 1)).join("")}…`;
}

// Nerd Font 图标位于 Unicode 私用区，Windows Toast 的系统字体无法渲染，
// 表现为方块或缺字。通知文本展示前统一剥离这些码位。
const PRIVATE_USE_CHARS = /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu;

export function stripPrivateUse(value: string): string {
	return value.replace(PRIVATE_USE_CHARS, "").replace(/\s{2,}/g, " ").trim();
}

export function sessionKey(sessionId: string): string {
	// Windows ToastNotification.Tag is limited to 16 characters.
	return createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 16);
}

export function projectName(cwd: string): string {
	return basename(cwd.replace(/[\\/]+$/, "")) || cwd || "未知项目";
}

export function isMuted(config: NotifyConfig, now = Date.now()): boolean {
	if (config.muteUntil === "forever") return true;
	return config.muteUntil !== null && Date.parse(config.muteUntil) > now;
}

export function parseMuteUntil(input: string, now = new Date()): Date | "forever" | undefined {
	const value = input.trim().toLowerCase();
	if (value === "forever") return "forever";
	const duration = /^(\d+)(m|h)$/.exec(value);
	if (duration) {
		const amount = Number(duration[1]);
		if (amount < 1 || amount > 24 * 60) return undefined;
		return new Date(now.getTime() + amount * (duration[2] === "h" ? 3_600_000 : 60_000));
	}
	if (value === "today") {
		const result = new Date(now);
		result.setHours(24, 0, 0, 0);
		return result;
	}
	return undefined;
}

type MessageLike = {
	role?: string;
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	isError?: boolean;
};

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: string } => Boolean(part) && typeof part === "object" && "type" in part)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text ?? "")
		.join(" ");
}

function toolCallIds(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((part) => {
		if (!part || typeof part !== "object") return [];
		const candidate = part as { type?: unknown; id?: unknown };
		return candidate.type === "toolCall" && typeof candidate.id === "string" ? [candidate.id] : [];
	});
}

export function latestAssistantText(messages: readonly unknown[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as MessageLike;
		if (message?.role === "assistant") return textFromContent(message.content);
	}
	return "";
}

export function classifySettled(messages: readonly unknown[]): SettledClassification {
	let assistantIndex = -1;
	let assistant: MessageLike | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const candidate = messages[index] as MessageLike;
		if (candidate?.role === "assistant") {
			assistantIndex = index;
			assistant = candidate;
			break;
		}
	}
	if (!assistant) return { status: "silent" };

	const text = textFromContent(assistant.content);
	switch (assistant.stopReason) {
		case "stop":
			return { status: "complete", summary: text };
		case "aborted":
			return { status: "silent" };
		case "length":
			return { status: "incomplete", summary: "输出达到模型长度上限，任务结果可能不完整。" };
		case "error":
			return { status: "incomplete", summary: assistant.errorMessage || "模型调用失败。" };
		case "toolUse": {
			const ids = new Set(toolCallIds(assistant.content));
			const results = messages.slice(assistantIndex + 1)
				.map((message) => message as MessageLike)
				.filter((message) => message.role === "toolResult" && typeof message.toolCallId === "string" && ids.has(message.toolCallId));
			if (ids.size === 0 || results.length < ids.size) {
				return { status: "incomplete", summary: "任务在工具调用阶段停止，最终结果不完整。" };
			}
			return results.some((result) => result.isError)
				? { status: "incomplete", summary: "最终工具批次执行失败。" }
				: { status: "complete", summary: text };
		}
		case "deferred":
		case "pending":
		default:
			return { status: "incomplete", summary: "任务未形成完整的最终结果。" };
	}
}
