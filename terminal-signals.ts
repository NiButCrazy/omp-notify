export const PUSH_TITLE_STACK = "\x1b[22;0t";
export const POP_TITLE_STACK = "\x1b[23;0t";
export const TERMINAL_BELL = "\x07";

export type ResultIcon = "complete" | "incomplete" | null;

export function resultTitle(baseTitle: string, icon: ResultIcon): string {
	const base = baseTitle.replace(/^(?:✅|⚠️|❓)\s+/u, "");
	if (icon === "complete") return `✅ ${base}`;
	if (icon === "incomplete") return `⚠️ ${base}`;
	return base;
}

type Writer = (value: string) => unknown;

export class TerminalSignals {
	private helperDepth = 0;
	private readonly write: Writer;
	private readonly enabled: boolean;

	constructor(write: Writer, enabled: boolean) {
		this.write = write;
		this.enabled = enabled;
	}

	private writeQuietly(value: string): void {
		if (!this.enabled) return;
		try {
			this.write(value);
		} catch {}
	}

	async protectTitle<T>(operation: () => Promise<T>): Promise<T> {
		this.helperDepth += 1;
		if (this.helperDepth === 1) this.writeQuietly(PUSH_TITLE_STACK);
		try {
			return await operation();
		} finally {
			this.helperDepth = Math.max(0, this.helperDepth - 1);
			if (this.helperDepth === 0) this.writeQuietly(POP_TITLE_STACK);
		}
	}

	attention(): void {
		this.writeQuietly(TERMINAL_BELL);
	}
}

export function supportsWindowsTerminalSignals(
	platform = process.platform,
	isTTY = Boolean(process.stdout.isTTY),
	wtSession = process.env.WT_SESSION,
): boolean {
	return platform === "win32" && isTTY && typeof wtSession === "string" && wtSession.length > 0;
}
