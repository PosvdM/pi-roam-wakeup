import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { Outbox } from "../outbox.ts";
import { fixture } from "./fixture.ts";

it("从新对话输入框预约首条消息，切到手机布局编辑和取消", { skip: BROWSER_SKIP }, async (test) => {
	const page = await openPage(
		{ plugins: [await fixture(test), TEST_MODEL_PROVIDER], leaveOut: ["ssh"], viewport: DESKTOP, as: owner },
		context,
	);
	const { browser, server } = page;
	try {
		const workspace = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		await testModelProvider(server, { workspace, by: page.as }, context);
		await page.open("/?app=pi.coding.app");
		const prompt = "[data-composer-field] [contenteditable=true]";
		const clock = "[data-wakeup-clock]";
		const panel = "[data-wakeup-panel]";
		const save = "[data-wakeup-save]:not([hidden] *)";
		const visible = (selector: string) => browser.wait(`document.querySelector('${selector}')`);
		const closed = () => browser.wait(`!document.querySelector('${panel}')`);
		const choose = (label: string) =>
			browser.evaluate(
				`[...document.querySelectorAll('${panel} button')].find(b=>b.getClientRects().length && b.textContent==='${label}').click()`,
			);
		await visible(clock);
		await browser.type(prompt, "/review 定时检查文档");
		await browser.click(clock);
		await visible(`${save}:not(:disabled)`);
		await visible(`${panel} output`);
		assert.equal(await browser.evaluate(`document.querySelector('${panel} textarea').value`), "/review 定时检查文档");
		await choose("额度重置后");
		await visible(`${panel} input[aria-label=额度重置时间]`);
		await choose("30 分钟后");
		if (process.env.PI_ROAM_SHOTS) await browser.screenshot(`${process.env.PI_ROAM_SHOTS}/schedule.png`);
		await browser.click(save);
		await closed();
		assert.equal(await browser.evaluate(`document.querySelector('${prompt}').textContent.trim()`), "");
		const client = await server.client(page.as, context);
		const entries = () =>
			client.root(async (ctx) => until((await ctx.get(Outbox, {})).entries, () => true, ctx), context);
		const [item] = await entries();
		assert.equal(item?.text, "/review 定时检查文档");
		await browser.size(PHONE);
		await page.open(`/w/${workspace}/${item.session}?app=pi.coding.app`);
		await visible(clock);
		await browser.click(clock);
		await visible(`${panel} article`);
		if (process.env.PI_ROAM_SHOTS) await browser.screenshot(`${process.env.PI_ROAM_SHOTS}/queue.png`);
		await choose("编辑");
		await visible(save);
		await choose("1 小时后");
		await browser.click(save);
		await visible(`${panel} article`);
		assert.ok((await entries())[0]!.at > item.at);
		await choose("取消");
		await browser.wait(`!document.querySelector('${panel} article')`);
		assert.deepEqual(await entries(), []);
		assert.deepEqual(await browser.leave(), []);
		assert.deepEqual(server.errors, []);
	} finally {
		await page.close(context);
	}
});
