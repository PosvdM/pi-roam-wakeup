import assert from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type SessionId,
	sessionOf,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { Wake } from "../contract.ts";
import { MailStore } from "../mail-store.ts";
import { wakeup } from "../plugin.ts";
import { type Acquire, powerGuard } from "../power.ts";
import { needsPower, serveWakeup } from "../server.ts";
import { Store, schedule } from "../store.ts";

const iso = (ms: number) => new Date(ms).toISOString();
const hour = 3_600_000;

it("六小时整默认开启，超过一毫秒默认关闭，显式开关优先。失败重试不会无限阻止睡眠", () => {
	const now = Date.UTC(2030, 0, 1);
	const at = now + 6 * hour;
	assert.equal(schedule(iso(at), undefined, now).awake, true);
	assert.equal(schedule(iso(at), false, now).awake, false);
	const later = schedule(iso(at + 1), undefined, now);
	assert.equal(later.awake, false);
	assert.equal(needsPower(later, at), false);
	const enabled = schedule(iso(at + 1), true, now);
	assert.equal(enabled.awake, true);
	assert.equal(needsPower(enabled, now), true);
	assert.equal(needsPower(enabled, enabled.at + 299_999), true);
	assert.equal(needsPower(enabled, enabled.at + 300_000), false);
});

it("成功投递后从最后一次投递算一分钟，插件退出立即释放", () => {
	let time = 0;
	const events: string[] = [];
	const power = powerGuard(
		() => {
			events.push("申请");
			return () => events.push("放行");
		},
		assert.fail,
		() => time,
	);
	power.update(true);
	power.delivered();
	power.update(false);
	time += 30_000;
	power.update(true);
	power.delivered();
	time += 59_999;
	power.update(false);
	assert.deepEqual(events, ["申请"]);
	time++;
	power.update(false);
	assert.deepEqual(events, ["申请", "放行"]);
	power.update(true);
	power.delivered();
	power.close();
	assert.deepEqual(events, ["申请", "放行", "申请", "放行"]);
});

function instance(acquire: Acquire | undefined) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const server = defineFacet((host) => serveWakeup(host, acquire));
	return kindServer({ name: wakeup.name, root, server }, Wake, context);
}

it("用户消息和代理提醒共用一个请求，改期、取消、重载和归档后按两张表的实际需求申请或放行", async () => {
	const events: string[] = [];
	const w = await instance(() => {
		events.push("申请");
		return () => events.push("放行");
	});
	const check = async (...expected: string[]) => {
		const end = Date.now() + 12_000;
		while (events.length < expected.length && Date.now() < end) await sleep(20);
		assert.deepEqual(events.splice(0), expected);
	};
	try {
		const workspace = await w.workspace(uuidv7() as SessionId);
		const session = sessionOf(workspace);
		const at = Date.now() + hour;
		const far = iso(at + 6 * hour);
		await w.host.root(async (ctx) => {
			const timers = await ctx.get(Store, {});
			const mail = await ctx.get(MailStore, {});
			const person = await (await ctx.get(Things, {})).owner({}, ctx);
			const msg = await mail.create(
				{
					person,
					to: { kind: "chat", session, conversation: ROOT_MAIN },
					parts: ["预约"],
					at,
					awake: true,
					catchUp: true,
				},
				ctx,
			);
			await check("申请");
			const first = await timers.add({ session, label: "一", at: iso(at) }, ctx);
			const key = { session, id: first.id };
			await mail.cancel({ person, id: msg.id, revision: msg.revision }, ctx);
			assert.equal((await timers.update({ ...key, at: far }, ctx)).awake, false);
			await check("放行");
			const second = await timers.add({ session, label: "二", at: iso(at) }, ctx);
			await check("申请");
			await timers.remove({ session, id: second.id }, ctx);
			await check("放行");
			assert.equal((await timers.update({ ...key, at: far, awake: true }, ctx)).awake, true);
			await check("申请");
		}, context);
		await w.reload();
		await check("放行", "申请");
		await w.things.setArchived({ parent: w.pi, workspace, archived: true }, context);
		await check("放行");
		assert.deepEqual(w.world.errors, []);
	} finally {
		await w.close();
	}
});

it("单人实例允许主代理请求防睡眠；多人实例和不支持的系统只设提醒", async () => {
	for (const supported of [true, false]) {
		const w = await instance(supported ? () => () => {} : undefined);
		try {
			const session = uuidv7() as SessionId;
			const workspace = await w.workspace(session);
			const thing = await w.thingIn(workspace);
			await w.holding({ kind: "worker", session }, workspace, thing, async (ref, ctx) => {
				const use = withTicks(ref, "use")!;
				const at = iso(Date.now() + hour);
				const far = iso(Date.now() + 8 * hour);
				const item = await use.create({ label: "一", at }, ctx);
				assert.equal(item.awake, supported);
				const id = item.id;
				assert.equal((await use.update({ id, at: far, awake: true }, ctx)).awake, supported);
				assert.equal((await use.update({ id, at: far }, ctx)).awake, false);
				await w.person("成员", workspace);
				assert.equal((await use.update({ id, at, awake: true }, ctx)).awake, false);
				assert.equal((await use.create({ label: "二", at }, ctx)).awake, false);
				assert.deepEqual(
					(await use.list({}, ctx)).entries.map((row) => row.awake),
					[false, false],
				);
			});
			assert.deepEqual(w.world.errors, []);
		} finally {
			await w.close();
		}
	}
});
