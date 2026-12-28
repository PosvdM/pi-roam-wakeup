import { wakeup } from "./plugin.ts";
// 中文只能登记为 `zh-Hans`。写成 `zh` 时，Roam 会改用只有这几句的 `zh`，自己的界面全变成英文。
export const messages = wakeup.messages({
	en: { use: "Schedule wakeups for this session", page: "Scheduled tasks", open: "Open" },
	"zh-Hans": { use: "安排本会话的唤醒", page: "定时任务", open: "打开" },
});
