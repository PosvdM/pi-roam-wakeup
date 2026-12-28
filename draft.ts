import type { JsonValue } from "@earendil-works/pi-roam/v1";
import type { Message } from "./outbox.ts";

type Part = Message["parts"][number];
type Mention = Exclude<Part, string>;
/** 输入框里的一段：文字，或者提及、长粘贴、引用和正在上传的附件。 */
export type Segment =
	| string
	| {
			readonly id: string;
			readonly label: string;
			readonly kind?: string;
			readonly text?: string;
			readonly type?: Mention["type"];
			readonly subject?: JsonValue;
	  };

/**
 * 读出输入框的内容，规则与 Roam 发送时一致：长粘贴还原成文字，引用写成 Markdown 引用。
 * `unfinished` 表示还有附件没传好。
 */
export function readDraft(value: readonly Segment[]) {
	const parts: Part[] = [];
	let text = "";
	let afterQuote = false;
	let unfinished = false;
	for (const segment of value) {
		if (typeof segment === "string") {
			text += afterQuote ? segment.trimStart() : segment;
			afterQuote &&= !segment.trim();
		} else if (segment.kind === "quote") {
			const before = text.trimEnd();
			const quote = (segment.text ?? "").trim().split("\n");
			text = `${before}${before || parts.length ? "\n\n" : ""}${quote.map((line) => (line ? `> ${line}` : ">")).join("\n")}\n\n`;
			afterQuote = true;
		} else if (segment.kind === "paste") {
			text += segment.text ?? "";
			afterQuote = false;
		} else if (segment.kind === "mention" && segment.type) {
			if (text) parts.push(text);
			text = "";
			parts.push({ kind: "mention", type: segment.type, subject: segment.subject, label: segment.label });
			afterQuote = false;
		} else unfinished = true;
	}
	if (text) parts.push(text);
	return { parts, unfinished };
}

/** 存下来的内容放回输入框。 */
export function writeDraft(parts: readonly Part[]) {
	return parts.map((part) =>
		typeof part === "string" ? part : { ...part, id: crypto.randomUUID(), subject: part.subject as JsonValue },
	);
}
/** 编辑器里的长度，一个提及或附件算一个字符。 */
export const draftLength = (value: readonly Segment[]) =>
	value.reduce((sum, segment) => sum + (typeof segment === "string" ? segment.length : 1), 0);
