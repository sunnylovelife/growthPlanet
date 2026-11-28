#!/usr/bin/env node
// 构建脚本：孩子端 + 家长后台 + 服务端。
//
// 为什么不用 vite：这台机器的 shell 有 `ulimit -v 4194304`（4GB 虚拟内存），
// Node 里任何 WebAssembly 实例化都会 OOM——包括内置 fetch（undici 的 llhttp wasm）
// 和 `--experimental-strip-types`（amaro wasm）。import vite 就会触发，直接崩。
// esbuild 是原生二进制、纯内存拷贝，不受影响，产物与 vite 的 dist 结构一致（assets/app.js）。
//
// 产物名固定，靠 index.html 里的 ?v=<内容哈希> 破缓存（assets 是 immutable 长缓存）。
//
// 用法：node scripts/build.mjs [kid|admin|server|all]

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 直接调原生二进制，不 import esbuild 的 JS API（理由见文件头）。
// 平台包按 process.arch 选：Rosetta 下跑 x64 的 Node，装上的也是 darwin-x64。
function findEsbuild() {
  if (process.env.ESBUILD_BIN) return process.env.ESBUILD_BIN;
  try {
    const fromEsbuild = createRequire(createRequire(path.join(root, "package.json")).resolve("esbuild"));
    return fromEsbuild.resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
  } catch {
    return "/home/xue/.workbuddy/binaries/node/workspace/node_modules/@esbuild/linux-x64/bin/esbuild";
  }
}

const esbuild = findEsbuild();

if (!existsSync(esbuild)) {
  console.error(`找不到 esbuild：${esbuild}\n先在仓库根目录 pnpm install，或用 ESBUILD_BIN=<path> 指定`);
  process.exit(1);
}

function run(args) {
  const result = spawnSync(esbuild, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function buildWeb(name, base = "/") {
  const dir = path.join(root, "apps", name);
  const dist = path.join(dir, "dist");
  mkdirSync(path.join(dist, "assets"), { recursive: true });
  const js = path.join(dist, "assets/app.js");
  run([
    path.join(dir, "src/main.tsx"),
    "--bundle",
    "--format=esm",
    "--jsx=automatic",
    "--minify",
    "--charset=utf8",
    "--target=es2020",
    `--define:process.env.NODE_ENV='"production"'`,
    `--outfile=${js}`,
    "--log-level=warning",
  ]);

  const hash = createHash("sha1").update(readFileSync(js)).digest("hex").slice(0, 8);
  const source = readFileSync(path.join(dir, "index.html"), "utf8");
  const html = source.replace(
    /<script type="module" src="\/src\/main\.tsx"><\/script>/,
    [
      `<script type="module" crossorigin src="${base}assets/app.js?v=${hash}"></script>`,
      `    <link rel="stylesheet" crossorigin href="${base}assets/app.css?v=${hash}">`,
    ].join("\n    "),
  );
  if (!html.includes(`app.js?v=${hash}`)) {
    console.error(`${name} 的 index.html 没找到入口 script，检查一下模板`);
    process.exit(1);
  }
  writeFileSync(path.join(dist, "index.html"), html);
  console.log(`✔ ${name} → apps/${name}/dist（app.js?v=${hash}）`);
}

function buildServer() {
  run([
    path.join(root, "apps/server/src/index.ts"),
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--target=node22",
    "--external:node:*",
    "--external:playwright-core",
    `--outfile=${path.join(root, "apps/server/dist/index.cjs")}`,
    "--log-level=error",
  ]);
  console.log("✔ server → apps/server/dist/index.cjs");
}

// 测试也要走 esbuild：`node --test *.ts` 需要 --experimental-strip-types，
// 而那条路径会在 amaro 的 wasm 上 OOM，所以先打成 cjs 再交给 node --test。
function buildTests() {
  const outDir = path.join(root, ".tmp/test");
  mkdirSync(outDir, { recursive: true });
  // 用「所属包名 + 文件名」做产物名：packages/shared 和 apps/server 下都有 vocab.test.ts，
  // 直接取 basename 会互相覆盖，测试静默少跑一半
  const sources = [
    ...readdirSync(path.join(root, "packages/shared/test")).filter((f) => f.endsWith(".test.ts"))
      .map((f) => ({ source: path.join(root, "packages/shared/test", f), name: `shared-${f}` })),
    ...readdirSync(path.join(root, "apps/server/test")).filter((f) => f.endsWith(".test.ts"))
      .map((f) => ({ source: path.join(root, "apps/server/test", f), name: `server-${f}` })),
    ...readdirSync(path.join(root, "apps/kid/test")).filter((f) => f.endsWith(".test.ts"))
      .map((f) => ({ source: path.join(root, "apps/kid/test", f), name: `kid-${f}` })),
  ];
  for (const { source, name } of sources) {
    run([
      source,
      "--bundle",
      "--platform=node",
      "--format=cjs",
      "--target=node22",
      "--external:node:*",
      "--external:playwright-core",
      // jsdom 装在隔离工作区，靠 NODE_PATH 找，不打进产物（2MB+ 的 cjs 会拖慢每次测试）
      "--external:jsdom",
      // 界面测试要挂真组件，开发版 React DOM 比生产版大一个数量级；
      // 这台机器只剩几百 MB 内存，用开发版会直接被 OOM killer 干掉
      `--define:process.env.NODE_ENV='"production"'`,
      `--outfile=${path.join(outDir, name.replace(/\.ts$/, ".cjs"))}`,
      "--log-level=error",
    ]);
  }
  console.log(`✔ tests → .tmp/test（${sources.length} 个）`);
}

const target = process.argv[2] || "all";
if (target === "kid" || target === "all") buildWeb("kid", "/");
if (target === "admin" || target === "all") buildWeb("admin", "/admin/");
if (target === "server" || target === "all") buildServer();
if (target === "test") buildTests();
if (target === "verify") {
  // 一次性验收脚本：走 HTTP 打真实例。
  // 必须打 cjs：ESM 下 import node:http 会连带加载 undici 的 llhttp wasm，本机直接 OOM。
  run([
    path.join(root, "apps/server/scripts/verify-spell.ts"),
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--target=node22",
    "--external:node:*",
    "--external:playwright-core",
    `--outfile=${path.join(root, ".tmp/verify-spell.cjs")}`,
    "--log-level=error",
  ]);
  console.log("✔ verify → .tmp/verify-spell.cjs");
}
if (target === "simulate") {
  // 多天模拟：进程内起服务、时钟自己拨，看复习节奏跨天跑成什么样。
  // 同样必须打 cjs，理由见上。
  run([
    path.join(root, "apps/server/scripts/simulate-vocab.ts"),
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--target=node22",
    "--external:node:*",
    "--external:playwright-core",
    `--outfile=${path.join(root, ".tmp/simulate.cjs")}`,
    "--log-level=error",
  ]);
  console.log("✔ simulate → .tmp/simulate.cjs");
}
