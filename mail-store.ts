import {
	and,
	arr,
	bool,
	eq,
	evolveTable,
	type FacetHost,
	type Factory,
	gt,
	int,
	invalid,
	json,
	lit,
	lt,
	MessageSchema,
	method,
	nul,
	num,
	obj,
	opt,
	or,
	PersonId,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
	union,
	unknown,
	uuidv7,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { MENTIONS_MAX } from "@earendil-works/pi-roam/v1/mentions";
import { type LocationChoice, ROOT_MAIN, type SendPart } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Content,
	content,
	grace,
	horizon,
	Message,
	maxText,
	type Preset,
	Preset as PresetSchema,
	said,
	sent as sentFields,
	version,
} from "./outbox.ts";
import { wakeup } from "./plugin.ts";

type Mention = Exclude<SendPart, string>;
type Folder = Extract<LocationChoice, { kind: "folder" }>["location"];
type Machine = Folder["machine"];

// 数据库里的结构在这里写全，不引用 Roam 的定义。否则 Roam 以后增减字段，旧数据会打不开。
const StoredParts = arr(
	union([str(), obj({ kind: lit("mention"), type: str<Mention["type"]>(), subject: unknown(), label: str() })]),
);
const StoredStart = obj({
	workspace: str<WorkspaceId>(),
	model: obj({
		provider: str<ModelChoice["provider"]>(),
		model: str<ModelChoice["model"]>(),
		thinking: str<ModelChoice["thinking"]>(),
	}),
	location: opt(
		union([
			obj({
				kind: lit("folder"),
				location: obj({ machine: str<Machine>(), folder: str<Folder["folder"]>() }),
			}),
			obj({ kind: lit("scratch"), machine: str<Machine>() }),
		]),
	),
	shared: opt(bool()),
});
export const StoredWords = obj({
	namespace: str(),
	key: str(),
	params: arr(union([str(), num(), bool(), nul()])),
});
const StoredPresets = arr(
	union([obj({ kind: lit("after"), minutes: int() }), obj({ kind: lit("clock"), time: str() })]),
);

// 版本 1 随 0.2.0 和 0.3.0 发布，不能修改。
const columnsV1 = {
	id: str(),
	revision: int(),
	session: SessionId,
	conversation: str<ConversationKey>(),
	text: str(),
	at: int(),
	awake: bool(),
	catchUp: bool(),
	status: str<Message["status"]>(),
	person: PersonId,
	failures: int(),
	retryAt: int(),
};
const RowsV1 = wakeup.table("outgoing", { version: 1, columns: columnsV1, key: ["person", "id"] });
/** 版本 2：能存提及和附件、还没建的新对话、失败原因和取消时间。 */
const Rows = evolveTable(RowsV1, (t) =>
	t
		.add("parts", opt(json(StoredParts, { version: 1 })))
		.add("start", opt(json(StoredStart, { version: 1 })))
		.add("problem", str({ default: "" }))
		.add("words", opt(json(StoredWords, { version: 1 })))
		.add("cancelledAt", int({ default: 0 }))
		// 旧版用另一种请求号投递。没确认送达的不能自动重发，留给用户核对。
		.update({
			where: (row) => or(eq(row.status, "sending"), eq(row.status, "failed")),
			set: { status: "failed", problem: "升级前已经开始发送，请先看看对话里有没有" },
		}),
);
const Mail = obj({
	...columnsV1,
	/** 有提及或附件时才有。没有时正文就是 `text`。 */
	parts: opt(StoredParts),
	/** 还没建的新对话。建好后删去，`session` 改为新会话。 */
	start: opt(StoredStart),
	problem: str(),
	/** 失败原因里给人看的说明。 */
	words: opt(StoredWords),
	/** 取消的时间，0 表示没有取消。 */
	cancelledAt: int(),
});
export type Mail = Static<typeof Mail>;
const columns = Object.keys({
	...columnsV1,
	parts: 0,
	start: 0,
	problem: 0,
	words: 0,
	cancelledAt: 0,
}) as (keyof Mail)[];

const SentRows = wakeup.table("sent", {
	version: 1,
	columns: {
		person: PersonId,
		id: str(),
		at: int(),
		text: str(),
		session: SessionId,
		conversation: str<ConversationKey>(),
	},
	key: ["person", "id"],
});
const SentRow = obj({ person: PersonId, ...sentFields });
export type SentRow = Static<typeof SentRow>;
const PresetRows = wakeup.table("presets", {
	version: 1,
	columns: { person: PersonId, items: json(StoredPresets, { version: 1 }) },
	key: ["person"],
});
const PresetRow = obj({ person: PersonId, items: StoredPresets });

export const limit = 128;
export const perPerson = 32;
/** 每人保留最近发出的条数。 */
export const recent = 5;
export const maxPresets = 12;
export const defaultPresets: readonly Preset[] = [
	{ kind: "after", minutes: 30 },
	{ kind: "after", minutes: 60 },
];
const owner = { person: PersonId };
const key = { ...owner, ...version };
export const MailStore = wakeup.local("mail-store", {
	version: 2,
	params: {},
	members: {
		rows: queries(Mail, { all: obj({}), mine: obj(owner) }),
		sent: queries(SentRow, { all: obj({}), mine: obj(owner) }),
		presets: queries(PresetRow, { mine: obj(owner) }),
		create: method(obj({ ...owner, ...content }), Message),
		edit: method(obj({ ...key, ...content }), Message),
		now: method(obj(key)),
		cancel: method(obj(key)),
		restore: method(obj(key)),
		claim: method(obj(key), union([Mail, nul()])),
		began: method(obj({ ...key, session: SessionId }), union([Mail, nul()])),
		fail: method(obj({ ...key, problem: str(), words: opt(MessageSchema) })),
		done: method(obj(key)),
		drop: method(obj(key)),
		forget: method(obj({ ...owner, id: str() })),
		purge: method(obj({ before: int() })),
		addPreset: method(obj({ ...owner, preset: PresetSchema })),
		removePreset: method(obj({ ...owner, preset: PresetSchema })),
	},
});

export function visible({
	id,
	revision,
	session,
	conversation,
	start,
	text,
	parts,
	at,
	awake,
	catchUp,
	status,
	problem,
	words,
}: Mail): Message {
	return {
		id,
		revision,
		to: start ? { kind: "new", ...start } : { kind: "chat", session, conversation },
		parts: parts ?? [text],
		at,
		awake,
		catchUp,
		status,
		problem,
		...(words ? { words } : {}),
	};
}
/** 页面给的内容在表里的列。 */
function stored({ to, parts, at, awake, catchUp }: Content) {
	const { kind: _, ...target } = to;
	const place: Pick<Mail, "session" | "conversation" | "start"> =
		"session" in target ? target : { session: "" as SessionId, conversation: ROOT_MAIN, start: target };
	return {
		...place,
		at,
		awake,
		catchUp,
		text: said(parts),
		...(parts.some((part) => typeof part !== "string") ? { parts } : {}),
	};
}
function check({ parts, at }: Content, now: number) {
	const text = said(parts);
	if (!text.trim()) throw invalid("args", "请输入消息内容");
	if (text.length > maxText) throw invalid("args", `内容最多 ${maxText} 个字符`);
	// Roam 会拒绝更多的，到点才发现就晚了。
	if (parts.filter((part) => typeof part !== "string").length > MENTIONS_MAX)
		throw invalid("args", `附件和提及最多 ${MENTIONS_MAX} 个`);
	if (at <= now || at - now > horizon) throw invalid("args", "请选择未来 30 天内的时间");
}
export function ready(row: Mail, now: number) {
	return row.status === "pending" ? row.at <= now : row.status === "sending" && row.retryAt <= now;
}
// 投递未获确认时，错过时限也不能解锁正文，避免用同一个请求号重发不同内容。
export function claimStatus(row: Pick<Mail, "at" | "catchUp" | "status">, now: number) {
	if (row.catchUp || now - row.at <= grace) return "sending";
	return row.status === "pending" ? "expired" : "failed";
}
/** 还没交给任何对话，改内容不会造成重复。 */
const editable = (row: Mail) =>
	row.status === "pending" || row.status === "expired" || (row.status === "failed" && row.start !== undefined);
function current(row: Mail | undefined | null, revision: number, cancelled = false) {
	if (!row || row.revision !== revision || row.cancelledAt > 0 !== cancelled)
		throw invalid("args", "这条消息已经变了，请看最新的列表");
	return row;
}
const samePreset = (a: Preset, b: Preset) =>
	a.kind === "after" ? b.kind === "after" && a.minutes === b.minutes : b.kind === "clock" && a.time === b.time;

export function serveMailStore(host: FacetHost<PiRoamPrincipal>) {
	const factory: Factory<typeof MailStore, PiRoamPrincipal> = (_, self) => {
		const rows = self.table(Rows);
		const sent = self.table(SentRows);
		const presets = self.table(PresetRows);
		const live = () => query(Rows).where((row) => eq(row.cancelledAt, 0));
		const mine = ({ person }: { person: PersonId }) => live().where((row) => eq(row.person, person));
		const sentBy = ({ person }: { person: PersonId }) =>
			query(SentRows)
				.where((row) => eq(row.person, person))
				.orderBy((row) => row.at, "desc");
		type Tx = Parameters<Parameters<typeof self.tx>[0]>[0];
		const room = async (tx: Tx, person: PersonId) => {
			if (
				(await tx.page(rows, mine({ person }), perPerson)).items.length >= perPerson ||
				(await tx.page(rows, live(), limit)).items.length >= limit
			)
				throw invalid("args", "待发送列表已满");
		};
		const presetsOf = async (tx: Tx, person: PersonId) =>
			(await tx.get(presets, { person }))?.items ?? defaultPresets;
		return {
			rows: self.queries(
				rows,
				{ map: (row) => ({ ...row }), reads: columns },
				{ all: (_: Record<string, never>) => live(), mine },
			),
			sent: self.queries(
				sent,
				{ map: (row) => ({ ...row }), reads: ["person", "id", "at", "text", "session", "conversation"] },
				{ all: (_: Record<string, never>) => query(SentRows), mine: sentBy },
			),
			presets: self.queries(
				presets,
				{ map: (row) => ({ ...row }), reads: ["person", "items"] },
				{ mine: ({ person }: { person: PersonId }) => query(PresetRows).where((row) => eq(row.person, person)) },
			),
			create: ({ person, ...draft }, ctx) =>
				self.tx(async (tx) => {
					check(draft, Date.now());
					await room(tx, person);
					const row: Mail = {
						...stored(draft),
						person,
						id: uuidv7(),
						revision: 1,
						status: "pending",
						problem: "",
						failures: 0,
						retryAt: 0,
						cancelledAt: 0,
					};
					tx.put(rows, row);
					return visible(row);
				}, ctx),
			edit: ({ person, id, revision, ...draft }, ctx) =>
				self.tx(async (tx) => {
					const row = current(await tx.get(rows, { person, id }), revision);
					if (!editable(row)) throw invalid("args", "已开始投递，无法修改");
					check(draft, Date.now());
					const next = stored(draft);
					// 只能改内容、模型和目录，不能改发到别处。
					if (
						next.session !== row.session ||
						next.conversation !== row.conversation ||
						next.start?.workspace !== row.start?.workspace
					)
						throw invalid("args", "不能改发到别的对话");
					const updated: Mail = {
						...next,
						person,
						id,
						revision: revision + 1,
						status: "pending",
						problem: "",
						failures: 0,
						retryAt: 0,
						cancelledAt: 0,
					};
					tx.put(rows, updated);
					return visible(updated);
				}, ctx),
			now: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = current(await tx.get(rows, key), revision);
					if (row.status === "sending") throw invalid("args", "正在投递");
					const { words: _, ...rest } = row;
					// 未确认送达的消息只能使用原内容和请求号重试，不能当作全新消息编辑。
					tx.put(rows, {
						...rest,
						at: Date.now(),
						status: row.status === "failed" ? "sending" : "pending",
						problem: "",
						revision: revision + 1,
						failures: 0,
						retryAt: 0,
					});
					return null;
				}, ctx),
			cancel: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = current(await tx.get(rows, key), revision);
					// 投递中的可能已经送达，说「已取消」就不对了。失败后等着重试的可以停下。
					if (row.status === "sending" && !row.problem) throw invalid("args", "正在发送，不能取消");
					tx.update(rows, key, { cancelledAt: Date.now(), revision: revision + 1 });
					return null;
				}, ctx),
			restore: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					current(await tx.get(rows, key), revision, true);
					await room(tx, key.person);
					tx.update(rows, key, { cancelledAt: 0, revision: revision + 1 });
					return null;
				}, ctx),
			// 即使只改了正文也必须作废旧快照。开始投递后，重启只重试同一条消息。
			claim: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					const now = Date.now();
					if (!row || row.cancelledAt || row.revision !== revision || !ready(row, now)) return null;
					const status = claimStatus(row, now);
					if (status !== "sending") {
						tx.update(rows, key, { status, revision: revision + 1 });
						return null;
					}
					// 清掉上次失败的原因，表示这一次正在投递。
					const { words: _, ...rest } = row;
					const claimed: Mail = { ...rest, status, problem: "", revision: revision + 1 };
					tx.put(rows, claimed);
					return claimed;
				}, ctx),
			// 新对话建好后马上记下会话，重试时发到同一个会话。
			began: ({ revision, session, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (!row?.start || row.cancelledAt || row.revision !== revision) return null;
					const { start: _, ...rest } = row;
					const begun: Mail = { ...rest, session, revision: revision + 1 };
					tx.put(rows, begun);
					return begun;
				}, ctx),
			fail: ({ revision, problem, words, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (!row || row.cancelledAt || row.revision !== revision) return null;
					const { words: _, ...rest } = row;
					const failures = row.failures + 1;
					tx.put(rows, {
						...rest,
						failures,
						problem,
						...(words ? { words } : {}),
						retryAt: Date.now() + 30_000,
						status: failures >= 3 ? "failed" : "sending",
						revision: revision + 1,
					});
					return null;
				}, ctx),
			done: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.revision !== revision) return null;
					const { person, session, conversation, text } = row;
					const older = (await tx.page(sent, sentBy(key), recent + 1)).items.slice(recent - 1);
					tx.delete(rows, key);
					tx.put(sent, { person, id: uuidv7(), at: Date.now(), text: text.slice(0, 200), session, conversation });
					for (const { id } of older) tx.delete(sent, { person, id });
					return null;
				}, ctx),
			drop: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					if ((await tx.get(rows, key))?.revision === revision) tx.delete(rows, key);
					return null;
				}, ctx),
			forget: (key, ctx) =>
				self.tx(async (tx) => {
					tx.delete(sent, key);
					return null;
				}, ctx),
			purge: ({ before }, ctx) =>
				self.tx(async (tx) => {
					const old = query(Rows).where((row) => and(gt(row.cancelledAt, 0), lt(row.cancelledAt, before)));
					for (const { person, id } of (await tx.page(rows, old, limit)).items) tx.delete(rows, { person, id });
					return null;
				}, ctx),
			addPreset: ({ person, preset }, ctx) =>
				self.tx(async (tx) => {
					const items = await presetsOf(tx, person);
					if (items.some((item) => samePreset(item, preset))) return null;
					if (items.length >= maxPresets) throw invalid("args", `最多保存 ${maxPresets} 个常用时间`);
					tx.put(presets, { person, items: [...items, preset] });
					return null;
				}, ctx),
			removePreset: ({ person, preset }, ctx) =>
				self.tx(async (tx) => {
					const items = (await presetsOf(tx, person)).filter((item) => !samePreset(item, preset));
					tx.put(presets, { person, items });
					return null;
				}, ctx),
		};
	};
	host.serve(MailStore, factory);
}
