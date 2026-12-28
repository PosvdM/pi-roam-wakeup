import { agentTool, defineFacet, obj, withTicks } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Cancel, Create, Entry, List, Result, Update, Wake } from "./contract.ts";

export default defineFacet((_host, self) => {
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
