import { useEffect, useState } from "react";
import { api } from "./api";
import { VocabPanel } from "./VocabPanel";

interface Task {
  id: number;
  code: string;
  name: string;
  status: string;
  qualified: boolean | null;
  deadlineAt: string | null;
  rewardAmount: number;
  previewReward: number;
  completedAt: string | null;
  duplicatePhoto: boolean;
  photoPath: string | null;
}
interface ChildToday {
  id: number;
  nickname: string;
  display_role: string;
  balance: number;
  tasks: Task[];
}
const VIDEO_STATUS: Record<string, string> = {
  queued: "排队中",
  downloading: "下载中",
  processing: "转码中",
  ready: "可以播放",
  failed: "失败",
};

interface VideoProgress { phase: "opening" | "downloading" | "transcoding"; received: number; total: number | null; etaSeconds: number | null; speedBps: number }
interface Release { childId: number; publishedAt: string }
interface VideoRow {
  id: number;
  title: string;
  status: string;
  error: string | null;
  published: number;
  duration_seconds: number;
  source_url: string | null;
  releases?: Release[];
  progress?: VideoProgress | null;
}

interface ChildOverview {
  id: number;
  username: string;
  nickname: string;
  displayRole: string;
  layout: string;
  balance: number;
  releasedVideos: number;
  watchedVideos: number;
  plays: number;
  watchedSeconds: number;
  completedPlays: number;
  completionRate: number;
  todayPlays: number;
  todaySeconds: number;
  spend: number;
  lastWatchAt: string | null;
}

interface WatchDetail {
  id: number;
  playNo: number;
  startedAt: string;
  endedAt: string | null;
  watchedSeconds: number;
  positionSeconds: number;
  durationSeconds: number;
  percent: number;
  completed: boolean;
  endReason: string | null;
  seeks: number;
  device: string | null;
  price: number;
  purchaseDate: string | null;
  suspicious: boolean;
}

interface VideoReport {
  id: number;
  title: string;
  durationSeconds: number;
  status: string;
  released: boolean;
  releasedAt: string | null;
  stats: {
    plays: number;
    paidPlays: number;
    freeReplays: number;
    watchedSeconds: number;
    avgSeconds: number;
    longestSeconds: number;
    avgPercent: number;
    maxPercent: number;
    completedPlays: number;
    completionRate: number;
    everCompleted: boolean;
    closedEarly: number;
    seeks: number;
    days: number;
    spend: number;
    firstAt: string | null;
    lastAt: string | null;
    lastEndReason: string | null;
    lastPercent: number;
    suspicious: boolean;
  };
  watches: WatchDetail[];
}

interface KidReport {
  child: { id: number; username: string; nickname: string; displayRole: string; balance: number };
  summary: {
    releasedVideos: number;
    unwatchedVideos: number;
    watchedVideos: number;
    finishedVideos: number;
    plays: number;
    paidPlays: number;
    watchedSeconds: number;
    avgSecondsPerPlay: number;
    longestPlaySeconds: number;
    completedPlays: number;
    completionRate: number;
    closedEarlyPlays: number;
    seeks: number;
    spend: number;
    todayPlays: number;
    todaySeconds: number;
    lastWatchAt: string | null;
  };
  last7Days: { date: string; plays: number; watchedSeconds: number; completedPlays: number }[];
  videos: VideoReport[];
  generatedAt: string;
}

const END_REASON: Record<string, string> = { finished: "播完", closed: "自己关掉", offline: "断网中断", error: "出错" };

function fmtDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function fmtShort(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}秒`;
  return `${Math.floor(total / 60)}分${String(total % 60).padStart(2, "0")}秒`;
}

function fmtPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function fmtTime(iso: string | null): string {
  if (!iso) return "还没看过";
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}


function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function etaText(seconds: number | null): string {
  if (seconds == null) return "正在估算剩余时间";
  if (seconds < 5) return "快好了";
  if (seconds < 60) return `大约还要 ${Math.round(seconds)} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `大约还要 ${minutes} 分钟` : `大约还要 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

function progressLine(video: VideoRow): { text: string; percent: number | null } | null {
  const job = video.progress;
  if (video.status === "queued" && !job) return { text: "排队中，开始后会显示进度和剩余时间", percent: null };
  if (!job) return null;
  if (job.phase === "opening") return { text: "正在打开抖音页面，这一步大约 10–20 秒", percent: null };
  if (job.phase === "downloading") {
    if (job.total) {
      const percent = Math.min(100, Math.round(job.received / job.total * 100));
      return { text: `下载 ${percent}% · ${formatBytes(job.received)} / ${formatBytes(job.total)} · ${etaText(job.etaSeconds)}`, percent };
    }
    const speed = job.speedBps > 0 ? ` · ${formatBytes(job.speedBps)}/秒` : "";
    return { text: `已下载 ${formatBytes(job.received)}${speed}，总大小未知`, percent: null };
  }
  if (job.total && job.total > 0) {
    const percent = Math.min(99, Math.round(job.received / job.total * 100));
    return { text: `转码 ${percent}% · ${etaText(job.etaSeconds)}`, percent };
  }
  return { text: "正在转码，这一步按视频长度大约要几分钟", percent: null };
}
interface UserRow { id: number; username: string; role: string; displayRole: string; status: string; nickname?: string }

function releaseText(video: VideoRow, children: { id: number; nickname: string }[]): string {
  const ids = (video.releases ?? []).map((item) => item.childId);
  if (!ids.length) return "还没给孩子看";
  const names = children.filter((child) => ids.includes(child.id)).map((child) => child.nickname);
  return `已上架给 ${names.length ? names.join("、") : `${ids.length} 个孩子`}`;
}

export function App() {
  const [authed, setAuthed] = useState(false);
  const [tab, setTab] = useState<"today" | "video" | "kids" | "vocab" | "book" | "data" | "account">("today");
  const [error, setError] = useState("");
  const [children, setChildren] = useState<ChildToday[]>([]);
  const [approvals, setApprovals] = useState<(Task & { child: { nickname: string } })[]>([]);
  const [videos, setVideos] = useState<VideoRow[]>([]);
  const [share, setShare] = useState("");
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [progress, setProgress] = useState("");
  const [bookChild, setBookChild] = useState<number | null>(null);
  const [entries, setEntries] = useState<{ title: string; amount: number; balanceAfter: number; createdAt: string }[]>([]);
  const [money, setMoney] = useState({ title: "", amount: "", kind: "income", childIds: [] as number[] });
  const [stats, setStats] = useState<{ child: { nickname: string }; balance: number; earned: number; spent: number; watchCount: number; watchSeconds: number }[]>([]);
  const [events, setEvents] = useState<{ id: number; type: string; serverTs: string; props: string; userId: number }[]>([]);
  const [logs, setLogs] = useState<{ id: number; action: string; createdAt: string; detail: string }[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [deadlines, setDeadlines] = useState<Record<number, string>>({});
  const [overviews, setOverviews] = useState<ChildOverview[]>([]);
  const [report, setReport] = useState<KidReport | null>(null);
  const [openVideo, setOpenVideo] = useState<number | null>(null);

  async function loadToday() {
    const data = await api<{ children: ChildToday[]; approvals: (Task & { child: { nickname: string } })[] }>("/api/admin/today");
    setChildren(data.children);
    setApprovals(data.approvals);
    setBookChild((current) => current ?? data.children[0]?.id ?? null);
    const next: Record<number, string> = {};
    for (const child of data.children) for (const task of child.tasks) if (task.deadlineAt) next[task.id] = task.deadlineAt.slice(0, 16);
    setDeadlines(next);
  }

  async function loadVideos() {
    setVideos((await api<{ videos: VideoRow[] }>("/api/admin/videos")).videos);
  }

  async function loadOverviews() {
    try {
      setOverviews((await api<{ children: ChildOverview[] }>("/api/admin/children")).children);
    } catch (err) {
      // 服务端还是旧版本时会走到这里，提示比一片空白好
      setError(err instanceof Error && err.message === "没有这个页面" ? "服务端还是旧版本，重启服务后这个页面才有数据" : (err instanceof Error ? err.message : "加载失败"));
    }
  }

  async function openKid(id: number) {
    setError("");
    setOpenVideo(null);
    setReport(await api<KidReport>(`/api/admin/children/${id}/videos`));
  }

  /** 上架是"发给哪些孩子"：点一下就切换这个孩子能不能看到。 */
  async function toggleRelease(video: VideoRow, childId: number) {
    const current = new Set((video.releases ?? []).map((item) => item.childId));
    if (current.has(childId)) current.delete(childId);
    else current.add(childId);
    return setRelease(video, [...current]);
  }

  async function setRelease(video: VideoRow, childIds: number[]) {
    setError("");
    try {
      await api(`/api/admin/videos/${video.id}/release`, { method: "PUT", body: JSON.stringify({ childIds }) });
      await loadVideos();
    } catch (err) {
      setError(err instanceof Error ? err.message : "上架失败");
    }
  }

  const videoBusy = videos.some((video) => video.status === "queued" || video.status === "downloading" || video.status === "processing");
  useEffect(() => {
    if (!authed || tab !== "video" || !videoBusy) return;
    const timer = window.setInterval(() => {
      void api<{ videos: VideoRow[] }>("/api/admin/videos").then((res) => setVideos(res.videos)).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [authed, tab, videoBusy]);

  useEffect(() => {
    api<{ user: { role: string } }>("/api/auth/me").then((res) => {
      if (res.user.role !== "parent") return;
      setAuthed(true);
      return loadToday();
    }).catch(() => setAuthed(false));
  }, []);

  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: form.get("username"), password: form.get("password"), portal: "admin" }) });
      setAuthed(true);
      await loadToday();
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败");
    }
  }

  async function act(path: string, body?: unknown) {
    setError("");
    await api(path, { method: "POST", body: JSON.stringify(body ?? {}) });
    await loadToday();
  }

  async function upload(file: File, videoId?: number) {
    const chunkSize = 5 * 1024 * 1024;
    const parts = Math.max(1, Math.ceil(file.size / chunkSize));
    const created = await api<{ id: string }>("/api/admin/uploads", { method: "POST", body: JSON.stringify({ filename: file.name, parts, videoId }) });
    for (let i = 0; i < parts; i++) {
      const blob = file.slice(i * chunkSize, (i + 1) * chunkSize);
      const res = await fetch(`/api/admin/uploads/${created.id}/chunks/${i}`, { method: "PUT", credentials: "include", headers: { "content-type": "application/octet-stream" }, body: blob });
      if (!res.ok) throw new Error("上传中断了");
      setProgress(`${Math.round(((i + 1) / parts) * 100)}%`);
    }
    await api(`/api/admin/uploads/${created.id}/finish`, { method: "POST", body: "{}" });
    setProgress("上传完成，转码好之后记得上架");
    setVideos((await api<{ videos: VideoRow[] }>("/api/admin/videos")).videos);
  }

  if (!authed) {
    return (
      <div className="login">
        <form onSubmit={login}>
          <h1>家长后台</h1>
          <p className="muted">确认作业、放视频、记账。</p>
          <input name="username" placeholder="用户名" autoCapitalize="none" />
          <input name="password" type="password" placeholder="密码" />
          {error && <p className="error">{error}</p>}
          <button className="primary" type="submit">登录</button>
        </form>
      </div>
    );
  }

  return (
    <div className="app">
      <h1>成长星球</h1>
      {error && <p className="error">{error}</p>}
      {tab === "today" && (
        <>
          <section className="card">
            <h2>其他奖励 / 花费</h2>
            <div className="row" style={{ marginTop: 8 }}>
              {children.map((child) => (
                <label key={child.id}><input type="checkbox" checked={money.childIds.includes(child.id)} onChange={(event) => setMoney({ ...money, childIds: event.target.checked ? [...money.childIds, child.id] : money.childIds.filter((id) => id !== child.id) })} /> {child.nickname}</label>
              ))}
            </div>
            <div className="row">
              <button className={money.kind === "income" ? "primary" : "ghost"} type="button" onClick={() => setMoney({ ...money, kind: "income" })}>奖励</button>
              <button className={money.kind === "expense" ? "primary" : "ghost"} type="button" onClick={() => setMoney({ ...money, kind: "expense" })}>花费</button>
            </div>
            <input placeholder="事项，比如帮忙做家务" value={money.title} onChange={(event) => setMoney({ ...money, title: event.target.value })} />
            <input placeholder="星币数量" inputMode="numeric" value={money.amount} onChange={(event) => setMoney({ ...money, amount: event.target.value })} />
            <button className="primary" onClick={() => act("/api/admin/ledger/other", { ...money, amount: Number(money.amount) }).then(() => setMoney({ ...money, title: "", amount: "" })).catch((err) => setError(err.message))}>记一笔</button>
          </section>
          {approvals.length > 0 && <h2 style={{ marginTop: 18 }}>孩子交来的照片</h2>}
          {approvals.map((task) => (
            <article className="card" key={task.id}>
              <h2>{task.child.nickname} · {task.name}</h2>
              {task.duplicatePhoto && <p className="error">这张照片以前交过</p>}
              <img className="photo" alt="作业" src={`/api/admin/tasks/${task.id}/photo`} />
              <div className="row">
                <button className="primary" onClick={() => act(`/api/admin/tasks/${task.id}/complete`).catch((err) => setError(err.message))}>确认完成</button>
              </div>
            </article>
          ))}
          {children.map((child) => (
            <section key={child.id}>
              <h2 style={{ marginTop: 18 }}>{child.nickname} · {child.display_role} · {child.balance} 星币</h2>
              {child.tasks.map((task) => (
                <article className="card" key={task.id}>
                  <h2>{task.name}</h2>
                  <p className="muted">{task.status === "done" ? (task.qualified ? `已达标 +${task.rewardAmount}` : "完成了，没有奖励") : task.status === "skipped" ? "已标记没去" : task.status === "submitted" ? "等你看照片" : task.previewReward === 0 && task.deadlineAt ? "已经过了截止时间，点完成也没有奖励" : `现在点完成可得 ${task.previewReward}`}</p>
                  {task.code === "school_hw" && task.deadlineAt && (
                    <div className="row">
                      <input type="datetime-local" value={deadlines[task.id] || ""} onChange={(event) => setDeadlines({ ...deadlines, [task.id]: event.target.value })} />
                      <button className="ghost" onClick={() => api(`/api/admin/tasks/${task.id}/deadline`, { method: "PATCH", body: JSON.stringify({ deadlineAt: `${deadlines[task.id]}:00+08:00` }) }).then(loadToday).catch((err) => setError(err.message))}>改截止</button>
                    </div>
                  )}
                  <div className="row">
                    {task.status !== "done" && task.status !== "skipped" && <button className="primary" onClick={() => act(`/api/admin/tasks/${task.id}/complete`).catch((err) => setError(err.message))}>完成</button>}
                    {task.code === "swim" && task.status !== "skipped" && <button className="danger" onClick={() => act(`/api/admin/tasks/${task.id}/skip`).catch((err) => setError(err.message))}>没去</button>}
                    {task.status === "done" && <button className="ghost" onClick={() => act(`/api/admin/tasks/${task.id}/undo`).catch((err) => setError(err.message))}>撤销</button>}
                  </div>
                </article>
              ))}
            </section>
          ))}
        </>
      )}
      {tab === "video" && (
        <>
          <section className="card">
            <h2>粘贴抖音分享</h2>
            <textarea value={share} onChange={(event) => setShare(event.target.value)} placeholder="把抖音分享文字粘到这里" />
            <button className="primary" onClick={() => api("/api/admin/videos", { method: "POST", body: JSON.stringify({ shareText: share }) }).then(() => api<{ videos: VideoRow[] }>("/api/admin/videos")).then((res) => { setVideos(res.videos); setShare(""); }).catch((err) => setError(err.message))}>开始下载</button>
            <p className="muted">粘贴整段分享文字或直接粘链接都行，标题和封面会自动带出来。抖音有风控，视频文件下不来时用下面这个上传，或者对失败的条目点「从相册补传视频」。</p>
            <input type="file" accept="video/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void upload(file).catch((err) => setError(err.message)); }} />
            {progress && <p className="ok">{progress}</p>}
          </section>
          {videos.map((video) => {
            const line = progressLine(video);
            return (
            <article className="card" key={video.id}>
              {(video.status === "ready" || video.status === "failed") && <img className="cover" src={`/api/admin/videos/${video.id}/cover`} alt="" onError={(event) => { event.currentTarget.style.display = "none"; }} />}
              <h2>{video.title}</h2>
              <p className="muted">{VIDEO_STATUS[video.status] ?? video.status} · {video.duration_seconds} 秒 · {releaseText(video, children)}</p>
              {video.status === "ready" && (
                <div className="release">
                  <p className="muted" style={{ margin: "10px 0 6px" }}>谁能看（点名字切换）</p>
                  <div className="row">
                    {children.map((child) => {
                      const on = (video.releases ?? []).some((item) => item.childId === child.id);
                      return (
                        <button key={child.id} className={on ? "chip on" : "chip"} onClick={() => void toggleRelease(video, child.id)}>
                          {on ? "✓ " : ""}{child.nickname}
                        </button>
                      );
                    })}
                    <button className="chip plain" onClick={() => void setRelease(video, children.map((child) => child.id))}>全部上架</button>
                    <button className="chip plain" onClick={() => void setRelease(video, [])}>全部下架</button>
                  </div>
                </div>
              )}
              {line && (
                <>
                  <p className="ok">{line.text}</p>
                  {line.percent != null && <div className="bar"><span style={{ width: `${line.percent}%` }} /></div>}
                </>
              )}
              {video.error && <p className="error">{video.error}</p>}
              {video.status === "failed" && (
                <label className="ghost" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>
                  从相册补传视频
                  <input type="file" accept="video/*" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void upload(file, video.id).catch((err) => setError(err.message)); }} />
                </label>
              )}
              {playingId === video.id && <video className="preview" src={`/api/admin/videos/${video.id}/file`} controls playsInline autoPlay />}
              <div className="row">
                {video.status === "ready" && <button className="primary" onClick={() => setPlayingId(playingId === video.id ? null : video.id)}>{playingId === video.id ? "收起" : "播放"}</button>}
                {video.source_url && <button className="ghost" onClick={() => api(`/api/admin/videos/${video.id}/retry`, { method: "POST", body: "{}" }).then(loadVideos)}>重试下载</button>}
                <button className="danger" onClick={() => api(`/api/admin/videos/${video.id}`, { method: "DELETE" }).then(() => setVideos(videos.filter((item) => item.id !== video.id)))}>删除</button>
              </div>
            </article>
            );
          })}
          {videos.length === 0 && <button className="ghost" onClick={() => api<{ videos: VideoRow[] }>("/api/admin/videos").then((res) => setVideos(res.videos))}>刷新视频</button>}
        </>
      )}
      {tab === "kids" && (
        <>
          {!report && (
            <>
              <p className="muted">点一个孩子，看他/她的影院：看了几遍、看了多久、有没有看完。</p>
              {overviews.map((child) => (
                <article className="card kid-card" key={child.id} onClick={() => void openKid(child.id).catch((err) => setError(err.message))}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <div>
                      <h2>{child.nickname}</h2>
                      <p className="muted">{child.displayRole} · {child.balance} 星币 · 可看 {child.releasedVideos} 部</p>
                    </div>
                    <span className="go">查看 ›</span>
                  </div>
                  <div className="stat-grid">
                    <div><b>{child.plays}</b><span>观看次数</span></div>
                    <div><b>{fmtShort(child.watchedSeconds)}</b><span>累计时长</span></div>
                    <div><b>{fmtPercent(child.completionRate)}</b><span>看完率</span></div>
                    <div><b>{child.todayPlays}</b><span>今天看了</span></div>
                  </div>
                  <p className="muted">{child.lastWatchAt ? `最近一次 ${fmtTime(child.lastWatchAt)}` : "还没看过视频"}</p>
                </article>
              ))}
              <button className="ghost wide" style={{ marginTop: 12 }} onClick={() => void loadOverviews()}>刷新</button>
            </>
          )}
          {report && (
            <>
              <section className="card">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <button className="ghost" onClick={() => { setReport(null); void loadOverviews(); }}>‹ 返回</button>
                  <span className="muted tiny">{report.generatedAt.slice(5, 16).replace("T", " ")} 更新</span>
                </div>
                <h2 style={{ marginTop: 10 }}>{report.child.nickname} 的影院</h2>
                <p className="muted">{report.child.displayRole} · {report.child.balance} 星币 · 可看 {report.summary.releasedVideos} 部，其中 {report.summary.unwatchedVideos} 部还没看</p>
                <div className="stat-grid">
                  <div><b>{report.summary.plays}</b><span>观看次数</span></div>
                  <div><b>{fmtShort(report.summary.watchedSeconds)}</b><span>累计时长</span></div>
                  <div><b>{fmtShort(report.summary.avgSecondsPerPlay)}</b><span>平均每次</span></div>
                  <div><b>{fmtShort(report.summary.longestPlaySeconds)}</b><span>最长一次</span></div>
                  <div><b>{report.summary.completedPlays}</b><span>看完次数</span></div>
                  <div><b>{fmtPercent(report.summary.completionRate)}</b><span>看完率</span></div>
                  <div><b>{report.summary.finishedVideos}/{report.summary.watchedVideos}</b><span>看完的片数</span></div>
                  <div><b>{report.summary.closedEarlyPlays}</b><span>中途退出</span></div>
                  <div><b>{report.summary.spend}</b><span>花掉的星币</span></div>
                  <div><b>{report.summary.seeks}</b><span>拖动次数</span></div>
                  <div><b>{report.summary.todayPlays}</b><span>今天次数</span></div>
                  <div><b>{fmtShort(report.summary.todaySeconds)}</b><span>今天时长</span></div>
                </div>
                <p className="muted">最近一次观看：{fmtTime(report.summary.lastWatchAt)}</p>
              </section>
              <section className="card">
                <h2>最近 7 天</h2>
                <div className="bars">
                  {report.last7Days.map((day) => {
                    const max = Math.max(1, ...report.last7Days.map((item) => item.plays));
                    return (
                      <div className="bar-col" key={day.date}>
                        <span className="bar-val">{day.plays || ""}</span>
                        <div className="bar-v"><i style={{ height: `${day.plays ? Math.max(8, Math.round(day.plays / max * 100)) : 0}%` }} /></div>
                        <span className="bar-day">{day.date.slice(5)}</span>
                      </div>
                    );
                  })}
                </div>
                <p className="muted tiny">柱子是当天的观看次数，{report.last7Days.reduce((sum, day) => sum + day.watchedSeconds, 0) > 0 ? `7 天共看了 ${fmtShort(report.last7Days.reduce((sum, day) => sum + day.watchedSeconds, 0))}` : "7 天里还没看过"}</p>
              </section>
              <h2 style={{ marginTop: 18 }}>视频（{report.videos.length}）</h2>
              {report.videos.length === 0 && <p className="muted">还没有给这个孩子上架视频。</p>}
              {report.videos.map((video) => (
                <article className="card" key={video.id}>
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                    <h2>{video.title}</h2>
                    <span className={video.released ? "tag on" : "tag"}>{video.released ? "在影院里" : "已下架"}</span>
                  </div>
                  <p className="muted">{fmtDuration(video.durationSeconds)}{video.releasedAt ? ` · ${fmtTime(video.releasedAt)} 上架` : " · 没上架过"}</p>
                  {video.stats.plays === 0 ? (
                    <p className="muted">还没看过。</p>
                  ) : (
                    <>
                      <div className="stat-grid small">
                        <div><b>{video.stats.plays}</b><span>观看次数</span></div>
                        <div><b>{fmtShort(video.stats.watchedSeconds)}</b><span>累计时长</span></div>
                        <div><b>{fmtShort(video.stats.avgSeconds)}</b><span>平均每次</span></div>
                        <div><b>{fmtPercent(video.stats.avgPercent)}</b><span>平均进度</span></div>
                        <div><b>{video.stats.completedPlays}/{video.stats.plays}</b><span>看完次数</span></div>
                        <div><b>{video.stats.spend}</b><span>花星币</span></div>
                      </div>
                      <p className="muted">
                        {video.stats.everCompleted ? "看完了" : `最远看到 ${fmtPercent(video.stats.maxPercent)}`}
                        {video.stats.freeReplays > 0 ? ` · ${video.stats.freeReplays} 次免费重看` : ""}
                        {video.stats.paidPlays > 0 ? ` · 付费 ${video.stats.paidPlays} 次` : ""}
                        {video.stats.closedEarly > 0 ? ` · ${video.stats.closedEarly} 次中途退出` : ""}
                        {video.stats.seeks > 0 ? ` · 拖进度 ${video.stats.seeks} 次` : ""}
                        {video.stats.days > 1 ? ` · 分 ${video.stats.days} 天看` : ""}
                      </p>
                      <p className="muted tiny">第一次 {fmtTime(video.stats.firstAt)} · 最近一次 {fmtTime(video.stats.lastAt)}</p>
                      {video.stats.suspicious && <p className="error">有一次记成看完，但实际观看不到一半，可能拖了进度条。</p>}
                      <button className="ghost" onClick={() => setOpenVideo(openVideo === video.id ? null : video.id)}>
                        {openVideo === video.id ? "收起明细" : `看每次明细（最近 ${video.watches.length} 次）`}
                      </button>
                      {openVideo === video.id && video.watches.map((watch) => (
                        <div className="watch-row" key={watch.id}>
                          <div className="row" style={{ justifyContent: "space-between" }}>
                            <b>第 {watch.playNo} 遍 · {fmtTime(watch.startedAt)}</b>
                            <span className={watch.completed ? "ok" : "muted"}>{watch.completed ? "看完" : "没看完"}</span>
                          </div>
                          <p className="muted">
                            看了 {fmtShort(watch.watchedSeconds)}（到 {fmtPercent(watch.percent)}）
                            {" · "}{END_REASON[watch.endReason ?? ""] ?? watch.endReason ?? "没记录怎么结束的"}
                            {watch.seeks > 0 ? ` · 拖了 ${watch.seeks} 次` : ""}
                            {watch.price > 0 ? ` · ${watch.price} 星币` : " · 免费重看"}
                          </p>
                          {watch.device && <p className="muted tiny">{watch.device}</p>}
                        </div>
                      ))}
                    </>
                  )}
                </article>
              ))}
            </>
          )}
        </>
      )}
      {tab === "book" && (
        <section className="card">
          <select value={bookChild ?? ""} onChange={(event) => { const id = Number(event.target.value); setBookChild(id); void api<{ entries: typeof entries }>(`/api/admin/ledger?childId=${id}`).then((res) => setEntries(res.entries)); }}>
            {children.map((child) => <option key={child.id} value={child.id}>{child.nickname}</option>)}
          </select>
          <button className="ghost" onClick={() => bookChild && api<{ entries: typeof entries }>(`/api/admin/ledger?childId=${bookChild}`).then((res) => setEntries(res.entries))}>查看</button>
          {entries.map((entry, index) => <p key={index}>{entry.createdAt.slice(5, 16)} {entry.title} {entry.amount > 0 ? "+" : ""}{entry.amount} · 余 {entry.balanceAfter}</p>)}
        </section>
      )}
      {tab === "data" && (
        <>
          <button className="primary" onClick={() => Promise.all([
            api<{ children: typeof stats }>("/api/admin/stats/today"),
            api<{ events: typeof events }>("/api/admin/events"),
            api<{ logs: typeof logs }>("/api/admin/action-logs"),
          ]).then(([a, b, c]) => { setStats(a.children); setEvents(b.events); setLogs(c.logs); })}>刷新今天</button>
          {stats.map((item) => <article className="card" key={item.child.nickname}><h2>{item.child.nickname}</h2><p>余额 {item.balance} · 今天收入 {item.earned} · 支出 {item.spent}</p><p className="muted">视频 {item.watchCount} 次，看了 {item.watchSeconds} 秒</p></article>)}
          <section className="card"><h2>行为</h2>{events.map((event) => <p key={event.id}>{event.serverTs.slice(11, 16)} #{event.userId} {event.type}</p>)}</section>
          <section className="card"><h2>你的操作</h2>{logs.map((log) => <p key={log.id}>{log.createdAt.slice(5, 16)} {log.action}</p>)}</section>
        </>
      )}
      {tab === "vocab" && <VocabPanel />}
      {tab === "account" && (
        <section className="card">
          <button className="ghost" onClick={() => api<{ users: UserRow[] }>("/api/admin/users").then((res) => setUsers(res.users))}>刷新账号</button>
          {users.map((user) => (
            <div key={user.id} className="row" style={{ marginTop: 10 }}>
              <b>{user.displayRole} {user.username}</b>
              <button className="ghost" onClick={() => { const password = prompt("新密码"); if (password) void api(`/api/admin/users/${user.id}`, { method: "PATCH", body: JSON.stringify({ password }) }); }}>改密码</button>
            </div>
          ))}
          <button className="danger" onClick={() => api("/api/auth/logout", { method: "POST" }).then(() => setAuthed(false))}>退出</button>
        </section>
      )}
      <nav className="nav">
        <button className={tab === "today" ? "on" : ""} onClick={() => { setTab("today"); void loadToday(); }}>今天</button>
        <button className={tab === "video" ? "on" : ""} onClick={() => { setTab("video"); void loadVideos(); }}>视频</button>
        <button className={tab === "kids" ? "on" : ""} onClick={() => { setTab("kids"); setReport(null); void loadOverviews(); }}>孩子</button>
        <button className={tab === "vocab" ? "on" : ""} onClick={() => setTab("vocab")}>单词</button>
        <button className={tab === "book" ? "on" : ""} onClick={() => setTab("book")}>账本</button>
        <button className={tab === "data" ? "on" : ""} onClick={() => setTab("data")}>数据</button>
        <button className={tab === "account" ? "on" : ""} onClick={() => setTab("account")}>账号</button>
      </nav>
    </div>
  );
}
