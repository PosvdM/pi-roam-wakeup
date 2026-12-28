import {
	eq,
	type FacetHost,
	type Factory,
	int,
	invalid,
	method,
	nul,
	obj,
	PersonId,
	type PiRoamPrincipal,
	queries,
	query,
	type Static,
	str,
	union,
	uuidv7,
} from "@earendil-works/pi-roam/v1";
import { content, destination, grace, horizon, Message, message, version } from "./outbox.ts";
import { wakeup } from "./plugin.ts";

const key = { person: PersonId, ...version };
const columns = {
	...message,
	id: str(),
	text: str(),
	revision: int(),
	conversation: str<Message["conversation"]>(),
	person: PersonId,
	failures: int(),
	retryAt: int(),
};
const Mail = obj(columns);
export type Mail = Static<typeof Mail>;
const Rows = wakeup.table("outgoing", { version: 1, columns, key: ["person", "id"] });
export const limit = 128;
export const perPerson = 32;
export const MailStore = wakeup.local("mail-store", {
	version: 1,
	params: {},
	members: {
		rows: queries(Mail, { all: obj({}), mine: obj({ person: PersonId }) }),
		create: method(obj({ person: PersonId, ...destination, ...content }), Message),
		edit: method(obj({ ...key, ...content }), Message),
		now: method(obj(key)),
		cancel: method(obj(key)),
		claim: method(obj(key), union([Mail, nul()])),
		fail: method(obj(key)),
		drop: method(obj(key)),
	},
});

export function visible({ id, revision, session, conversation, text, at, awake, catchUp, status }: Mail): Message {
	return { id, revision, session, conversation, text, at, awake, catchUp, status };
}
function checkTime({ text, at }: Pick<Message, "text" | "at">, now: number) {
	if (!text.trim()) throw invalid("args", "请输入消息内容");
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
function current(row: Mail | undefined | null, revision: number) {
	if (!row || row.revision !== revision) throw invalid("args", "消息已变更或已发送，请查看待发送列表");
	return row;
}
export function serveMailStore(host: FacetHost<PiRoamPrincipal>) {
	const factory: Factory<typeof MailStore, PiRoamPrincipal> = (_, self) => {
		const rows = self.table(Rows);
		const mine = ({ person }: { person: PersonId }) => query(Rows).where((row) => eq(row.person, person));
		return {
			rows: self.queries(
				rows,
				{ map: (row) => ({ ...row }), reads: Object.keys(columns) as (keyof Mail)[] },
				{ all: (_: Record<string, never>) => query(Rows), mine },
			),
			create: (args, ctx) =>
				self.tx(async (tx) => {
					checkTime(args, Date.now());
					if (
						(await tx.page(rows, mine(args), perPerson)).items.length >= perPerson ||
						(await tx.page(rows, query(Rows), limit)).items.length >= limit
					)
						throw invalid("args", "待发送列表已满");
					const row: Mail = { ...args, id: uuidv7(), revision: 1, status: "pending", failures: 0, retryAt: 0 };
					tx.put(rows, row);
					return visible(row);
				}, ctx),
			edit: ({ person, id, revision, ...draft }, ctx) =>
				self.tx(async (tx) => {
					const row = current(await tx.get(rows, { person, id }), revision);
					if (row.status !== "pending" && row.status !== "expired") throw invalid("args", "已开始投递，无法修改");
					checkTime(draft, Date.now());
					const updated: Mail = { ...row, ...draft, revision: revision + 1, status: "pending" };
					tx.put(rows, updated);
					return visible(updated);
				}, ctx),
			now: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = current(await tx.get(rows, key), revision);
					if (row.status === "sending") throw invalid("args", "正在投递");
					// 未确认送达的消息只能使用原内容和请求号重试，不能当作全新消息编辑。
					tx.update(rows, key, {
						at: Date.now(),
						status: row.status === "failed" ? "sending" : "pending",
						revision: revision + 1,
						failures: 0,
						retryAt: 0,
					});
					return null;
				}, ctx),
			cancel: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					current(await tx.get(rows, key), revision);
					tx.delete(rows, key);
					return null;
				}, ctx),
			// 即使只改了正文也必须作废旧快照。开始投递后，重启只重试同一条消息。
			claim: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					const now = Date.now();
					if (!row || row.revision !== revision || !ready(row, now)) return null;
					const status = claimStatus(row, now);
					if (row.status === status) return row;
					const claimed: Mail = { ...row, status, revision: revision + 1 };
					tx.put(rows, claimed);
					return status === "sending" ? claimed : null;
				}, ctx),
			fail: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (!row || row.revision !== revision) return null;
					const failures = row.failures + 1;
					tx.update(rows, key, {
						failures,
						retryAt: Date.now() + 30_000,
						status: failures >= 3 ? "failed" : "sending",
						revision: revision + 1,
					});
					return null;
				}, ctx),
			drop: ({ revision, ...key }, ctx) =>
				self.tx(async (tx) => {
					if ((await tx.get(rows, key))?.revision === revision) tx.delete(rows, key);
					return null;
				}, ctx),
		};
	};
	host.serve(MailStore, factory);
}
