// 孩子端背单词界面的渲染测试。
//
// 为什么要有它：这台机器起不来浏览器（Chromium/playwright 内部都走 undici 的 wasm，
// 4GB 虚拟内存下直接 OOM），所以拼写题输入框、错词复习这些 UI 一直只能靠"产物里有这串字符"
// 来间接确认。jsdom 能真的把组件挂载起来、模拟输入和点击，至少能抓住"渲染就崩"这类问题。
//
// 两个环境约束：
// 1. jsdom 装在隔离工作区（~/.workbuddy/binaries/node/workspace），靠 NODE_PATH 找得到，
//    不进项目依赖；找不到就跳过，不让别的测试跟着挂。
// 2. 不能用 `act()` 配开发版 React——机器只剩几百 MB 内存，开发版 React DOM 会直接被
//    OOM killer 干掉。产物用生产版 React，靠轮询等渲染落地。
//
// 已知没覆盖到的一块：**表单提交**（在拼写题输入框里按回车 / 点「确定」）。
// 只要触发 form 的 submit，jsdom 就会在测试收尾时抛一个 undici 的
// `WebAssembly.instantiate(): Out of memory`，把整个进程带走——功能断言其实都过了，
// 但进程死了算失败。查过 http/https.request、fetch 全局替换、jsdom 定时器、window.close，
// 都没定位到触发点，就先不测这条路径了。
// 提交这一环由服务端测试兜着（`apps/server/test/vocab.test.ts` 验了 choice 落库和判分），
// 客户端这边只保证渲染和禁用逻辑正确。

import assert from "node:assert/strict";
import test from "node:test";
import { VocabSession } from "../src/Vocab.tsx";

declare const require: (id: string) => any;

const WORKSPACE = "/home/xue/.workbuddy/binaries/node/workspace/node_modules";

function loadJsdom(): { JSDOM: new (html: string, opts: { url: string }) => { window: any } } | null {
  for (const id of ["jsdom", `${WORKSPACE}/jsdom`]) {
    try {
      return require(id);
    } catch {
      /* 换下一个位置找 */
    }
  }
  return null;
}

const jsdom = loadJsdom();
const skip = jsdom ? false : "没装 jsdom（npm i jsdom 到 ~/.workbuddy/binaries/node/workspace）";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const win = () => (globalThis as Record<string, any>).window;

/** 把 jsdom 的 window 装到全局。React DOM 只认全局 document。 */
function setupDom() {
  const dom = new (jsdom as NonNullable<typeof jsdom>).JSDOM(
    "<!doctype html><html><body><div id='app'></div></body></html>",
    { url: "http://127.0.0.1:8787/" },
  );
  const g = globalThis as Record<string, any>;
  const define = (name: string, value: unknown) => {
    try {
      g[name] = value;
    } catch {
      Object.defineProperty(g, name, { value, configurable: true, writable: true });
    }
  };
  define("window", dom.window);
  define("document", dom.window.document);
  // Node 22 自带只读的 navigator，得用 defineProperty 盖掉
  Object.defineProperty(g, "navigator", { value: dom.window.navigator, configurable: true, writable: true });
  define("HTMLElement", dom.window.HTMLElement);
  define("HTMLInputElement", dom.window.HTMLInputElement);
  define("Event", dom.window.Event);
  define("MouseEvent", dom.window.MouseEvent);
  define("Node", dom.window.Node);
  define("getComputedStyle", dom.window.getComputedStyle);
  // api.ts 里用了 new Headers(...)：那是 undici 的东西，这台机器上碰它就容易 OOM。
  // 换成够用的最小实现，把 undici 彻底挡在测试外面。
  define("Headers", FakeHeaders);
}

/** 只需要 has / set / get 三个方法，够 api.ts 判断 content-type。 */
class FakeHeaders {
  private map = new Map<string, string>();

  constructor(init?: Record<string, string>) {
    for (const [key, value] of Object.entries(init ?? {})) this.map.set(key.toLowerCase(), String(value));
  }

  has(name: string) {
    return this.map.has(name.toLowerCase());
  }

  set(name: string, value: string) {
    this.map.set(name.toLowerCase(), String(value));
  }

  get(name: string) {
    return this.map.get(name.toLowerCase()) ?? null;
  }
}

interface Call {
  path: string;
  body: unknown;
}

/** 拦截 fetch：按路径前缀返回事先写好的响应，并记下请求。 */
function stubFetch(routes: Record<string, unknown>, calls: Call[]) {
  (globalThis as Record<string, any>).fetch = async (path: string, init: { body?: string } = {}) => {
    calls.push({ path: String(path), body: init.body ? JSON.parse(init.body) : undefined });
    const key = Object.keys(routes).find((route) => String(path).startsWith(route));
    if (!key) return { ok: false, status: 404, json: async () => ({ error: `没准备 ${path} 的响应` }) };
    return { ok: true, status: 200, json: async () => routes[key] };
  };
}

/** 挂载组件。首屏渲染和 useEffect 里的请求都是异步的，具体等什么由调用方决定。 */
async function mount() {
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const container = (globalThis as Record<string, any>).document.getElementById("app");
  const root = createRoot(container);
  root.render(React.createElement(VocabSession, { onExit() {}, onFinished() {} }));
  await sleep(30);
  return { root, container };
}

/**
 * 轮询等到某个条件成立。
 * 不用固定 sleep：第一次挂载要连着加载 jsdom + React，比后面几次慢很多，
 * 写死 80ms 会时好时坏。
 */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`等不到${what}（等了 ${timeoutMs}ms）`);
}

function text(container: { textContent: string | null }) {
  return (container.textContent ?? "").replace(/\s+/g, " ").trim();
}

function buttonByText(container: any, label: string): any {
  const found = [...container.querySelectorAll("button")].find((node: any) => (node.textContent ?? "").includes(label));
  assert.ok(found, `没找到文案为「${label}」的按钮，页面上是：${text(container)}`);
  return found;
}

async function click(node: any) {
  const { MouseEvent } = win();
  node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await sleep(40);
}

/** 输入框改值：要绕过 React 的 value 追踪，得用原生 setter 再派发 input 事件。 */
async function type(input: any, value: string) {
  const w = win();
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await sleep(20);
}

test("拼写题：渲染输入框和字母提示，空着不让提交", { skip }, async () => {
  setupDom();
  const calls: Call[] = [];
  stubFetch({
    "/api/vocab/today": {
      status: "pending",
      questions: [
        { wordId: 7, type: "spell", prompt: "苹果", options: [], hint: "a____" },
        { wordId: 8, type: "en2zh", prompt: "banana", options: ["香蕉", "梨", "葡萄", "桃子"] },
      ],
      newCount: 2,
      reviewCount: 0,
    },
    "/api/vocab/answer": { correct: false, answer: "apple", stage: 0 },
  }, calls);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("把这个词拼出来"), "拼写题渲染出来");
    const body = text(container);
    assert.ok(body.includes("苹果"), "应该显示中文意思");
    assert.ok(body.includes("a____"), "应该显示首字母提示");
    assert.ok(body.includes("1/2"), "应该显示第几题");

    const input = container.querySelector("input");
    assert.ok(input, "拼写题应该有输入框");
    assert.equal(input.getAttribute("placeholder"), "在这里写英文");

    // 空着、或者只打了空格，都不能提交（避免孩子误触把答案交掉）
    assert.equal(buttonByText(container, "确定").disabled, true, "没填内容时提交按钮应该禁用");
    await type(input, "   ");
    assert.equal(buttonByText(container, "确定").disabled, true, "只有空格也不算填了");

    // 填了就能提交
    await type(input, "APPLE");
    assert.equal(input.value, "APPLE");
    assert.equal(buttonByText(container, "确定").disabled, false, "填了内容就该能提交");
    assert.equal(calls.filter((call) => call.path.startsWith("/api/vocab/answer")).length, 0, "还没点确定，不该发请求");
  } finally {
    root.unmount();
  }
});

test("中途退出再回来：题号接着之前的进度显示", { skip }, async () => {
  setupDom();
  stubFetch({
    "/api/vocab/today": {
      status: "pending",
      // 今天一共 8 题，已经答了 3 题，还剩 5 题
      answered: 3,
      newCount: 5,
      reviewCount: 3,
      questions: [
        { wordId: 10, type: "en2zh", prompt: "apple", options: ["苹果", "梨", "葡萄", "桃子"] },
        { wordId: 11, type: "en2zh", prompt: "pear", options: ["苹果", "梨", "葡萄", "桃子"] },
        { wordId: 12, type: "en2zh", prompt: "grape", options: ["苹果", "梨", "葡萄", "桃子"] },
        { wordId: 13, type: "en2zh", prompt: "peach", options: ["苹果", "梨", "葡萄", "桃子"] },
        { wordId: 14, type: "en2zh", prompt: "lemon", options: ["苹果", "梨", "葡萄", "桃子"] },
      ],
    },
  }, []);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("这个词是什么意思？"), "选择题渲染出来");
    // 不能又从 1/5 开始，否则孩子以为自己只做了 5 题
    assert.ok(text(container).includes("4/8"), `题号应该接着算：${text(container)}`);
    const bar = container.querySelector(".vocab-bar i") as any;
    assert.equal(bar.style.width, "38%", "进度条也要把之前答过的算进去");
  } finally {
    root.unmount();
  }
});

test("选择题：选项能点，答对时高亮正确项", { skip }, async () => {
  setupDom();
  const calls: Call[] = [];
  stubFetch({
    "/api/vocab/today": {
      status: "pending",
      questions: [{ wordId: 8, type: "en2zh", prompt: "banana", options: ["香蕉", "梨", "葡萄", "桃子"] }],
    },
    "/api/vocab/answer": { correct: true, answer: "香蕉", stage: 1 },
  }, calls);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("这个词是什么意思？"), "选择题渲染出来");
    const options = [...container.querySelectorAll("button")].filter((node: any) =>
      ["香蕉", "梨", "葡萄", "桃子"].includes((node.textContent ?? "").trim()));
    assert.equal(options.length, 4, "四个选项都要渲染出来");

    await click(options[1]); // 故意点错的选项「梨」
    const answered = calls.find((call) => call.path.startsWith("/api/vocab/answer"));
    assert.deepEqual(answered?.body, { wordId: 8, choice: "梨" });
    // 服务端说答案是「香蕉」：正确项高亮，点错的标红
    await waitFor(() => {
      const byLabel = (label: string) =>
        options.find((node: any) => (node.textContent ?? "").trim() === label)!.className;
      return byLabel("香蕉").includes("right") && byLabel("梨").includes("wrong");
    }, "答对/答错的样式");
  } finally {
    root.unmount();
  }
});

test("题答完没结算：自动补一次结算，成绩页能翻错词", { skip }, async () => {
  setupDom();
  const calls: Call[] = [];
  stubFetch({
    "/api/vocab/today": { status: "ready", answered: 2, correct: 1, questions: [] },
    "/api/vocab/finish": {
      total: 2,
      correct: 1,
      perfect: false,
      reward: 1,
      bonus: 0,
      claimId: 12,
      wrong: [
        { word: "apple", meaning: "苹果", choice: "appel" },
        { word: "pear", meaning: "梨", choice: "per" },
      ],
    },
  }, calls);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("今天背完了"), "成绩页");
    const body = text(container);
    assert.ok(calls.some((call) => call.path.startsWith("/api/vocab/finish")), "ready 状态要自动结算");
    assert.ok(body.includes("今天背完了"), `应该到成绩页：${body}`);
    assert.ok(body.includes("答对 1/2"), "要显示答对数");
    assert.ok(body.includes("这几个再记一下"), "错词复习应该渲染出来");
    assert.ok(body.includes("apple") && body.includes("苹果"), "错词要带单词和意思");
    assert.ok(body.includes("你答的是「appel」"), "要显示孩子自己填的答案");
    assert.ok(body.includes("1/2"), "两个错词要显示页码");

    await click(buttonByText(container, "下一个"));
    const after = text(container);
    assert.ok(after.includes("pear") && after.includes("梨"), `翻页后应该是第二个词：${after}`);
    assert.ok(after.includes("2/2"), "页码要跟着走");
  } finally {
    root.unmount();
  }
});

test("全对时不显示错词复习，背完只有奖励", { skip }, async () => {
  setupDom();
  stubFetch({
    "/api/vocab/today": {
      status: "done",
      questions: [],
      summary: { total: 5, correct: 5, reward: 3, bonus: 2, perfect: true },
      wrong: [],
    },
  }, []);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("今天已经背完了"), "已完成页");
    const body = text(container);
    assert.ok(body.includes("全对"), "要说明全对");
    assert.ok(body.includes("奖励 3 星币"), "要显示奖励");
    assert.ok(!body.includes("这几个再记一下"), "全对不该出现错词复习");
  } finally {
    root.unmount();
  }
});

test("今天已完成但当时有错词：再进来还能翻", { skip }, async () => {
  setupDom();
  stubFetch({
    "/api/vocab/today": {
      status: "done",
      questions: [],
      summary: { total: 5, correct: 3, reward: 1, bonus: 0, perfect: false },
      wrong: [{ word: "banana", meaning: "香蕉", choice: "bananna" }],
    },
  }, []);

  const { container, root } = await mount();
  try {
    await waitFor(() => text(container).includes("今天已经背完了"), "已完成页");
    const body = text(container);
    assert.ok(body.includes("banana") && body.includes("香蕉"), `已完成页也要能回顾错词：${body}`);
    assert.ok(body.includes("你答的是「bananna」"));
  } finally {
    root.unmount();
  }
});
