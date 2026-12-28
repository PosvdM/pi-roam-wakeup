import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Roam 不允许插件目录嵌套。只复制包内文件，避免把 node_modules 中的内置插件当成子目录。
export async function fixture(t: TestContext) {
	const root = fileURLToPath(new URL("../", import.meta.url));
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-wakeup-"));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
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
