// 背单词：词表管理、每日一练、判题、发奖励。
// 独立成模块，service.ts 只做转发，避免那块本来就大的文件再膨胀。
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_VOCAB,
  buildQuestions,
  nextStage,
  normalizeAnswer,
  parseWordList,
  reviewInterval,
  rollBonus,
  type Question,
  type ParsedWord,
  type QuestionWord,
  type VocabSettings,
} from "../../../packages/shared/src/vocab.ts";
import { many, one, run, tx } from "./db.ts";

class VocabError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface WordRow {
  id: number;
  child_id: number;
  list_id: number;
  word: string;
  meaning: string;
  unit: string | null;
  active: number;
  stage?: number;
  due_date?: string | null;
}

interface SessionRow {
  id: number;
  child_id: number;
  day: string;
  items_json: string;
  status: string;
  answered: number;
  correct: number;
  new_count: number;
  review_count: number;
  reward_amount: number;
  bonus: number;
  perfect: number;
  finished_at: string | null;
}

export interface VocabDeps {
  nowIso: () => string;
  today: () => string;
  addDays: (day: string, n: number) => string;
  /** 往待领取里放一份奖励，返回 id */
  grantReward: (input: { childId: number; amount: number; title: string; sourceId: string; note: string }) => number;
  logEvent: (userId: number | null, type: string, props: unknown) => void;
  logAction?: (action: string, targetType: string, targetId: string, detail: unknown) => void;
}

export function createVocab(db: DatabaseSync, deps: VocabDeps) {
  function settings(): VocabSettings {
    const row = one<{ value_json: string }>(db, "SELECT value_json FROM setting WHERE key = 'vocab'");
    if (!row) return structuredClone(DEFAULT_VOCAB);
    return { ...DEFAULT_VOCAB, ...(JSON.parse(row.value_json) as Partial<VocabSettings>) };
  }

  function saveSettings(next: Partial<VocabSettings>) {
    const merged: VocabSettings = {
      newPerDay: clamp(next.newPerDay, 1, 30, DEFAULT_VOCAB.newPerDay),
      doneReward: clamp(next.doneReward, 0, 20, DEFAULT_VOCAB.doneReward),
      perfectBonusMax: clamp(next.perfectBonusMax, 0, 10, DEFAULT_VOCAB.perfectBonusMax),
      // 下限是 1 不是 0：设成 0 等于「永不复习」，学过的词永远到不了「掌握」，
      // 家长以为在减负，实际是把功能关掉了。这个坑不该留给界面去踩。
      reviewLimit: clamp(next.reviewLimit, 1, 100, DEFAULT_VOCAB.reviewLimit),
    };
    run(db, "INSERT INTO setting (key, value_json) VALUES ('vocab', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json", JSON.stringify(merged));
    return merged;
  }

  function clamp(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function lists(childId: number) {
    return many<{ id: number; name: string; total: number }>(db, `
      SELECT l.id, l.name, COUNT(w.id) AS total
      FROM vocab_list l LEFT JOIN vocab_word w ON w.list_id = l.id AND w.active = 1
      WHERE l.child_id = ? GROUP BY l.id ORDER BY l.id`, childId);
  }

  function words(childId: number, listId?: number) {
    const rows = listId
      ? many<WordRow>(db, `SELECT w.*, p.stage, p.due_date FROM vocab_word w
          LEFT JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
          WHERE w.child_id = ? AND w.list_id = ? AND w.active = 1 ORDER BY w.id`, childId, listId)
      : many<WordRow>(db, `SELECT w.*, p.stage, p.due_date FROM vocab_word w
          LEFT JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
          WHERE w.child_id = ? AND w.active = 1 ORDER BY w.id`, childId);
    return rows.map((row) => ({
      id: row.id,
      listId: row.list_id,
      word: row.word,
      meaning: row.meaning,
      unit: row.unit,
      stage: row.stage ?? 0,
      dueDate: row.due_date ?? null,
      mastered: (row.stage ?? 0) >= 5,
    }));
  }

  /** 拿到（必要时新建）某个孩子名下的词表，返回 id。同名视为同一张表。 */
  function ensureList(childId: number, name: string) {
    run(db, "INSERT OR IGNORE INTO vocab_list (child_id, name, created_at) VALUES (?, ?, ?)", childId, name, deps.nowIso());
    return one<{ id: number }>(db, "SELECT id FROM vocab_list WHERE child_id = ? AND name = ?", childId, name)!;
  }

  /**
   * 往某张表里写词。已存在的词只更新意思、重新启用，**不动熟练度**——
   * 家长重粘一遍同一份词表不该把孩子背过的进度清零。
   */
  function upsertWords(childId: number, listId: number, items: ParsedWord[]) {
    let added = 0;
    let skipped = 0;
    const addedWords: string[] = [];
    for (const item of items) {
      // 按小写比：SQLite 的 TEXT 默认区分大小写，`word = ?` 会让 apple 和 Apple 并存，
      // 孩子就会在词库里看到两个"同一个词"。表上的 UNIQUE(child_id, word) 也拦不住。
      const exists = one<{ id: number }>(db, "SELECT id FROM vocab_word WHERE child_id = ? AND lower(word) = lower(?)", childId, item.word);
      if (exists) {
        run(db, "UPDATE vocab_word SET meaning = ?, list_id = ?, active = 1 WHERE id = ?", item.meaning, listId, exists.id);
        skipped += 1;
        continue;
      }
      run(db, "INSERT INTO vocab_word (child_id, list_id, word, meaning, created_at) VALUES (?, ?, ?, ?, ?)", childId, listId, item.word, item.meaning, deps.nowIso());
      added += 1;
      addedWords.push(item.word);
    }
    return { added, skipped, addedWords };
  }

  function addWords(childId: number, listName: string, text: string) {
    const name = (listName || "词表").trim().slice(0, 20) || "词表";
    const parsed = parseWordList(text);
    if (!parsed.words.length) {
      return { added: 0, skipped: 0, errors: parsed.errors, words: [] as string[] };
    }
    return tx(db, () => {
      const list = ensureList(childId, name);
      const { added, skipped, addedWords } = upsertWords(childId, list.id, parsed.words);
      deps.logAction?.("vocab_add_words", "vocab", String(childId), { list: name, added, skipped });
      return { added, skipped, errors: parsed.errors, words: addedWords };
    });
  }

  /**
   * 把一张词表复制给另一个孩子。家里两个孩子念同一本书时，家长不用把同一份词粘两遍。
   * 目标孩子已经有同名表就并进去，已有的词只更新意思，不重置熟练度。
   */
  function copyList(fromChildId: number, toChildId: number, listId: number) {
    if (fromChildId === toChildId) throw new VocabError(400, "这就是他自己的词表");
    const from = one<{ name: string }>(db, "SELECT name FROM vocab_list WHERE id = ? AND child_id = ?", listId, fromChildId);
    if (!from) throw new VocabError(404, "找不到这个词表");
    const rows = many<WordRow>(db, "SELECT * FROM vocab_word WHERE list_id = ? AND child_id = ? AND active = 1 ORDER BY id", listId, fromChildId);
    if (!rows.length) throw new VocabError(400, "这个词表里还没有词");
    return tx(db, () => {
      const target = ensureList(toChildId, from.name);
      const { added, skipped } = upsertWords(toChildId, target.id, rows.map((row) => ({ word: row.word, meaning: row.meaning })));
      deps.logAction?.("vocab_copy_list", "vocab", String(toChildId), { from: fromChildId, list: from.name, added, skipped });
      return { added, skipped, list: from.name, total: rows.length };
    });
  }

  function removeWord(wordId: number) {
    run(db, "UPDATE vocab_word SET active = 0 WHERE id = ?", wordId);
    return { ok: true };
  }

  /** 今天这张卷子的候选词：到期的复习 + 没学过的新词。组卷和首页卡片共用。 */
  function pickRows(childId: number, day: string, config: VocabSettings) {
    const reviews = config.reviewLimit > 0
      ? many<WordRow>(db, `SELECT w.*, p.stage, p.due_date FROM vocab_word w
          JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
          WHERE w.child_id = ? AND w.active = 1 AND COALESCE(p.due_date, '') <= ?
          ORDER BY p.due_date, w.id LIMIT ?`, childId, day, config.reviewLimit)
      : [];
    const fresh = config.newPerDay > 0
      ? many<WordRow>(db, `SELECT w.* FROM vocab_word w
          LEFT JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
          WHERE w.child_id = ? AND w.active = 1 AND p.word_id IS NULL
          ORDER BY w.id LIMIT ?`, childId, config.newPerDay)
      : [];
    return { reviews, fresh };
  }

  /** 今天答错的词，结算后给孩子看一眼。词被删了也照样带出来（家长可能刚清过词表）。 */
  function wrongOf(sessionId: number) {
    return many<{ word: string; meaning: string; choice: string }>(db, `SELECT w.word, w.meaning, a.choice
      FROM vocab_answer a JOIN vocab_word w ON w.id = a.word_id
      WHERE a.session_id = ? AND a.correct = 0 ORDER BY a.id`, sessionId);
  }

  /**
   * 今天没题可做时，最近一个该复习的日子。
   *
   * 词全背熟了、今天又没到复习日，这时候「今天没题」和「词库是空的」是两件事，
   * 界面上必须分开说——不然孩子会被告知「还没有单词，让爸爸妈妈加」，可他明明背了半个月。
   */
  function nextDue(childId: number, day: string): string | null {
    const row = one<{ next: string | null }>(db, `SELECT MIN(p.due_date) AS next
      FROM vocab_progress p JOIN vocab_word w ON w.id = p.word_id AND w.active = 1
      WHERE p.child_id = ? AND p.due_date > ?`, childId, day);
    return row?.next ?? null;
  }

  /** 两个日期差几天（后者减前者）。 */
  function daysBetween(from: string, to: string) {
    const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
    return Math.round(ms / 86400000);
  }

  /** 今天：还没开始就组卷，做一半就接着来，做完给成绩。 */
  function today(childId: number) {
    const day = deps.today();
    const config = settings();
    let session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);

    if (session && session.status === "done") {
      return {
        status: "done" as const,
        settings: config,
        summary: {
          total: JSON.parse(session.items_json).length as number,
          correct: session.correct,
          reward: session.reward_amount,
          bonus: session.bonus,
          perfect: session.perfect === 1,
          hasReward: session.reward_amount > 0,
        },
        wrong: wrongOf(session.id),
        questions: [] as Omit<Question, "answer">[],
      };
    }

    if (!session) {
      const { reviews, fresh } = pickRows(childId, day, config);
      if (!reviews.length && !fresh.length) {
        const total = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM vocab_word WHERE child_id = ? AND active = 1", childId)?.n ?? 0;
        // 词库空 和 今天恰好没到复习日 是两件完全不同的事，别都说成"还没有单词"
        if (total > 0) {
          const next = nextDue(childId, day);
          return {
            status: "rest" as const,
            settings: config,
            total,
            nextDue: next,
            daysUntil: next ? daysBetween(day, next) : null,
            questions: [] as Omit<Question, "answer">[],
          };
        }
        return { status: "empty" as const, settings: config, total, questions: [] as Omit<Question, "answer">[] };
      }
      const pool = many<WordRow>(db, "SELECT * FROM vocab_word WHERE child_id = ? AND active = 1 ORDER BY id LIMIT 400", childId);
      const questionWords: QuestionWord[] = [
        ...reviews.map((row) => ({ id: row.id, word: row.word, meaning: row.meaning, stage: row.stage ?? 0 })),
        ...fresh.map((row) => ({ id: row.id, word: row.word, meaning: row.meaning, isNew: true })),
      ];
      const questions = buildQuestions(questionWords, pool.map((row) => ({ id: row.id, word: row.word, meaning: row.meaning })), Math.random);
      // OR IGNORE + 按 (child_id, day) 回查：两台设备同时点进来时，后一个不该 500，
      // 直接复用先建好的那张卷子
      run(db, `INSERT OR IGNORE INTO vocab_session (child_id, day, items_json, status, new_count, review_count, created_at)
        VALUES (?, ?, ?, 'pending', ?, ?, ?)`, childId, day, JSON.stringify(questions), fresh.length, reviews.length, deps.nowIso());
      session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);
      if (!session) throw new VocabError(500, "今天的卷子没建起来");
    }

    const items = JSON.parse(session.items_json) as Question[];
    const answered = new Set(many<{ word_id: number }>(db, "SELECT word_id FROM vocab_answer WHERE session_id = ?", session.id).map((row) => row.word_id));
    const pending = items.filter((item) => !answered.has(item.wordId));
    return {
      status: pending.length ? "pending" as const : "ready" as const,
      settings: config,
      newCount: session.new_count,
      reviewCount: session.review_count,
      answered: session.answered,
      correct: session.correct,
      questions: pending.map(({ answer: _answer, ...rest }) => rest),
    };
  }

  function answer(childId: number, wordId: number, choice: string) {
    const day = deps.today();
    const session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);
    if (!session) throw new VocabError(400, "今天还没有开始背单词");
    if (session.status === "done") throw new VocabError(400, "今天已经背完了");
    const item = (JSON.parse(session.items_json) as Question[]).find((entry) => entry.wordId === wordId);
    if (!item) throw new VocabError(400, "这道题不属于今天");
    if (one(db, "SELECT id FROM vocab_answer WHERE session_id = ? AND word_id = ?", session.id, wordId)) {
      throw new VocabError(400, "这道题已经答过了");
    }
    // 拼写题大小写、空格都放宽，只要求写对词
    const correct = normalizeAnswer(choice) === normalizeAnswer(item.answer);
    return tx(db, () => {
      // OR IGNORE：孩子连点两下时，后一次不该 500，而是告诉他这题答过了
      const inserted = run(db, "INSERT OR IGNORE INTO vocab_answer (session_id, word_id, correct, choice, created_at) VALUES (?, ?, ?, ?, ?)", session.id, wordId, correct ? 1 : 0, choice.slice(0, 80), deps.nowIso());
      if (!inserted.changes) throw new VocabError(400, "这道题已经答过了");
      run(db, "UPDATE vocab_session SET answered = answered + 1, correct = correct + ? WHERE id = ?", correct ? 1 : 0, session.id);
      const progress = one<{ stage: number }>(db, "SELECT stage FROM vocab_progress WHERE child_id = ? AND word_id = ?", childId, wordId);
      const stage = nextStage(progress?.stage ?? 0, correct);
      run(db, `INSERT INTO vocab_progress (child_id, word_id, stage, right_count, wrong_count, last_seen, due_date)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(child_id, word_id) DO UPDATE SET stage = excluded.stage,
          right_count = right_count + ?, wrong_count = wrong_count + ?, last_seen = excluded.last_seen, due_date = excluded.due_date`,
        childId, wordId, stage, correct ? 1 : 0, correct ? 0 : 1, day, deps.addDays(day, reviewInterval(stage)),
        correct ? 1 : 0, correct ? 0 : 1);
      return { correct, answer: item.answer, stage };
    });
  }

  /** 全部答完才算完成：完成给保底，全对再抽 1..N。 */
  function finish(childId: number) {
    const day = deps.today();
    const session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);
    if (!session) throw new VocabError(400, "今天还没有开始背单词");
    if (session.status === "done") throw new VocabError(400, "今天已经领过了");
    const total = (JSON.parse(session.items_json) as Question[]).length;
    if (session.answered < total) throw new VocabError(400, `还有 ${total - session.answered} 个词没答`);
    const config = settings();
    const perfect = session.correct === total;
    const bonus = perfect ? rollBonus(config.perfectBonusMax, Math.random) : 0;
    const reward = config.doneReward + bonus;
    return tx(db, () => {
      // 带 status 条件：两次结算真的撞在一起时，后一个拿不到这行就停手，
      // 否则会重复发奖（reward_claim 的唯一键会直接抛 500）
      const closed = run(db, `UPDATE vocab_session SET status = 'done', reward_amount = ?, bonus = ?, perfect = ?, finished_at = ?
        WHERE id = ? AND status = 'pending'`, reward, bonus, perfect ? 1 : 0, deps.nowIso(), session.id);
      if (!closed.changes) throw new VocabError(400, "今天已经领过了");
      let claimId: number | null = null;
      if (reward > 0) {
        claimId = deps.grantReward({
          childId,
          amount: reward,
          title: perfect ? "背单词全对" : "背单词奖励",
          // 用「孩子+日期」而不是自增 id：SQLite 删除末行后会复用 id，奖励会撞唯一键
          sourceId: `vocab:${childId}:${day}`,
          note: perfect ? `全对 ${total} 个，抽到 +${bonus}` : `完成 ${total} 个，答对 ${session.correct} 个`,
        });
      }
      deps.logEvent(childId, "vocab_finish", { total, correct: session.correct, perfect, reward, bonus });
      return { total, correct: session.correct, perfect, reward, bonus, claimId, wrong: wrongOf(session.id) };
    });
  }

  /** 首页卡片用：今天做没做、还剩几个、连着背了几天。 */
  function overview(childId: number) {
    const day = deps.today();
    const session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);
    const config = settings();
    const totalWords = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM vocab_word WHERE child_id = ? AND active = 1", childId)?.n ?? 0;
    const dueCount = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM vocab_word w
      JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
      WHERE w.child_id = ? AND w.active = 1 AND COALESCE(p.due_date, '') <= ?`, childId, day)?.n ?? 0;
    const mastered = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM vocab_word w
      JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
      WHERE w.child_id = ? AND w.active = 1 AND p.stage >= 5`, childId)?.n ?? 0;
    const streak = streakOf(childId, day);
    if (session?.status === "done") {
      return {
        status: "done", totalWords, dueCount, mastered, streak,
        summary: { total: (JSON.parse(session.items_json) as Question[]).length, correct: session.correct, reward: session.reward_amount, perfect: session.perfect === 1 },
      };
    }
    if (session) {
      const total = (JSON.parse(session.items_json) as Question[]).length;
      // 题都答完了、只是没结算（刷新/断网）：让卡片提示去收奖励，别显示成"还剩 0 个"
      if (session.answered >= total) {
        return { status: "ready", totalWords, dueCount, mastered, streak, done: session.answered, total, correct: session.correct };
      }
      return { status: "doing", totalWords, dueCount, mastered, streak, done: session.answered, total };
    }
    if (!totalWords) {
      return { status: "empty", totalWords, dueCount, mastered, streak, newPerDay: config.newPerDay };
    }
    // 还没开始：把今天到底要做多少题算出来，卡片上直接说清楚，别让孩子点进去才知道
    const { reviews, fresh } = pickRows(childId, day, config);
    if (!reviews.length && !fresh.length) {
      // 词都学过了，今天只是没到复习日——卡片要说"今天休息"，不是"新词 0 个 复习 0 个"
      const next = nextDue(childId, day);
      return {
        status: "rest",
        totalWords,
        dueCount,
        mastered,
        streak,
        nextDue: next,
        daysUntil: next ? daysBetween(day, next) : null,
      };
    }
    return {
      status: "idle",
      totalWords,
      dueCount,
      mastered,
      streak,
      newPerDay: config.newPerDay,
      plan: { newCount: fresh.length, reviewCount: reviews.length },
    };
  }

  /** 连续完成天数：今天没做就看昨天断没断。 */
  function streakOf(childId: number, day: string): number {
    const done = new Set(many<{ day: string }>(db,
      "SELECT day FROM vocab_session WHERE child_id = ? AND status = 'done' ORDER BY day DESC LIMIT 400", childId).map((row) => row.day));
    let cursor = done.has(day) ? day : deps.addDays(day, -1);
    let streak = 0;
    while (done.has(cursor) && streak < 400) {
      streak += 1;
      cursor = deps.addDays(cursor, -1);
    }
    return streak;
  }

  /** 家长看板：最近 7 天、正确率、进度分布、最常错的词。 */
  function report(childId: number) {
    const day = deps.today();
    const days: { day: string; label: string; status: string; total: number; correct: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const key = deps.addDays(day, -i);
      const session = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, key);
      days.push({
        day: key,
        label: `${Number(key.slice(5, 7))}/${Number(key.slice(8, 10))}`,
        status: session?.status ?? "none",
        total: session ? (JSON.parse(session.items_json) as Question[]).length : 0,
        correct: session?.correct ?? 0,
      });
    }
    const totals = one<{ answered: number; correct: number }>(db, `SELECT COUNT(*) AS answered, COALESCE(SUM(a.correct), 0) AS correct
      FROM vocab_answer a JOIN vocab_session s ON s.id = a.session_id WHERE s.child_id = ?`, childId) ?? { answered: 0, correct: 0 };
    const progress = one<{ mastered: number; learning: number }>(db, `SELECT
        COALESCE(SUM(CASE WHEN p.stage >= 5 THEN 1 ELSE 0 END), 0) AS mastered,
        COALESCE(SUM(CASE WHEN p.stage BETWEEN 1 AND 4 THEN 1 ELSE 0 END), 0) AS learning
      FROM vocab_word w LEFT JOIN vocab_progress p ON p.child_id = w.child_id AND p.word_id = w.id
      WHERE w.child_id = ? AND w.active = 1`, childId) ?? { mastered: 0, learning: 0 };
    const wrongWords = many<{ word: string; meaning: string; wrong: number }>(db, `SELECT w.word, w.meaning, COUNT(*) AS wrong
      FROM vocab_answer a
      JOIN vocab_session s ON s.id = a.session_id
      JOIN vocab_word w ON w.id = a.word_id
      WHERE s.child_id = ? AND a.correct = 0
      GROUP BY a.word_id ORDER BY wrong DESC, w.id LIMIT 6`, childId);
    const todaySession = one<SessionRow>(db, "SELECT * FROM vocab_session WHERE child_id = ? AND day = ?", childId, day);
    return {
      today: {
        status: todaySession?.status ?? "none",
        total: todaySession ? (JSON.parse(todaySession.items_json) as Question[]).length : 0,
        correct: todaySession?.correct ?? 0,
        reward: todaySession?.reward_amount ?? 0,
      },
      streak: streakOf(childId, day),
      days,
      totals: { ...totals, rate: totals.answered ? Math.round((totals.correct / totals.answered) * 100) : 0 },
      progress,
      wrongWords,
    };
  }

  return { settings, saveSettings, lists, words, addWords, copyList, removeWord, today, answer, finish, overview, report };
}

export type Vocab = ReturnType<typeof createVocab>;
