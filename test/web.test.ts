import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	testModelProvider,
	type Viewport,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { Outbox, said } from "../outbox.ts";
import { failingModel, failure, fixture } from "./fixture.ts";

const field = "[data-composer-field] [contenteditable=true]";
const row = (status: string) => `[data-wakeup-row=${status}]`;

/** 打开真实页面，结束时确认浏览器和服务端都没有报错或警告。 */
async function roam(
	test: TestContext,
	viewport: Viewport,
	script: readonly string[],
	work: (page: Awaited<ReturnType<typeof tools>>) => Promise<void>,
) {
	const plugins = [await fixture(test)];
	const shipped = [await failingModel(test)];
	const page = await openPage({ plugins, shipped, leaveOut: ["ssh"], viewport, as: owner }, context);
	try {
		await work(await tools(page, script));
		assert.deepEqual(await page.browser.leave(), []);
		assert.deepEqual(page.browser.errors, []);
		assert.deepEqual(page.server.errors, []);
	} finally {
		await page.close(context);
	}
}
async function tools(page: Awaited<ReturnType<typeof openPage>>, script: readonly string[]) {
	const { browser, server } = page;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const provider = await testModelProvider(server, { workspace: pi, by: page.as, script }, context);
	const client = await server.client(page.as, context);
	const visible = (selector: string) =>
		browser.wait(`document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`);
	return {
		page,
		browser,
		server,
		pi,
		provider,
		/** 等到待发送的正好有 `count` 条。 */
		entries: (count: number) =>
			client.root(async (ctx) => {
				const waiting = within(`待发送有 ${count} 条`, ctx);
				return until((await ctx.get(Outbox, {})).entries, (list) => list.length === count, waiting);
			}, context),
		presets: () => client.root(async (ctx) => until((await ctx.get(Outbox, {})).presets, () => true, ctx), context),
		visible,
		gone: (selector: string) => browser.wait(`!document.querySelector(${JSON.stringify(selector)})`),
		written: (text: string) =>
			browser.wait(
				`document.querySelector(${JSON.stringify(field)})?.textContent.includes(${JSON.stringify(text)})`,
			),
		/** 点一个看得见的按钮或链接，按文字或名称找。 */
		press: async (label: string, scope = "body") => {
			await browser.wait(`(() => {
				document.querySelector("[data-press]")?.removeAttribute("data-press");
				const named = (e) => [e.textContent.trim(), e.getAttribute("aria-label")].includes(${JSON.stringify(label)});
				const all = [...document.querySelectorAll(${JSON.stringify(`${scope} :is(button, a)`)})];
				const found = all.find((e) => e.getClientRects().length && !e.disabled && named(e));
				found?.setAttribute("data-press", "");
				return found;
			})()`);
			// 弹层展开时会挪动，等它停下再点。
			const still = `new Promise((done) => {
				const place = () => JSON.stringify(document.querySelector("[data-press]")?.getBoundingClientRect());
				const before = place();
				requestAnimationFrame(() => requestAnimationFrame(() => done(before === place())));
			})`;
			while (!(await browser.evaluate(still)));
			await browser.click("[data-press]");
		},
		/** 横向不能超出屏幕。 */
		fits: async () => {
			const wide = "document.documentElement.scrollWidth - document.documentElement.clientWidth";
			assert.equal(await browser.evaluate(wide), 0);
		},
		shot: async (name: string) => {
			if (process.env.PI_ROAM_SHOTS) await browser.screenshot(`${process.env.PI_ROAM_SHOTS}/${name}.png`);
		},
	};
}

it("从新会话页带着内容来安排新对话，加附件和常用时间，再到管理页编辑、撤销和发送", { skip: BROWSER_SKIP }, (test) =>
	roam(test, DESKTOP, ["看完了"], async ({ page, browser, pi, entries, presets, ...on }) => {
		await page.open("/?app=pi.coding.app");
		await browser.type(field, "检查文档 ");
		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-new]");
		await on.written("检查文档");
		await on.visible("[data-wakeup-attach]:not(:disabled)");

		// 选文件、粘贴和拖放走同一条上传。
		const files = (name: string, then: string) =>
			browser.evaluate(`(() => {
				const files = new DataTransfer();
				files.items.add(new File(["附件里的内容"], ${JSON.stringify(name)}));
				const field = document.querySelector(${JSON.stringify(field)});
				const input = document.querySelector("[data-wakeup-file]");
				const how = { bubbles: true, cancelable: true };
				${then}
			})()`);
		await files("一.txt", 'input.files = files.files; input.dispatchEvent(new Event("change", how));');
		await on.written("一.txt");
		await files("二.txt", 'field.dispatchEvent(new ClipboardEvent("paste", { ...how, clipboardData: files }));');
		await on.written("二.txt");
		await files("三.txt", 'field.dispatchEvent(new DragEvent("drop", { ...how, dataTransfer: files }));');
		await on.written("三.txt");

		// 展开哪个选项，输入框都不移动。
		const top = async () => (await browser.box("[data-composer-field]")).y;
		const start = await top();
		await on.press("添加或删除常用时间");
		await on.visible("[data-wakeup-add]");
		assert.equal(await top(), start);
		await on.press("删除「30 分钟后」");
		await browser.wait("!document.querySelector('[aria-label=\"删除「30 分钟后」\"]')");
		// 时间框里默认是 02:00，焦点已经在里面，回车就添加并选中。
		await browser.click("[data-wakeup-new] input[type=time]");
		await browser.enter();
		await browser.wait(
			"document.querySelector('[data-wakeup-new] [aria-pressed=true]').textContent.startsWith('2 小时后')",
		);
		assert.deepEqual(await presets(), [
			{ kind: "after", minutes: 60 },
			{ kind: "after", minutes: 120 },
		]);
		await on.press("自定义时间");
		await on.visible("[data-wakeup-new] input[type=date]");
		assert.equal(await top(), start);
		await browser.evaluate(
			"[...document.querySelectorAll('[data-wakeup-new] button')].find((e) => e.textContent.startsWith('2 小时后')).click()",
		);
		await on.shot("new");

		await browser.click("[data-composer-send]");
		await on.visible("[data-wakeup-note]");
		const [item] = await entries(1);
		assert.equal(said(item!.parts).replaceAll(/\s+/g, " ").trim(), "检查文档 @一.txt @二.txt @三.txt");
		assert.equal(item!.to.kind === "new" && item!.to.workspace, pi);
		assert.ok(Math.abs(item!.at - Date.now() - 7_200_000) < 60_000);
		assert.equal((await browser.text(field)).trim(), "");
		await on.press("撤回");
		await on.written("三.txt");
		await entries(0);
		await browser.click("[data-composer-send]");
		const [planned] = await entries(1);
		await on.press("去管理");

		await on.visible(row("pending"));
		await on.press("编辑");
		await on.visible(row("editing"));
		await on.written("三.txt");
		await browser.type(`${row("editing")} ${field}`, "，改过");
		await on.press("保存");
		await on.visible(row("pending"));
		const [edited] = await entries(1);
		assert.match(said(edited!.parts), /，改过/);
		await on.press("取消");
		await on.visible(row("cancelled"));
		await entries(0);
		await on.press("撤销");
		await on.visible(row("pending"));
		assert.equal((await entries(1))[0]!.at, planned!.at, "没改时间就保留原来的秒");
		await on.shot("manage");
		await on.press("立即发送");
		await on.visible(row("sent"));
		await on.press("打开对话");
		await browser.wait("document.body.textContent.includes('看完了')");
		await on.shot("opened");
	}),
);

it("手机上在已有对话里选时间就定好，撤回后内容回到输入框，额度重置后能接着发", { skip: BROWSER_SKIP }, (test) => {
	const limited = failure("You have hit your ChatGPT usage limit (plus plan). Try again in ~154 min.");
	return roam(test, PHONE, [limited, "好"], async ({ page, browser, server, pi, provider, entries, ...on }) => {
		const input = { model: { provider, model: "faux-1" as ModelId, thinking: "off" } } as const;
		const by = { kind: "person", person: page.as.person } as const;
		const { workspace } = await server.host.root(
			async (ctx) =>
				makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, { workspace: pi, name: "审查", input, by }, ctx),
			context,
		);
		const session = sessionOf(workspace);
		await server.host.root(async (ctx) => {
			const message = { author: page.as, text: "审查今天的提交", requestId: "first" };
			await (await ctx.get(SessionControl, { session })).send(message, ctx);
		}, context);
		await page.open(`/w/${pi}/${session}?app=pi.coding.app`);
		await browser.wait("document.body.textContent.includes('Try again in')");
		const failed = Date.now();

		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-menu]");
		assert.equal(await browser.evaluate("document.querySelector('[data-wakeup-menu] button').disabled"), true);
		await browser.escape();
		await on.gone("[data-wakeup-menu]");
		await browser.type(field, "顺便更新 README");
		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-menu] button:not(:disabled)");
		await on.shot("chat-menu");
		await browser.evaluate(
			"[...document.querySelectorAll('[data-wakeup-menu] button')].find((e) => e.textContent.startsWith('额度重置后')).click()",
		);
		await on.gone("[data-wakeup-menu]");
		await on.visible("[data-wakeup-waiting]");
		assert.equal((await browser.text(field)).trim(), "");
		const [item] = await entries(1);
		assert.deepEqual(item!.to, { kind: "chat", session, conversation: "1" });
		assert.ok(Math.abs(item!.at - failed - 154 * 60_000 - 30_000) < 30_000);
		await on.fits();
		await on.shot("chat-waiting");

		// 后来写的留在撤回的内容后面。
		await browser.type(field, "后来写的");
		await on.press("撤回");
		await on.gone("[data-wakeup-waiting]");
		await browser.wait(
			`/顺便更新 README[^]*后来写的/.test(document.querySelector(${JSON.stringify(field)}).textContent)`,
		);
		await entries(0);
		await browser.click("[data-wakeup-clock]");
		await on.press("自定义时间…");
		await on.press("定时");
		await on.gone("[data-wakeup-menu]");
		assert.equal(new Date((await entries(1))[0]!.at).getHours(), 9);

		await browser.evaluate("window.kept = true");
		await browser.click("[data-wakeup-clock]");
		await on.press("全部定时任务1");
		await on.visible(`[data-wakeup-manage] ${row("pending")}`);
		assert.equal(await browser.evaluate("window.kept"), true, "在页面内跳转，不能整页刷新");
		await on.fits();
		await on.shot("phone-manage");
		await on.press("新对话");
		await on.visible("[data-wakeup-new]");
		await on.press("添加或删除常用时间");
		await on.fits();
		await on.shot("phone-new");
	});
});
