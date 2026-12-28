import {
	arr,
	bool,
	int,
	lit,
	MessageSchema,
	method,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { LocationChoice, SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { wakeup } from "./plugin.ts";

export const maxText = 32_768;
export const horizon = 30 * 86_400_000;
export const grace = 60_000;

const Chat = obj({ kind: lit("chat"), session: SessionId, conversation: ConversationKey });
const Start = obj({
	kind: lit("new"),
	workspace: WorkspaceId,
	model: ModelChoice,
	location: opt(LocationChoice),
	shared: opt(bool()),
});
export type Chat = Static<typeof Chat>;
/** 到点才建的新对话。 */
export type Start = Static<typeof Start>;

export const version = { id: str({ min: 36, max: 36 }), revision: int({ min: 1 }) };
export const content = {
	to: union([Chat, Start]),
	parts: arr(SendPart, { min: 1, max: 1_000 }),
	at: int(),
	awake: bool(),
	catchUp: bool(),
};
export const Message = obj({
	...version,
	...content,
	status: oneOf("pending", "sending", "expired", "failed"),
	/** 上次没有发出去的原因。`words` 是 Roam 给人看的说明，有的报错没有。 */
	problem: str(),
	words: opt(MessageSchema),
});
export type Message = Static<typeof Message>;
export type Content = Pick<Message, keyof typeof content>;

/** 常用时间：多久以后，或者几点。 */
export const Preset = union([
	obj({ kind: lit("after"), minutes: int({ min: 1, max: 1439 }) }),
	obj({ kind: lit("clock"), time: str({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }) }),
]);
export type Preset = Static<typeof Preset>;

export const sent = { id: str(), at: int(), text: str(), session: SessionId, conversation: ConversationKey };
export const Sent = obj(sent);
export type Sent = Static<typeof Sent>;

/** 消息的文字。提及和附件写成 `@名称`，与 Roam 发送时一致。 */
export const said = (parts: Message["parts"]) =>
	parts.map((part) => (typeof part === "string" ? part : `@${part.label}`)).join("");

// 页面不能指定发送人。Agent 的提醒工具不接触发件箱。
export const Outbox = wakeup.remote("outbox", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	state: {
		canKeepAwake: bool(),
		entries: arr(Message),
		sent: arr(Sent),
		presets: arr(Preset),
	},
	methods: {
		create: method(obj(content), Message),
		edit: method(obj({ ...version, ...content }), Message),
		now: method(obj(version)),
		cancel: method(obj(version)),
		restore: method(obj(version)),
		addPreset: method(Preset),
		removePreset: method(Preset),
	},
});
