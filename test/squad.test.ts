// 在隔离的 Roam 实例验证 Skill 用到的异步请示、交付和返工，不调用外部模型。
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, sessionOf, uuidv7 } from "@earendil-works/pi-roam/v1";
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

const code = (code: string) => callAnswer("codemode", { code });
it("Roam 主代理异步接收请示和交付，向原子代理返工并核实归档", async (test) => {
	const t = await testServer({ plugins: [await fixture(test), TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
	try {
		const by = await owner(t, context);
		const workspace = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const child = await testModelProvider(
			t,
			{
				by,
				workspace,
				name: "子代理",
				script: [
					code('return await tools.pi__subagents__tools__send({to:"main",message:"请示"})'),
					"blocked",
					"revision",
				],
			},
			context,
		);
		const finish = code(`const a=await tools.pi__subagents__tools__answer({name:'review'});
 if(a.text!=='revision')throw Error('missing revision');
 await tools.pi__subagents__tools__stop({name:'review',archive:true});
 const {agents}=await tools.pi__subagents__tools__list({archived:true});
 if(agents.some(a=>a.name==='review' && a.archived))return await tools.posvdm__wakeup__tools__create({label:'archived',at:new Date(Date.now()+60000).toISOString()});`);
		const main = await testModelProvider(
			t,
			{
				by,
				workspace,
				name: "主代理",
				script: [
					code(
						// Roam 1.12 起，空工具列表也会禁用子代理发消息所需的 codemode。
						`return await tools.pi__subagents__tools__spawn({name:'review',task:'你是子代理。验证请示。',model:{provider:'${child}',model:'faux-thinking',thinking:'high'},tools:['codemode']})`,
					),
					"waiting",
					"question",
					code('return await tools.pi__subagents__tools__send({to:"review",message:"批准返工"})'),
					"sent",
					finish,
					"finished",
				],
			},
			context,
		);
		const session = await t.host.root(
			async (ctx) =>
				sessionOf(
					(
						await makeWorkspace(
							await ctx.get(Things, {}),
							SessionWorkspace,
							{
								workspace,
								name: "小队测试",
								input: { model: { provider: main, model: "faux-1" as ModelId, thinking: "off" } },
								by: { kind: "person", person: by.person },
							},
							ctx,
						)
					).workspace,
				),
			context,
		);
		await t.host.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session })).send(
					{ text: "test", author: { kind: "person", name: by.name, person: by.person }, requestId: uuidv7() },
					ctx,
				),
			context,
		);
		const end = Date.now() + 16000;
		const answers = () =>
			t.host.root(async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 40 }, ctx), context);
		while (Date.now() < end) {
			if ((await answers()).answers.some((a) => a.text === "finished")) break;
			await new Promise((r) => setTimeout(r, 250));
		}
		const rows = await t.host.root(async (ctx) => (await ctx.get(Store, {})).list({ session }, ctx), context);
		assert.equal(rows.entries[0]?.label, "archived", JSON.stringify({ answers: await answers(), errors: t.errors }));
		assert.deepEqual(t.errors, []);
	} finally {
		await t.close(context);
	}
});
