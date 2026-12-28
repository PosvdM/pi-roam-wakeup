import { grace, horizon } from "./outbox.ts";

// Roam 的长粘贴与引用可展开为文本。附件和提及要由会话解析，不能只发送标签。
type Chip = { readonly id: string; readonly label: string; readonly kind?: string; readonly text?: string };
export function readDraft(parts: readonly (string | Chip)[]) {
	let text = "";
	let length = 0;
	let afterQuote = false;
	for (const part of parts) {
		length += typeof part === "string" ? part.length : 1;
		if (typeof part === "string") {
			text += afterQuote ? part.trimStart() : part;
			afterQuote &&= !part.trim();
		} else if (part.kind === "paste" && typeof part.text === "string") {
			text += part.text;
			afterQuote = false;
		} else if (part.kind === "quote" && typeof part.text === "string") {
			text = text.trimEnd();
			if (text) text += "\n\n";
			text += `${part.text
				.trim()
				.split("\n")
				.map((line) => (line ? `> ${line}` : ">"))
				.join("\n")}\n\n`;
			afterQuote = true;
		} else return undefined;
	}
	return { text, length };
}

/** 浏览器所在时区的本地时间，保留秒，避免编辑正文时把重置后的 30 秒抹掉。 */
export function localTime(at: number) {
	return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
export function parseTime(value: string, reset: boolean) {
	const date = Date.parse(value);
	if (!Number.isFinite(date) || localTime(date) !== (value.length === 16 ? `${value}:00` : value)) return Number.NaN;
	return date + (reset ? 30_000 : 0);
}
export function timeError(at: number, now: number) {
	if (!Number.isFinite(at)) return "请选择有效的日期和时间";
	if (at <= now || at - now > horizon) return "请选择未来 30 天内的时间";
	return undefined;
}
export const missedMinutes = grace / 60_000;
