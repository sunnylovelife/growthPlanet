// 临时实例上的背单词端到端检查：走真实 HTTP，一路验到拼写题判分、结算、家长看板。
//
// 用法：
//   node scripts/build.mjs verify
//   node .tmp/verify-spell.cjs <base> <password> <dataDir>
//
// 两点环境约束（都是这台机器特有的，别处不用管）：
// 1. 内置 fetch 的 undici wasm 起不来，所以装 node:http 版替身；
// 2. 必须打成 cjs：ESM 下 `import ... from "node:http"` 会连带加载 undici 的 llhttp wasm，
//    一样 OOM。这是「测试全绿但脚本一跑就崩」的真正原因。

import { DatabaseSync } from "node:sqlite";
import { installFetchShim } from "../test/http.ts";

interface Question {
  wordId: number;
  type: "en2zh" | "zh2en" | "spell";
  prompt: string;
  options: string[];
  hint?: string;
}

interface WordRow {
  id: number;
  word: string;
  meaning: string;
  stage: number;
}

const base = process.argv[2] || "http://127.0.0.1:8799";
const password = process.argv[3] || "test1234";
const dataDir = process.argv[4] || "/tmp/gp-e2e";
const WORDS = "apple\t苹果\nbanana\t香蕉\npear\t梨\ngrape\t葡萄\npeach\t桃子\nice cream\t冰淇淋";

async function login(username: string, portal: "kid" | "admin"): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, portal }),
  });
  const cookie = String(res.headers.getSetCookie()[0] || "").split(";")[0];
  if (res.status !== 200) throw new Error(`${username} 登录失败 ${res.status} ${await res.text()}`);
  return cookie;
}

async function call(path: string, cookie: string, init: { method?: string; body?: string } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json" },
    body: init.body,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function main() {
  installFetchShim();

  const db = new DatabaseSync(`${dataDir}/growth.sqlite`);
  // 服务端按上海时区算「今天」，脚本也得一致，否则卷子对不上号
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const resetSession = (childId: number) => {
    db.prepare("DELETE FROM vocab_answer WHERE session_id IN (SELECT id FROM vocab_session WHERE child_id = ?)").run(childId);
    db.prepare("DELETE FROM vocab_session WHERE child_id = ?").run(childId);
  };

  const parent = await login("parent", "admin");
  const kid = await login("boy", "kid");

  // 1. 录词
  const added = await call("/api/admin/vocab/words", parent, {
    method: "POST",
    body: JSON.stringify({ childId: 2, listName: "验收词表", text: WORDS }),
  });
  const addedBody = added.body as { added: number; skipped: number; errors: unknown[] };
  console.log(`1. 录词 ${added.status} → 新增 ${addedBody.added} 个，跳过 ${addedBody.skipped} 个，报错 ${addedBody.errors.length} 行`);

  const library = (await call("/api/admin/vocab?childId=2", parent)).body as { words: WordRow[]; settings: unknown };
  const byMeaning = new Map(library.words.map((w) => [w.meaning, w.word] as const));
  const byWord = new Map(library.words.map((w) => [w.word, w.meaning] as const));
  /** 按题型算正确答案：英选汉的答案是中文意思，汉选英和拼写的答案是英文单词。 */
  const answerFor = (question: Question) =>
    (question.type === "en2zh" ? byWord.get(question.prompt) : byMeaning.get(question.prompt)) ?? "";
  console.log(`   词库现有 ${library.words.length} 个词，参数 ${JSON.stringify(library.settings)}`);

  // 2. 熟练度垫到 5（正常要背三四天才到这一档），才会出拼写题
  for (const word of library.words) {
    db.prepare(`INSERT INTO vocab_progress (child_id, word_id, stage, right_count, wrong_count, last_seen, due_date)
      VALUES (2, ?, 5, 5, 0, ?, ?)
      ON CONFLICT(child_id, word_id) DO UPDATE SET stage = 5, due_date = excluded.due_date`).run(word.id, today, today);
  }

  // 3. 反复组卷直到出现拼写题（单次概率 35%，多试几次让结果可复现）
  let paper: Question[] | null = null;
  for (let attempt = 1; attempt <= 12; attempt++) {
    resetSession(2);
    const body = (await call("/api/vocab/today", kid)).body as { status: string; questions?: Question[] };
    const questions = body.questions ?? [];
    const types = questions.reduce<Record<string, number>>((acc, q) => ({ ...acc, [q.type]: (acc[q.type] ?? 0) + 1 }), {});
    console.log(`   第 ${attempt} 次组卷：状态 ${body.status}，${questions.length} 题，题型 ${JSON.stringify(types)}`);
    if (questions.some((q) => q.type === "spell")) { paper = questions; break; }
  }
  if (!paper) throw new Error("12 次都没出拼写题，概率上不该发生");

  const spell = paper.find((q) => q.type === "spell")!;
  console.log(`2. 拼写题样例：题干「${spell.prompt}」提示「${spell.hint}」选项 ${JSON.stringify(spell.options)}，含答案字段 ${"answer" in spell}`);

  // 4. 全大写 + 前后空格提交，应该判对
  const target = byMeaning.get(spell.prompt) ?? "";
  const good = await call("/api/vocab/answer", kid, {
    method: "POST",
    body: JSON.stringify({ wordId: spell.wordId, choice: `  ${target.toUpperCase()} ` }),
  });
  console.log(`3. 提交「  ${target.toUpperCase()} 」→ ${JSON.stringify(good.body)}`);

  // 5. 其余题按题型答对，走完结算
  for (const question of paper) {
    if (question.wordId === spell.wordId) continue;
    const answer = answerFor(question);
    const result = (await call("/api/vocab/answer", kid, {
      method: "POST",
      body: JSON.stringify({ wordId: question.wordId, choice: answer }),
    })).body as { correct: boolean };
    if (!result.correct) console.log(`   ✘ ${question.type}「${question.prompt}」答 ${answer} 判错`);
  }

  console.log(`4. 结算：${JSON.stringify((await call("/api/vocab/finish", kid, { method: "POST" })).body)}`);

  const home = (await call("/api/home", kid)).body as {
    layout: string;
    modules: Record<string, boolean>;
    vocab: { status: string; streak: number; mastered: number; totalWords: number };
  };
  console.log(`5. 首页卡片：状态 ${home.vocab.status}，连续 ${home.vocab.streak} 天，已掌握 ${home.vocab.mastered}/${home.vocab.totalWords}`);
  console.log(`   页面开关：layout=${home.layout}，模块 ${JSON.stringify(home.modules)}`);

  const report = (await call("/api/admin/vocab/report?childId=2", parent)).body as {
    totals: { rate: number; correct: number; answered: number };
    progress: { mastered: number; learning: number };
    wrongWords: unknown[];
  };
  console.log(`6. 家长看板：正确率 ${report.totals.rate}%（${report.totals.correct}/${report.totals.answered}），掌握 ${report.progress.mastered}，学习中 ${report.progress.learning}，最常错 ${report.wrongWords.length} 个`);

  // 7. 换一个孩子全答错，验证结算能把错词带出来（全对那天 wrong 是空的，看不出这条链路）
  const girlCookie = await login("girl", "kid");
  await call("/api/admin/vocab/words", parent, {
    method: "POST",
    body: JSON.stringify({ childId: 3, listName: "验收词表", text: WORDS }),
  });
  const girlPaper = (await call("/api/vocab/today", girlCookie)).body as { questions: Question[] };
  for (const question of girlPaper.questions) {
    await call("/api/vocab/answer", girlCookie, {
      method: "POST",
      body: JSON.stringify({ wordId: question.wordId, choice: question.type === "en2zh" ? "随便蒙一个" : "wronganswer" }),
    });
  }
  const girlDone = (await call("/api/vocab/finish", girlCookie, { method: "POST" })).body as {
    total: number; correct: number; perfect: boolean; reward: number; wrong: { word: string; meaning: string; choice: string }[];
  };
  console.log(`7. 全错那条路：${girlDone.correct}/${girlDone.total}，perfect=${girlDone.perfect}，奖励 ${girlDone.reward}，错词 ${girlDone.wrong.length} 个`);
  for (const item of girlDone.wrong.slice(0, 3)) console.log(`   ${item.word} = ${item.meaning}（孩子答「${item.choice}」）`);

  db.close();
}

void main().catch((error) => {
  console.error("✘", error instanceof Error ? error.message : error);
  process.exit(1);
});
