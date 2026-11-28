import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.ts";
import { migrate, openDatabase, run } from "../src/db.ts";
import { installFetchShim } from "./http.ts";

installFetchShim();

const WORDS = ["apple\t苹果", "banana\t香蕉", "pear\t梨", "grape\t葡萄", "peach\t桃子"].join("\n");
const MEANING = new Map([["apple", "苹果"], ["banana", "香蕉"], ["pear", "梨"], ["grape", "葡萄"], ["peach", "桃子"]]);

function boot(start = "2026-11-02T02:00:00.000Z") {
  const clock = { current: new Date(start), now() { return this.current; } };
  const db = openDatabase(":memory:");
  migrate(db);
  const dataDir = mkdtempSync(path.join(tmpdir(), "gp-vocab-"));
  const built = buildApp({ db, clock, dataDir });
  built.service.seed("gp123456");
  built.service.ensureCurrentWeeks();
  return { ...built, clock, db };
}

async function listen(server: ReturnType<typeof boot>["server"]) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function login(base: string, username: string, portal: "kid" | "admin", password = "gp123456") {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, portal }),
  });
  const cookie = String(res.headers.getSetCookie()[0] || "").split(";")[0];
  assert.equal(res.status, 200, `${username} 登录失败：${await res.text()}`);
  return cookie;
}

interface Question {
  wordId: number;
  type: "en2zh" | "zh2en" | "spell";
  prompt: string;
  options: string[];
  hint?: string;
}

interface TodayResponse {
  status: "pending" | "ready" | "done" | "empty";
  questions: Question[];
  newCount?: number;
  reviewCount?: number;
  settings?: { newPerDay: number; doneReward: number; perfectBonusMax: number };
  total?: number;
}

/** 按题型算出正确答案：英选汉看 prompt 是单词，汉选英/拼写看 prompt 是意思。 */
function correctChoice(question: Question): string {
  if (question.type === "en2zh") return MEANING.get(question.prompt) ?? "";
  for (const [word, meaning] of MEANING) if (meaning === question.prompt) return word;
  return "";
}

async function answer(base: string, cookie: string, question: Question, choice: string) {
  const res = await fetch(`${base}/api/vocab/answer`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ wordId: question.wordId, choice }),
  });
  return { status: res.status, body: (await res.json()) as { correct: boolean; answer: string; stage: number; error?: string } };
}

test("家长录词 → 孩子背完 → 领取奖励，全对还给抽奖", async () => {
  const { server, service } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "boy", "kid");

    const saved = await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第三单元", text: WORDS }),
    });
    assert.equal(saved.status, 200);
    assert.equal(((await saved.json()) as { added: number }).added, 5);

    // 还没开始：卡片上直接说清今天要做多少题
    const before = (await (await fetch(`${base}/api/home`, { headers: { cookie: kid } })).json()) as {
      vocab: { status: string; plan?: { newCount: number; reviewCount: number }; totalWords: number };
    };
    assert.equal(before.vocab.status, "idle");
    assert.deepEqual(before.vocab.plan, { newCount: 5, reviewCount: 0 });
    assert.equal(before.vocab.totalWords, 5);

    const first = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    assert.equal(first.status, "pending");
    assert.equal(first.questions.length, 5, "5 个新词应该出 5 道题");
    assert.equal(first.newCount, 5);
    assert.ok(first.questions.every((q) => q.type === "en2zh"), "新词只考英选汉");
    assert.ok(first.questions.every((q) => !("answer" in q)), "答案不能下发给前端");

    for (const question of first.questions) {
      const result = await answer(base, kid, question, correctChoice(question));
      assert.equal(result.status, 200);
      assert.equal(result.body.correct, true, `${question.prompt} 应该判对`);
    }

    // 都答完但还没结算：卡片要提示去收奖励，而不是显示还剩 0 个
    const home = (await (await fetch(`${base}/api/home`, { headers: { cookie: kid } })).json()) as { vocab: { status: string } };
    assert.equal(home.vocab.status, "ready");

    const finished = (await (await fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } })).json()) as {
      total: number; correct: number; perfect: boolean; reward: number; bonus: number; claimId: number | null; wrong: { word: string }[];
    };
    assert.equal(finished.total, 5);
    assert.equal(finished.correct, 5);
    assert.equal(finished.perfect, true);
    assert.equal(finished.wrong.length, 0, "全对时不该有错词");
    assert.ok(finished.bonus >= 1 && finished.bonus <= 3, `抽奖 ${finished.bonus} 越界`);
    assert.equal(finished.reward, 1 + finished.bonus);
    assert.ok(finished.claimId);

    // 重复结算要被挡住
    const again = await fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } });
    assert.equal(again.status, 400);

    const claimed = await fetch(`${base}/api/rewards/${finished.claimId}/claim`, { method: "POST", headers: { cookie: kid } });
    assert.equal(claimed.status, 200);
    const wallet = (await (await fetch(`${base}/api/wallet`, { headers: { cookie: kid } })).json()) as { balance: number };
    assert.equal(wallet.balance, finished.reward);

    // 背完之后首页卡片应该显示已完成，再进去只能看到成绩
    const done = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    assert.equal(done.status, "done");
    assert.deepEqual(done.questions, []);
    assert.equal(service.vocabOverview(2).streak, 1);
  } finally {
    server.close();
  }
});

test("全错的保底只有 1 星币，没有抽奖", async () => {
  const { server } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "girl", "kid");
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 3, listName: "第三单元", text: WORDS }),
    });

    const today = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    for (const question of today.questions) await answer(base, kid, question, "肯定不是这个");

    const finished = (await (await fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } })).json()) as {
      perfect: boolean; reward: number; bonus: number; wrong: { word: string; meaning: string; choice: string }[];
    };
    assert.equal(finished.perfect, false);
    assert.equal(finished.bonus, 0);
    assert.equal(finished.reward, 1);
    // 全错：5 个词都要能翻出来复习，还得带上孩子自己答错的内容
    assert.equal(finished.wrong.length, 5);
    assert.ok(finished.wrong.every((item) => item.choice === "肯定不是这个"));

    // 再进来一次（今天已完成）仍然能看到错词，不用重新背一遍才知道错哪了
    const again = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as {
      status: string; wrong: { word: string }[];
    };
    assert.equal(again.status, "done");
    assert.equal(again.wrong.length, 5);
  } finally {
    server.close();
  }
});

test("拼写题判分放宽大小写和空格，写错会掉熟练度", async () => {
  const { server, db, service } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "boy", "kid");
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第三单元", text: "ice cream\t冰淇淋" }),
    });

    // 拿到今天的卷子，再把卷子换成一道确定的拼写题（正常流程要背几天才会出拼写，这里直接构造）
    await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } });
    const wordId = service.vocabWords(2)[0].id;
    const spell: Question = { wordId, type: "spell", prompt: "冰淇淋", options: [], hint: "i__ _____" };
    run(db, "UPDATE vocab_session SET items_json = ? WHERE child_id = 2 AND status = 'pending'", JSON.stringify([{ ...spell, answer: "ice cream" }]));
    // 熟练度先垫到 3，答错才看得出来掉了
    run(db, `INSERT INTO vocab_progress (child_id, word_id, stage, right_count, wrong_count, last_seen, due_date)
      VALUES (2, ?, 3, 3, 0, '2026-11-01', '2026-11-02')
      ON CONFLICT(child_id, word_id) DO UPDATE SET stage = 3`, wordId);

    const shown = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    assert.equal(shown.questions.length, 1);
    assert.equal(shown.questions[0].type, "spell");
    assert.equal(shown.questions[0].hint, "i__ _____");
    assert.deepEqual(shown.questions[0].options, []);
    assert.ok(!("answer" in shown.questions[0]), "拼写题的答案更不能下发");

    // 大小写 + 前后空格都放过
    const ok = await answer(base, kid, shown.questions[0], "  Ice Cream ");
    assert.equal(ok.status, 200);
    assert.equal(ok.body.correct, true);
    assert.equal(ok.body.stage, 4);

    // 再换一道拼写题，故意拼错：判错、熟练度退一级、答案要回给前端
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第三单元", text: "banana\t香蕉" }),
    });
    const bananaId = service.vocabWords(2).find((word) => word.word === "banana")!.id;
    run(db, "UPDATE vocab_session SET items_json = ? WHERE child_id = 2", JSON.stringify([
      { wordId: bananaId, type: "spell", prompt: "香蕉", options: [], hint: "b_____", answer: "banana" },
    ]));
    run(db, `INSERT INTO vocab_progress (child_id, word_id, stage, right_count, wrong_count, last_seen, due_date)
      VALUES (2, ?, 3, 3, 0, '2026-11-01', '2026-11-02')
      ON CONFLICT(child_id, word_id) DO UPDATE SET stage = 3`, bananaId);

    const wrong = await answer(base, kid, { wordId: bananaId, type: "spell", prompt: "香蕉", options: [] }, "bananna");
    assert.equal(wrong.status, 200);
    assert.equal(wrong.body.correct, false);
    assert.equal(wrong.body.answer, "banana");
    assert.equal(wrong.body.stage, 2);
  } finally {
    server.close();
  }
});

test("同一个词换个大小写再录一次，不会变成两个词", async () => {
  const { server, service } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const add = (text: string) =>
      fetch(`${base}/api/admin/vocab/words`, {
        method: "POST",
        headers: { cookie: parent, "content-type": "application/json" },
        body: JSON.stringify({ childId: 2, listName: "第三单元", text }),
      }).then((res) => res.json() as Promise<{ added: number; skipped: number }>);

    const first = await add("apple\t苹果");
    assert.equal(first.added, 1);

    // 家长第二次从课本复制粘贴，大小写不一样：应该更新而不是新增
    const again = await add("Apple\t苹果（带皮的那种）");
    assert.equal(again.added, 0);
    assert.equal(again.skipped, 1);

    const words = service.vocabWords(2);
    assert.equal(words.length, 1, `词库里不该出现大小写重复：${words.map((w) => w.word).join(",")}`);
    assert.equal(words[0].word, "apple", "保留第一次录入的写法");
    assert.equal(words[0].meaning, "苹果（带皮的那种）", "意思以最近一次为准");
  } finally {
    server.close();
  }
});

test("孩子连点两下：重复答题和重复结算都只算一次，不会 500", async () => {
  const { server, service } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "boy", "kid");
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第三单元", text: WORDS }),
    });

    // 两台设备同时拉今天的卷子：应该都拿到同一张，而不是报错
    const [p1, p2] = await Promise.all([
      fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } }),
      fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } }),
    ]);
    assert.deepEqual([p1.status, p2.status], [200, 200]);
    const [a, b] = await Promise.all([p1.json(), p2.json()]) as TodayResponse[];
    assert.deepEqual(a.questions.map((q) => q.wordId), b.questions.map((q) => q.wordId), "两台设备看到的应该是同一张卷子");

    // 同一道题连点两下：一次成功、一次「已经答过了」
    const first = a.questions[0];
    const [d1, d2] = await Promise.all([
      answer(base, kid, first, correctChoice(first)),
      answer(base, kid, first, correctChoice(first)),
    ]);
    assert.deepEqual([d1.status, d2.status].sort(), [200, 400]);
    assert.equal(service.vocabToday(2)?.answered, 1, "重复提交不能把答题数算两次");

    for (const question of a.questions.slice(1)) await answer(base, kid, question, correctChoice(question));

    // 连点两下结算：只能发一份奖励
    const [f1, f2] = await Promise.all([
      fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } }),
      fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } }),
    ]);
    assert.deepEqual([f1.status, f2.status].sort(), [200, 400], "重复结算应该被挡住，而不是 500");

    const ok = [f1, f2].find((res) => res.status === 200)!;
    const finished = (await ok.json()) as { claimId: number; reward: number };
    await fetch(`${base}/api/rewards/${finished.claimId}/claim`, { method: "POST", headers: { cookie: kid } });
    const wallet = (await (await fetch(`${base}/api/wallet`, { headers: { cookie: kid } })).json()) as { balance: number };
    assert.equal(wallet.balance, finished.reward, "只应发一份奖励");
  } finally {
    server.close();
  }
});

test("词都背熟了、今天没到期：说「今天休息」，不能说「还没有单词」", async () => {
  const { server, db } = boot("2026-11-02T02:00:00.000Z");
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "boy", "kid");

    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第一单元", text: WORDS }),
    });

    // 把 5 个词全推到 3 天后复习：词库是满的，只是今天不该背。
    // 注意得 INSERT 而不是 UPDATE——这时候还没有任何 progress 行。
    run(db, `INSERT INTO vocab_progress (child_id, word_id, stage, right_count, wrong_count, last_seen, due_date)
      SELECT child_id, id, 5, 5, 0, '2026-11-02', '2026-11-05' FROM vocab_word WHERE child_id = 2 AND active = 1`);

    const today = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse & {
      nextDue?: string | null;
      daysUntil?: number | null;
    };
    assert.equal(today.status, "rest", "有词但不该背的时候不能报 empty");
    assert.equal(today.nextDue, "2026-11-05");
    assert.equal(today.daysUntil, 3);
    assert.equal(today.total, 5, "要能告诉孩子词库还有几个词");

    const home = (await (await fetch(`${base}/api/home`, { headers: { cookie: kid } })).json()) as {
      vocab: { status: string; daysUntil?: number | null; totalWords: number; mastered: number };
    };
    assert.equal(home.vocab.status, "rest", "首页卡片也要是休息状态，不能显示「新词 0 个 复习 0 个」");
    assert.equal(home.vocab.daysUntil, 3);
    assert.equal(home.vocab.totalWords, 5);
    assert.equal(home.vocab.mastered, 5);
  } finally {
    server.close();
  }
});

test("参数能改，而且「一次最多复习几个」真的封住了单日题量", async () => {
  const { server, clock } = boot("2026-11-02T02:00:00.000Z");
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");
    const kid = await login(base, "boy", "kid");
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第一单元", text: WORDS }),
    });

    // 第一天全背完，五个词都会在明天到期
    const day1 = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    for (const question of day1.questions) await answer(base, kid, question, correctChoice(question));
    await fetch(`${base}/api/vocab/finish`, { method: "POST", headers: { cookie: kid } });

    // 第二天：五个词同时到期。默认上限 20，应该全出
    clock.current = new Date("2026-11-03T02:00:00.000Z");
    const day2 = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    assert.equal(day2.reviewCount, 5, "五个词都到期了");

    // 家长把「一次最多复习」调到 2：积压时不能一天糊孩子一脸
    const saved = await fetch(`${base}/api/admin/vocab/settings`, {
      method: "PUT",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ newPerDay: 5, doneReward: 1, perfectBonusMax: 3, reviewLimit: 2 }),
    });
    assert.equal(saved.status, 200);
    const settings = (await saved.json()) as { reviewLimit: number };
    assert.equal(settings.reviewLimit, 2);

    // 隔天再看，复习题被压到 2 个
    clock.current = new Date("2026-11-04T02:00:00.000Z");
    const day4 = (await (await fetch(`${base}/api/vocab/today`, { headers: { cookie: kid } })).json()) as TodayResponse;
    assert.equal(day4.questions.length, 2, "上限是 2，就只该出 2 题");
    assert.equal(day4.reviewCount, 2);

    // 越界的值要被夹住，不能把上限设成负数或几万；
    // 复习上限下限是 1：设成 0 等于关掉复习，学过的词永远到不了「掌握」
    const clamp = await fetch(`${base}/api/admin/vocab/settings`, {
      method: "PUT",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ newPerDay: 999, doneReward: 999, perfectBonusMax: 999, reviewLimit: -5 }),
    });
    assert.deepEqual(await clamp.json(), { newPerDay: 30, doneReward: 20, perfectBonusMax: 10, reviewLimit: 1 });
  } finally {
    server.close();
  }
});

test("一张词表可以直接复制给另一个孩子，重复复制不会变成两份", async () => {
  const { server } = boot();
  const base = await listen(server);
  try {
    const parent = await login(base, "parent", "admin");

    // 给儿子录 5 个词
    await fetch(`${base}/api/admin/vocab/words`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ childId: 2, listName: "第三单元", text: WORDS }),
    });
    const boyLib = (await (await fetch(`${base}/api/admin/vocab?childId=2`, { headers: { cookie: parent } })).json()) as {
      lists: { id: number; name: string; total: number }[];
    };
    const listId = boyLib.lists[0].id;

    // 复制给女儿（id=3）
    const copied = await fetch(`${base}/api/admin/vocab/copy`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ fromChildId: 2, toChildId: 3, listId }),
    });
    assert.equal(copied.status, 200);
    assert.deepEqual(await copied.json(), { added: 5, skipped: 0, list: "第三单元", total: 5 });

    const girlLib = (await (await fetch(`${base}/api/admin/vocab?childId=3`, { headers: { cookie: parent } })).json()) as {
      lists: { id: number; name: string; total: number }[]; words: { word: string }[];
    };
    assert.equal(girlLib.lists.length, 1, "同名表应该合并成一张，不是新建第二张");
    assert.equal(girlLib.lists[0].total, 5);
    assert.deepEqual(girlLib.words.map((w) => w.word).sort(), ["apple", "banana", "grape", "pea".replace("pea", "peach"), "pear"]);

    // 再复制一遍：一个都不该新增
    const again = (await (await fetch(`${base}/api/admin/vocab/copy`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ fromChildId: 2, toChildId: 3, listId }),
    })).json()) as { added: number; skipped: number };
    assert.equal(again.added, 0);
    assert.equal(again.skipped, 5);

    // 复制给自己应该被挡住
    const self = await fetch(`${base}/api/admin/vocab/copy`, {
      method: "POST",
      headers: { cookie: parent, "content-type": "application/json" },
      body: JSON.stringify({ fromChildId: 2, toChildId: 2, listId }),
    });
    assert.equal(self.status, 400);
  } finally {
    server.close();
  }
});
