import assert from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context, sessionOf, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, ROOT_MAIN, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { MailStore } from "../mail-store.ts";
import { Outbox } from "../outbox.ts";
import { fixture } from "./fixture.ts";

it("只有本人能管理定时消息，重启后模型收到本人原文，编辑和取消不会误发", async (test) => {
	let t = await testServer({ plugins: [await fixture(test), TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
	try {
		const by = await owner(t, context);
		const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const provider = await testModelProvider(t, { workspace: pi, by, script: ["first", "second"] }, context);
		const session = await t.host.root(
			async (ctx) =>
				sessionOf(
					(
						await makeWorkspace(
							await ctx.get(Things, {}),
							SessionWorkspace,
							{
								workspace: pi,
								name: "定时发送",
								input: { model: { provider, model: "faux-1" as ModelId, thinking: "off" } },
								by: { kind: "person", person: by.person },
							},
							ctx,
						)
					).workspace,
				),
			context,
		);
		const draft = {
			text: "草稿",
			session,
			conversation: ROOT_MAIN,
			at: Date.now() + 600_000,
			awake: false,
			catchUp: true,
		};
		const text = "原文中的第一行\n第二行 & < >";
		const client = await t.client(by, context);
		const edited = await client.root(async (ctx) => {
			const box = await ctx.get(Outbox, {});
			const a = await box.create(draft, ctx);
			await box.cancel({ id: a.id, revision: a.revision }, ctx);
			await assert.rejects(box.create({ ...draft, text: "  " }, ctx));
			await assert.rejects(box.create({ ...draft, at: 0 }, ctx));
			const b = await box.create(draft, ctx);
			const key = { id: b.id, revision: b.revision };
			const updated = await box.edit({ ...key, at: Date.now() + 8000, text, awake: false, catchUp: true }, ctx);
			await assert.rejects(box.cancel(key, ctx));
			return updated;
		}, context);
		const guest = await person(t, { name: "访客" }, context);
		await (await t.client(guest, context)).root(async (ctx) => {
			const box = await ctx.get(Outbox, {});
			assert.deepEqual(await until(box.entries, () => true, ctx), []);
			await assert.rejects(box.create(draft, ctx));
			await assert.rejects(box.now({ id: edited.id, revision: edited.revision }, ctx));
		}, context);
		assert.equal(
			await t.host.root(
				async (ctx) => (await ctx.get(MailStore, {})).claim({ person: by.person, id: edited.id, revision: 1 }, ctx),
				context,
			),
			null,
		);
		t = await t.restart(context);
		const user = await t.client(by, context);
		const drained = () =>
			user.root(
				async (ctx) =>
					until((await ctx.get(Outbox, {})).entries, (entries) => !entries.length, within("待发消息已投递", ctx)),
				context,
			);
		await drained();
		const waitFor = async (count: number) => {
			for (let i = 0; i < 150; i++) {
				const state = await t.host.root(
					async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 20 }, ctx),
					context,
				);
				if (state.state === "idle" && state.answers.length === count) {
					assert.deepEqual(state.answers.at(-1)?.author, by);
					return;
				}
				await sleep(200);
			}
			assert.fail(JSON.stringify(t.errors));
		};
		await waitFor(1);
		// 模拟消息已提交、队列尚未清理时重启，用同一请求号重投。
		await t.host.root(async (ctx) => {
			await (await ctx.get(SessionControl, { session })).send(
				{
					conversation: ROOT_MAIN,
					author: by,
					text,
					requestId: `posvdm.wakeup:${edited.id}`,
					whenBusy: "followUp",
				},
				ctx,
			);
		}, context);
		await user.root(async (ctx) => {
			const control = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "read")!;
			const { items } = await control.entries({ limit: 10 }, ctx);
			const input = (items as { model?: { role: string; content: unknown }[] }[])
				.flatMap((e) => e.model ?? [])
				.find((part) => part.role === "user");
			assert.deepEqual(input?.content, [
				{ type: "text", text: `<sender kind="person" person="${by.person}" name="${by.name}"/>` },
				{ type: "text", text },
			]);
			const box = await ctx.get(Outbox, {});
			const { id, revision } = await box.create({ ...draft, text: "第二条" }, ctx);
			await box.now({ id, revision }, ctx);
		}, context);
		await drained();
		await waitFor(2);
		// 预约时允许发送，到期前被撤权。等待送达不能绕过权限检查。
		const member = await person(t, { name: "成员", in: [session] }, context);
		const other = await t.client(member, context);
		const item = await other.root(async (ctx) => {
			const box = await ctx.get(Outbox, {});
			await assert.rejects(box.create({ ...draft, awake: true }, ctx));
			return box.create(draft, ctx);
		}, context);
		await user.root(async (ctx) => {
			const share = withTicks(await ctx.get(Workspace, { workspace: session }), "share")!;
			await share.unsetRole({ party: { kind: "person", person: member.person } }, ctx);
		}, context);
		await other.root(async (ctx) => {
			const box = await ctx.get(Outbox, {});
			await box.now({ id: item.id, revision: item.revision }, ctx);
			await until(box.entries, (entries) => entries.length === 0, within("已撤销的发送", ctx));
		}, context);
		await waitFor(2);
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});
