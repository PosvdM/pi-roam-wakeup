import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
	arr,
	bool,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type Host,
	int,
	method,
	obj,
	PersonId,
	type PiRoamPrincipal,
	SessionId,
	type Static,
	str,
	uuidv7,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { ModelId, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import {
	defaultPresets,
	limit,
	type Mail,
	MailStore,
	maxPresets,
	perPerson,
	recent,
	serveMailStore,
	visible,
} from "../mail-store.ts";
import { maxText, type Preset } from "../outbox.ts";
import { wakeup } from "../plugin.ts";
import { openDatabase, temporary } from "./fixture.ts";

// 0.2.0 和 0.3.0 的定义，与当前代码分开写，用来发现误改已发布的版本。
const columns = {
	id: str(),
	revision: int(),
	session: SessionId,
	conversation: str<ConversationKey>(),
	text: str(),
	at: int(),
	awake: bool(),
	catchUp: bool(),
	status: str<"pending" | "sending" | "expired" | "failed">(),
	person: PersonId,
	failures: int(),
	retryAt: int(),
};
const OldRow = obj(columns);
type OldRow = Static<typeof OldRow>;
const OldRows = wakeup.table("outgoing", { version: 1, columns, key: ["person", "id"] });
const OldStore = wakeup.local("mail-store", { version: 1, params: {}, members: { put: method(arr(OldRow)) } });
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

const session = "one" as SessionId;
const me = "me" as PersonId;
const you = "you" as PersonId;
const chat = { kind: "chat", session, conversation: ROOT_MAIN } as const;
const fresh = {
	kind: "new",
	workspace: "pi" as WorkspaceId,
	model: { provider: "p" as ProviderId, model: "m" as ModelId, thinking: "high" },
	location: { kind: "folder", location: { machine: "mac" as never, folder: "/项目" as never } },
} as const;
const file = { kind: "mention", type: "pi.files.file" as never, subject: { path: "/a.png" }, label: "a.png" } as const;
const plan = (person = me) => ({
	person,
	to: chat,
	parts: ["原文"],
	at: Date.now() + 600_000,
	awake: false,
	catchUp: true,
});
const keyOf = ({ id, revision }: { id: string; revision: number }, person = me) => ({ person, id, revision });
/** 每次改动后版本号加一。 */
const next = <T extends { revision: number }>(item: T, times = 1) => ({ ...item, revision: item.revision + times });

/** 每次 `run` 都重新打开同一个数据库，相当于重启。 */
async function database(t: TestContext) {
	const path = join(await temporary(t), "store.db");
	return {
		path,
		run: <T>(work: (store: Awaited<ReturnType<typeof open>>) => Promise<T>) =>
			openDatabase(path, defineFacet(serveMailStore), async (host) => work(await open(host))),
	};
}
async function open(host: Host<PiRoamPrincipal>) {
	const store = await host.get(MailStore, {}, context);
	const rows = async (person = me) => (await store.rows.mine.page({ person }, limit, context)).items as Mail[];
	return {
		store,
		rows,
		row: async (id: string) => (await rows()).find((row) => row.id === id),
		/** 让消息立即到点并开始投递。 */
		start: async (item: { id: string; revision: number }) => {
			await store.now(keyOf(item), context);
			return (await store.claim(keyOf(next(item)), context))!;
		},
	};
}

it("升级后待发送的消息照旧，投递过却没确认的留给用户核对，不自动重发", async (t) => {
	const { path, run } = await database(t);
	const row = (status: OldRow["status"], extra: Partial<OldRow> = {}): OldRow => ({
		id: uuidv7(),
		revision: 3,
		session,
		conversation: ROOT_MAIN,
		text: `${status} 的原文`,
		at: Date.now() + 600_000,
		awake: true,
		catchUp: false,
		status,
		person: me,
		failures: 0,
		retryAt: 0,
		...extra,
	});
	const past = { at: Date.now() - 1000, catchUp: true };
	const [pending, sending, expired, failed] = [
		row("pending"),
		row("sending", { ...past, failures: 1 }),
		row("expired", past),
		row("failed", { ...past, failures: 3 }),
	] as const;
	await openDatabase(path, oldFacet, async (host) => {
		await (await host.get(OldStore, {}, context)).put([pending, sending, expired, failed], context);
	});
	const checked = "升级前已经开始发送，请先看看对话里有没有";
	await run(async ({ store, rows, row }) => {
		assert.deepEqual(
			(await rows()).map(visible).sort((a, b) => a.id.localeCompare(b.id)),
			[pending, sending, expired, failed].map(({ id, revision, text, at, awake, catchUp, status }) => ({
				id,
				revision,
				to: chat,
				parts: [text],
				at,
				awake,
				catchUp,
				...(status === "sending" || status === "failed"
					? { status: "failed", problem: checked }
					: { status, problem: "" }),
			})),
		);
		// 自动投递不会碰它，用户核对后可以自己重发，但不能改内容。
		assert.equal(await store.claim(keyOf(sending), context), null);
		await assert.rejects(store.edit({ ...plan(), ...keyOf(failed) }, context), /无法修改/);
		await store.edit({ ...plan(), ...keyOf(pending), parts: ["改了 ", file] }, context);
		assert.deepEqual((await row(pending.id))?.parts, ["改了 ", file]);
		await store.now(keyOf(sending), context);
		assert.equal((await store.claim(keyOf(next(sending)), context))?.text, sending.text);
	});
	// 再开一次，不会重复升级。
	await run(async ({ row }) => {
		assert.equal((await row(sending.id))?.status, "sending");
		assert.equal((await row(pending.id))?.text, "改了 @a.png");
	});
});

it("附件和新对话的设置重启后都在，只能改内容和设置，不能改发到别的对话", async (t) => {
	const { run } = await database(t);
	const [note, start] = await run(async ({ store }) => {
		const bad = (change: object, why: RegExp) => assert.rejects(store.create({ ...plan(), ...change }, context), why);
		await bad({ parts: [" \n "] }, /请输入消息内容/);
		await bad({ parts: ["长".repeat(maxText), "长"] }, /最多 32768 个字符/);
		await bad({ parts: Array(101).fill(file) }, /最多 100 个/);
		await bad({ at: Date.now() }, /未来 30 天/);
		return [
			await store.create({ ...plan(), parts: ["看看 ", file] }, context),
			await store.create({ ...plan(), to: { ...fresh, shared: false } }, context),
		] as const;
	});
	await run(async ({ store, rows, row }) => {
		assert.deepEqual((await rows()).map(visible), [note, start]);
		assert.deepEqual(note.parts, ["看看 ", file]);
		assert.deepEqual(start.to, { ...fresh, shared: false });
		const elsewhere = { ...chat, session: "two" as SessionId };
		await assert.rejects(store.edit({ ...plan(), ...keyOf(note), to: elsewhere }, context), /别的对话/);
		await assert.rejects(store.edit({ ...plan(), ...keyOf(note), to: fresh }, context), /别的对话/);
		const other = { ...fresh, workspace: "other" as WorkspaceId };
		await assert.rejects(store.edit({ ...plan(), ...keyOf(start), to: other }, context), /别的对话/);
		// 换成临时目录，附件也去掉。
		const { location: _, ...scratch } = fresh;
		await store.edit({ ...plan(), ...keyOf(start), to: scratch, parts: ["新内容"] }, context);
		assert.deepEqual(visible((await row(start.id))!).to, scratch);
		await store.edit({ ...plan(), ...keyOf(note), parts: ["只剩文字"] }, context);
		assert.equal((await row(note.id))?.parts, undefined);
		// 旧页面上的操作不能覆盖新内容。
		for (const act of [store.now, store.cancel, store.restore])
			await assert.rejects(act(keyOf(note), context), /已经变了/);
	});
});

it("取消后一小时内可以撤销，期间不会发送也不占名额，过后删掉内容", async (t) => {
	const { run } = await database(t);
	const item = await run(async ({ store }) => {
		const item = await store.create(plan(), context);
		await store.cancel(keyOf(item), context);
		return next(item);
	});
	await run(async ({ store, rows, row }) => {
		assert.deepEqual(await rows(), []);
		await assert.rejects(store.edit({ ...plan(), ...keyOf(item) }, context), /已经变了/);
		await store.purge({ before: Date.now() - 1000 }, context);
		await store.restore(keyOf(item), context);
		assert.equal((await row(item.id))?.status, "pending");
		await store.cancel(keyOf(next(item)), context);
		for (let i = 0; i < perPerson; i++) await store.create(plan(), context);
		await assert.rejects(store.restore(keyOf(next(item, 2)), context), /已满/);
		await store.cancel(keyOf((await rows())[0]!), context);
		await store.purge({ before: Date.now() + 1 }, context);
		await assert.rejects(store.restore(keyOf(next(item, 2)), context), /已经变了/);
		assert.equal((await rows()).length, perPerson - 1);
	});
});

it("每人和整台 Roam 的条数都有上限，别人的消息看不到也动不了", async (t) => {
	const { run } = await database(t);
	await run(async ({ store, rows }) => {
		const people = Array.from({ length: limit / perPerson }, (_, i) => `person-${i}` as PersonId);
		for (const person of people) {
			for (let i = 0; i < perPerson; i++) await store.create(plan(person), context);
			await assert.rejects(store.create(plan(person), context), /已满/);
		}
		await assert.rejects(store.create(plan(you), context), /已满/);
		assert.deepEqual(await rows(you), []);
		const [item] = await rows(people[0]);
		await assert.rejects(store.cancel(keyOf(item!, you), context), /已经变了/);
	});
});

it("发送失败隔一会儿重试，三次后停下。正在发送的不能取消或修改，等着重试的可以停下", async (t) => {
	const { run } = await database(t);
	const words = { namespace: "pi.sessions", key: "modelNotOfferedHere", params: [] };
	const item = await run(async ({ store, row, start }) => {
		const { id, revision } = await store.create({ ...plan(), to: fresh }, context);
		assert.equal(await store.claim(keyOf({ id, revision }), context), null, "还没到时间");
		const claimed = await start({ id, revision });
		assert.equal(claimed.status, "sending");
		await assert.rejects(store.cancel(keyOf(claimed), context), /正在发送/);
		await assert.rejects(store.now(keyOf(claimed), context), /正在投递/);
		await assert.rejects(store.edit({ ...plan(), ...keyOf(claimed), to: fresh }, context), /无法修改/);
		await store.fail({ ...keyOf(claimed), problem: "不行", words }, context);
		const failed = next(claimed);
		assert.deepEqual(visible((await row(id))!).words, words);
		assert.equal(await store.claim(keyOf(failed), context), null, "还没到重试时间");
		await store.cancel(keyOf(failed), context);
		await store.restore(keyOf(next(failed)), context);
		return next(failed, 2);
	});
	await run(async ({ store, row, start }) => {
		// 旧的投递不能覆盖后来的状态。
		await store.fail({ ...keyOf({ ...item, revision: item.revision - 1 }), problem: "旧的" }, context);
		assert.equal((await row(item.id))?.problem, "不行");
		await store.fail({ ...keyOf(item), problem: "还是不行" }, context);
		assert.equal((await row(item.id))?.status, "sending");
		assert.equal((await row(item.id))?.words, undefined);
		await store.fail({ ...keyOf(next(item)), problem: "第三次" }, context);
		assert.equal((await row(item.id))?.status, "failed");
		// 还没建好对话就失败的，改了再发也不会重复。
		await store.edit({ ...plan(), ...keyOf(next(item, 2)), to: fresh, parts: ["换个模型"] }, context);
		const claimed = await start(next(item, 3));
		assert.equal(claimed.failures, 0);
		const begun = await store.began({ ...keyOf(claimed), session: "new" as SessionId }, context);
		assert.deepEqual(visible(begun!).to, { ...chat, session: "new" });
		assert.equal(await store.began({ ...keyOf(claimed), session: "again" as SessionId }, context), null);
		for (let i = 0; i < 3; i++) await store.fail({ ...keyOf(next(begun!, i)), problem: "没发出去" }, context);
		// 对话已经建好，内容可能已经送到，就只能原样重发。
		const again = { ...plan(), ...keyOf(next(begun!, 3)), to: { ...chat, session: "new" as SessionId } };
		await assert.rejects(store.edit(again, context), /无法修改/);
		assert.equal((await start(next(begun!, 3))).session, "new");
	});
});

it("最近发出只留最后五条，长文截短，各人只看到自己的", async (t) => {
	const { run } = await database(t);
	await run(async ({ store, start }) => {
		for (let i = 0; i < recent + 2; i++) {
			const claimed = await start(await store.create({ ...plan(), parts: [`${i}`, "长".repeat(500)] }, context));
			await store.done(keyOf(claimed), context);
			// 同一条不会记两次。
			await store.done(keyOf(claimed), context);
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
	});
	await run(async ({ store, rows }) => {
		assert.deepEqual(await rows(), []);
		const sent = async (person: PersonId) => (await store.sent.mine.page({ person }, limit, context)).items;
		assert.deepEqual(
			(await sent(me)).map(({ text }) => text),
			[6, 5, 4, 3, 2].map((i) => `${i}${"长".repeat(199)}`),
		);
		assert.deepEqual(await sent(you), []);
		await store.forget({ person: me, id: (await sent(me))[0]!.id }, context);
		assert.equal((await sent(me)).length, recent - 1);
	});
});

it("常用时间按人保存，自带的也能删，删光后不会自己回来", async (t) => {
	const { run } = await database(t);
	const minutes = (value: number): Preset => ({ kind: "after", minutes: value });
	const clock: Preset = { kind: "clock", time: "08:00" };
	await run(async ({ store }) => {
		const items = async (person: PersonId) => (await store.presets.mine.page({ person }, 1, context)).items[0]?.items;
		assert.equal(await items(me), undefined);
		await store.addPreset({ person: me, preset: clock }, context);
		await store.addPreset({ person: me, preset: clock }, context);
		await store.removePreset({ person: me, preset: defaultPresets[0]! }, context);
		assert.deepEqual(await items(me), [defaultPresets[1], clock]);
		for (let i = 1; i <= maxPresets - 2; i++) await store.addPreset({ person: me, preset: minutes(i) }, context);
		await assert.rejects(store.addPreset({ person: me, preset: minutes(99) }, context), /最多保存 12 个/);
		for (const preset of (await items(me))!) await store.removePreset({ person: me, preset }, context);
		assert.equal(await items(you), undefined);
	});
	await run(async ({ store }) => {
		assert.deepEqual((await store.presets.mine.page({ person: me }, 1, context)).items, [{ person: me, items: [] }]);
	});
});
