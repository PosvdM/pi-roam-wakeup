import { attention, viewer } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import { wakeup } from "./plugin.ts";

/** 「定时任务」页面。它本身不存数据，侧栏会自动列出这个对象，点开就是页面。 */
export const PageKind = wakeup.thing("page", {
	version: 1,
	seed: { name: "定时任务", input: {} },
	// 只在某个项目里有权限的人，也能从那个项目打开。
	ticks: { open: { label: messages.message("open"), for: "people", atLeast: viewer, here: true } },
});
export const PageView = wakeup.view("page");

/** 最近失败的会话。新对话没有自己的报错，从这些会话里读额度重置时间。 */
export const Failed = wakeup.selection("failed", {
	kinds: [SessionWorkspace],
	depth: "below",
	where: attention("failed"),
	sort: [{ by: "touchedAt", dir: "desc" }],
});
