import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	callAnswer,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	person,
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
	as: Parameters<typeof openPage>[0]["as"] = owner,
) {
	const plugins = [await fixture(test)];
	const shipped = [await failingModel(test)];
	const page = await openPage({ plugins, shipped, leaveOut: ["ssh"], viewport, as }, context);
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
	const box = <T>(work: (box: Box, ctx: BoxContext) => Promise<T>) =>
		client.root(async (ctx) => work(await ctx.get(Outbox, {}), ctx), context);
	return {
		page,
		browser,
		server,
		pi,
		provider,
		/** 同一个人在另一台设备上操作。 */
		box,
		/** 等到待发送的正好有 `count` 条。 */
		entries: (count: number) =>
			box((box, ctx) => until(box.entries, (list) => list.length === count, within(`待发送有 ${count} 条`, ctx))),
		presets: () => box((box, ctx) => until(box.presets, () => true, ctx)),
		visible,
		gone: (selector: string) => browser.wait(`!document.querySelector(${JSON.stringify(selector)})`),
		/** 第一个找到的 `selector` 里有这些文字。 */
		says: (selector: string, text: string) =>
			browser.wait(
				`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`,
			),
		/** 用键盘按 `times` 次 Tab，等停下的按钮可用，返回它的文字。 */
		tab: async (times: number) => {
			const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
			for (let i = 0; i < times; i++) {
				await browser.call("Input.dispatchKeyEvent", { ...key, type: "rawKeyDown" });
				await browser.call("Input.dispatchKeyEvent", { ...key, type: "keyUp" });
			}
			await browser.wait('document.activeElement.ariaDisabled !== "true"');
			return browser.evaluate<string>("document.activeElement.textContent.trim()");
		},
		/** 点一个看得见的按钮或链接，按文字或名称找。 */
		press: async (label: string, scope = "body") => {
			await browser.wait(`(() => {
				document.querySelector("[data-press]")?.removeAttribute("data-press");
				const named = (e) => [e.textContent.trim(), e.getAttribute("aria-label")].includes(${JSON.stringify(label)});
				const all = [...document.querySelectorAll(${JSON.stringify(`${scope} :is(button, a)`)})];
				const usable = (e) => e.getClientRects().length && !e.disabled && e.ariaDisabled !== "true";
				const found = all.find((e) => usable(e) && named(e));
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

type BoxContext = Parameters<
	Parameters<Awaited<ReturnType<Awaited<ReturnType<typeof openPage>>["server"]["client"]>>["root"]>[0]
>[0];
type Box = Awaited<ReturnType<typeof boxOf>>;
const boxOf = (ctx: BoxContext) => ctx.get(Outbox, {});

it("从新会话页带着内容来安排新对话，加附件和常用时间，再到管理页编辑、撤销和发送", { skip: BROWSER_SKIP }, (test) => {
	const script = ["看完了", callAnswer("bash", { command: "sleep 20" })];
	return roam(test, DESKTOP, script, async ({ page, browser, server, pi, box, entries, presets, ...on }) => {
		await page.open("/?app=pi.coding.app");
		await browser.type(field, "检查文档 ");
		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-new]");
		await on.says(field, "检查文档");
		await on.visible("[data-wakeup-attach]:not(:disabled)");

		// 选文件、粘贴和拖放走同一条上传。
		const files = (name: string, then: string, scope = "[data-wakeup-new]") =>
			browser.evaluate(`(() => {
				const files = new DataTransfer();
				files.items.add(new File(["附件里的内容"], ${JSON.stringify(name)}));
				const field = document.querySelector("${scope} ${field}");
				const input = document.querySelector("${scope} [data-wakeup-file]");
				const how = { bubbles: true, cancelable: true };
				${then}
			})()`);
		const choose = 'input.files = files.files; input.dispatchEvent(new Event("change", how));';
		await files("一.txt", choose);
		await on.says(field, "一.txt");
		await files("二.txt", 'field.dispatchEvent(new ClipboardEvent("paste", { ...how, clipboardData: files }));');
		await on.says(field, "二.txt");
		await files("三.txt", 'field.dispatchEvent(new DragEvent("drop", { ...how, dataTransfer: files }));');
		await on.says(field, "三.txt");
		// 传到一半离开，回来提醒重新添加。
		await browser.evaluate("window.fetch = () => new Promise(() => {})");
		await files("四.txt", choose);
		await on.says("[data-wakeup-new] output", "正在上传 1 个附件");
		await on.press("管理");
		await on.visible("[data-wakeup-manage]");
		await on.press("新对话");
		await on.says("[data-wakeup-new] output", "有附件没传完，请重新添加");
		// 那边什么都没写就点时钟，这边的草稿不变。
		const draft = () => browser.evaluate<string>(`document.querySelector(${JSON.stringify(field)}).innerText`);
		const written = await draft();
		await page.open("/?app=pi.coding.app");
		await browser.click("[data-wakeup-clock]");
		await on.says(`[data-wakeup-new] ${field}`, "三.txt");
		assert.equal(await draft(), written);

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
		await on.says(field, "三.txt");
		await entries(0);
		await browser.click("[data-composer-send]");
		const [planned] = await entries(1);
		await on.press("去管理");

		await on.visible(row("pending"));
		await on.press("编辑");
		await on.says(row("editing"), "三.txt");
		await browser.type(`${row("editing")} ${field}`, "，改到一半");
		const catching = `[...document.querySelector("${row("editing")}").querySelectorAll("[role=switch]")].at(-1)`;
		await browser.evaluate(`${catching}.click()`);
		// 接着去改另一条，再去别的页面，改到一半的内容和设置都还在。
		const { id, revision, to, at, awake, catchUp } = planned!;
		const plan = { to, at: at + 60_000, awake, catchUp, parts: ["另一条"] };
		const other = await box((box, ctx) => box.create(plan, ctx));
		const second = `${row("editing")} ~ ${row("editing")}`;
		await on.press("编辑");
		await on.says(second, "另一条");
		await on.press("新对话");
		await on.visible("[data-wakeup-new]");
		await on.press("管理2");
		await on.says(row("editing"), "，改到一半");
		assert.equal(await browser.evaluate(`${catching}.ariaChecked`), "false");
		// 保存失败后放弃，再打开时内容是原来的，也没有上次的报错。
		await browser.evaluate("window.fetch = () => new Promise(() => {})");
		await files("五.txt", choose, second);
		await on.says(second, "正在上传 1 个附件");
		await browser.type(`${second} ${field}`, "，改过");
		await on.press("保存", second);
		await on.says(second, "附件还在上传，传完再试");
		await on.press("不改了", second);
		await on.gone(second);
		await on.press("编辑");
		await on.says(second, "另一条");
		assert.doesNotMatch(await browser.text(second), /改过|附件/);
		await on.press("不改了", second);
		await box((box, ctx) => box.cancel({ id: other.id, revision: other.revision }, ctx));
		await entries(1);
		// 另一台设备先改了同一条，这边不能盖掉。
		const elsewhere = { id, revision, to, at, awake, catchUp, parts: ["手机上改的"] };
		await box((box, ctx) => box.edit(elsewhere, ctx));
		await on.press("保存");
		await on.says(row("editing"), "这条消息已经变了");
		await on.press("不改了");
		await on.says(row("pending"), "手机上改的");
		await on.press("编辑");
		await on.says(row("editing"), "手机上改的");
		await browser.type(`${row("editing")} ${field}`, "，改过");
		await on.press("保存");
		await on.says(row("pending"), "手机上改的，改过");
		assert.equal((await entries(1))[0]!.at, at, "没改时间就保留原来的秒");

		// 用键盘取消和撤销，焦点跟到换上来的按钮。
		await browser.evaluate(`document.querySelector("${row("pending")} button").focus()`);
		assert.equal(await on.tab(2), "取消");
		await browser.enter();
		await on.visible(row("cancelled"));
		await entries(0);
		assert.equal(await on.tab(0), "撤销");
		await browser.enter();
		await on.visible(row("pending"));
		await entries(1);
		assert.equal(await on.tab(0), "编辑");
		await on.shot("manage");
		await on.press("立即发送");
		await on.visible(row("sent"));
		await on.gone(row("cancelled"));
		await on.press("打开对话");
		await on.says("body", "看完了");
		await on.shot("opened");

		// Agent 工作时，在菜单里按 Esc 只关菜单，不会停掉它。按回车也不会把消息马上发出去。
		await browser.type(field, "跑一遍测试");
		await browser.enter();
		await on.visible("[data-composer-stop]");
		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-menu]:focus");
		await browser.escape();
		await on.gone("[data-wakeup-menu]");
		await browser.type(field, "跑完告诉我");
		await browser.click("[data-wakeup-clock]");
		await on.visible("[data-wakeup-menu]:focus button:not(:disabled)");
		await browser.enter();
		assert.match(await on.tab(1), /^1 小时后/);
		await browser.enter();
		await on.says("[data-wakeup-waiting]", "跑完告诉我");
		await entries(1);
		await on.visible("[data-composer-stop]");

		// 从项目的新会话页点时钟，内容带过去，也安排在这个项目里。
		const project = await server.host.root(async (ctx) => {
			const device = await ctx.get(OneThing, { kind: ThisDevice.name });
			const machine = await until(device.thing, (thing) => thing !== undefined, ctx);
			const input = { machine, folder: server.home } as never;
			const by = { kind: "person", person: page.as.person } as const;
			const place = { workspace: pi, name: "网站改版", input, by };
			return (await makeWorkspace(await ctx.get(Things, {}), Project, place, ctx)).workspace;
		}, context);
		await page.open(`/w/${pi}/${project}?app=pi.coding.app`);
		await browser.type(field, "整理项目文档");
		await browser.click("[data-wakeup-clock]");
		await on.says(`[data-wakeup-new] ${field}`, "整理项目文档");
		await on.says("[data-wakeup-new]", "在「网站改版」里新建");
		await browser.click("[data-composer-send]");
		await on.visible("[data-wakeup-note]");
		const last = (await entries(2)).find(({ parts }) => said(parts).includes("整理项目文档"));
		assert.equal(last?.to.kind === "new" && last.to.workspace, project);
	});
});

it("没有新建权限的人能打开页面，看到原因", { skip: BROWSER_SKIP }, (test) =>
	roam(
		test,
		DESKTOP,
		[],
		async ({ page, ...on }) => {
			await page.open("/?app=pi.coding.app");
			await on.press("定时任务");
			await on.says("body", "你在这里不能新建对话");
			await on.press("管理");
			await on.says("[data-wakeup-manage]", "没有待发送的消息");
		},
		async (server, ctx) => {
			const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), ctx);
			return person(server, { name: "访客", in: [pi], role: "viewer" }, ctx);
		},
	),
);

it("手机上在已有对话里选时间就定好，撤回后内容回到输入框，额度重置后能接着发", { skip: BROWSER_SKIP }, (test) => {
	const limited = (minutes: number) =>
		failure(`You have hit your ChatGPT usage limit (plus plan). Try again in ~${minutes} min.`);
	const script = [limited(154), limited(600)];
	return roam(test, PHONE, script, async ({ page, browser, server, pi, provider, entries, ...on }) => {
		const input = { model: { provider, model: "faux-1" as ModelId, thinking: "off" } } as const;
		const by = { kind: "person", person: page.as.person } as const;
		const { workspace } = await server.host.root(
			async (ctx) =>
				makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, { workspace: pi, name: "审查", input, by }, ctx),
			context,
		);
		const session = sessionOf(workspace);
		const send = (text: string) =>
			server.host.root(async (ctx) => {
				const message = { author: page.as, text, requestId: text };
				await (await ctx.get(SessionControl, { session })).send(message, ctx);
			}, context);
		await send("审查今天的提交");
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

		// 选好的额度重置时间过了，动别的设置也不变，一直提示重新选。读到新的重置时间就换成新的，等人来选。
		const last = (selector: string) => `[...document.querySelectorAll("[data-wakeup-new] ${selector}")].at(-1)`;
		const reset = last("[aria-pressed]:has(small)");
		await browser.evaluate(`${reset}.click()`);
		await on.visible("[data-wakeup-at]");
		await browser.evaluate("(() => { const now = Date.now; Date.now = () => now() + 3 * 3_600_000; })()");
		await on.says("[data-wakeup-bad]", "这个时间已经过了");
		await browser.evaluate(`${last("[role=switch]")}.click()`);
		await browser.wait(`${last("[role=switch]")}.ariaChecked === "false"`);
		assert.match(await browser.evaluate(`${reset}.textContent`), /^额度重置后/);
		assert.equal(await browser.evaluate(`${reset}.ariaPressed`), "true");
		await send("再试一次");
		await browser.wait(`${reset}.ariaPressed === "false"`);
		await on.says("[data-wakeup-bad]", "这个时间已经过了");
		await browser.evaluate(`${reset}.click()`);
		await on.visible("[data-wakeup-at]");
		assert.equal(await browser.evaluate(`${reset}.ariaPressed`), "true");
	});
});
