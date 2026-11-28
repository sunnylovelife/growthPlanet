import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VOCAB,
  buildQuestions,
  nextStage,
  normalizeAnswer,
  parseWordList,
  reviewInterval,
  rollBonus,
  spellHint,
  type QuestionWord,
} from "../src/vocab.ts";

/** 可预测的伪随机：线性同余，同一个种子每次结果一样，方便断言"一定会/不会出拼写题"。 */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

test("词表能认 tab、逗号、分号、破折号，还有「英文 空格 中文」", () => {
  const { words, errors } = parseWordList([
    "apple\t苹果",
    "banana，香蕉",
    "pear, 梨",
    "grape；葡萄",
    "peach - 桃子",
    "lemon — 柠檬",
    "mango 芒果",
  ].join("\n"));
  assert.deepEqual(errors, []);
  assert.deepEqual(words.map((item) => item.word), ["apple", "banana", "pear", "grape", "peach", "lemon", "mango"]);
  assert.equal(words[0].meaning, "苹果");
  assert.equal(words[6].meaning, "芒果");
});

test("词组不会被拆错：look after 照顾 的单词是 look after", () => {
  const { words, errors } = parseWordList("look after 照顾");
  assert.deepEqual(errors, []);
  assert.deepEqual(words, [{ word: "look after", meaning: "照顾" }]);
});

test("空行、注释、重复词都跳过，认不出的行报错但不影响其他行", () => {
  const { words, errors } = parseWordList([
    "# 第三单元",
    "apple\t苹果",
    "",
    "APPLE\t苹果（重复）",
    "1234\t数字",
    "banana",
    "pear\t梨",
  ].join("\n"));
  assert.deepEqual(words.map((item) => item.word), ["apple", "pear"]);
  // apple 重复是被静默跳过的，不算错
  assert.equal(errors.length, 2);
  assert.equal(errors[0].line, 5);
  assert.equal(errors[1].line, 6);
});

test("熟练度答对升一级、答错退一级，卡在 0..5", () => {
  assert.equal(nextStage(0, true), 1);
  assert.equal(nextStage(3, true), 4);
  assert.equal(nextStage(5, true), 5);
  assert.equal(nextStage(3, false), 2);
  assert.equal(nextStage(0, false), 0);
});

test("复习间隔是 1、1、2、4、7、15 天", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(reviewInterval), [1, 1, 2, 4, 7, 15]);
  // 越界不炸
  assert.equal(reviewInterval(-3), 1);
  assert.equal(reviewInterval(99), 15);
});

test("拼写提示只露首字母，空格和连字符原样保留", () => {
  assert.equal(spellHint("apple"), "a____");
  assert.equal(spellHint("look after"), "l___ _____");
  assert.equal(spellHint("ice-cream"), "i__-_____");
  assert.equal(spellHint("I"), "I");
});

test("判分放宽大小写和多余空格", () => {
  assert.equal(normalizeAnswer("  Apple  "), "apple");
  assert.equal(normalizeAnswer("Look   After"), "look after");
  assert.equal(normalizeAnswer("apple"), normalizeAnswer(" APPLE "));
});

test("判分不较真撇号：手机智能标点换成的弯撇号也算对", () => {
  // iOS 键盘默认把 ' 换成 ’，孩子写的 don't 和库里的 don't 字节不一样
  assert.equal(normalizeAnswer("don\u2019t"), normalizeAnswer("don't"));
  assert.equal(normalizeAnswer("I\u2018d"), normalizeAnswer("I'd"));
  assert.equal(normalizeAnswer("let\u02bcs"), normalizeAnswer("let's"));
});

test("判分不较真全角：中文输入法下打出的全角字母也算对", () => {
  assert.equal(normalizeAnswer("ａｐｐｌｅ"), "apple");
  assert.equal(normalizeAnswer("ＡＰＰＬＥ"), normalizeAnswer("apple"));
  // 全角空格
  assert.equal(normalizeAnswer("ice\u3000cream"), "ice cream");
});

test("判分顺手清掉复制粘贴带进来的零宽字符", () => {
  assert.equal(normalizeAnswer("ap\u200bple\ufeff"), "apple");
});

test("新词只出英选汉，认识牢了才反过来，再往后才要求拼写", () => {
  const pool: QuestionWord[] = [
    { id: 1, word: "apple", meaning: "苹果" },
    { id: 2, word: "banana", meaning: "香蕉" },
    { id: 3, word: "pear", meaning: "梨" },
    { id: 4, word: "grape", meaning: "葡萄" },
  ];
  // 新词：无论随机数怎么给，都是 en2zh
  for (const seed of [1, 7, 99]) {
    const [question] = buildQuestions([{ id: 1, word: "apple", meaning: "苹果", isNew: true }], pool, seeded(seed));
    assert.equal(question.type, "en2zh");
  }
  // stage 3 且随机数落在 0.35 以下：拼写题，没有选项、有提示、答案是英文
  const [spell] = buildQuestions([{ id: 1, word: "apple", meaning: "苹果", stage: 3 }], pool, () => 0);
  assert.equal(spell.type, "spell");
  assert.deepEqual(spell.options, []);
  assert.equal(spell.prompt, "苹果");
  assert.equal(spell.hint, "a____");
  assert.equal(spell.answer, "apple");
});

test("选择题的干扰项来自同一个孩子的词池，一定包含正确答案且不重复", () => {
  const pool: QuestionWord[] = [
    { id: 1, word: "apple", meaning: "苹果" },
    { id: 2, word: "banana", meaning: "香蕉" },
    { id: 3, word: "pear", meaning: "梨" },
    { id: 4, word: "grape", meaning: "葡萄" },
    { id: 5, word: "peach", meaning: "桃子" },
  ];
  const [question] = buildQuestions([{ id: 1, word: "apple", meaning: "苹果", stage: 1 }], pool, seeded(42));
  assert.equal(question.type, "en2zh");
  assert.equal(question.options.length, 4);
  assert.equal(new Set(question.options).size, 4);
  assert.ok(question.options.includes("苹果"));
  assert.equal(question.answer, "苹果");
});

test("词池不够时选项可以少于 4 个，不会凭空造词", () => {
  const pool: QuestionWord[] = [
    { id: 1, word: "apple", meaning: "苹果" },
    { id: 2, word: "banana", meaning: "香蕉" },
  ];
  const [question] = buildQuestions([{ id: 1, word: "apple", meaning: "苹果", stage: 1 }], pool, seeded(5));
  assert.equal(question.options.length, 2);
  assert.deepEqual([...question.options].sort(), ["apple", "banana"].map((w) => (w === "apple" ? "苹果" : "香蕉")).sort());
});

test("全对抽奖在 1..上限之间，上限为 0 时不抽", () => {
  assert.equal(rollBonus(0, () => 0.99), 0);
  const rand = seeded(3);
  for (let i = 0; i < 200; i++) {
    const value = rollBonus(DEFAULT_VOCAB.perfectBonusMax, rand);
    assert.ok(value >= 1 && value <= DEFAULT_VOCAB.perfectBonusMax, `抽到 ${value} 越界`);
    assert.ok(Number.isInteger(value));
  }
});
