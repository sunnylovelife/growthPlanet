import { useEffect, useState } from "react";
import { parseWordList } from "../../../packages/shared/src/vocab.ts";
import { api } from "./api";

interface Word {
  id: number;
  listId: number;
  word: string;
  meaning: string;
  unit: string | null;
  stage: number;
  dueDate: string | null;
  mastered: boolean;
}

interface WordList {
  id: number;
  name: string;
  total: number;
}

interface Settings {
  newPerDay: number;
  doneReward: number;
  perfectBonusMax: number;
  reviewLimit: number;
}

interface Data {
  settings: Settings;
  lists: WordList[];
  words: Word[];
}

interface Report {
  today: { status: string; total: number; correct: number; reward: number };
  streak: number;
  days: { day: string; label: string; status: string; total: number; correct: number }[];
  totals: { answered: number; correct: number; rate: number };
  progress: { mastered: number; learning: number };
  wrongWords: { word: string; meaning: string; wrong: number }[];
}

interface Kid {
  id: number;
  nickname: string;
  displayRole: string;
}

const STAGE_LABEL = ["刚学", "见过", "认得", "记牢", "熟了", "掌握"];

/** 家长后台的「单词」页：录词、看熟练度和最近表现、调每日参数。 */
export function VocabPanel() {
  const [kids, setKids] = useState<Kid[]>([]);
  const [childId, setChildId] = useState(0);
  const [data, setData] = useState<Data | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [listName, setListName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [badLines, setBadLines] = useState<{ line: number; text: string; reason: string }[]>([]);
  const [openList, setOpenList] = useState(0);

  useEffect(() => {
    api<{ users: { id: number; role: string; nickname: string; displayRole: string; status: string }[] }>("/api/admin/users")
      .then((res) => {
        const list = res.users.filter((user) => user.role === "child" && user.status === "active")
          .map((user) => ({ id: user.id, nickname: user.nickname || user.displayRole, displayRole: user.displayRole }));
        setKids(list);
        if (list[0]) setChildId(list[0].id);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!childId) return;
    setOpenList(0);
    void load(childId);
  }, [childId]);

  async function load(id: number) {
    try {
      const [vocab, stats] = await Promise.all([
        api<Data>(`/api/admin/vocab?childId=${id}`),
        api<Report>(`/api/admin/vocab/report?childId=${id}`),
      ]);
      setData(vocab);
      setReport(stats);
      setDraft(vocab.settings);
      setMsg(null);
    } catch (error) {
      setMsg({ kind: "error", text: error instanceof Error ? error.message : "读取失败" });
    }
  }

  // 边输入边预览，不用等到导入完才知道格式对不对
  const preview = text.trim() ? parseWordList(text) : null;

  async function importWords() {
    if (!childId || !text.trim()) return;
    setBusy(true);
    try {
      const res = await api<{ added: number; skipped: number; errors: { line: number; text: string; reason: string }[] }>("/api/admin/vocab/words", {
        method: "POST",
        body: JSON.stringify({ childId, listName: listName.trim() || "词表", text }),
      });
      const parts = [`新增 ${res.added} 个`];
      if (res.skipped) parts.push(`更新 ${res.skipped} 个`);
      if (res.errors.length) parts.push(`${res.errors.length} 行没看懂`);
      setMsg({ kind: res.errors.length ? "error" : "ok", text: parts.join("，") });
      setBadLines(res.errors);
      setText("");
      await load(childId);
    } catch (error) {
      setMsg({ kind: "error", text: error instanceof Error ? error.message : "导入失败" });
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings() {
    if (!draft) return;
    setBusy(true);
    try {
      const saved = await api<Settings>("/api/admin/vocab/settings", { method: "PUT", body: JSON.stringify(draft) });
      setDraft(saved);
      setMsg({ kind: "ok", text: "每天的参数已保存" });
    } catch (error) {
      setMsg({ kind: "error", text: error instanceof Error ? error.message : "保存失败" });
    } finally {
      setBusy(false);
    }
  }

  async function removeWord(id: number) {
    if (!confirm("把这个词从词表里去掉？孩子这边就不会再抽到它。")) return;
    await api(`/api/admin/vocab/words/${id}`, { method: "DELETE" }).catch(() => undefined);
    await load(childId);
  }

  /** 两个孩子念同一本书：粘一遍，另一边一键复制过去，不用再来一次。 */
  async function copyList(listId: number, toChildId: number) {
    const to = kids.find((kid) => kid.id === toChildId);
    if (!to) return;
    if (!confirm(`把这张词表复制给${to.nickname}？已有的词不会重复，也不会动他背过的进度。`)) return;
    setBusy(true);
    try {
      const res = await api<{ added: number; skipped: number; list: string }>("/api/admin/vocab/copy", {
        method: "POST",
        body: JSON.stringify({ fromChildId: childId, toChildId, listId }),
      });
      const parts = [`已把「${res.list}」复制给${to.nickname}`];
      if (res.added) parts.push(`新增 ${res.added} 个`);
      if (res.skipped) parts.push(`${res.skipped} 个本来就有`);
      setMsg({ kind: "ok", text: parts.join("：") });
    } catch (error) {
      setMsg({ kind: "error", text: error instanceof Error ? error.message : "复制失败" });
    } finally {
      setBusy(false);
    }
  }

  const words = data?.words ?? [];
  const todayText = !report ? "" : report.today.status === "done"
    ? `今天做完了，答对 ${report.today.correct}/${report.today.total}`
    : report.today.status === "pending"
      ? `今天做了一半（${report.today.correct}/${report.today.total}）`
      : "今天还没开始";

  return (
    <section>
      <div className="card">
        <h2>背单词</h2>
        <p className="muted tiny">一行一个词，比如「apple 苹果」或「apple,苹果」。每天背几个新词加上该复习的旧词，背完给星币，全对再抽奖。</p>
        <div className="row" style={{ marginTop: 10 }}>
          {kids.map((kid) => (
            <button key={kid.id} type="button" className={childId === kid.id ? "chip on" : "chip"} onClick={() => setChildId(kid.id)}>
              {kid.nickname}
            </button>
          ))}
        </div>
      </div>

      {report && (
        <div className="card">
          <h2>最近怎么样</h2>
          <div className="row" style={{ marginTop: 8 }}>
            <span className={report.today.status === "done" ? "tag on" : "tag"}>{todayText}</span>
            {report.streak >= 1 && <span className="tag on">连续 {report.streak} 天</span>}
          </div>
          <div className="stat-grid small" style={{ marginTop: 10 }}>
            <div><b>{words.length}</b><span>词库</span></div>
            <div><b>{report.progress.mastered}</b><span>已掌握</span></div>
            <div><b>{report.totals.rate}%</b><span>累计答对</span></div>
          </div>
          <div className="row" style={{ marginTop: 10, gap: 6 }}>
            {report.days.map((day) => (
              <div key={day.day} style={{ flex: 1, textAlign: "center" }}>
                <div
                  title={day.status === "none" ? "没练" : `${day.correct}/${day.total}`}
                  style={{
                    height: 34, borderRadius: 10, display: "grid", placeItems: "center", fontSize: 11,
                    background: day.status === "done" ? "#2f6b4f" : day.status === "pending" ? "#5a4a23" : "#0e2238",
                    color: day.status === "done" ? "#eafff4" : "#9fb3c8",
                  }}
                >
                  {day.status === "none" ? "·" : `${day.correct}/${day.total}`}
                </div>
                <span className="tiny muted">{day.label}</span>
              </div>
            ))}
          </div>
          {report.wrongWords.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <p className="muted tiny" style={{ margin: "0 0 4px" }}>最常错的词</p>
              {report.wrongWords.map((item) => (
                <p key={item.word} style={{ margin: "2px 0" }}>
                  <b>{item.word}</b> <span className="muted">{item.meaning}</span> <span className="tag">错 {item.wrong} 次</span>
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="card">
        <h2>往词库里加词</h2>
        <div className="row" style={{ marginTop: 8 }}>
          <input placeholder="词表名，比如 厚海 Unit 3" value={listName} onChange={(event) => setListName(event.target.value)} />
        </div>
        <textarea
          style={{ marginTop: 8, minHeight: 150 }}
          placeholder={"apple 苹果\nbanana 香蕉\nlook after 照顾"}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {preview && (
          <p className={preview.errors.length ? "error tiny" : "ok tiny"} style={{ margin: "6px 0 0" }}>
            识别到 {preview.words.length} 个词
            {preview.words.length > 0 && `（${preview.words.slice(0, 3).map((word) => word.word).join("、")}${preview.words.length > 3 ? "…" : ""}）`}
            {preview.errors.length > 0 && `，${preview.errors.length} 行有问题`}
          </p>
        )}
        <div className="row" style={{ marginTop: 8 }}>
          <button type="button" className="primary" disabled={busy || !text.trim()} onClick={() => void importWords()}>
            {busy ? "导入中…" : "导入"}
          </button>
          <span className="muted tiny">重复的词只更新意思，不会重复添加</span>
        </div>
        {msg && <p className={msg.kind === "ok" ? "ok" : "error"} style={{ marginBottom: 0 }}>{msg.text}</p>}
        {badLines.length > 0 && (
          <div style={{ marginTop: 6 }}>
            {badLines.slice(0, 6).map((item) => (
              <p key={item.line} className="tiny muted" style={{ margin: "2px 0" }}>
                第 {item.line} 行「{item.text.slice(0, 24)}」：{item.reason}
              </p>
            ))}
          </div>
        )}
      </div>

      {draft && (
        <div className="card">
          <h2>每天怎么练</h2>
          <div className="row" style={{ marginTop: 8, gap: 6 }}>
            <label className="tiny muted" style={{ width: "100%" }}>
              每天新词
              <input type="number" min={1} max={30} value={draft.newPerDay} onChange={(event) => setDraft({ ...draft, newPerDay: Number(event.target.value) })} />
            </label>
            <label className="tiny muted" style={{ width: "100%" }}>
              完成奖励
              <input type="number" min={0} max={20} value={draft.doneReward} onChange={(event) => setDraft({ ...draft, doneReward: Number(event.target.value) })} />
            </label>
            <label className="tiny muted" style={{ width: "100%" }}>
              全对抽奖上限
              <input type="number" min={0} max={10} value={draft.perfectBonusMax} onChange={(event) => setDraft({ ...draft, perfectBonusMax: Number(event.target.value) })} />
            </label>
            <label className="tiny muted" style={{ width: "100%" }}>
              一次最多复习
              <input type="number" min={1} max={100} value={draft.reviewLimit} onChange={(event) => setDraft({ ...draft, reviewLimit: Number(event.target.value) })} />
            </label>
          </div>
          <p className="muted tiny" style={{ margin: "6px 0 0" }}>
            一天的题量大约是「每天新词 + 一次最多复习」这么多。积压多的时候把复习上限调小，孩子不至于一天做二十几题。
          </p>
          <button type="button" className="ghost wide" style={{ marginTop: 8 }} disabled={busy} onClick={() => void saveSettings()}>保存</button>
        </div>
      )}

      {(data?.lists ?? []).map((list) => {
        const listWords = words.filter((word) => word.listId === list.id);
        const open = openList === list.id;
        return (
          <div className="card" key={list.id}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2>{list.name}</h2>
              <span className="tag">{list.total} 词</span>
            </div>
            <button type="button" className="ghost wide" style={{ marginTop: 8 }} onClick={() => setOpenList(open ? 0 : list.id)}>
              {open ? "收起" : "看词表"}
            </button>
            {kids.filter((kid) => kid.id !== childId).length > 0 && (
              <div className="row" style={{ marginTop: 6, gap: 6 }}>
                {kids.filter((kid) => kid.id !== childId).map((kid) => (
                  <button key={kid.id} type="button" className="chip" disabled={busy} onClick={() => void copyList(list.id, kid.id)}>
                    复制给 {kid.nickname}
                  </button>
                ))}
              </div>
            )}
            {open && (
              <div style={{ marginTop: 8 }}>
                {listWords.map((word) => (
                  <div className="row watch-row" key={word.id} style={{ justifyContent: "space-between" }}>
                    <div>
                      <b>{word.word}</b>
                      <span className="muted"> · {word.meaning}</span>
                      <div className="tiny muted">{STAGE_LABEL[Math.min(word.stage, 5)]} · {"●".repeat(word.stage)}{"○".repeat(5 - word.stage)}</div>
                    </div>
                    <button type="button" className="chip" onClick={() => void removeWord(word.id)}>去掉</button>
                  </div>
                ))}
                {!listWords.length && <p className="muted tiny">这个词表还没有词</p>}
              </div>
            )}
          </div>
        );
      })}

      {!data?.lists.length && (
        <div className="card">
          <p className="muted tiny" style={{ margin: 0 }}>还没有词表。把课本上的单词粘到上面，先导入一两个单元试试。</p>
        </div>
      )}
    </section>
  );
}
