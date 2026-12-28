import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	arr,
	bool,
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	evolveTable,
	type Facet,
	type Host,
	int,
	method,
	obj,
	oneOf,
	openStore,
	type PiRoamPrincipal,
	query,
	Server,
	SessionId,
	type Static,
	sqliteBackend,
	str,
	uuidv7,
	viewer,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { messages, Wake } from "../contract.ts";
import { wakeup } from "../plugin.ts";
import server from "../server.ts";
import { due, reason, Store, serveStore } from "../store.ts";

// 0.2.0 的定义，与当前代码分开写，用来发现误改已发布的版本。
const columns = {
	session: SessionId,
	id: str(),
	label: str(),
	kind: str<"timer" | "quota" | "report">(),
	at: int(),
	reason: str(),
};
const OldRow = obj(columns);
type OldRow = Static<typeof OldRow>;
const OldRows = wakeup.table("jobs", { version: 1, columns, key: ["session", "id"] });
// 迁移后用版本 2 复查所有登记。旧表不能再打开迁移后的数据库。
const MigratedRows = evolveTable(OldRows, (t) => t.add("awake", bool({ default: false })));
const AllRows = wakeup.local("store", { version: 3, params: {}, members: { read: method(obj({}), arr(OldRow)) } });
const migratedFacet = defineFacet((host) => {
	host.serve(AllRows, (_, self) => {
		const rows = self.table(MigratedRows);
		return {
			read: (_, ctx) =>
				self.tx(
					async (tx) => (await tx.page(rows, query(MigratedRows), 1000)).items.map(({ awake: _, ...row }) => row),
					ctx,
				),
		};
	});
});
const OldStore = wakeup.local("store", {
	version: 1,
	params: {},
	members: { put: method(arr(OldRow)) },
});
const oldFacet = defineFacet((host) => {
	host.serve(OldStore, (_, self) => {
		const rows = self.table(OldRows);
		return {
			put: (list, ctx) =>
				self.tx(async (tx) => {
					for (const row of list) tx.put(rows, row);
					return null;
				}, ctx),
		};
	});
});
const uuid = str({ min: 36, max: 36 });
const label = str({ min: 1, max: 120 });
const at = str({ min: 17, max: 35 });
const kind = oneOf("timer", "quota", "report");
const OldEntry = obj({ id: uuid, label, kind, at: str(), status: oneOf("pending", "sending") });
const OldWake = wakeup.thing("tools", {
	version: 1,
	seed: { name: "会话唤醒", input: {} },
	methods: {
		create: method(obj({ label, at }), OldEntry),
		watch: method(obj({ label, kind: oneOf("quota", "report") }), OldEntry),
		update: method(obj({ id: uuid, at }), OldEntry),
		cancel: method(obj({ id: uuid }), obj({ status: oneOf("cancelled", "missing", "inflight") })),
		list: method(obj({}), obj({ entries: arr(OldEntry) })),
	},
	ticks: {
		use: {
			label: messages.message("use"),
			for: "agents",
			gives: ["create", "watch", "update", "cancel", "list"],
			atLeast: viewer,
		},
	},
});

const Timer = obj({ id: uuid, label, kind: oneOf("timer"), at: str(), status: oneOf("pending", "sending") });
const Version2 = OldWake.evolve((e) =>
	e
		.removeMethod("watch")
		.result("create", Timer)
		.result("update", Timer)
		.result("list", obj({ entries: arr(Timer) })),
);

/** 用 `facet` 打开 `path` 的数据库，运行 `work` 后关闭。 */
async function on<T>(path: string, facet: Facet<PiRoamPrincipal>, work: (host: Host<PiRoamPrincipal>) => Promise<T>) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: wakeup.name, facet }], context);
		return await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}
const soon = (minutes = 10) => new Date(Date.now() + minutes * 60_000).toISOString();

it("打开 0.2.0 的数据库后只处理 timer，旧监控登记原样保留且不占名额", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-wakeup-store-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const path = join(dir, "store.db");
	const session = "own" as SessionId;
	const row = (kind: OldRow["kind"], label: string, reason = "", of = session): OldRow => ({
		session: of,
		id: uuidv7(),
		label,
		kind,
		at: Date.now() - 60_000,
		reason,
	});
	const waiting = row("timer", "等待");
	const sending = row("timer", "投递中", "定时提醒");
	const quota = row("quota", "额度");
	const alarm = row("quota", "额度投递中", "额度预警，请用 list_quotas 复核");
	// 本会话的监控登记达到每会话上限，全部监控登记超过服务端上限。
	const watched = [
		quota,
		alarm,
		row("report", "报告投递中", "看门狗异常，请检查对应终端"),
		...Array.from({ length: 21 }, (_, i) => row("report", `报告 ${i}`)),
		...Array.from({ length: 256 }, (_, i) => row("quota", "额度", "", `other-${i}` as SessionId)),
	];
	await on(path, oldFacet, async (host) => {
		await (await host.get(OldStore, {}, context)).put([...watched, waiting, sending], context);
	});
	await on(path, defineFacet(serveStore), async (host) => {
		const store = await host.get(Store, {}, context);
		const jobs = async () => (await store.rows.all.page({}, 256, context)).items;
		const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
		assert.deepEqual(
			(await jobs()).toSorted(byId),
			[waiting, sending].map((row) => ({ ...row, awake: false })).toSorted(byId),
		);
		const { entries } = await store.list({ session }, context);
		assert.deepEqual(
			entries.map(({ label, kind, status }) => [label, kind, status]).sort(),
			[
				["投递中", "timer", "sending"],
				["等待", "timer", "pending"],
			].sort(),
		);
		for (const { id, at } of [quota, alarm]) {
			assert.equal(await store.claim({ session, awake: false, id, at }, context), false);
			assert.deepEqual(await store.remove({ session, id }, context), { status: "missing" });
			await assert.rejects(store.update({ session, id, at: soon() }, context));
		}
		// 重启前已开始投递的提醒可以继续投递，但不能改期。
		assert.equal(await store.claim({ session, awake: false, id: sending.id, at: sending.at }, context), true);
		await assert.rejects(store.update({ session, id: sending.id, at: soon() }, context));
		assert.equal(await store.claim({ session, awake: false, id: waiting.id, at: waiting.at }, context), true);
		assert.ok((await jobs()).every((item) => item.reason === reason));
		assert.deepEqual(await store.remove({ session, id: sending.id }, context), { status: "inflight" });
		assert.deepEqual(await store.remove({ session, id: waiting.id }, context), { status: "inflight" });
		// 用途可以与旧监控登记重名。每会话 24 项、服务端 256 项的上限只计算 timer。
		const fill = async (session: SessionId, count: number) => {
			for (let i = 0; i < count; i++) await store.add({ session, label: i ? `${i}` : "额度", at: soon() }, context);
		};
		await fill(session, 24);
		await assert.rejects(store.add({ session, label: "超出", at: soon() }, context), /唤醒队列已满/);
		for (let i = 0; i < 9; i++) await fill(`fill-${i}` as SessionId, 24);
		await fill("last" as SessionId, 16);
		assert.equal((await jobs()).length, 256);
		await assert.rejects(
			store.add({ session: "last" as SessionId, label: "超出", at: soon() }, context),
			/唤醒队列已满/,
		);
	});
	const kept = await on(path, migratedFacet, async (host) => (await host.get(AllRows, {}, context)).read({}, context));
	const sorted = (rows: readonly OldRow[]) => rows.toSorted((a, b) => a.id.localeCompare(b.id));
	assert.deepEqual(sorted(kept.filter((item) => item.kind !== "timer")), sorted(watched));
});

it("版本 1 和 2 的调用方仍能管理提醒，不会收到新字段，不能登记监控", async () => {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const w = await kindServer({ name: wakeup.name, root, server }, Wake, context);
	try {
		const session = uuidv7() as SessionId;
		const workspace = await w.workspace(session);
		const thing = await w.thingIn(workspace);
		await w.host.root(
			async (ctx) => {
				const use = withTicks(await ctx.get(OldWake.contract, { workspace, thing }), "use")!;
				const made = await use.create({ label: "检查", at: soon() }, ctx);
				assert.equal(made.kind, "timer");
				assert.ok(!("awake" in made));
				const at = soon(20);
				assert.deepEqual(await use.update({ id: made.id, at }, ctx), { ...made, at });
				assert.deepEqual(await use.list({}, ctx), { entries: [{ ...made, at }] });
				await assert.rejects(use.watch({ label: "监控", kind: "quota" }, ctx));
				assert.deepEqual(await use.cancel({ id: made.id }, ctx), { status: "cancelled" });
				assert.deepEqual(await use.list({}, ctx), { entries: [] });
				const v2 = withTicks(await ctx.get(Version2.contract, { workspace, thing }), "use")!;
				const other = await v2.create({ label: "检查", at: soon() }, ctx);
				assert.ok(!("awake" in other));
				assert.deepEqual(await v2.update({ id: other.id, at }, ctx), { ...other, at });
				assert.deepEqual(await v2.list({}, ctx), { entries: [{ ...other, at }] });
				await v2.cancel({ id: other.id }, ctx);
			},
			context,
			{ principal: { kind: "worker", session } },
		);
		assert.deepEqual(w.world.errors, []);
	} finally {
		await w.close();
	}
});

it("提醒时间必须带时区，且在未来 30 天内", () => {
	const now = Date.parse("2030-01-01T00:00:00Z");
	assert.throws(() => due("2030-02-30T01:00Z", Date.parse("2030-02-15T00:00Z")));
	assert.equal(due("2030-01-01T08:01:00+08:00", now), now + 60_000);
	for (const value of ["2030-01-01T08:01:00", "2030-01-01T00:00:00Z", "2030-03-01T00:00:00Z"])
		assert.throws(() => due(value, now));
});
