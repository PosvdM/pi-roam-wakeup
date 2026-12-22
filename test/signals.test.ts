import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { it } from "node:test";
import { clearSignal, due, Monitor, pathOf, signal } from "../signals.ts";

it("定时必须有时区，过去的时间不能重排", async () => {
	const now = Date.parse("2030-01-01T00:00:00Z");
	assert.throws(() => due("2030-02-30T01:00Z", Date.parse("2030-02-15T00:00Z")));
	const at = due("2030-01-01T08:01:00+08:00", now);
	assert.equal(at, now + 60000);
	for (const value of ["2030-01-01T08:01:00", "2030-01-01T00:00:00Z", "2030-03-01T00:00:00Z"])
		assert.throws(() => due(value, now));
	const job = { kind: "timer", id: randomUUID(), at };
	assert.equal(await signal(job, at - 1), null);
	assert.equal(await signal(job, at), "定时提醒");
});
it("监控启动宽限、心跳超时和异常信号", async (t) => {
	const id = randomUUID();
	const job = { kind: "quota", id, at: Date.now() };
	assert.throws(() => pathOf("../bad"));
	const file = pathOf(id);
	assert.equal(await signal(job, job.at), null);
	assert.match(String(await signal(job, job.at + 180000)), /未启动/);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, "alive", { flag: "wx" });
	t.after(() => clearSignal(id));
	const beat = (await stat(file)).mtimeMs;
	assert.equal(await signal(job, beat + 719999), null);
	assert.match(String(await signal(job, beat + 720000)), /心跳/);
	await writeFile(file, "private text");
	assert.doesNotMatch(String(await signal(job, beat)), /private/);
});
it("连续三次失联再报警，睡眠恢复有宽限，但额度预警仍立即送达", async (t) => {
	const id = randomUUID();
	const start = Date.now();
	const file = pathOf(id);
	const job = { kind: "quota", id, at: start - 200000 };
	const m = new Monitor(start);
	assert.equal(await m.check(job, start), null);
	assert.equal(await m.check(job, start + 5000), null);
	assert.match(String(await m.check(job, start + 10000)), /未启动/);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, "alive", { flag: "wx" });
	t.after(() => clearSignal(id));
	assert.equal(await m.check(job, start + 15000), null);
	const resume = start + 900000;
	m.tick(resume, [job]);
	for (let i = 0; i < 4; i++) assert.equal(await m.check(job, resume + i * 5000), null);
	assert.match(String(await m.check(job, resume + 360000)), /心跳/);
	await writeFile(file, "quota");
	m.tick(resume + 500000, [job]);
	assert.match(String(await m.check(job, resume + 500000)), /额度预警/);
});
