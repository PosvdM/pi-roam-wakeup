import assert from "node:assert/strict";
import { copyFile, cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	type Facet,
	type Host,
	openStore,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { wakeup } from "../plugin.ts";

/** 测试结束后自动删除的临时目录。 */
export async function temporary(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-wakeup-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

// Roam 不允许插件目录嵌套。只复制包内文件，避免把 node_modules 中的内置插件当成子目录。
export async function fixture(t: TestContext) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const dir = await temporary(t);
	for (const file of await readdir(root)) {
		if (
			file.endsWith(".ts") ||
			file.endsWith(".tsx") ||
			file.endsWith(".module.css") ||
			["README.md", "package.json", "plugin.json"].includes(file)
		)
			await copyFile(join(root, file), join(dir, file));
	}
	return dir;
}

/** 写在测试模型的脚本里，让这一次回答变成报错。要配合 `failingModel` 使用。 */
export const failure = (text: string) => `!error ${text}`;
/**
 * Roam 的测试模型只会正常回答。复制一份，让它也能报错，目录交给 `testServer` 的 `shipped`。
 * 它按回答过几次来选脚本，报错不算，所以改成按本人的消息和工具结果一共有几条来选。
 */
export async function failingModel(t: TestContext) {
	const dir = await temporary(t);
	await cp(TEST_MODEL_PROVIDER, dir, { recursive: true });
	const file = join(dir, "worker.ts");
	let code = await readFile(file, "utf8");
	const change = (from: string, to: string) => {
		assert.ok(code.includes(from), "Roam 的测试模型改了写法");
		code = code.replace(from, to);
	};
	const start = "function answerOf(answer: string) {\n";
	const fail = 'return fauxAssistantMessage([], { stopReason: "error", errorMessage: answer.slice(7) });';
	change(start, `${start}\tif (answer.startsWith("!error ")) ${fail}\n`);
	change(
		'filter(({ role }) => role === "assistant").length',
		"filter((message) => message.role === 'toolResult' || JSON.stringify(message).includes('kind=\\\\\"person')).length - 1",
	);
	await writeFile(file, code);
	return dir;
}

/** 用 `facet` 打开 `path` 的数据库，运行 `work` 后关闭。 */
export async function openDatabase<T>(
	path: string,
	facet: Facet<PiRoamPrincipal>,
	work: (host: Host<PiRoamPrincipal>) => Promise<T>,
) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: wakeup.name, facet }], context);
		return await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}
