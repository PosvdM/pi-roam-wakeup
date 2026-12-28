import { randomUUID } from "node:crypto";
import type { Factory } from "@earendil-works/pi-roam/v1";
import {
	and,
	bool,
	eq,
	type FacetHost,
	int,
	invalid,
	method,
	obj,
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
const Job = obj(fields);
export type Job = Static<typeof Job>;
const Rows = wakeup.table("jobs", { version: 1, columns: fields, key: ["session", "id"] });
// 0.2.0 及更早版本还在这张表中保存 quota 和 report 登记。这些行原样保留，所有读写都只处理 timer。
const timer = "timer";
const timers = () => query(Rows).where((row) => eq(row.kind, timer));
/** 开始投递时写入 `reason`，也是提醒正文的开头。 */
export const reason = "定时提醒";
export const capacity = 256;
const perSession = 24;
export const Store = wakeup.local("store", {
	version: 2,
	params: {},
	members: {
		rows: queries(Job, { all: obj({}) }),
		add: method(obj({ session: SessionId, label: str(), at: str() }), Entry),
		update: method(obj({ ...key, at: str() }), Entry),
		remove: method(obj(key), Result),
		list: method(obj({ session: SessionId }), List),
		claim: method(obj({ ...key, at: int() }), bool()),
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
function entry(row: Job): Static<typeof Entry> {
	return {
		id: row.id,
		label: row.label,
		kind: timer,
		at: new Date(row.at).toISOString(),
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
				{ map: (row) => ({ ...row }), reads: ["session", "id", "label", "kind", "at", "reason"] },
				{ all: (_: Record<string, never>) => timers() },
			),
			add: ({ session, label, at }, ctx) => {
				const row = { session, kind: timer, label: label.trim(), at: due(at), id: randomUUID(), reason: "" };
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
			update: ({ at, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.kind !== timer || row.reason) throw invalid("args", "找不到可改期的定时提醒");
					const updated = { ...row, at: due(at) };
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
			claim: ({ at, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (row?.kind !== timer || row.at !== at) return false;
					if (!row.reason) tx.update(rows, key, { reason });
					return true;
				}, ctx),
		};
	};
	host.serve(Store, factory);
}
