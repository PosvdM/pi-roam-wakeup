import { arr, bool, int, method, obj, Server, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { wakeup } from "./plugin.ts";

export const maxText = 32_768;
export const horizon = 30 * 86_400_000;
export const grace = 60_000;
export const destination = { session: SessionId, conversation: ConversationKey };
export const version = { id: str({ min: 36, max: 36 }), revision: int({ min: 1 }) };
export const content = { text: str({ min: 1, max: maxText }), at: int(), awake: bool(), catchUp: bool() };
export const message = {
	...version,
	...destination,
	...content,
	status: str<"pending" | "sending" | "expired" | "failed">(),
};
export const Message = obj(message);
export type Message = Static<typeof Message>;
export type Destination = Pick<Message, "session" | "conversation">;

// 页面不能指定发送人，也不能改投其他对话。Agent 的提醒工具不接触发件箱。
export const Outbox = wakeup.remote("outbox", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: {
		canKeepAwake: bool(),
		entries: arr(Message),
		pending: arr(obj(destination)),
	},
	methods: {
		create: method(obj({ ...destination, ...content }), Message),
		edit: method(obj({ ...version, ...content }), Message),
		now: method(obj(version)),
		cancel: method(obj(version)),
	},
});
