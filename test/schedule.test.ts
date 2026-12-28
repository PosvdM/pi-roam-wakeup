import assert from "node:assert/strict";
import { it } from "node:test";
import { localTime, parseTime, readDraft, timeError } from "../draft.ts";
import { claimStatus } from "../mail-store.ts";
import { horizon } from "../outbox.ts";
import { powerGuard } from "../power.ts";
import { resetTime } from "../quota.ts";

it("已知重置时间取字段和网关提示中较晚的一个，预约再延迟 30 秒", () => {
	const at = Date.parse("2026-12-31T23:55:00Z");
	const retry = Date.parse("2027-01-01T00:15:00Z");
	assert.equal(resetTime('429 {"resets_in_seconds":100} until Jan 1 00:15 UTC+0', at), retry);
	assert.equal(resetTime(`{"resets_at":${retry / 1000}}`, at), retry);
	assert.equal(resetTime("Try again in ~20 min.", at), retry);
	assert.equal(resetTime("429", at), undefined);
	assert.equal(parseTime(localTime(retry), true), retry + 30_000);
	assert.equal(parseTime(localTime(retry + 30_000), false), retry + 30_000);
	assert.equal(parseTime(localTime(retry).slice(0, 16), false), retry);
	assert.ok(timeError(parseTime("2026-02-30T12:00", false), at));
	assert.ok(timeError(parseTime("", true), at));
	assert.ok(timeError(at, at));
	assert.equal(timeError(at + horizon, at), undefined);
	assert.ok(timeError(at + horizon + 1, at));
});

it("只接收能完整还原的草稿，编辑器中一个粘贴块只占一个位置", () => {
	const chip = { id: "a", label: "片段" };
	assert.deepEqual(readDraft(["前", { ...chip, kind: "paste", text: "一\n二" }, "后"]), {
		text: "前一\n二后",
		length: 3,
	});
	assert.equal(readDraft([{ ...chip, kind: "quote", text: "甲\n乙" }, " 丙"])?.text, "> 甲\n> 乙\n\n丙");
	for (const kind of ["mention", "upload", "unknown"])
		assert.equal(readDraft(["前", { ...chip, kind }, "后"]), undefined);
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
