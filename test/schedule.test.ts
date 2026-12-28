import assert from "node:assert/strict";
import { it } from "node:test";
import { draftLength, readDraft, writeDraft } from "../draft.ts";
import { claimStatus } from "../mail-store.ts";
import { horizon, type Preset } from "../outbox.ts";
import { powerGuard } from "../power.ts";
import { resetTime } from "../quota.ts";
import {
	comparePresets,
	currentPick,
	dayTime,
	dueAt,
	fieldsOf,
	parseFields,
	presetAt,
	presetHint,
	presetName,
	sendAt,
	timeError,
	tomorrowMorning,
	toPreset,
} from "../time.ts";

const after = (minutes: number): Preset => ({ kind: "after", minutes });
const clock = (time: string): Preset => ({ kind: "clock", time });
/** 本地时间 2026 年 12 月 29 日 01:46:36。 */
const now = new Date(2026, 11, 29, 1, 46, 36).getTime();

it("已知重置时间取字段和网关提示中较晚的一个", () => {
	const at = Date.parse("2026-12-31T23:55:00Z");
	const retry = Date.parse("2027-01-01T00:15:00Z");
	assert.equal(resetTime('429 {"resets_in_seconds":100} until Jan 1 00:15 UTC+0', at), retry);
	assert.equal(resetTime(`{"resets_at":${retry / 1000}}`, at), retry);
	assert.equal(resetTime("Try again in ~20 min.", at), retry);
	assert.equal(resetTime("429", at), undefined);
});

it("选时间只到分钟，预计发送时间精确到秒。几点已经过了算明天", () => {
	const at = (preset: Preset) => sendAt(presetAt(preset, now), now);
	assert.equal(at(after(30)), "预计今天 02:16:36 发送");
	assert.equal(at(after(1439)), "预计明天 01:45:36 发送");
	assert.equal(at(clock("08:00")), "预计今天 08:00:00 发送");
	assert.equal(at(clock("01:46")), "预计明天 01:46:00 发送");
	assert.equal(sendAt(new Date(2027, 0, 3, 9).getTime(), now), "预计 1月3日 09:00:00 发送");
	assert.equal(dayTime(new Date(2026, 11, 28, 23, 59).getTime(), now), "昨天 23:59");
	assert.equal(presetHint(after(60), now), "02:46");
	assert.equal(presetHint(clock("01:00"), now), "明天");
	assert.deepEqual(tomorrowMorning(now), { date: "2026-12-30", time: "09:00" });
});

it("没填全、已经过了和太远的时间都不能用", () => {
	const wrong = (date: string, time: string) => timeError(parseFields({ date, time }), now);
	assert.equal(wrong("", "09:00"), "请填好日期和时间");
	assert.equal(wrong("2026-12-30", ""), "请填好日期和时间");
	assert.equal(wrong("2027-02-30", "12:00"), "请填好日期和时间");
	assert.equal(wrong("2026-12-29", "01:46"), "这个时间已经过了");
	assert.equal(wrong("2026-12-29", "01:47"), undefined);
	assert.equal(timeError(now + horizon, now), undefined);
	assert.equal(timeError(now + horizon + 1, now), "最多排到 30 天后");
	assert.equal(parseFields(fieldsOf(now)), now - 36_000);
});

it("同一个时间框既能填多久以后，也能填几点", () => {
	assert.deepEqual(toPreset("after", "02:00"), after(120));
	assert.deepEqual(toPreset("clock", "02:00"), clock("02:00"));
	assert.deepEqual(toPreset("clock", "00:00"), clock("00:00"));
	assert.equal(toPreset("after", "00:00"), undefined);
	assert.equal(toPreset("after", ""), undefined);
	assert.deepEqual([30, 60, 90, 1439].map(after).map(presetName), [
		"30 分钟后",
		"1 小时后",
		"1 小时 30 分后",
		"23 小时 59 分后",
	]);
	assert.deepEqual([clock("22:00"), after(60), clock("08:00"), after(5)].sort(comparePresets).map(presetName), [
		"5 分钟后",
		"1 小时后",
		"08:00",
		"22:00",
	]);
});

it("选中的常用时间删掉后改选第一个，删光后改选自定义时间", () => {
	const presets = [after(30), after(60)];
	const custom = { date: "2026-12-30", time: "09:00" };
	assert.deepEqual(currentPick(undefined, presets, undefined), after(30));
	assert.deepEqual(currentPick(after(60), presets, undefined), after(60));
	assert.deepEqual(currentPick(clock("08:00"), presets, undefined), after(30));
	assert.equal(currentPick(after(30), [], undefined), "custom");
	// 额度重置时间读不到时，这个选项也会消失。
	assert.equal(currentPick("reset", presets, now + 1), "reset");
	assert.deepEqual(currentPick("reset", presets, undefined), after(30));
	assert.equal(dueAt("reset", custom, now + 5, now), now + 5);
	assert.equal(dueAt("custom", custom, undefined, now), new Date(2026, 11, 30, 9).getTime());
	assert.equal(dueAt(after(1), custom, undefined, now), now + 60_000);
});

it("长粘贴和引用按发送时的样子还原，提及和附件原样保留，没传好的附件会标出来", () => {
	const chip = { id: "a", label: "片段" };
	assert.deepEqual(readDraft(["前", { ...chip, kind: "paste", text: "一\n二" }, "后"]), {
		parts: ["前一\n二后"],
		unfinished: false,
	});
	assert.deepEqual(readDraft([{ ...chip, kind: "quote", text: "甲\n乙" }, " 丙"]).parts, ["> 甲\n> 乙\n\n丙"]);
	const file = {
		kind: "mention",
		type: "pi.files.file" as never,
		subject: { path: "/a.png" },
		label: "a.png",
	} as const;
	const draft = ["看看 ", { ...file, id: "b" }, " 对不对"];
	const { parts } = readDraft(draft);
	assert.deepEqual(parts, ["看看 ", file, " 对不对"]);
	assert.deepEqual(readDraft(writeDraft(parts)).parts, parts);
	assert.equal(draftLength(draft), "看看 ".length + 1 + " 对不对".length);
	for (const kind of ["upload", "unknown"])
		assert.deepEqual(readDraft(["前", { ...chip, kind }]), { parts: ["前"], unfinished: true });
});

it("防睡眠进程意外退出后等待一分钟再申请", () => {
	const events: string[] = [];
	let time = 0;
	let fail: ((e: Error) => void) | undefined;
	const power = powerGuard(
		(lost) => {
			events.push("申请");
			fail = lost;
			return () => events.push("放行");
		},
		() => events.push("失败"),
		() => time,
	);
	for (const need of [false, true, true, false, false, true]) power.update(need);
	fail!(new Error("进程退出"));
	time = 59_999;
	power.update(true);
	assert.deepEqual(events, ["申请", "放行", "申请", "失败"]);
	time++;
	power.update(true);
	power.close();
	assert.deepEqual(events, ["申请", "放行", "申请", "失败", "申请", "放行"]);
});

it("恢复后按预约决定是否补发。未确认的投递过期后等人决定是否重试", () => {
	const draft = { at: 5, catchUp: false, status: "pending" } as const;
	assert.equal(claimStatus(draft, 60_005), "sending");
	assert.equal(claimStatus(draft, 60_006), "expired");
	assert.equal(claimStatus({ ...draft, status: "sending" }, 60_006), "failed");
	assert.equal(claimStatus({ ...draft, catchUp: true }, 600_005), "sending");
});
