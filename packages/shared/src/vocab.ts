// 背单词的纯逻辑：录入解析、出题、判分、复习间隔。
// 放在 shared 里是为了能单独写单测，服务端和前端都能用同一套规则。

export interface VocabSettings {
  /** 每天新词数 */
  newPerDay: number;
  /** 当天背完给多少星币 */
  doneReward: number;
  /** 全对抽奖上限（1..N 星币） */
  perfectBonusMax: number;
  /** 一次最多复习多少词，防止积压后一天几百个 */
  reviewLimit: number;
}

export const DEFAULT_VOCAB: VocabSettings = {
  newPerDay: 5,
  doneReward: 1,
  perfectBonusMax: 3,
  reviewLimit: 20,
};

export interface ParsedWord {
  word: string;
  meaning: string;
}

export interface ParseResult {
  words: ParsedWord[];
  errors: { line: number; text: string; reason: string }[];
}

const SPLITTERS = ["\t", "，", ",", "；", ";", " - ", " – ", "—", "|"];

/** 家长粘贴的词表：一行一个，支持 tab/逗号/分号/破折号，或"英文 空格 中文"。 */
export function parseWordList(text: string): ParseResult {
  const words: ParsedWord[] = [];
  const errors: { line: number; text: string; reason: string }[] = [];
  const seen = new Set<string>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) return;

    let word = "";
    let meaning = "";
    for (const sep of SPLITTERS) {
      const at = line.indexOf(sep);
      if (at > 0) {
        word = line.slice(0, at).trim();
        meaning = line.slice(at + sep.length).trim();
        break;
      }
    }
    if (!word) {
      // 退回"英文 空格 中文"，中文必须以汉字开头，这样 look after 照顾 不会被拆错
      const matched = /^([A-Za-z][A-Za-z'’.\- ]*?)\s+([\u4e00-\u9fa5].*)$/.exec(line);
      if (matched) {
        word = matched[1].trim();
        meaning = matched[2].trim();
      }
    }

    if (!word || !meaning) {
      errors.push({ line: index + 1, text: line, reason: "看不出哪个是单词、哪个是意思" });
      return;
    }
    if (!/^[A-Za-z][A-Za-z'’.\- ]*$/.test(word)) {
      errors.push({ line: index + 1, text: line, reason: "单词里有奇怪的字符" });
      return;
    }
    if (word.length > 40 || meaning.length > 60) {
      errors.push({ line: index + 1, text: line, reason: "太长了，像是整段句子" });
      return;
    }
    const key = word.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    words.push({ word, meaning });
  });

  return { words, errors };
}

/** 熟练度 0（刚学）→5（掌握）。答对升一级，答错退一级。 */
export function nextStage(stage: number, correct: boolean): number {
  return correct ? Math.min(stage + 1, 5) : Math.max(stage - 1, 0);
}

/** 下一轮复习间隔（天）：1、2、4、7、15。 */
export function reviewInterval(stage: number): number {
  const table = [1, 1, 2, 4, 7, 15];
  return table[Math.max(0, Math.min(stage, 5))];
}

export type QuestionType = "en2zh" | "zh2en" | "spell";

export interface Question {
  wordId: number;
  type: QuestionType;
  prompt: string;
  options: string[];
  /** 拼写题的提示，比如 l___ _____；其他题型没有 */
  hint?: string;
  /** 只给服务端判题用，不下发给前端 */
  answer: string;
}

export interface QuestionWord {
  id: number;
  word: string;
  meaning: string;
  stage?: number;
  isNew?: boolean;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 拼写提示：首字母露出来，其余字母变下划线，空格和连字符原样保留。 */
export function spellHint(word: string): string {
  let letters = 0;
  return [...word].map((ch) => {
    if (!/[A-Za-z]/.test(ch)) return ch;
    letters += 1;
    return letters === 1 ? ch : "_";
  }).join("");
}

/**
 * 判分前把两边的写法拉到同一口径。
 *
 * 除了大小写和多余空格，还得处理两件在手机上一定会遇到的事：
 * 1. iOS / 部分安卓键盘的「智能标点」会把半角撇号 `'` 自动换成弯的 `’`，
 *    孩子明明写对了 don't，判下来是错的——这条最坑，因为家长根本看不出差别；
 * 2. 中文输入法下打英文偶尔会出全角字母 `ａｐｐｌｅ`，看着一样，字节不一样。
 */
export function normalizeAnswer(text: string): string {
  return text
    // 全角 ASCII（！到 ～）转半角；汉字不在此区间，不受影响
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    // 各种撇号写法统一成半角直撇
    .replace(/[\u2018\u2019\u02bc`\u00b4]/g, "'")
    // 零宽字符：复制粘贴带进来的，人眼看不见
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** 题型难度：新词只认脸，认得牢了才开始要求拼出来。 */
function pickType(word: QuestionWord, stage: number, rand: () => number): QuestionType {
  if (word.isNew || stage < 2) return "en2zh";
  if (stage < 3) return rand() < 0.6 ? "en2zh" : "zh2en";
  const roll = rand();
  if (roll < 0.35) return "spell";
  return roll < 0.7 ? "en2zh" : "zh2en";
}

/**
 * 出题：新词先认脸（英→中），熟练到 stage>=2 之后反过来（中→英），
 * stage>=3 有三分之一要拼出来。干扰项从同一个孩子的词池里抽，不够 3 个就用现有的。
 */
export function buildQuestions(
  words: QuestionWord[],
  pool: QuestionWord[],
  rand: () => number,
): Question[] {
  return words.map((word) => {
    const stage = word.stage ?? 0;
    const type = pickType(word, stage, rand);
    if (type === "spell") {
      return {
        wordId: word.id,
        type,
        prompt: word.meaning,
        options: [],
        hint: spellHint(word.word),
        answer: word.word,
      };
    }
    const answer = type === "en2zh" ? word.meaning : word.word;
    const candidates = pool
      .filter((item) => item.id !== word.id)
      .map((item) => (type === "en2zh" ? item.meaning : item.word))
      .filter((item) => item && item !== answer);
    const distractors = shuffle([...new Set(candidates)], rand).slice(0, 3);
    const options = shuffle([answer, ...distractors], rand);
    return {
      wordId: word.id,
      type,
      prompt: type === "en2zh" ? word.word : word.meaning,
      options,
      answer,
    };
  });
}

/** 全对抽奖：1..max 星币。 */
export function rollBonus(max: number, rand: () => number): number {
  if (max <= 0) return 0;
  return 1 + Math.floor(rand() * max);
}
