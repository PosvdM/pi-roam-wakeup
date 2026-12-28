import { method, obj, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { wakeup } from "./plugin.ts";

/** 额度用完而中断的对话恢复时，先写进这句话，让模型知道为什么隔了很久。 */
export const resumed = "之前额度用完了，现在已重置，继续";

/** 由会话进程提供，只写入对话，不启动模型。紧接着发出的用户消息会和它进同一次请求。 */
export const Resume = wakeup.remote("resume", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { note: method(obj({ conversation: ConversationKey, requestId: str({ min: 1, max: 200 }) })) },
});
