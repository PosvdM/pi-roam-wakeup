import { randomUUID } from "node:crypto";
import type { Factory } from "@earendil-works/pi-roam/v1";
import {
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
import { due } from "./signals.ts";

const key = { session: SessionId, id: str() };
const fields = { ...key, label: str(), kind: str<"timer" | "quota" | "report">(), at: int(), reason: str() };
const Job = obj(fields);
export type Job = Static<typeof Job>;
const Rows = wakeup.table("jobs", { version: 1, columns: fields, key: ["session", "id"] });
export const capacity = 256;
const perSession = 24;
export const Store = wakeup.local("store", {
	version: 1,
	params: {},
	members: {
		rows: queries(Job, { all: obj({}) }),
		add: method(obj({ session: SessionId, kind: fields.kind, label: str(), at: str() }), Entry),
		update: method(obj({ ...key, at: str() }), Entry),
		remove: method(obj(key), Result),
		list: method(obj({ session: SessionId }), List),
		claim: method(obj({ ...key, at: int(), reason: str() }), bool()),
	},
});
function entry(row: Job): Static<typeof Entry> {
	return {
		id: row.id,
		label: row.label,
		kind: row.kind,
		at: new Date(row.at).toISOString(),
		status: row.reason ? "sending" : "pending",
	};
}

export function serveStore(host: FacetHost<PiRoamPrincipal>) {
	const factory: Factory<typeof Store, PiRoamPrincipal> = (_params, self) => {
		const rows = self.table(Rows);
		const of = (session: SessionId) => query(Rows).where((row) => eq(row.session, session));
		return {
			rows: self.queries(
				rows,
				{ map: (row) => ({ ...row }), reads: ["session", "id", "label", "kind", "at", "reason"] },
				{ all: (_: Record<string, never>) => query(Rows) },
			),
			add: ({ session, kind, label, at }, ctx) => {
				const row = {
					session,
					kind,
					label: label.trim(),
					at: kind === "timer" ? due(at) : Date.now(),
					id: randomUUID(),
					reason: "",
				};
				if (!row.label || /[\r\n]/.test(row.label)) throw invalid("args", "用途必须是一行非空文字");
				return self.tx(async (tx) => {
					const own = (await tx.page(rows, of(session), perSession)).items;
					if (own.some((item) => item.label === row.label)) throw invalid("args", "用途已登记，请先查 list");
					// 查询和写入同一事务，保证后台监听的窗口覆盖所有登记。
					if (own.length >= perSession || (await tx.page(rows, query(Rows), capacity)).items.length >= capacity)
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
					if (!row || row.kind !== "timer" || row.reason) throw invalid("args", "找不到可改期的定时提醒");
					const updated = { ...row, at: due(at) };
					tx.put(rows, updated);
					return entry(updated);
				}, ctx),
			remove: (key, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (!row) return { status: "missing" } as const;
					tx.delete(rows, key);
					return { status: row.reason ? "inflight" : "cancelled" } as const;
				}, ctx),
			// 投递前重新核对快照。投递中的记录跨重启保留相同原因和 requestId。
			claim: ({ at, reason, ...key }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, key);
					if (!row || row.at !== at) return false;
					if (row.reason) return row.reason === reason;
					tx.update(rows, key, { reason });
					return true;
				}, ctx),
		};
	};
	host.serve(Store, factory);
}
