import assert from "node:assert/strict";
import test from "node:test";
import {
	resultTitle,
	POP_TITLE_STACK,
	PUSH_TITLE_STACK,
	TERMINAL_BELL,
	TerminalSignals,
	supportsWindowsTerminalSignals,
} from "./terminal-signals.ts";

test("adds, replaces, and removes result prefixes", () => {
	assert.equal(resultTitle("π - session - project", "complete"), "✅ π - session - project");
	assert.equal(resultTitle("✅ π - session - project", "complete"), "✅ π - session - project");
	assert.equal(resultTitle("✅ π - session - project", "incomplete"), "⚠️ π - session - project");
	assert.equal(resultTitle("⚠️ π - session - project", null), "π - session - project");
	assert.equal(resultTitle("❓ π - session - project", null), "π - session - project");
});

test("protects one helper call with a title stack", async () => {
	const writes: string[] = [];
	const signals = new TerminalSignals((value) => writes.push(value), true);
	const value = await signals.protectTitle(async () => 42);
	assert.equal(value, 42);
	assert.deepEqual(writes, [PUSH_TITLE_STACK, POP_TITLE_STACK]);
});

test("shares one title stack across concurrent helper calls", async () => {
	const writes: string[] = [];
	const releases: Array<() => void> = [];
	const signals = new TerminalSignals((value) => writes.push(value), true);
	const first = signals.protectTitle(() => new Promise<void>((resolve) => releases.push(resolve)));
	const second = signals.protectTitle(() => new Promise<void>((resolve) => releases.push(resolve)));
	assert.deepEqual(writes, [PUSH_TITLE_STACK]);
	releases[1]!();
	await second;
	assert.deepEqual(writes, [PUSH_TITLE_STACK]);
	releases[0]!();
	await first;
	assert.deepEqual(writes, [PUSH_TITLE_STACK, POP_TITLE_STACK]);
});

test("restores the title stack when a helper throws", async () => {
	const writes: string[] = [];
	const signals = new TerminalSignals((value) => writes.push(value), true);
	await assert.rejects(signals.protectTitle(async () => { throw new Error("boom"); }), /boom/);
	assert.deepEqual(writes, [PUSH_TITLE_STACK, POP_TITLE_STACK]);
});

test("writes BEL only when attention is requested", () => {
	const writes: string[] = [];
	const signals = new TerminalSignals((value) => writes.push(value), true);
	signals.attention();
	assert.deepEqual(writes, [TERMINAL_BELL]);
});

test("silently disables signals outside an interactive Windows Terminal", async () => {
	const writes: string[] = [];
	const signals = new TerminalSignals((value) => writes.push(value), false);
	await signals.protectTitle(async () => undefined);
	signals.attention();
	assert.deepEqual(writes, []);
	assert.equal(supportsWindowsTerminalSignals("win32", true, "session"), true);
	assert.equal(supportsWindowsTerminalSignals("win32", false, "session"), false);
	assert.equal(supportsWindowsTerminalSignals("linux", true, "session"), false);
	assert.equal(supportsWindowsTerminalSignals("win32", true, ""), false);
});
