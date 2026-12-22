import { arr, method, obj, oneOf, str, viewer } from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { wakeup } from "./plugin.ts";

export { messages } from "./messages.ts";

const id = str({ min: 36, max: 36 });
const label = str({ min: 1, max: 120 });
const at = str({ min: 17, max: 35 });
export const Create = obj({ label, at });
export const Watch = obj({ label, kind: oneOf("quota", "report") });
export const Update = obj({ id, at });
export const Cancel = obj({ id });
export const Entry = obj({
	id,
	label,
	kind: oneOf("timer", "quota", "report"),
	at: str(),
	status: oneOf("pending", "sending"),
});
export const Result = obj({ status: oneOf("cancelled", "missing", "inflight") });
export const List = obj({ entries: arr(Entry) });

export const Wake = wakeup.thing("tools", {
	version: 1,
	seed: { name: "会话唤醒", input: {} },
	methods: {
		create: method(Create, Entry),
		watch: method(Watch, Entry),
		update: method(Update, Entry),
		cancel: method(Cancel, Result),
		list: method(obj({}), List),
	},
	ticks: {
		use: {
			label: messages.message("use"),
			for: "agents",
			gives: ["create", "watch", "update", "cancel", "list"],
			atLeast: viewer,
		},
	},
});
