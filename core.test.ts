import assert from "node:assert/strict";
import test from "node:test";
import {
	classifySettled,
	collapseText,
	isMuted,
	normalizeConfig,
	parseMuteUntil,
	projectName,
	sessionKey,
	stripPrivateUse,
	resolveNotifyTitle,
} from "./core.ts";

const assistant = (stopReason: string, text = "done", errorMessage?: string, content?: unknown) => ({
	role: "assistant",
	stopReason,
	errorMessage,
	content: content ?? [{ type: "text", text }],
});

test("normalizes config without accepting invalid modes", () => {
	const config = normalizeConfig({ enabled: false, enabledModes: ["tui", "bad"], summaryLength: 9999 });
	assert.equal(config.enabled, false);
	assert.deepEqual(config.enabledModes, ["tui"]);
	assert.equal(config.summaryLength, 500);
});

test("collapses whitespace, strips controls, and truncates Unicode safely", () => {
	assert.equal(collapseText(" a\n\tb\u0000c ", 20), "a bc");
	assert.equal(collapseText("😀😀😀", 3), "😀😀😀");
	assert.equal(collapseText("😀😀😀😀", 3), "😀😀…");
});

test("parses relative and today mute targets", () => {
	const now = new Date("2026-04-01T10:00:00");
	assert.equal(parseMuteUntil("30m", now)?.getTime(), now.getTime() + 1_800_000);
	assert.equal(parseMuteUntil("1h", now)?.getTime(), now.getTime() + 3_600_000);
	assert.equal(parseMuteUntil("today", now)?.getHours(), 0);
	assert.equal(parseMuteUntil("never", now), undefined);
	assert.equal(isMuted({ ...normalizeConfig({}), muteUntil: new Date(now.getTime() + 1000).toISOString() }, now.getTime()), true);
});

test("normalizes the configurable notification title label", () => {
	assert.equal(normalizeConfig({}).agentLabel, "Oh My Pi");
	// 标题模板不自动补空格，标签的首尾空白必须原样保留。
	assert.equal(normalizeConfig({ agentLabel: "  我的助手  " }).agentLabel, "  我的助手  ");
	assert.equal(normalizeConfig({ agentLabel: "Oh My Pi " }).agentLabel, "Oh My Pi ");
	assert.equal(normalizeConfig({ agentLabel: "   " }).agentLabel, "Oh My Pi");
	assert.equal(normalizeConfig({ agentLabel: "x".repeat(100) }).agentLabel.length, 40);
});

test("supports independently customized notification titles", () => {
	const base = normalizeConfig({ agentLabel: "Blue Fish " });
	assert.equal(base.titleComplete, null);
	assert.equal(resolveNotifyTitle("complete", base), "Blue Fish 已完成");
	assert.equal(resolveNotifyTitle("blocked", base), "Blue Fish 需要你");
	assert.equal(resolveNotifyTitle("incomplete", base), "Blue Fish 未完整结束");

	const custom = normalizeConfig({
		agentLabel: "Blue Fish",
		titleComplete: "  done!  ",
		titleBlocked: "",
		titleIncomplete: "x".repeat(100),
	});
	assert.equal(custom.titleComplete, "  done!  ");
	assert.equal(custom.titleBlocked, null);
	assert.equal(custom.titleIncomplete.length, 80);
	assert.equal(resolveNotifyTitle("complete", custom), "  done!  ");
	assert.equal(resolveNotifyTitle("blocked", custom), "Blue Fish需要你");
});

test("normalizes the notification image config", () => {
	const base = normalizeConfig({});
	assert.equal(base.image, null);
	assert.equal(base.imagePlacement, "hero");
	assert.equal(normalizeConfig({ image: "  C:\\pics\\a.png  " }).image, "C:\\pics\\a.png");
	assert.equal(normalizeConfig({ image: "https://example.com/a.png" }).image, "https://example.com/a.png");
	assert.equal(normalizeConfig({ image: "", imagePlacement: "logo" }).image, null);
	assert.equal(normalizeConfig({ image: "a.png", imagePlacement: "logo" }).imagePlacement, "logo");
	assert.equal(normalizeConfig({ image: "a.png", imagePlacement: "bad" }).imagePlacement, "hero");
});

test("supports permanent mute that survives config normalization", () => {
	const now = new Date("2026-04-01T10:00:00");
	assert.equal(parseMuteUntil("forever", now), "forever");
	assert.equal(parseMuteUntil("FOREVER", now), "forever");
	const config = normalizeConfig({ muteUntil: "forever" });
	assert.equal(config.muteUntil, "forever");
	assert.equal(isMuted(config, now.getTime()), true);
	assert.equal(normalizeConfig({ muteUntil: "never" }).muteUntil, null);
});

test("derives stable opaque session keys and project names", () => {
	assert.match(sessionKey("secret/session"), /^[a-f0-9]{16}$/);
	assert.equal(sessionKey("secret/session"), sessionKey("secret/session"));
	assert.equal(projectName("C:\\work\\repo"), "repo");
});

test("classifies normal, cancelled, error, and length terminal states", () => {
	assert.deepEqual(classifySettled([assistant("stop", "完成")]), { status: "complete", summary: "完成" });
	assert.deepEqual(classifySettled([assistant("aborted")]), { status: "silent" });
	assert.deepEqual(classifySettled([assistant("error", "", "quota")]), { status: "incomplete", summary: "quota" });
	assert.equal(classifySettled([assistant("length")]).status, "incomplete");
});

test("strips Nerd Font private-use glyphs from toast text", () => {
	const powerline = String.fromCodePoint(0xe0b0);
	const material = String.fromCodePoint(0xf069a);
	const plane16 = String.fromCodePoint(0x100000);
	assert.equal(stripPrivateUse(`${powerline} 会话 · ${material}repo${plane16}`), "会话 · repo");
	assert.equal(stripPrivateUse("🔔 完成 ✅"), "🔔 完成 ✅");
	assert.equal(stripPrivateUse("  a   b  "), "a b");
});

test("classifies terminating tool batches by their final results", () => {
	const call = assistant("toolUse", "", undefined, [{ type: "toolCall", id: "tool-1", name: "finish", arguments: {} }]);
	assert.equal(classifySettled([call, { role: "toolResult", toolCallId: "tool-1", isError: false }]).status, "complete");
	assert.equal(classifySettled([call, { role: "toolResult", toolCallId: "tool-1", isError: true }]).status, "incomplete");
	assert.equal(classifySettled([call]).status, "incomplete");
});
