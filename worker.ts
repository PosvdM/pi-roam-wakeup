import {
	agentTool,
	allow,
	constant,
	defineFacet,
	deny,
	type FacetHost,
	forbidden,
	obj,
	type PiRoamPrincipal,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationId, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { chord, LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, SessionHarness, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Cancel, Create, Entry, List, Result, Update, Wake } from "./contract.ts";
import { wakeup } from "./plugin.ts";
import { Resume, resumed } from "./resume.ts";

function serveResume(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		Resume,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			return {
				note: async ({ conversation }, ctx) => {
					// 会话进程可能刚启动，等它准备好。
					const open = (await until(harness, (value) => value !== undefined, ctx))!;
					await open.ready(ctx);
					const chat = await open.durable.conversation(conversationId(conversation), ctx);
					if (!chat || open.closing) throw forbidden("对话已不可用");
					const author = { kind: "plugin", plugin: wakeup.name, name: "定时发送" } as const;
					const { content, entry } = inputDraft(author, resumed, []);
					const message = { role: "user", content, timestamp: Date.now() } as const;
					await chat.commit(async (tx) => {
						const { run, runFailure } = await tx.doc(LiveDoc, chat.id);
						// 等待期间已经有人接着用这个对话，或者按了停止，就不用再解释。
						if (run || runFailure?.reason !== "model_error") return;
						// 同一次中断只解释一次，不管是重试还是换了一条消息。
						const requestId = `${wakeup.id("resumed")}:${runFailure.taskId}`;
						await chat.admit(tx, { type: "write", requestId, entry: { ...entry, model: [message] } });
					}, ctx);
					return null;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "server" ? allow({}) : deny("只供服务端投递定时消息")),
		},
	);
}

export default defineFacet((host, self) => {
	serveResume(host);
	thingHarness(self, Wake, (things) => {
		const use = withTicks(things.at(-1)?.ref, "use");
		if (!use) return {};
		return {
			description: "给本会话主代理定一次性提醒，到时间唤醒。",
			instructions:
				"at 是带时区的 ISO 8601 时间；label 是本会话唯一的用途（不要写密钥）。按 id 改期或取消。Windows 和 macOS 单人实例上，创建或改期时长在 6 小时内默认防睡眠，更远默认关闭，awake 可指定开关。收到提醒先核对当前任务和授权。",
			tools: [
				defineTool({
					name: agentTool(Wake.name, "create"),
					scope: "main",
					description: "在未来 30 天内定一次提醒。返回的 awake 表示是否请求防睡眠。",
					parameters: Create,
					structuredOutputSchema: Entry,
					execute: async (args, _api, context) => answered(await chord((ctx) => use.create(args, ctx), context)),
				}),
				defineTool({
					name: agentTool(Wake.name, "update"),
					scope: "main",
					description: "按 id 改期，仅限未开始投递的定时提醒。省略 awake 按新时间计算默认值。",
					parameters: Update,
					structuredOutputSchema: Entry,
					execute: async (args, _api, context) => answered(await chord((ctx) => use.update(args, ctx), context)),
				}),
				defineTool({
					name: agentTool(Wake.name, "cancel"),
					scope: "main",
					description: "取消本会话的提醒。inflight 表示可能已送达。",
					parameters: Cancel,
					structuredOutputSchema: Result,
					execute: async (args, _api, context) => answered(await chord((ctx) => use.cancel(args, ctx), context)),
				}),
				defineTool({
					name: agentTool(Wake.name, "list"),
					scope: "main",
					description: "列出本会话等待触发或正在投递的提醒。",
					parameters: obj({}),
					structuredOutputSchema: List,
					replay: "safe",
					execute: async (args, _api, context) => answered(await chord((ctx) => use.list(args, ctx), context)),
				}),
			],
		};
	});
});
