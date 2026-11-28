// 多天模拟：一天一天往下推，看这套复习节奏在两周里到底跑成什么样。
//
// 单天测试只能证明"今天能做完"，证明不了「答错的词过几天会不会回来」、
// 「会不会有天突然堆几十个词」、「熟练度会不会卡住上不去」这类只有跨天才会暴露的问题。
//
// 用法：node scripts/build.mjs simulate && node .tmp/simulate.cjs [天数] [正确率]
//
// 和 verify-spell 一样必须打 cjs：ESM 下 import node:http 会连带加载 undici 的 llhttp wasm，本机 OOM。

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase, migrate } from "../src/db.ts";
import { buildApp } from "../src/app.ts";
import { installFetchShim } from "../test/http.ts";

const DAYS = Number(process.argv[2] || 21);
const ACCURACY = Number(process.argv[3] || 0.85);
const NEW_PER_DAY = Number(process.argv[4] || 5);
const CHILD = 2; // boy

const WORDS = `apple\t苹果
banana\t香蕉
orange\t橘子
grape\t葡萄
peach\t桃子
pear\t梨
lemon\t柠檬
mango\t芒果
station\t车站
hospital\t医院
library\t图书馆
restaurant\t餐馆
supermarket\t超市
playground\t操场
umbrella\t雨伞
pencil\t铅笔
ruler\t尺子
eraser\t橡皮
notebook\t笔记本
backpack\t书包
morning\t早上
afternoon\t下午
evening\t傍晚
weekend\t周末
holiday\t假期
weather\t天气
cloudy\t多云的
sunny\t晴朗的
windy\t有风的
rainy\t下雨的
listen\t听
borrow\t借
return\t归还
practice\t练习
careful\t小心的`;

/** 可复现的伪随机，免得每次跑出来的表都不一样。 */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}
const rand = seeded(20261122);

function dayKey(offsetFromToday: number): string {
  const base = new Date();
  base.setUTCHours(base.getUTCHours() + 8); // 服务端按上海时区算今天
  const day = new Date(base.getTime() + offsetFromToday * 86400000);
  return day.toISOString().slice(0, 10);
}async function main() {
  installFetchShim();
  const dataDir = mkdtempSync(path.join(tmpdir(), "gp-sim-"));
  const db = openDatabase(path.join(dataDir, "growth.sqlite"));
  migrate(db);

  // 时间由脚本控制，想跳到哪天就跳到哪天
  let offset = 0;
  const { server, service } = buildApp({
    db,
    clock: { now: () => new Date(Date.now() + offset * 86400000) },
    dataDir,
  });
  const created = service.seed("sim1234");
  if (!created) throw new Error("新库没建出账号");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  async function login(username: string, portal: "kid" | "admin") {
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: "sim1234", portal }),
    });
    if (res.status !== 200) throw new Error(`${username} 登录失败 ${res.status} ${await res.text()}`);
    return String(res.headers.getSetCookie()[0] || "").split(";")[0];
  }
  async function call<T>(p: string, cookie: string, init: { method?: string; body?: string } = {}): Promise<T> {
    const res = await fetch(`${base}${p}`, {
      method: init.method ?? "GET",
      headers: { cookie, "content-type": "application/json" },
      body: init.body,
    });
    const text = await res.text();
    if (res.status >= 400) throw new Error(`${p} → ${res.status} ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  const parent = await login("parent", "admin");
  const kid = await login("boy", "kid");
  await call("/api/admin/vocab/settings", parent, {
    method: "PUT",
    body: JSON.stringify({ newPerDay: NEW_PER_DAY, doneReward: 1, perfectBonusMax: 3, reviewLimit: 20 }),
  });
  await call("/api/admin/vocab/words", parent, {
    method: "POST",
    body: JSON.stringify({ childId: CHILD, listName: "模拟词表", text: WORDS }),
  });

  interface Question { wordId: number; type: string; prompt: string; options: string[]; hint?: string }
  interface Today {
    status: string;
    newCount?: number;
    reviewCount?: number;
    questions?: Question[];
    summary?: { total: number; correct: number; reward: number; perfect: boolean };
  }
  interface Home { vocab: { status: string; totalWords: number; dueCount: number; mastered: number; streak: number; plan?: { newCount: number; reviewCount: number } } }

  const library = await call<{ words: { id: number; word: string; meaning: string }[] }>(`/api/admin/vocab?childId=${CHILD}`, parent);
  const byWord = new Map(library.words.map((w) => [w.word, w.meaning] as const));
  const byMeaning = new Map(library.words.map((w) => [w.meaning, w.word] as const));

  const rows: {
    day: string; 题数: number; 新: number; 复习: number; 对: number; 星币: number; 连续: number; 掌握: number; 到期: number; 词库: number;
  }[] = [];
  let totalReward = 0;

  for (let i = 0; i < DAYS; i++) {
    offset = i;
    const day = dayKey(i);
    const today = await call<Today & { daysUntil?: number | null }>("/api/vocab/today", kid);
    if (today.status === "empty" || today.status === "rest") {
      const home = await call<Home>("/api/home", kid);
      rows.push({
        day, 题数: 0, 新: 0, 复习: 0, 对: 0, 星币: 0,
        连续: home.vocab.streak, 掌握: home.vocab.mastered, 到期: home.vocab.dueCount, 词库: home.vocab.totalWords,
      });
      continue;
    }
    const questions = today.questions ?? [];
    for (const question of questions) {
      const correctAnswer = question.type === "en2zh"
        ? (byWord.get(question.prompt) ?? "")
        : (byMeaning.get(question.prompt) ?? "");
      const willBeRight = rand() < ACCURACY;
      let choice = correctAnswer;
      if (!willBeRight) {
        if (question.type === "spell") choice = "zzz";
        else choice = question.options.find((option) => option !== correctAnswer) ?? "zzz";
      }
      await call("/api/vocab/answer", kid, { method: "POST", body: JSON.stringify({ wordId: question.wordId, choice }) });
    }
    const done = await call<{ total: number; correct: number; reward: number; claimId: number | null }>("/api/vocab/finish", kid, { method: "POST" });
    totalReward += done.reward;
    // 真实孩子会当场把奖励领了，才能验证"发出去的"和"进账本的"是同一笔
    if (done.claimId) await call(`/api/rewards/${done.claimId}/claim`, kid, { method: "POST" });
    const home = await call<Home>("/api/home", kid);
    rows.push({
      day,
      题数: questions.length,
      新: today.newCount ?? 0,
      复习: today.reviewCount ?? 0,
      对: done.correct,
      星币: done.reward,
      连续: home.vocab.streak,
      掌握: home.vocab.mastered,
      到期: home.vocab.dueCount,
      词库: home.vocab.totalWords,
    });
  }

  console.log("\n日期        题数  新词  复习  答对  星币  连续  已掌握  待复习  词库");
  console.log("-".repeat(66));
  for (const row of rows) {
    console.log(
      `${row.day}  ${String(row.题数).padStart(3)}  ${String(row.新).padStart(4)}  ${String(row.复习).padStart(4)}  ${String(row.对).padStart(4)}  ${String(row.星币).padStart(4)}  ${String(row.连续).padStart(4)}  ${String(row.掌握).padStart(6)}  ${String(row.到期).padStart(6)}  ${String(row.词库).padStart(4)}`,
    );
  }

  // 结算一下：这些数字对不对
  const ledger = await call<{ entries: { amount: number; type: string }[] }>(`/api/admin/ledger?childId=${CHILD}`, parent);
  const vocabIncome = (ledger.entries ?? []).filter((entry) => entry.type === "vocab_reward").reduce((sum, entry) => sum + entry.amount, 0);
  const progress = await call<{ progress: { mastered: number; learning: number }; totals: { answered: number; correct: number; rate: number } }>(
    `/api/admin/vocab/report?childId=${CHILD}`, parent,
  );
  const sessions = rows.length;
  const last = rows[rows.length - 1];

  console.log("\n== 汇总 ==");
  console.log(`练了 ${sessions} 天，累计发奖 ${totalReward} 星币，账本里 vocab_reward 合计 ${vocabIncome} 星币 ${totalReward === vocabIncome ? "（对得上）" : "（对不上！）"}`);
  console.log(`词库 ${last.词库} 个词：已掌握 ${progress.progress.mastered}，在学 ${progress.progress.learning}`);
  console.log(`累计答题 ${progress.totals.answered} 次，答对 ${progress.totals.correct} 次，正确率 ${progress.totals.rate}%`);
  const maxLoad = Math.max(...rows.map((row) => row.题数));
  const minLoad = Math.min(...rows.map((row) => row.题数));
  console.log(`单日题量：最多 ${maxLoad} 题，最少 ${minLoad} 题`);
  console.log(`连续天数最终值 ${last.连续}（模拟了 ${DAYS} 天，每天都做完的话应该是 ${DAYS}）`);

  server.close();
  db.close();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
