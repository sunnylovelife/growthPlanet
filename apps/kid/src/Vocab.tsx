import { useEffect, useRef, useState } from "react";
import { api } from "./api";

interface Question {
  wordId: number;
  type: "en2zh" | "zh2en" | "spell";
  prompt: string;
  options: string[];
  /** 拼写题的字母提示，比如 a____ */
  hint?: string;
}

/** 今天答错的词，结算后给孩子复习一遍。 */
interface WrongWord {
  word: string;
  meaning: string;
  choice: string;
}

interface TodayResponse {
  status: "pending" | "ready" | "done" | "empty" | "rest";
  newCount?: number;
  reviewCount?: number;
  answered?: number;
  correct?: number;
  questions: Question[];
  summary?: { total: number; correct: number; reward: number; bonus: number; perfect: boolean };
  total?: number;
  wrong?: WrongWord[];
  /** 没题可做时：下次该复习的日子和还要几天 */
  nextDue?: string | null;
  daysUntil?: number | null;
}

interface FinishResult {
  total: number;
  correct: number;
  perfect: boolean;
  reward: number;
  bonus: number;
  claimId: number | null;
  wrong?: WrongWord[];
}

type Phase = "loading" | "playing" | "finished" | "empty" | "rest" | "today_done";

/** 2026-11-27 → 11月27日，别让界面直接露 ISO 日期 */
function formatDay(day?: string | null): string {
  const matched = day ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) : null;
  if (!matched) return "过几天";
  return `${Number(matched[2])}月${Number(matched[3])}日`;
}

/** 朗读英文单词。拼写题是"读出来才会写"，所以答错后要用它。 */
function speak(text: string) {
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "en-US";
    utter.rate = 0.9;
    synth.speak(utter);
  } catch {
    /* 有的浏览器没有语音合成，静默跳过 */
  }
}

export function VocabSession({ onExit, onFinished }: { onExit: () => void; onFinished: () => void }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [questions, setQuestions] = useState<Question[]>([]);
  const [today, setToday] = useState<TodayResponse | null>(null);
  const [index, setIndex] = useState(0);
  /** 进来之前已经答了几题：中途退出再回来的话，题号要接着昨天的进度显示，不能又从 1 开始 */
  const [answeredBefore, setAnsweredBefore] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [feedback, setFeedback] = useState<{ correct: boolean; answer: string } | null>(null);
  const [result, setResult] = useState<FinishResult | null>(null);
  const [error, setError] = useState("");
  const [rolling, setRolling] = useState(false);
  const [bonusShown, setBonusShown] = useState(0);
  const timer = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  useEffect(() => {
    api<TodayResponse>("/api/vocab/today")
      .then(async (data) => {
        setToday(data);
        if (data.status === "empty") return setPhase("empty");
        if (data.status === "rest") return setPhase("rest");
        if (data.status === "done") return setPhase("today_done");
        // ready：题都答完了但还没结算（中途刷新或断网），直接补一次结算，别卡在空白页
        if (data.status === "ready") {
          try {
            const res = await api<FinishResult>("/api/vocab/finish", { method: "POST" });
            setResult(res);
            setPhase("finished");
            if (res.perfect) startRoll(res.bonus);
            else setBonusShown(res.bonus);
          } catch (err) {
            // 结算失败（多半是已经结算过了）：退到成绩页，别留空白
            setError(err instanceof Error ? err.message : "结算失败");
            setToday({
              ...data,
              status: "done",
              summary: { total: data.answered ?? 0, correct: data.correct ?? 0, reward: 0, bonus: 0, perfect: false },
            });
            setPhase("today_done");
          }
          return;
        }
        setQuestions(data.questions ?? []);
        setAnsweredBefore(data.answered ?? 0);
        setIndex(0);
        setPhase("playing");
      })
      .catch((err) => { setError(err instanceof Error ? err.message : "加载失败"); setPhase("playing"); });
  }, []);

  const current = questions[index];
  /** 这一轮还剩多少题 */
  const total = questions.length;
  /** 今天一共多少题（含进来之前已经答掉的） */
  const overall = answeredBefore + total;

  // 拼写题：每次换题都把光标放回输入框，孩子不用自己点
  useEffect(() => {
    if (phase === "playing" && current?.type === "spell" && !feedback) inputRef.current?.focus();
  }, [phase, index, current?.type, feedback]);

  async function choose(option: string) {
    if (!current || feedback) return;
    setPicked(option);
    try {
      const res = await api<{ correct: boolean; answer: string }>("/api/vocab/answer", {
        method: "POST",
        body: JSON.stringify({ wordId: current.wordId, choice: option }),
      });
      setFeedback(res);
      timer.current = window.setTimeout(() => void advance(), res.correct ? 700 : 1600);
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交失败");
      setFeedback({ correct: false, answer: "" });
      timer.current = window.setTimeout(() => void advance(), 1200);
    }
  }

  /** 拼写题提交：空着不提交，避免误触把答案交了。 */
  function submitSpelling() {
    const value = typed.trim();
    if (!value || feedback) return;
    void choose(value);
  }

  async function advance() {
    setFeedback(null);
    setPicked(null);
    setTyped("");
    if (index + 1 < total) {
      setIndex(index + 1);
      return;
    }
    try {
      const res = await api<FinishResult>("/api/vocab/finish", { method: "POST" });
      setResult(res);
      setPhase("finished");
      if (res.perfect) startRoll(res.bonus);
      else setBonusShown(res.bonus);
    } catch (err) {
      setError(err instanceof Error ? err.message : "结算失败");
    }
  }

  function startRoll(finalBonus: number) {
    setRolling(true);
    let ticks = 0;
    const spin = window.setInterval(() => {
      ticks += 1;
      setBonusShown(1 + Math.floor(Math.random() * 3));
      if (ticks > 12) {
        window.clearInterval(spin);
        setBonusShown(finalBonus);
        setRolling(false);
      }
    }, 90);
  }

  const progress = overall ? Math.round(((answeredBefore + index + (feedback ? 1 : 0)) / overall) * 100) : 0;

  return (
    <div className="vocab-screen">
      <header className="vocab-top">
        <button className="ghost small" type="button" onClick={onExit}>退出</button>
        <div className="vocab-bar"><i style={{ width: `${progress}%` }} /></div>
        <span className="muted">{phase === "playing" ? `${answeredBefore + Math.min(index + 1, total)}/${overall}` : "背单词"}</span>
      </header>

      {phase === "loading" && <p className="muted center">正在准备今天的单词…</p>}

      {phase === "empty" && (
        <div className="vocab-card-center panel">
          <div style={{ fontSize: 56 }}>📚</div>
          <h2>还没有单词</h2>
          <p className="muted">让爸爸妈妈在后台把课本上的单词加进来，就可以开始了。</p>
          <button className="primary wide" type="button" onClick={onExit}>回星球</button>
        </div>
      )}

      {/* 词都学过了、今天只是没到复习日：这跟"词库是空的"完全是两件事，别让孩子以为词没了 */}
      {phase === "rest" && (
        <div className="vocab-card-center panel">
          <div style={{ fontSize: 56 }}>🌤️</div>
          <h2>今天没有要背的词</h2>
          <p className="muted">
            {today?.daysUntil && today.daysUntil > 0
              ? `${today.daysUntil} 天后（${formatDay(today.nextDue)}）再来复习，今天休息。`
              : "这些词都记住了，过几天再来复习一遍。"}
          </p>
          <p className="tag">词库 {today?.total ?? 0} 个词</p>
          <button className="primary wide" type="button" onClick={onExit}>回星球</button>
        </div>
      )}

      {phase === "today_done" && today?.summary && (
        <div className="vocab-card-center panel">
          <div style={{ fontSize: 56 }}>🌟</div>
          <h2>今天已经背完了</h2>
          <p className="muted">答对 {today.summary.correct}/{today.summary.total} 个{today.summary.perfect ? "，全对！" : ""}</p>
          <p className="tag">奖励 {today.summary.reward} 星币</p>
          {today.wrong && <WrongReview words={today.wrong} />}
          <button className="primary wide" type="button" onClick={onExit}>回星球</button>
        </div>
      )}

      {phase === "playing" && current && (
        <main className="vocab-main">
          <p className="muted center">
            {current.type === "en2zh" ? "这个词是什么意思？" : current.type === "zh2en" ? "这个意思用英语怎么说？" : "把这个词拼出来"}
          </p>

          {current.type === "spell" ? (
            <>
              <div className="vocab-prompt static">
                {current.prompt}
                <span className="vocab-hint">{current.hint}</span>
              </div>
              <form
                className="vocab-spell"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitSpelling();
                }}
              >
                <input
                  ref={inputRef}
                  className={`vocab-input ${feedback ? (feedback.correct ? "right" : "wrong") : ""}`}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  placeholder="在这里写英文"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={Boolean(feedback)}
                />
                <button className="primary" type="submit" disabled={!typed.trim() || Boolean(feedback)}>
                  确定
                </button>
              </form>
            </>
          ) : (
            <>
              <button className="vocab-prompt" type="button" onClick={() => speak(current.type === "en2zh" ? current.prompt : "")}>
                {current.prompt}
                {current.type === "en2zh" && <span className="vocab-speak">🔊</span>}
              </button>
              <div className="vocab-options">
                {current.options.map((option) => {
                  const state = !feedback ? "" : option === feedback.answer ? "right" : option === picked ? "wrong" : "dim";
                  return (
                    <button key={option} type="button" className={`vocab-option ${state}`} onClick={() => void choose(option)}>
                      {option}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {feedback && !feedback.correct && (
            <p className="vocab-tip">答案是「{feedback.answer}」，记住它，下次还会遇到。</p>
          )}
          {feedback && feedback.correct && current.type === "spell" && (
            <p className="vocab-tip right">拼对了！</p>
          )}
          {error && <p className="error center">{error}</p>}
        </main>
      )}

      {phase === "finished" && result && (
        <div className="vocab-card-center panel">
          <div style={{ fontSize: 60 }}>{result.perfect ? "🎯" : "✅"}</div>
          <h2>{result.perfect ? "全对！" : "今天背完了"}</h2>
          <p className="muted">答对 {result.correct}/{result.total} 个</p>
          {result.perfect && (
            <div className={`vocab-bonus ${rolling ? "rolling" : ""}`}>
              <span>全对抽奖</span>
              <b>+{bonusShown}</b>
            </div>
          )}
          <p className="tag">共 {result.reward} 星币{result.claimId ? "，回星球领取" : ""}</p>
          {result.wrong && <WrongReview words={result.wrong} />}
          <button className="primary wide" type="button" onClick={onFinished}>回星球领奖励</button>
        </div>
      )}
    </div>
  );
}

/** 结算后的错词复习：一个个翻，能听读音。全对时不渲染。 */
function WrongReview({ words }: { words: WrongWord[] }) {
  const [at, setAt] = useState(0);
  if (!words.length) return null;
  const word = words[Math.min(at, words.length - 1)];
  return (
    <div className="vocab-wrong">
      <p className="vocab-wrong-head">这几个再记一下 · {at + 1}/{words.length}</p>
      <div className="vocab-wrong-card">
        <button className="vocab-wrong-word" type="button" onClick={() => speak(word.word)}>
          {word.word}
          <span className="vocab-speak">🔊</span>
        </button>
        <span className="vocab-wrong-meaning">{word.meaning}</span>
        {word.choice && <span className="vocab-wrong-mine">你答的是「{word.choice}」</span>}
      </div>
      {words.length > 1 && (
        <div className="vocab-wrong-nav">
          <button className="ghost small" type="button" disabled={at === 0} onClick={() => setAt(at - 1)}>上一个</button>
          <button className="ghost small" type="button" disabled={at >= words.length - 1} onClick={() => setAt(at + 1)}>下一个</button>
        </div>
      )}
    </div>
  );
}
