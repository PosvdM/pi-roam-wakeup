import { randomUUID } from "node:crypto";
import type { Factory } from "@earendil-works/pi-roam/v1";
import {
	and,
	bool,
	eq,
	evolveTable,
	type FacetHost,
	int,
	invalid,
	method,
	obj,
	opt,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { Entry, List, Result } from "./contract.ts";
import { wakeup } from "./plugin.ts";

const key = { session: SessionId, id: str() };
const fields = { ...key, label: str(), kind: str(), at: int(), reason: str() };
const RowsV1 = wakeup.table("jobs", { version: 1, columns: fields, key: ["session", "id"] });
// 不知道旧提醒原定要等多久，升级时保留其不阻止睡眠的行为。
const Rows = evolveTable(RowsV1, (t) => t.add("awake", bool({ default: false })));
const Job = obj({ ...fields, awake: bool() });
export type Job = Static<typeof Job>;
// 0.2.0 及更早版本还在这张表中保存 quota 和 report 登记。这些行原样保留，所有读写都只处理 timer。
const timer = "timer";
const timers = () => query(Rows).where((row) => eq(row.kind, timer));
/** 开始投递时写入 `reason`，也是提醒正文的开头。 */
export const reason = "定时提醒";
export const capacity = 256;
const perSession = 24;
export const Store = wakeup.local("store", {
	version: 3,
	params: {},
	members: {
		rows: queries(Job, { all: obj({}) }),
		add: method(obj({ session: SessionId, label: str(), at: str(), awake: opt(bool()) }), Entry),
		update: method(obj({ ...key, at: str(), awake: opt(bool()) }), Entry),
		remove: method(obj(key), Result),
		list: method(obj({ session: SessionId }), List),
		claim: method(obj({ ...key, at: int(), awake: bool() }), bool()),
	},
});

/** 把带时区的 ISO 8601 时间转为毫秒，只接受未来 30 天内的时间。 */
export function due(iso: string, now = Date.now()) {
	const ms = Date.parse(iso);
	if (
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(iso) ||
		!Number.isFinite(ms) ||
		// Date.parse 会把 2 月 30 日等无效日期自动滚到下个月。
		new Date(`${iso.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== iso.slice(0, 10) ||
		iso.slice(11, 13) === "24" ||
		ms <= now ||
		ms - now > 30 * 86_400_000
	)
		throw invalid("args", "请传入未来 30 天内带时区的 ISO 8601 时间");
	return ms;
}
/** 只在创建或改期时决定，长预约不会在临近到期或重启时自动开启。 */
export function schedule(iso: string, awake?: boolean, now = Date.now()) {
	const at = due(iso, now);
	return { at, awake: awake ?? at - now <= 6 * 60 * 60_000 };
}
function entry(row: Job): Static<typeof Entry> {
	return {
		id: row.id,
		label: row.label,
		kind: timer,
		at: new Date(row.at).toISOString(),
		awake: row.awake,
		status: row.reason ? "sending" : "pending",
	};
}

export function serveStore(host: FacetHost<PiRoamPrincipal>) {
	const factory: Factory<typeof Store, PiRoamPrincipal> = (_params, self) => {
		const rows = self.table(Rows);
		const of = (session: SessionId) => query(Rows).where((row) => and(eq(row.session, session), eq(row.kind, timer)));
		return {
			rows: self.queries(
				rows,
				{ map: (row) => ({ ...row }), reads: ["session", "id", "label", "kind", "at", "reason", "awake"] },
				{ all: (_: Record<string, never>) => timers() },
			),
			add: ({ session, label, at, awake }, ctx) => {
				const row = {
					session,
					kind: timer,
					label: label.trim(),
					...schedule(at, awake),
					id: randomUUID(),
					reason: "",
				};
				if (!row.label || /[\r\n]/.test(row.label)) throw invalid("args", "用途必须是一行非空文字");
				return self.tx(async (tx) => {
					const own = (await tx.page(rows, of(session), perSession)).items;
					if (own.some((item) => item.label === row.label)) throw invalid("args", "用途已登记，请先查 list");
					// 查询和写入同一事务，保证后台监听的窗口覆盖所有提醒。
					if (own.length >= perSession || (await tx.page(rows, timers(), capacity)).items.length >= capacity)
						throw invalid("args", "唤醒队列已满");
					tx.put(rows, row);
					return entry(row);
				}, ctx);
			},
			list: ({ session }, ctx) =>
				self.tx(async (tx) => ({ entries: (await tx.page(rows, of(session), perSession)).items.map(entry) }), ctx),
			update: ({ at, awake, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.kind !== timer || row.reason) throw invalid("args", "找不到可改期的定时提醒");
					const updated = { ...row, ...schedule(at, awake) };
					tx.put(rows, updated);
					return entry(updated);
				}, ctx),
			remove: (key, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.kind !== timer) return { status: "missing" } as const;
					tx.delete(rows, key);
					return { status: row.reason ? "inflight" : "cancelled" } as const;
				}, ctx),
			// 投递前重新核对快照。投递中的记录跨重启保留，用相同正文和 requestId 重试。
			claim: ({ at, awake, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.kind !== timer || row.at !== at || row.awake !== awake) return false;
					if (!row.reason) tx.update(rows, key, { reason });
					return true;
				}, ctx),
		};
	};
	host.serve(Store, factory);
}
