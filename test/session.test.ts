import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type SessionId,
	sessionOf,
	uuidv7,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { Store } from "../store.ts";
import { fixture } from "./fixture.ts";

it("空闲会话重启后按改期时间醒来，不重复投递或误发已取消提醒", async (test) => {
	let t = await testServer({ plugins: [await fixture(test), TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
	try {
		const by = await owner(t, context);
		const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const code = `const at = new Date(Date.now()+300000).toISOString();
 const a=await tools.posvdm__wakeup__tools__create({label:'取消测试',at});
 await tools.posvdm__wakeup__tools__cancel({id:a.id});
 const b=await tools.posvdm__wakeup__tools__create({label:'测试',at,awake:false});
 if(b.awake !== false) throw Error('未关闭防睡眠');
 return await tools.posvdm__wakeup__tools__update({id:b.id,at:new Date(Date.now()+14000).toISOString()});`;
		const provider = await testModelProvider(
			t,
			{
				workspace: pi,
				by,
				script: [callAnswer("codemode", { code }), "waiting", "awake", "again", "duplicate"],
			},
			context,
		);
		const create = () =>
			t.host.root(
				async (ctx) =>
					sessionOf(
						(
							await makeWorkspace(
								await ctx.get(Things, {}),
								SessionWorkspace,
								{
									workspace: pi,
									name: "唤醒测试",
									input: { model: { provider, model: "faux-1" as ModelId, thinking: "off" } },
									by: { kind: "person", person: by.person },
								},
								ctx,
							)
						).workspace,
					),
				context,
			);
		const session = await create();
		const answers = () =>
			t.host.root(async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 30 }, ctx), context);
		const list = (session: SessionId) =>
			t.host.root(async (ctx) => (await ctx.get(Store, {})).list({ session }, ctx), context);
		const waitFor = async (word: string) => {
			const end = Date.now() + 40000;
			while (Date.now() < end) {
				const a = await answers();
				if (a.state === "idle" && JSON.stringify(a.answers).includes(word)) return;
				await new Promise((r) => setTimeout(r, 200));
			}
			assert.fail(JSON.stringify({ word, answers: await answers(), errors: t.errors }));
		};
		await t.host.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session })).send(
					{ author: { kind: "person", person: by.person, name: by.name }, requestId: uuidv7(), text: "test" },
					ctx,
				),
			context,
		);
		await waitFor("waiting");
		const { entries } = await list(session);
		assert.equal(entries.length, 1, JSON.stringify(entries));
		assert.equal(entries[0]!.label, "测试");
		assert.equal(entries[0]!.awake, process.platform === "darwin" || process.platform === "win32");
		assert.ok(Date.parse(entries[0]!.at) < Date.now() + 20000);
		const other = await create();
		assert.equal((await list(other)).entries.length, 0);
		const add = (session: SessionId, label: string, delay = 60000) =>
			t.host.root(
				async (ctx) =>
					(await ctx.get(Store, {})).add({ session, label, at: new Date(Date.now() + delay).toISOString() }, ctx),
				context,
			);
		const wrong = await t.host.root(
			async (ctx) => (await ctx.get(Store, {})).remove({ session: other, id: entries[0]!.id }, ctx),
			context,
		);
		assert.equal(wrong.status, "missing");
		const concurrent = await Promise.allSettled([add(other, "归档丢弃"), add(other, "归档丢弃")]);
		assert.equal(concurrent.filter((r) => r.status === "fulfilled").length, 1);
		assert.equal((await list(other)).entries.length, 1);
		const race = await add(other, "并发改期");
		await t.host.root(async (ctx) => {
			const store = await ctx.get(Store, {});
			const key = { session: other, id: race.id };
			const changed = await store.update({ ...key, at: new Date(Date.now() + 120000).toISOString() }, ctx);
			const claim = (at: string, awake = true) => store.claim({ ...key, at: Date.parse(at), awake }, ctx);
			assert.equal(await claim(race.at), false);
			// 仅改防睡眠设置也应让旧快照失效。
			await store.update({ ...key, at: changed.at, awake: false }, ctx);
			assert.equal(await claim(changed.at), false);
			assert.equal(await claim(changed.at, false), true);
			assert.equal((await store.remove(key, ctx)).status, "inflight");
			assert.equal(await claim(changed.at, false), false);
		}, context);
		await t.host.root(
			async (ctx) =>
				withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!.archiveWorkspace(
					{ workspace: other, archived: true },
					ctx,
				),
			context,
		);
		t = await t.restart(context);
		// 不主动打开会话，等服务端投递完成。
		const drained = async () => {
			const end = Date.now() + 40000;
			while (Date.now() < end) {
				if (!(await list(session)).entries.length) return;
				await new Promise((r) => setTimeout(r, 200));
			}
			assert.fail(JSON.stringify({ entries: await list(session), errors: t.errors }));
		};
		await drained();
		assert.equal((await list(other)).entries.length, 0);
		await waitFor("awake");
		assert.match(JSON.stringify(await answers()), /posvdm.wakeup/);
		assert.equal((await list(session)).entries.length, 0);
		assert.equal((await answers()).answers.length, 2);
		// 模拟投递后、队列清理前重启的重复 send；同一 requestId 不应多启动一轮。
		await t.host.root(async (ctx) => {
			const control = await ctx.get(SessionControl, { session });
			const author = (await answers()).answers[1]!.author!;
			await control.send({ text: "retry", author, requestId: entries[0]!.id, whenBusy: "steer" }, ctx);
		}, context);
		// 再投递一条提醒，确认重复的 send 没有多占一轮回答。
		await add(session, "再次提醒", 1000);
		await drained();
		await waitFor("again");
		assert.deepEqual(
			(await answers()).answers.map((a) => a.text),
			["waiting", "awake", "again"],
		);
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});
