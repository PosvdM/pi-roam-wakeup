import { arr, bool, method, obj, oneOf, opt, str, viewer } from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { wakeup } from "./plugin.ts";

export { messages } from "./messages.ts";

const id = str({ min: 36, max: 36 });
const label = str({ min: 1, max: 120 });
const at = str({ min: 17, max: 35 });
const status = oneOf("pending", "sending");
const create = { label, at };
const update = { id, at };
export const Create = obj({ ...create, awake: opt(bool()) });
export const Update = obj({ ...update, awake: opt(bool()) });
export const Cancel = obj({ id });
const entry = { id, label, kind: oneOf("timer"), at: str(), status };
export const Entry = obj({ ...entry, awake: bool() });
export const Result = obj({ status: oneOf("cancelled", "missing", "inflight") });
export const List = obj({ entries: arr(Entry) });

// 版本 1 随 0.1.0 至 0.2.0 发布，是接口历史的起点，不能修改。
const EntryV1 = obj({ id, label, kind: oneOf("timer", "quota", "report"), at: str(), status });
const WakeV1 = wakeup.thing("tools", {
	version: 1,
	seed: { name: "会话唤醒", input: {} },
	methods: {
		create: method(obj(create), EntryV1),
		watch: method(obj({ label, kind: oneOf("quota", "report") }), EntryV1),
		update: method(obj(update), EntryV1),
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
const EntryV2 = obj(entry);
const WakeV2 = WakeV1.evolve((e) =>
	e
		.removeMethod("watch")
		.result("create", EntryV2)
		.result("update", EntryV2)
		.result("list", obj({ entries: arr(EntryV2) })),
);

/** 版本 3：创建和改期可指定防睡眠，结果和列表返回实际设置。 */
export const Wake = WakeV2.evolve((e) =>
	e.args("create", Create).args("update", Update).result("create", Entry).result("update", Entry).result("list", List),
);
