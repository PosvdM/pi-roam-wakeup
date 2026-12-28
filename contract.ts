import { arr, method, obj, oneOf, str, viewer } from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { wakeup } from "./plugin.ts";

export { messages } from "./messages.ts";

const id = str({ min: 36, max: 36 });
const label = str({ min: 1, max: 120 });
const at = str({ min: 17, max: 35 });
const status = oneOf("pending", "sending");
export const Create = obj({ label, at });
export const Update = obj({ id, at });
export const Cancel = obj({ id });
export const Entry = obj({ id, label, kind: oneOf("timer"), at: str(), status });
export const Result = obj({ status: oneOf("cancelled", "missing", "inflight") });
export const List = obj({ entries: arr(Entry) });

// 版本 1 随 0.1.0 至 0.2.0 发布，是接口历史的起点，不能修改。
const EntryV1 = obj({ id, label, kind: oneOf("timer", "quota", "report"), at: str(), status });
const WakeV1 = wakeup.thing("tools", {
	version: 1,
	seed: { name: "会话唤醒", input: {} },
	methods: {
		create: method(Create, EntryV1),
		watch: method(obj({ label, kind: oneOf("quota", "report") }), EntryV1),
		update: method(Update, EntryV1),
		cancel: method(Cancel, Result),
		list: method(obj({}), obj({ entries: arr(EntryV1) })),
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

/** 版本 2：只有定时提醒，没有 `watch`。 */
export const Wake = WakeV1.evolve((e) =>
	e.removeMethod("watch").result("create", Entry).result("update", Entry).result("list", List),
);
