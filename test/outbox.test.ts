import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as context,
	type SessionId,
	sessionOf,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	AgentConversation,
	AgentKind,
	ROOT_MAIN,
	SessionControl,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { defaultPresets, MailStore } from "../mail-store.ts";
import { type Message, Outbox } from "../outbox.ts";
import { Resume, resumed } from "../resume.ts";
import { presetName } from "../time.ts";
import { failingModel, failure, fixture } from "./fixture.ts";

/** 谁说了什么，以及内容已经交给模型的附件。 */
type Said = { readonly by: string; readonly text: string; readonly files: readonly string[] };

/** 一台测试用的 Roam，带一个按脚本回答的模型。用完关闭，并确认服务端没有报错。 */
async function roam(test: TestContext, script: readonly string[], work: (roam: Roam) => Promise<void>) {
	const plugins = [await fixture(test)];
	const t = script.some((answer) => answer.startsWith(failure("")))
		? await testServer({ plugins, shipped: [await failingModel(test)], leaveOut: ["ssh"] }, context)
		: await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER], leaveOut: ["ssh"] }, context);
	const it = new Roam(t);
	try {
		await it.open(script);
		await work(it);
		assert.deepEqual(it.t.errors, []);
	} finally {
		await it.t.close(context);
	}
}
class Roam {
	t: Awaited<ReturnType<typeof testServer>>;
	by!: Awaited<ReturnType<typeof owner>>;
	pi!: WorkspaceId;
	model!: Extract<Message["to"], { kind: "new" }>["model"];
	constructor(t: Roam["t"]) {
		this.t = t;
	}
	async open(script: readonly string[]) {
		this.by = await owner(this.t, context);
		this.pi = await this.t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const provider = await testModelProvider(this.t, { workspace: this.pi, by: this.by, script }, context);
		this.model = { provider, model: "faux-1" as ModelId, thinking: "off" };
	}
	async restart() {
		this.t = await this.t.restart(context);
	}
	async session(name: string) {
		const input = { model: this.model };
		const by = { kind: "person", person: this.by.person } as const;
		const args = { workspace: this.pi, name, input, by };
		const made = await this.t.host.root(
			async (ctx) => makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, args, ctx),
			context,
		);
		return sessionOf(made.workspace);
	}
	/** Pi 下面的全部会话。 */
	async sessions() {
		const rows = await (await thingsStore(this.t.host, context)).children(this.pi, context);
		return rows.filter(({ kind }) => kind === SessionWorkspace.name).map(({ name }) => name);
	}
	/** 以某个人的身份使用发件箱。 */
	async box<T>(work: (box: Box, ctx: BoxContext) => Promise<T>, as = this.by) {
		const client = await this.t.client(as, context);
		return client.root(async (ctx) => work(await ctx.get(Outbox, {}), ctx), context);
	}
	entries(as = this.by) {
		return this.box((box, ctx) => until(box.entries, () => true, ctx), as);
	}
	sent(as = this.by) {
		return this.box((box, ctx) => until(box.sent, () => true, ctx), as);
	}
	/** 等到没有待发送的消息。 */
	drained(as = this.by) {
		return this.box(
			(box, ctx) => until(box.entries, (entries) => !entries.length, within("定时消息已投递", ctx)),
			as,
		);
	}
	/** 对话里的消息和回答，按先后排列。 */
	async said(session: SessionId): Promise<Said[]> {
		const client = await this.t.client(this.by, context);
		return client.root(async (ctx) => {
			const chat = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "read")!;
			const { items } = await chat.entries({ limit: 50 }, ctx);
			type Entry = {
				id: number;
				data?: { mentions?: { label: string; outcome: string }[] };
				model?: { role: string; content: string | { text?: string }[] }[];
			};
			return (items as Entry[])
				.sort((a, b) => a.id - b.id)
				.flatMap(({ data, model = [] }) => model.map((message) => ({ ...message, data })))
				.filter(({ role }) => role !== "system")
				.map(({ role, content, data }) => {
					const [head = "", ...rest] =
						typeof content === "string" ? [content] : content.map(({ text }) => text ?? "");
					const sender = /^<sender kind="(\w+)"/.exec(head)?.[1];
					const files = data?.mentions?.filter(({ outcome }) => outcome === "expanded") ?? [];
					return {
						by: sender ?? role,
						text: [...(sender ? [] : [head]), ...rest].join(""),
						files: files.map(({ label }) => label),
					};
				});
		}, context);
	}
	/** 等模型回答够 `count` 次，报错也算一次。 */
	async answered(session: SessionId, count: number) {
		for (let i = 0; i < 300; i++) {
			const said = await this.said(session);
			if (said.filter(({ by }) => by === "assistant").length >= count) return said;
			await sleep(100);
		}
		assert.fail(JSON.stringify({ said: await this.said(session), errors: this.t.errors }));
	}
}
type BoxContext = Parameters<Parameters<Awaited<ReturnType<Roam["t"]["client"]>>["root"]>[0]>[0];
type Box = Awaited<ReturnType<typeof boxOf>>;
const boxOf = (ctx: BoxContext) => ctx.get(Outbox, {});

const keyOf = ({ id, revision }: Message) => ({ id, revision });
const chat = (session: SessionId) => ({ kind: "chat", session, conversation: ROOT_MAIN }) as const;
const later = () => ({ at: Date.now() + 600_000, awake: false, catchUp: true });
/** 安排好，再立即发送。 */
const send = (roam: Roam, to: Message["to"], parts: Message["parts"]) =>
	roam.box(async (box, ctx) => {
		const item = await box.create({ ...later(), to, parts }, ctx);
		await box.now(keyOf(item), ctx);
		return item;
	});

it("只有本人能管理定时消息，重启后模型收到本人原文，编辑和取消不会误发", (test) =>
	roam(test, ["first", "second"], async (roam) => {
		const session = await roam.session("定时发送");
		const draft = { ...later(), to: chat(session), parts: ["草稿"] };
		const text = "原文中的第一行\n第二行 & < >";
		const edited = await roam.box(async (box, ctx) => {
			const a = await box.create(draft, ctx);
			await box.cancel(keyOf(a), ctx);
			await assert.rejects(box.create({ ...draft, parts: ["  "] }, ctx));
			await assert.rejects(box.create({ ...draft, at: 0 }, ctx));
			const b = await box.create(draft, ctx);
			const change = { ...draft, ...keyOf(b), at: Date.now() + 8000, parts: [text] };
			const updated = await box.edit(change, ctx);
			await assert.rejects(box.cancel(keyOf(b), ctx));
			await box.addPreset({ kind: "clock", time: "08:00" }, ctx);
			await box.addPreset({ kind: "after", minutes: 10 }, ctx);
			// 页面没选过时间就用第一个，所以给出去之前就排好。
			assert.deepEqual((await until(box.presets, () => true, ctx)).map(presetName), [
				"10 分钟后",
				"30 分钟后",
				"1 小时后",
				"08:00",
			]);
			return updated;
		});
		const guest = await person(roam.t, { name: "访客" }, context);
		await roam.box(async (box, ctx) => {
			assert.deepEqual(await until(box.entries, () => true, ctx), []);
			assert.deepEqual(await until(box.presets, () => true, ctx), defaultPresets);
			await assert.rejects(box.create(draft, ctx));
			await assert.rejects(
				box.create({ ...draft, to: { kind: "new", workspace: roam.pi, model: roam.model } }, ctx),
			);
			await assert.rejects(box.now(keyOf(edited), ctx));
		}, guest);
		assert.equal(
			await roam.t.host.root(
				async (ctx) =>
					(await ctx.get(MailStore, {})).claim({ person: roam.by.person, id: edited.id, revision: 1 }, ctx),
				context,
			),
			null,
		);
		await roam.restart();
		await roam.drained();
		assert.deepEqual(await roam.answered(session, 1), [
			{ by: "person", text, files: [] },
			{ by: "assistant", text: "first", files: [] },
		]);
		// 模拟消息已提交、队列尚未清理时重启，用同一请求号重投。
		await (await roam.t.client(roam.by, context)).root(async (ctx) => {
			const chat = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			const requestId = `posvdm.wakeup:${edited.id}`;
			await chat.submit({ parts: [text], whenBusy: "followUp", requestId }, ctx);
		}, context);
		await send(roam, chat(session), ["第二条"]);
		await roam.drained();
		const said = [text, "first", "第二条", "second"];
		assert.deepEqual(
			(await roam.answered(session, 2)).map(({ text }) => text),
			said,
		);
		assert.deepEqual(
			(await roam.sent()).map((row) => [row.text, row.session]),
			[
				["第二条", session],
				[text, session],
			],
		);
		// 预约时允许发送，到期前被撤权。等待送达不能绕过权限检查。
		const member = await person(roam.t, { name: "成员", in: [session] }, context);
		const item = await roam.box(async (box, ctx) => {
			await assert.rejects(box.create({ ...draft, awake: true }, ctx));
			return box.create(draft, ctx);
		}, member);
		await (await roam.t.client(roam.by, context)).root(async (ctx) => {
			const share = withTicks(await ctx.get(Workspace, { workspace: session }), "share")!;
			await share.unsetRole({ party: { kind: "person", person: member.person } }, ctx);
		}, context);
		await roam.box((box, ctx) => box.now(keyOf(item), ctx), member);
		await roam.drained(member);
		assert.deepEqual(await roam.sent(member), []);
		assert.deepEqual(
			(await roam.said(session)).map(({ text }) => text),
			said,
		);
	}));

it("到点才新建对话，用安排时选的模型和目录，附件的内容交给模型。建不成时说明原因，可以停止重试", (test) =>
	roam(test, ["看完了"], async (roam) => {
		const machine = await roam.t.host.root(
			async (ctx) => until((await ctx.get(OneThing, { kind: ThisDevice.name })).thing, (thing) => !!thing, ctx),
			context,
		);
		const folder = join(await realpath(roam.t.home), "项目");
		await mkdir(folder);
		await writeFile(join(folder, "说明.txt"), "附件里的内容");
		const file = { machine, path: join(folder, "说明.txt") };
		const location = { kind: "folder", location: { machine, folder } } as never;
		const start = { kind: "new", workspace: roam.pi, model: roam.model } as const;
		const parts: Message["parts"] = [
			"整理一下 ",
			{ kind: "mention", type: "pi.files.file" as never, subject: file, label: "说明.txt" },
		];
		const [placed, scratch] = await roam.box(async (box, ctx) => [
			await box.create({ ...later(), to: { ...start, location }, parts }, ctx),
			await box.create({ ...later(), to: start, parts: ["不选目录"] }, ctx),
		]);
		assert.deepEqual(await roam.sessions(), [], "还没到点，不能先出现空会话");
		// 重启后设置还在，到点时才建。
		await roam.restart();
		const sessions: SessionId[] = [];
		for (const item of [placed!, scratch!]) {
			await roam.box((box, ctx) => box.now(keyOf(item), ctx));
			await roam.box((box, ctx) =>
				until(box.entries, (list) => !list.some(({ id }) => id === item.id), within("新对话已发出", ctx)),
			);
			sessions.push((await roam.sent())[0]!.session);
		}
		const [first, second] = sessions as [SessionId, SessionId];
		const said = await roam.answered(first, 1);
		assert.deepEqual(said, [
			{ by: "person", text: "整理一下 @说明.txt", files: ["说明.txt"] },
			{ by: "assistant", text: "看完了", files: [] },
		]);
		assert.equal((await roam.answered(second, 1))[0]!.text, "不选目录");
		assert.deepEqual((await roam.sessions()).sort(), ["不选目录", "整理一下 @说明.txt"]);
		const agentOf = (session: SessionId) =>
			roam.t.host.root(async (ctx) => {
				const store = await thingsStore(roam.t.host, context);
				const row = (await store.placesIn(session, ctx)).find(({ kind }) => kind === AgentKind.name)!;
				const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: row.thing });
				return {
					location: await until(agent.location, () => true, ctx),
					model: await until(agent.model, () => true, ctx),
				};
			}, context);
		assert.deepEqual(await agentOf(first), { location: { machine, folder }, model: roam.model });
		const place = await agentOf(second);
		assert.equal(place.location?.machine, machine);
		assert.notEqual(place.location?.folder, folder);

		const missing = { ...start, model: { ...roam.model, model: "没有这个模型" as ModelId } };
		await send(roam, missing, ["建不成"]);
		await roam.box(async (box, ctx) => {
			const [item] = await until(box.entries, ([item]) => !!item?.problem, within("新建失败", ctx));
			assert.equal(item?.status, "sending");
			assert.equal(item?.words?.key, "modelNotOfferedHere");
			await box.cancel(keyOf(item!), ctx);
			assert.deepEqual(await until(box.entries, (list) => !list.length, ctx), []);
		});
		assert.equal((await roam.sessions()).length, 2);
	}));

/** 额度用完的报错，`seconds` 秒后重置。 */
const limit = (seconds: number) => failure(`You have hit your usage limit. {"resets_in_seconds":${seconds}}`);

it("额度用完后定的消息，恢复时先补一句说明，和原文一起交给模型。没到重置时间或已经继续就不补", (test) =>
	roam(test, [limit(1), limit(3000), "接着做", "好"], async (roam) => {
		const session = await roam.session("审查");
		await roam.t.host.root(async (ctx) => {
			const message = { author: roam.by, text: "审查今天的提交", requestId: "first" };
			await (await ctx.get(SessionControl, { session })).send(message, ctx);
		}, context);
		await roam.answered(session, 1);
		// 过了重置时间，会话进程也已经退出，和真等几个小时一样。
		await sleep(2000);
		const note = () =>
			roam.t.host.root(
				async (ctx) => (await ctx.get(Resume, { session })).note({ conversation: ROOT_MAIN }, ctx),
				context,
			);
		// 上次写了说明，原文却没发出去。同一次中断不再写第二句。
		await note();
		const lines: string[] = ["person 审查今天的提交", "assistant "];
		const check = async (text: string, answer: string, note = false) => {
			await send(roam, chat(session), [text]);
			await roam.drained();
			lines.push(...(note ? [`plugin ${resumed}`] : []), `person ${text}`, `assistant ${answer}`);
			const said = await roam.answered(session, lines.filter((line) => line.startsWith("assistant")).length);
			assert.deepEqual(
				said.map(({ by, text }) => `${by} ${text}`),
				lines,
			);
		};
		await check("顺便更新 README", "", true);
		await check("额度还没恢复就发", "接着做");
		await check("已经在正常对话", "好");

		// 投递前一刻对话已经恢复，也不写。只有服务端能写。
		await note();
		await (await roam.t.client(roam.by, context)).root(async (ctx) => {
			await assert.rejects(
				ctx.get(Resume, { session }).then((resume) => resume.note({ conversation: ROOT_MAIN }, ctx)),
			);
		}, context);
		assert.equal((await roam.said(session)).length, lines.length);
	}));

it("中断时还有排队的消息，恢复后先补说明，再依次处理排队的和定时的", (test) =>
	roam(test, [callAnswer("bash", { command: "sleep 3" }), limit(1), "回答排队的", "回答定时的"], async (roam) => {
		const session = await roam.session("排队");
		await (await roam.t.client(roam.by, context)).root(async (ctx) => {
			const chat = withTicks(await ctx.get(AgentConversation, { session, conversation: ROOT_MAIN }), "send")!;
			for (const text of ["跑测试", "排队的"])
				await chat.submit({ parts: [text], whenBusy: "followUp", requestId: text }, ctx);
		}, context);
		await roam.answered(session, 2);
		await sleep(2000);
		await send(roam, chat(session), ["定时的"]);
		await roam.drained();
		assert.deepEqual(
			(await roam.answered(session, 4))
				.filter(({ text }) => text)
				.map(({ by, text }) => `${by} ${text}`)
				.slice(-5),
			[`plugin ${resumed}`, "person 排队的", "assistant 回答排队的", "person 定时的", "assistant 回答定时的"],
		);
	}));
