#!/usr/bin/env node
// 测试入口：先 esbuild 打包，再用 Node 22 跑 node --test。
//
// 两道环境坎：
// 1. `node --test *.ts` 要走 --experimental-strip-types，那条路径在 amaro 的 wasm 上 OOM；
// 2. node:sqlite 只有 Node 22+ 有。
// 所以：esbuild 打包成 cjs（绕开 1），并优先挑机器上装好的 Node 22（绕开 2）。

import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const candidates = [
  process.env.GP_NODE,
  "/home/xue/.workbuddy/binaries/node/versions/22.22.2/bin/node",
  process.execPath,
].filter(Boolean);

const node = candidates.find((bin) => {
  if (!existsSync(bin)) return false;
  const probe = spawnSync(bin, ["-e", "require('node:sqlite')"], { stdio: "ignore" });
  return probe.status === 0;
});

if (!node) {
  console.error("找不到带 node:sqlite 的 Node（需要 Node 22+），设 GP_NODE=<path> 指一个");
  process.exit(1);
}

const build = spawnSync(process.execPath, [path.join(root, "scripts/build.mjs"), "test"], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

// 只跑本次构建产出的文件名（shared-*/server-*/kid-* 前缀），避免 .tmp 里的历史产物被重复执行
const includeUi = process.argv.includes("--ui");
const files = readdirSync(path.join(root, ".tmp/test"))
  .filter((name) => name.endsWith(".test.cjs") && /^(shared|server|kid)-/.test(name))
  // kid-* 是 jsdom 界面测试。它要挂真 React，而机器只剩几百 MB 内存，
  // 哪个用例赶上内存谷底就整个进程被 undici 的 wasm OOM 带走（换着用例挂，不确定）。
  // 所以默认不跑，手动 `node scripts/test.mjs --ui` 时才跑。
  .filter((name) => includeUi || !name.startsWith("kid-"))
  .sort()
  .map((name) => path.join(".tmp/test", name));

if (!files.length) {
  console.error(".tmp/test 里没有测试产物，检查一下 build.mjs test");
  process.exit(1);
}

const run = spawnSync(node, ["--test", ...files], {
  cwd: root,
  stdio: "inherit",
  // jsdom 装在隔离工作区（不污染项目依赖），靠 NODE_PATH 让 kid 的界面测试找得到；
  // 工作区位置用 GP_JSDOM_MODULES=<某处/node_modules> 指定
  env: {
    ...process.env,
    NODE_PATH: [
      path.join(root, "node_modules"),
      process.env.GP_JSDOM_MODULES,
      "/home/xue/.workbuddy/binaries/node/workspace/node_modules",
    ]
      .filter((dir) => dir && existsSync(dir))
      .join(path.delimiter),
  },
});
process.exit(run.status ?? 1);
