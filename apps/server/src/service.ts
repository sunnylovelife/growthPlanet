import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  CARDS,
  DEFAULT_ECONOMY,
  OUTFITS,
  type Economy,
  type TaskCode,
  activePeriod,
  addDays,
  atShanghai,
  baseReward,
  dateKeyOf,
  drawCard,
  extractDouyin,
  streakBonus,
  taskLabel,
  toShanghaiIso,
  videoPrice,
  weekPeriodSpecs,
  weekStart,
  weekday,
} from "../../../packages/shared/src/domain.ts";
import { many, one, run, tx } from "./db.ts";
import { createVocab } from "./vocab.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Clock {
  now(): Date;
}

interface TaskRow {
  id: number;
  child_id: number;
  task_code: Exclude<TaskCode, "vocab">;
  period_start: string;
  period_end: string;
  week_start: string;
  deadline_at: string | null;
  status: string;
  completed_at: string | null;
  completed_via: string | null;
  confirmed_by: number | null;
  photo_path: string | null;
  photo_hash: string | null;
  qualified: number | null;
  base_reward: number | null;
  streak_bonus: number | null;
  reward_amount: number | null;
}

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: "parent" | "child";
  display_role: string | null;
  status: string;
  failed_login_count: number;
  locked_until: string | null;
}

interface ClaimRow {  id: number;
  child_id: number;
  source_type: string;
  source_id: string;
  amount: number;
  title: string;
  card_draws: number;
  breakdown_json: string | null;
  perfect_week: number;
  week_start: string | null;
  status: string;
}

interface WatchRow {
  id: number;
  video_id: number;
  purchase_id: number | null;
  play_no: number;
  started_at: string;
  ended_at: string | null;
  watched_seconds: number;
  max_position_seconds: number;
  duration_seconds: number;
  completed: number;
  end_reason: string | null;
  seek_count: number;
  device: string | null;
  price: number | null;
  purchase_date: string | null;
}

const TASKS = ["school_hw", "houhai_hw", "swim"] as const;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const got = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  if (got.length !== expected.length) return false;
  return timingSafeEqual(got, expected);
}

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const ACCOUNT_FAIL_LIMIT = 5;
const IP_FAIL_LIMIT = 20;

export function createService(db: DatabaseSync, clock: Clock, dataDir: string) {
  function nowIso() {
    return toShanghaiIso(clock.now());
  }

  // 失败次数按"IP + 账号"计，外人猜密码锁不住家里 iPad 上的账号
  const loginFailures = new Map<string, number[]>();

  function recentFailures(key: string): number {
    const now = clock.now().getTime();
    const list = (loginFailures.get(key) ?? []).filter((at) => now - at < LOGIN_WINDOW_MS);
    if (list.length) loginFailures.set(key, list);
    else loginFailures.delete(key);
    return list.length;
  }

  function recordFailure(key: string) {
    if (loginFailures.size > 5000) for (const stale of [...loginFailures.keys()]) recentFailures(stale);
    loginFailures.set(key, [...(loginFailures.get(key) ?? []), clock.now().getTime()]);
  }

  function economy(): Economy {
    const row = one<{ value_json: string }>(db, "SELECT value_json FROM setting WHERE key = 'economy'");
    if (!row) return structuredClone(DEFAULT_ECONOMY);
    const parsed = JSON.parse(row.value_json) as Partial<Economy>;
    return { ...DEFAULT_ECONOMY, ...parsed, video: { ...DEFAULT_ECONOMY.video, ...(parsed.video ?? {}) } };
  }

  function logAction(parentId: number, action: string, targetType: string, targetId: string, detail: unknown) {
    run(db, "INSERT INTO parent_action_log (parent_id, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)", parentId, action, targetType, targetId, JSON.stringify(detail), nowIso());
  }

  function logEvent(userId: number | null, type: string, props: unknown, source = "server") {
    run(db, "INSERT INTO event_log (user_id, type, props_json, source, server_ts) VALUES (?, ?, ?, ?, ?)", userId, type, JSON.stringify(props ?? {}), source, nowIso());
  }

  function balanceOf(childId: number): number {
    return one<{ b: number }>(db, "SELECT balance_after AS b FROM ledger_entry WHERE child_id = ? ORDER BY id DESC LIMIT 1", childId)?.b ?? 0;
  }

  function applyLedger(input: { childId: number; amount: number; type: string; title: string; refType?: string; refId?: string; createdBy?: number; idempotencyKey?: string }) {
    if (input.idempotencyKey) {
      const existing = one<{ id: number }>(db, "SELECT id FROM ledger_entry WHERE idempotency_key = ?", input.idempotencyKey);
      if (existing) return existing.id;
    }
    const next = balanceOf(input.childId) + input.amount;
    return run(db, `INSERT INTO ledger_entry (child_id, amount, balance_after, type, ref_type, ref_id, title, created_by, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, input.childId, input.amount, next, input.type, input.refType ?? null, input.refId ?? null, input.title, input.createdBy ?? null, input.idempotencyKey ?? null, nowIso()).id;
  }

  function children() {
    return many<{ id: number; username: string; display_role: string; nickname: string; outfit_id: string; status: string; layout: string }>(db, `
      SELECT u.id, u.username, u.display_role, u.status, p.nickname, p.outfit_id, p.layout
      FROM user u JOIN child_profile p ON p.user_id = u.id
      WHERE u.role = 'child' ORDER BY u.id`);
  }

  /** focus：星球页只留背单词 + 奖励 + 影院；full：保留原来的每日任务体系。 */
  function layoutOf(childId: number): "full" | "focus" {
    const row = one<{ layout: string }>(db, "SELECT layout FROM child_profile WHERE user_id = ?", childId);
    return row?.layout === "focus" ? "focus" : "full";
  }

  /** 视频上架是按孩子来的：孩子只能在影院里看到"发给他/她"的那几条。 */
  function releasedTo(childId: number, videoId: number): boolean {
    return Boolean(one(db, "SELECT id FROM video_release WHERE child_id = ? AND video_id = ?", childId, videoId));
  }

  function activeChildren() {
    return children().filter((child) => child.status === "active");
  }

  function releaseRows(videoId: number) {
    return many<{ child_id: number; published_at: string }>(db, "SELECT child_id, published_at FROM video_release WHERE video_id = ? ORDER BY child_id", videoId);
  }

  function watchable(videoId: number, childId: number) {
    const video = one<{ id: number; duration_seconds: number; status: string; title: string; file_path: string | null }>(db, "SELECT * FROM video WHERE id = ?", videoId);
    if (!video || video.status !== "ready" || !video.file_path) throw new HttpError(404, "视频还不能看");
    if (!releasedTo(childId, videoId)) throw new HttpError(404, "这条视频没有发给你");
    return video;
  }

  function ensureWeek(childId: number, week: string) {
    if (layoutOf(childId) === "focus") return;
    const eco = economy();
    for (const spec of weekPeriodSpecs(week, eco)) {
      run(db, `INSERT OR IGNORE INTO task_instance
        (child_id, task_code, period_start, period_end, week_start, deadline_at, status)
        VALUES (?, ?, ?, ?, ?, ?, 'pending')`, childId, spec.task, spec.periodStart, spec.periodEnd, spec.weekStart, spec.deadlineAt);
    }
  }

  function ensureCurrentWeeks() {
    const key = dateKeyOf(clock.now());
    const week = weekStart(key);
    for (const child of children()) ensureWeek(child.id, week);
  }

  function taskById(id: number): TaskRow {
    const row = one<TaskRow>(db, "SELECT * FROM task_instance WHERE id = ?", id);
    if (!row) throw new HttpError(404, "任务不存在");
    return row;
  }

  function earlierAllQualified(period: TaskRow): boolean {
    const rows = many<TaskRow>(db, `SELECT * FROM task_instance
      WHERE child_id = ? AND task_code = ? AND week_start = ? AND period_start < ?
      ORDER BY period_start`, period.child_id, period.task_code, period.week_start, period.period_start);
    return rows.every((row) => row.qualified === 1);
  }

  function weekIsPerfect(childId: number, week: string): boolean {
    const eco = economy();
    for (const spec of weekPeriodSpecs(week, eco)) {
      const row = one<TaskRow>(db, "SELECT * FROM task_instance WHERE child_id = ? AND task_code = ? AND period_start = ?", childId, spec.task, spec.periodStart);
      if (!row || row.qualified !== 1) return false;
    }
    return true;
  }

  function paidForTask(periodId: number): number {
    return one<{ s: number }>(db, "SELECT COALESCE(SUM(amount), 0) AS s FROM ledger_entry WHERE ref_type = 'task' AND ref_id = ?", String(periodId))?.s ?? 0;
  }

  function unclaimedForTask(periodId: number): ClaimRow[] {
    return many<ClaimRow>(db, "SELECT * FROM reward_claim WHERE status = 'unclaimed' AND source_id LIKE ? ORDER BY id", `task:${periodId}:%`);
  }

  function syncPeriodReward(periodId: number, grantCards: boolean) {
    const period = taskById(periodId);
    const eco = economy();
    const qualified = period.qualified === 1;
    const base = qualified ? baseReward(period.task_code, eco) : 0;
    const bonus = qualified ? streakBonus(period.task_code, period.period_start, earlierAllQualified(period), eco) : 0;
    const total = base + bonus;
    run(db, "UPDATE task_instance SET base_reward = ?, streak_bonus = ?, reward_amount = ? WHERE id = ?", base, bonus, total, period.id);
    const paid = paidForTask(period.id);
    const unclaimed = unclaimedForTask(period.id);
    const promised = unclaimed.reduce((sum, claim) => sum + claim.amount, 0);
    let delta = total - paid - promised;
    if (delta > 0) {
      if (unclaimed[0]) {
        run(db, "UPDATE reward_claim SET amount = amount + ?, breakdown_json = ? WHERE id = ?", delta, JSON.stringify({ base, streakBonus: bonus }), unclaimed[0].id);
      } else {
        const perfect = grantCards && weekIsPerfect(period.child_id, period.week_start)
          && !one(db, "SELECT id FROM reward_claim WHERE child_id = ? AND week_start = ? AND perfect_week = 1", period.child_id, period.week_start);
        const draws = grantCards ? (perfect ? 2 : 1) : 0;
        run(db, `INSERT INTO reward_claim (child_id, source_type, source_id, amount, title, card_draws, breakdown_json, perfect_week, week_start, status, created_at)
          VALUES (?, 'task', ?, ?, ?, ?, ?, ?, ?, 'unclaimed', ?)`,
          period.child_id, `task:${period.id}:${total}:${randomBytes(3).toString("hex")}`, delta, `${taskLabel(period.task_code)}奖励`, draws,
          JSON.stringify({ base, streakBonus: bonus }), perfect ? 1 : 0, period.week_start, nowIso());
      }
    } else if (delta < 0) {
      let left = -delta;
      for (const claim of unclaimed) {
        if (left <= 0) break;
        const cut = Math.min(claim.amount, left);
        left -= cut;
        if (claim.amount - cut <= 0) run(db, "UPDATE reward_claim SET status = 'revoked', amount = 0 WHERE id = ?", claim.id);
        else run(db, "UPDATE reward_claim SET amount = ? WHERE id = ?", claim.amount - cut, claim.id);
      }
      if (left > 0) {
        applyLedger({ childId: period.child_id, amount: -left, type: "reversal", title: `${taskLabel(period.task_code)}奖励调整`, refType: "task", refId: String(period.id) });
      }
    }
    return { base, bonus, total };
  }

  function resyncWeek(childId: number, taskCode: string, week: string) {
    const rows = many<TaskRow>(db, `SELECT * FROM task_instance WHERE child_id = ? AND task_code = ? AND week_start = ? AND qualified = 1 ORDER BY period_start`, childId, taskCode, week);
    for (const row of rows) syncPeriodReward(row.id, true);
  }

  function finishTask(periodId: number, input: { completedAt: string; via: string; parentId: number | null }) {
    const period = taskById(periodId);
    if (period.status === "done" || period.status === "skipped") throw new HttpError(400, "这个任务已经处理过了");
    const qualified = period.deadline_at ? input.completedAt <= period.deadline_at : true;
    run(db, `UPDATE task_instance SET status = 'done', completed_at = ?, completed_via = ?, confirmed_by = ?, qualified = ? WHERE id = ?`,
      input.completedAt, input.via, input.parentId, qualified ? 1 : 0, period.id);
    syncPeriodReward(period.id, qualified);
    resyncWeek(period.child_id, period.task_code, period.week_start);
    logEvent(period.child_id, "task_done", { task: period.task_code, qualified, via: input.via });
    return taskById(period.id);
  }

  function publicTask(row: TaskRow) {
    const eco = economy();
    const qualifiedNow = row.qualified === 1;
    const previewBonus = streakBonus(row.task_code, row.period_start, earlierAllQualified(row), eco);
    const late = Boolean(row.deadline_at && row.status === "pending" && nowIso() > row.deadline_at);
    const preview = late ? 0 : baseReward(row.task_code, eco) + previewBonus;
    return {
      id: row.id,
      code: row.task_code,
      name: taskLabel(row.task_code),
      periodStart: row.period_start,
      periodEnd: row.period_end,
      deadlineAt: row.deadline_at,
      status: row.status,
      qualified: row.qualified === 1 ? true : row.qualified === 0 ? false : null,
      completedAt: row.completed_at,
      completedVia: row.completed_via,
      photoPath: row.photo_path,
      duplicatePhoto: Boolean(row.photo_hash && one(db, "SELECT id FROM task_instance WHERE child_id = ? AND photo_hash = ? AND id != ?", row.child_id, row.photo_hash, row.id)),
      rewardAmount: row.reward_amount ?? 0,
      streakBonus: row.streak_bonus ?? 0,
      previewReward: preview,
      previewStreak: previewBonus,
    };
  }

  function weekView(childId: number, taskCode: string, week: string) {
    const rows = many<TaskRow>(db, "SELECT * FROM task_instance WHERE child_id = ? AND task_code = ? AND week_start = ? ORDER BY period_start", childId, taskCode, week);
    return rows.map((row) => ({
      periodStart: row.period_start,
      label: row.task_code === "school_hw" && weekday(row.period_start) >= 5 ? "周末" : "周" + "一二三四五六日"[weekday(row.period_start) - 1],
      status: row.status,
      qualified: row.qualified === 1,
    }));
  }

  // 背单词独立成模块，这里只给它接上日志、日期和发奖励的能力
  const vocab = createVocab(db, {
    nowIso,
    today: () => dateKeyOf(clock.now()),
    addDays,
    logEvent,
    grantReward: (input) => run(db, `INSERT INTO reward_claim
      (child_id, source_type, source_id, amount, title, card_draws, breakdown_json, perfect_week, week_start, status, created_at)
      VALUES (?, 'vocab', ?, ?, ?, 0, ?, 0, NULL, 'unclaimed', ?)`,
      input.childId, input.sourceId, input.amount, input.title,
      JSON.stringify({ base: input.amount, streakBonus: 0, note: input.note }), nowIso()).id,
  });

  return {
    economy,
    saveEconomy(parentId: number, next: Economy) {
      run(db, "INSERT INTO setting (key, value_json) VALUES ('economy', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json", JSON.stringify(next));
      logAction(parentId, "save_economy", "setting", "economy", next);
    },
    seed(initialPassword?: string) {
      if (one(db, "SELECT id FROM user LIMIT 1")) return null;
      const stamp = nowIso();
      const credentials = ["parent", "boy", "girl"].map((username) => ({ username, password: initialPassword || randomBytes(6).toString("base64url") }));
      const [parentPw, boyPw, girlPw] = credentials.map((item) => hashPassword(item.password));
      const parent = run(db, "INSERT INTO user (username, password_hash, role, display_role, status, created_at) VALUES (?, ?, 'parent', '爸爸', 'active', ?)", "parent", parentPw, stamp);
      const boy = run(db, "INSERT INTO user (username, password_hash, role, display_role, status, created_at) VALUES (?, ?, 'child', '儿子', 'active', ?)", "boy", boyPw, stamp);
      const girl = run(db, "INSERT INTO user (username, password_hash, role, display_role, status, created_at) VALUES (?, ?, 'child', '女儿', 'active', ?)", "girl", girlPw, stamp);
      run(db, "INSERT INTO child_profile (user_id, nickname, outfit_id) VALUES (?, '小宇', 'rocket')", boy.id);
      run(db, "INSERT INTO child_profile (user_id, nickname, outfit_id) VALUES (?, '小星', 'magic')", girl.id);
      run(db, "INSERT INTO setting (key, value_json) VALUES ('economy', ?)", JSON.stringify(DEFAULT_ECONOMY));
      run(db, "INSERT INTO pity (child_id, counter) VALUES (?, 0)", boy.id);
      run(db, "INSERT INTO pity (child_id, counter) VALUES (?, 0)", girl.id);
      logEvent(parent.id, "seed", { parent: parent.id });
      return credentials;
    },
    ensureCurrentWeeks,
    login(username: string, password: string, portal: "kid" | "admin", meta: { ip?: string; device?: string }) {
      const name = username.trim();
      const ip = meta.ip || "unknown";
      const ipKey = `ip:${ip}`;
      const accountKey = `account:${ip}:${name}`;
      if (recentFailures(ipKey) >= IP_FAIL_LIMIT) throw new HttpError(429, "尝试太频繁，请 10 分钟后再试");
      if (recentFailures(accountKey) >= ACCOUNT_FAIL_LIMIT) throw new HttpError(423, "密码错太多次，请 10 分钟后再试");
      const user = one<UserRow>(db, "SELECT * FROM user WHERE username = ?", name);
      const stamp = nowIso();
      const ok = Boolean(user && user.status === "active" && verifyPassword(password, user.password_hash));
      run(db, "INSERT INTO login_log (username, user_id, success, ip, device, created_at) VALUES (?, ?, ?, ?, ?, ?)", name, user?.id ?? null, ok ? 1 : 0, meta.ip ?? null, meta.device ?? null, stamp);
      if (!user || !ok) {
        recordFailure(ipKey);
        recordFailure(accountKey);
        throw new HttpError(401, "用户名或密码不对");
      }
      if (portal === "admin" && user.role !== "parent") throw new HttpError(403, "孩子账号不能进家长后台");
      if (portal === "kid" && user.role !== "child") throw new HttpError(403, "请用孩子账号登录");
      loginFailures.delete(accountKey);
      const token = randomBytes(24).toString("hex");
      const expires = toShanghaiIso(new Date(clock.now().getTime() + 30 * 24 * 3600 * 1000));
      run(db, "INSERT INTO session (token, user_id, created_at, expires_at, device, ip) VALUES (?, ?, ?, ?, ?, ?)", token, user.id, stamp, expires, meta.device ?? null, meta.ip ?? null);
      logEvent(user.id, "login", { portal });
      return { token, user: this.publicUser(user.id) };
    },
    logout(token: string) {
      run(db, "DELETE FROM session WHERE token = ?", token);
    },
    userByToken(token: string | undefined) {
      if (!token) return null;
      const row = one<{ user_id: number; expires_at: string }>(db, "SELECT user_id, expires_at FROM session WHERE token = ?", token);
      if (!row || row.expires_at <= nowIso()) return null;
      return this.publicUser(row.user_id);
    },
    publicUser(id: number) {
      const user = one<UserRow>(db, "SELECT * FROM user WHERE id = ?", id);
      if (!user) throw new HttpError(401, "请先登录");
      const profile = one<{ nickname: string; outfit_id: string }>(db, "SELECT nickname, outfit_id FROM child_profile WHERE user_id = ?", id);
      return {
        id: user.id,
        username: user.username,
        role: user.role,
        displayRole: user.display_role,
        nickname: profile?.nickname ?? user.display_role,
        outfitId: profile?.outfit_id ?? null,
        balance: user.role === "child" ? balanceOf(user.id) : null,
      };
    },
    kidHome(childId: number) {
      ensureCurrentWeeks();
      const layout = layoutOf(childId);
      const focus = layout === "focus";
      const key = dateKeyOf(clock.now());
      const week = weekStart(key);
      const tasks = focus ? [] : many<TaskRow>(db, "SELECT * FROM task_instance WHERE child_id = ? AND week_start = ? ORDER BY period_start, task_code", childId, week)
        .filter((row) => row.period_start <= key && row.period_end >= key);
      const unclaimed = many<ClaimRow>(db, "SELECT * FROM reward_claim WHERE child_id = ? AND status = 'unclaimed' AND amount > 0 ORDER BY id", childId);
      const notices = many<{ id: number; text: string }>(db, "SELECT id, text FROM notice WHERE child_id = ? AND read_at IS NULL ORDER BY id", childId);
      return {
        user: this.publicUser(childId),
        layout,
        date: key,
        modules: { tasks: !focus, vocab: true, videos: true, album: !focus, me: true },
        tasks: tasks.map(publicTask),
        vocab: vocab.overview(childId),
        unclaimed: unclaimed.map((claim) => ({ id: claim.id, amount: claim.amount, title: claim.title, cardDraws: claim.card_draws, perfectWeek: claim.perfect_week === 1 })),
        notices,
        outfits: OUTFITS,
      };
    },
    markNoticesRead(childId: number) {
      run(db, "UPDATE notice SET read_at = ? WHERE child_id = ? AND read_at IS NULL", nowIso(), childId);
    },
    updateMe(childId: number, input: { nickname?: string; outfitId?: string }) {
      if (input.nickname) {
        const nickname = input.nickname.trim().slice(0, 12);
        if (!nickname) throw new HttpError(400, "昵称不能为空");
        run(db, "UPDATE child_profile SET nickname = ? WHERE user_id = ?", nickname, childId);
        logEvent(childId, "nickname_change", { nickname });
      }
      if (input.outfitId) {
        if (!OUTFITS.some((item) => item.id === input.outfitId)) throw new HttpError(400, "没有这套装扮");
        run(db, "UPDATE child_profile SET outfit_id = ? WHERE user_id = ?", input.outfitId, childId);
        logEvent(childId, "outfit_change", { outfitId: input.outfitId });
      }
      return this.publicUser(childId);
    },
    submitPhoto(childId: number, taskId: number, photo: Buffer) {
      const period = taskById(taskId);
      if (period.child_id !== childId) throw new HttpError(403, "这不是你的任务");
      if (period.task_code === "swim") throw new HttpError(400, "游泳不用拍照");
      if (period.status !== "pending" && period.status !== "missed") throw new HttpError(400, "这个任务现在不能提交");
      const hash = createHash("sha256").update(photo).digest("hex");
      const duplicate = Boolean(one(db, "SELECT id FROM task_instance WHERE child_id = ? AND photo_hash = ?", childId, hash));
      const dir = path.join(dataDir, "photos");
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${period.id}-${Date.now()}.jpg`);
      writeFileSync(file, photo);
      const completedAt = nowIso();
      run(db, `UPDATE task_instance SET status = 'submitted', completed_at = ?, completed_via = 'kid_photo', photo_path = ?, photo_hash = ? WHERE id = ?`, completedAt, file, hash, period.id);
      logEvent(childId, "task_submit_photo", { taskId, duplicate });
      return { task: publicTask(taskById(period.id)), duplicate };
    },
    photoFile(taskId: number) {
      const period = taskById(taskId);
      if (!period.photo_path) throw new HttpError(404, "没有照片");
      return period.photo_path;
    },
    adminToday() {
      ensureCurrentWeeks();
      const key = dateKeyOf(clock.now());
      return children().filter((child) => child.status === "active").map((child) => ({
        ...child,
        balance: balanceOf(child.id),
        // focus 孩子不走任务体系，列表里也不该再出现「待完成」——孩子端本来就不显示，
        // 家长端还留着只会让人以为漏做了。
        tasks: child.layout === "focus" ? [] : many<TaskRow>(db, "SELECT * FROM task_instance WHERE child_id = ? AND period_start <= ? AND period_end >= ? ORDER BY task_code", child.id, key, key).map(publicTask),
      }));
    },
    completeTask(parentId: number, taskId: number, completedAt?: string) {
      return tx(db, () => {
        const period = taskById(taskId);
        const stamp = completedAt || (period.status === "submitted" && period.completed_at ? period.completed_at : nowIso());
        const done = finishTask(taskId, { completedAt: stamp, via: period.status === "submitted" ? "kid_photo" : "parent_click", parentId });
        logAction(parentId, "complete_task", "task", String(taskId), { completedAt: stamp, qualified: done.qualified === 1 });
        return publicTask(done);
      });
    },
    setDeadline(parentId: number, taskId: number, deadlineAt: string) {
      const period = taskById(taskId);
      if (period.task_code !== "school_hw") throw new HttpError(400, "只有学校作业需要截止时间");
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(deadlineAt)) throw new HttpError(400, "时间格式不对");
      run(db, "UPDATE task_instance SET deadline_at = ? WHERE id = ?", deadlineAt, taskId);
      logAction(parentId, "edit_deadline", "task", String(taskId), { deadlineAt });
      return publicTask(taskById(taskId));
    },
    skipSwim(parentId: number, taskId: number) {
      return tx(db, () => {
        const period = taskById(taskId);
        if (period.task_code !== "swim") throw new HttpError(400, "只有游泳可以标记没去");
        if (period.status === "skipped") return publicTask(period);
        run(db, "UPDATE task_instance SET status = 'skipped', qualified = 0 WHERE id = ?", period.id);
        syncPeriodReward(period.id, false);
        logAction(parentId, "mark_no_swim", "task", String(taskId), {});
        logEvent(period.child_id, "swim_skipped", { taskId });
        return publicTask(taskById(period.id));
      });
    },
    undoTask(parentId: number, taskId: number) {
      return tx(db, () => {
        const period = taskById(taskId);
        const paid = paidForTask(period.id);
        if (paid !== 0) throw new HttpError(400, "奖励已经领取，请用「其他花费」扣回");
        run(db, "DELETE FROM reward_claim WHERE status = 'unclaimed' AND source_id LIKE ?", `task:${period.id}:%`);
        run(db, `UPDATE task_instance SET status = 'pending', completed_at = NULL, completed_via = NULL, confirmed_by = NULL, qualified = NULL, base_reward = NULL, streak_bonus = NULL, reward_amount = NULL WHERE id = ?`, period.id);
        resyncWeek(period.child_id, period.task_code, period.week_start);
        logAction(parentId, "undo_task", "task", String(taskId), {});
        return publicTask(taskById(period.id));
      });
    },
    approvals() {
      return many<TaskRow>(db, "SELECT * FROM task_instance WHERE status = 'submitted' ORDER BY completed_at").map((row) => ({
        ...publicTask(row),
        child: this.publicUser(row.child_id),
      }));
    },
    claim(childId: number, claimId: number) {
      return tx(db, () => {
        const claim = one<ClaimRow>(db, "SELECT * FROM reward_claim WHERE id = ? AND child_id = ?", claimId, childId);
        if (!claim || claim.status !== "unclaimed") throw new HttpError(400, "这份奖励已经领过了");
        // 兜底：focus 孩子的旧任务奖励在 runJobs 里会被作废，但 30 秒的窗口里
        // 前端还拿着旧数据，别让人把它领了。
        if (claim.source_type === "task" && layoutOf(childId) === "focus") throw new HttpError(400, "这份奖励已作废：现在不用每日任务了");
        const changed = run(db, "UPDATE reward_claim SET status = 'claimed', claimed_at = ? WHERE id = ? AND status = 'unclaimed'", nowIso(), claim.id);
        if (changed.changes !== 1) throw new HttpError(400, "这份奖励已经领过了");
        const periodId = /^task:(\d+):/.exec(claim.source_id)?.[1];
        applyLedger({
          childId,
          amount: claim.amount,
          type: claim.source_type === "task" ? "task_reward" : claim.source_type === "vocab" ? "vocab_reward" : "other_income",
          title: claim.title,
          refType: periodId ? "task" : "claim",
          refId: periodId ?? String(claim.id),
        });
        const cards = [];
        let pity = one<{ counter: number }>(db, "SELECT counter FROM pity WHERE child_id = ?", childId)?.counter ?? 0;
        for (let i = 0; i < claim.card_draws; i++) {
          const drawn = drawCard(pity, Math.random);
          pity = drawn.nextPity;
          const owned = one(db, "SELECT card_id FROM child_card WHERE child_id = ? AND card_id = ?", childId, drawn.card.id);
          if (owned) run(db, "UPDATE child_card SET count = count + 1 WHERE child_id = ? AND card_id = ?", childId, drawn.card.id);
          else run(db, "INSERT INTO child_card (child_id, card_id, count, first_obtained_at) VALUES (?, ?, 1, ?)", childId, drawn.card.id, nowIso());
          run(db, "INSERT INTO card_draw (child_id, reward_claim_id, card_id, rarity, created_at) VALUES (?, ?, ?, ?, ?)", childId, claim.id, drawn.card.id, drawn.card.rarity, nowIso());
          cards.push({ ...drawn.card, isNew: !owned });
        }
        run(db, "INSERT INTO pity (child_id, counter) VALUES (?, ?) ON CONFLICT(child_id) DO UPDATE SET counter = excluded.counter", childId, pity);
        const profile = this.publicUser(childId);
        const taskCode = periodId ? taskById(Number(periodId)).task_code : null;
        const breakdown = claim.breakdown_json ? JSON.parse(claim.breakdown_json) as { base: number; streakBonus: number } : { base: claim.amount, streakBonus: 0 };
        logEvent(childId, "reward_claim", { claimId, amount: claim.amount, cards: cards.map((card) => card.id) });
        return {
          amount: claim.amount,
          title: claim.title,
          breakdown,
          newBalance: balanceOf(childId),
          week: taskCode ? weekView(childId, taskCode, claim.week_start || weekStart(dateKeyOf(clock.now()))) : [],
          streakLevelUp: breakdown.streakBonus >= economy().streakFri && breakdown.streakBonus > 0 ? "fri" : breakdown.streakBonus > 0 ? "wed" : null,
          perfectWeek: claim.perfect_week === 1,
          cards,
          outfitId: profile.outfitId,
          nickname: profile.nickname,
        };
      });
    },
    album(childId: number) {
      const owned = many<{ card_id: string; count: number }>(db, "SELECT card_id, count FROM child_card WHERE child_id = ?", childId);
      const map = new Map(owned.map((row) => [row.card_id, row.count]));
      const series = [...new Set(CARDS.map((card) => card.series))].map((name) => {
        const cards = CARDS.filter((card) => card.series === name).map((card) => ({ ...card, count: map.get(card.id) ?? 0 }));
        return { name, cards, owned: cards.filter((card) => card.count > 0).length, total: cards.length };
      });
      return { series };
    },
    ledger(childId: number) {
      return {
        balance: balanceOf(childId),
        entries: many(db, "SELECT id, amount, balance_after AS balanceAfter, type, title, created_at AS createdAt FROM ledger_entry WHERE child_id = ? ORDER BY id DESC LIMIT 100", childId),
      };
    },
    otherEntry(parentId: number, input: { childIds: number[]; kind: "income" | "expense"; title: string; amount: number }) {
      const title = input.title.trim().slice(0, 40);
      const amount = Math.round(Number(input.amount));
      if (!title) throw new HttpError(400, "请填写事项");
      if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "金额要是正数");
      if (!input.childIds.length) throw new HttpError(400, "请选择孩子");
      return tx(db, () => {
        const created = [];
        for (const childId of input.childIds) {
          const child = this.publicUser(childId);
          if (child.role !== "child") throw new HttpError(400, "只能记在孩子账上");
          if (input.kind === "income") {
            const id = run(db, `INSERT INTO reward_claim (child_id, source_type, source_id, amount, title, card_draws, breakdown_json, perfect_week, status, created_at)
              VALUES (?, 'other', ?, ?, ?, 1, ?, 0, 'unclaimed', ?)`, childId, `other:${randomBytes(8).toString("hex")}`, amount, title, JSON.stringify({ base: amount, streakBonus: 0 }), nowIso()).id;
            created.push(id);
          } else {
            applyLedger({ childId, amount: -amount, type: "other_expense", title, createdBy: parentId, refType: "parent", refId: String(parentId) });
            run(db, "INSERT INTO notice (child_id, text, created_at) VALUES (?, ?, ?)", childId, `${title} -${amount} 星币`, nowIso());
          }
        }
        logAction(parentId, input.kind === "income" ? "other_income" : "other_expense", "ledger", title, input);
        return { ok: true, created };
      });
    },
    quoteVideo(childId: number, videoId: number) {
      const video = watchable(videoId, childId);
      const open = one<{ id: number; plays_used: number }>(db, "SELECT * FROM video_purchase WHERE child_id = ? AND video_id = ? AND plays_used < 2 ORDER BY id DESC LIMIT 1", childId, videoId);
      if (open) return { freeReplay: true, price: 0, playNo: open.plays_used + 1, title: video.title, balance: balanceOf(childId) };
      const day = dateKeyOf(clock.now());
      const count = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM video_purchase WHERE child_id = ? AND purchase_date = ?", childId, day)?.n ?? 0;
      const dailyIndex = count + 1;
      const price = videoPrice(dailyIndex, video.duration_seconds, economy().video);
      const long = video.duration_seconds > economy().video.longThresholdSeconds;
      return { freeReplay: false, price, dailyIndex, long, title: video.title, balance: balanceOf(childId), durationSeconds: video.duration_seconds };
    },
    startPlay(childId: number, videoId: number, quotedPrice: number | null, idempotencyKey: string, device?: string) {
      return tx(db, () => {
        const existing = one<{ token: string; id: number }>(db, "SELECT id, token FROM video_watch WHERE idempotency_key = ?", idempotencyKey);
        if (existing) return { watchId: existing.id, token: existing.token, reused: true };
        const live = one<{ token: string; id: number }>(db, "SELECT id, token FROM video_watch WHERE child_id = ? AND video_id = ? AND ended_at IS NULL AND token_expires_at >= ? ORDER BY id DESC LIMIT 1", childId, videoId, nowIso());
        if (live) return { watchId: live.id, token: live.token, reused: true };
        const video = watchable(videoId, childId);
        const open = one<{ id: number; plays_used: number }>(db, "SELECT * FROM video_purchase WHERE child_id = ? AND video_id = ? AND plays_used < 2 ORDER BY id DESC LIMIT 1", childId, videoId);
        let purchaseId: number;
        let playNo: number;
        let price = 0;
        if (open) {
          run(db, "UPDATE video_purchase SET plays_used = plays_used + 1 WHERE id = ? AND plays_used < 2", open.id);
          purchaseId = open.id;
          playNo = open.plays_used + 1;
        } else {
          const day = dateKeyOf(clock.now());
          const count = one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM video_purchase WHERE child_id = ? AND purchase_date = ?", childId, day)?.n ?? 0;
          const dailyIndex = count + 1;
          price = videoPrice(dailyIndex, video.duration_seconds, economy().video);
          if (quotedPrice != null && quotedPrice !== price) return { reprice: true, price, dailyIndex };
          if (balanceOf(childId) < price) throw new HttpError(400, "星币不够，先去完成任务吧");
          const ledgerId = applyLedger({ childId, amount: -price, type: "video_purchase", title: `看视频（今天第 ${dailyIndex} 个）`, refType: "video", refId: String(videoId), idempotencyKey: `video:${idempotencyKey}` });
          purchaseId = run(db, `INSERT INTO video_purchase (child_id, video_id, purchase_date, daily_index, price, plays_used, created_at)
            VALUES (?, ?, ?, ?, ?, 1, ?)`, childId, videoId, day, dailyIndex, price, nowIso()).id;
          void ledgerId;
          playNo = 1;
        }
        const token = randomBytes(18).toString("hex");
        const expires = toShanghaiIso(new Date(clock.now().getTime() + 60 * 1000));
        const watchId = run(db, `INSERT INTO video_watch (purchase_id, child_id, video_id, play_no, token, idempotency_key, started_at, token_expires_at, duration_seconds, device)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, purchaseId, childId, videoId, playNo, token, idempotencyKey, nowIso(), expires, video.duration_seconds, (device || "").slice(0, 60) || null).id;
        logEvent(childId, playNo === 1 ? "video_purchase" : "video_replay", { videoId, price, playNo });
        return { watchId, token, price, playNo, balance: balanceOf(childId) };
      });
    },
    heartbeat(childId: number, watchId: number, input: number | { position?: number; watched?: number; seeks?: number }) {
      const watch = one<{ id: number; child_id: number; ended_at: string | null }>(db, "SELECT * FROM video_watch WHERE id = ?", watchId);
      if (!watch || watch.child_id !== childId) throw new HttpError(404, "播放不存在");
      if (watch.ended_at) throw new HttpError(400, "这次播放已经结束");
      const detail = typeof input === "number" ? { position: input, watched: input, seeks: 0 } : input;
      const position = Math.max(0, Math.round(Number(detail.position ?? 0)));
      const watched = Math.max(0, Math.round(Number(detail.watched ?? detail.position ?? 0)));
      const seeks = Math.max(0, Math.round(Number(detail.seeks ?? 0)));
      const expires = toShanghaiIso(new Date(clock.now().getTime() + 60 * 1000));
      // 心跳只往上加：网络抖动导致的重发不会把"看了多久"改小
      run(db, `UPDATE video_watch
        SET watched_seconds = MAX(watched_seconds, ?), max_position_seconds = MAX(max_position_seconds, ?),
            seek_count = MAX(seek_count, ?), last_heartbeat_at = ?, token_expires_at = ?
        WHERE id = ?`, watched, position, seeks, nowIso(), expires, watchId);
      return { ok: true };
    },
    endWatch(childId: number, watchId: number, reason: string, seconds: number, detail?: { position?: number; watched?: number; seeks?: number }) {
      const watch = one<{ id: number; child_id: number; video_id: number; watched_seconds: number; max_position_seconds: number; duration_seconds: number; seek_count: number }>(db, "SELECT * FROM video_watch WHERE id = ?", watchId);
      if (!watch || watch.child_id !== childId) throw new HttpError(404, "播放不存在");
      const duration = watch.duration_seconds
        || one<{ duration_seconds: number }>(db, "SELECT duration_seconds FROM video WHERE id = ?", watch.video_id)?.duration_seconds
        || 0;
      const position = Math.max(0, Math.round(Math.max(Number(detail?.position ?? seconds), seconds)));
      const watched = Math.max(0, Math.round(Math.max(watch.watched_seconds, Number(detail?.watched ?? seconds))));
      const seeks = Math.max(watch.seek_count, Math.round(Number(detail?.seeks ?? 0)));
      // 播到 90% 之后关掉也算看完，避免片尾字幕没播完就被记成"没看完"
      const completed = reason === "finished" || (duration > 0 && position >= duration * 0.9);
      run(db, `UPDATE video_watch SET ended_at = ?, end_reason = ?, watched_seconds = ?, max_position_seconds = ?,
        seek_count = ?, duration_seconds = ?, completed = ? WHERE id = ? AND ended_at IS NULL`,
        nowIso(), reason, watched, Math.max(position, watch.max_position_seconds), seeks, duration, completed ? 1 : 0, watchId);
      logEvent(childId, "video_end", { watchId, reason, seconds: watched, position, completed });
      return { ok: true, watchedSeconds: watched, completed };
    },
    /** childId 传了就是孩子端取封面，要再确认这条视频发给了这个孩子。 */
    coverSource(id: number, childId?: number) {
      const video = one<{ file_path: string | null; status: string }>(db, "SELECT file_path, status FROM video WHERE id = ?", id);
      if (!video || video.status !== "ready" || !video.file_path) throw new HttpError(404, "还没有封面");
      if (childId != null && !releasedTo(childId, id)) throw new HttpError(404, "还没有封面");
      const videosDir = path.resolve(dataDir, "videos") + path.sep;
      const file = path.resolve(video.file_path);
      if (!file.startsWith(videosDir)) throw new HttpError(404, "还没有封面");
      return { video: file, cover: path.join(dataDir, "covers", `${id}.jpg`) };
    },
    parentPreviewFile(id: number) {
      const video = one<{ file_path: string | null; status: string }>(db, "SELECT file_path, status FROM video WHERE id = ?", id);
      if (!video || video.status !== "ready" || !video.file_path) throw new HttpError(404, "视频还不能播放");
      const videosDir = path.resolve(dataDir, "videos") + path.sep;
      const file = path.resolve(video.file_path);
      if (!file.startsWith(videosDir)) throw new HttpError(404, "视频文件不存在");
      return file;
    },
    mediaAuth(token: string | undefined) {
      if (!token) throw new HttpError(401, "不能直接打开视频");
      const watch = one<{ video_id: number; token_expires_at: string; ended_at: string | null }>(db, "SELECT * FROM video_watch WHERE token = ?", token);
      if (!watch || watch.ended_at || watch.token_expires_at < nowIso()) throw new HttpError(401, "播放链接已失效");
      const video = one<{ file_path: string | null }>(db, "SELECT file_path FROM video WHERE id = ?", watch.video_id);
      if (!video?.file_path) throw new HttpError(404, "视频文件不存在");
      return video.file_path;
    },
    listVideos(childId?: number) {
      const rows = many<{ id: number; title: string; duration_seconds: number; status: string; error: string | null; published: number; created_at: string; source_url: string | null }>(db, "SELECT id, title, duration_seconds, status, error, published, created_at, source_url FROM video ORDER BY id DESC");
      if (childId != null) {
        const mine = new Set(many<{ video_id: number }>(db, "SELECT video_id FROM video_release WHERE child_id = ?", childId).map((row) => row.video_id));
        return rows.filter((row) => mine.has(row.id) && row.status === "ready").map((row) => ({ ...row, quote: this.quoteVideo(childId, row.id) }));
      }
      const releases = many<{ video_id: number; child_id: number; published_at: string }>(db, "SELECT video_id, child_id, published_at FROM video_release ORDER BY video_id, child_id");
      const byVideo = new Map<number, { childId: number; publishedAt: string }[]>();
      for (const row of releases) {
        byVideo.set(row.video_id, [...(byVideo.get(row.video_id) ?? []), { childId: row.child_id, publishedAt: row.published_at }]);
      }
      return rows.map((row) => ({ ...row, releases: byVideo.get(row.id) ?? [], published: byVideo.has(row.id) ? 1 : 0 }));
    },
    /** 按孩子上架：传进来的 childIds 就是最终名单，没在里面的会下架。 */
    setVideoRelease(parentId: number, videoId: number, childIds: number[]) {
      if (!one(db, "SELECT id FROM video WHERE id = ?", videoId)) throw new HttpError(404, "视频不存在");
      const candidates = activeChildren();
      const wanted = new Set(childIds.map(Number).filter((id) => candidates.some((child) => child.id === id)));
      return tx(db, () => {
        for (const child of candidates) {
          const has = releasedTo(child.id, videoId);
          if (wanted.has(child.id) && !has) {
            run(db, "INSERT OR IGNORE INTO video_release (video_id, child_id, published_at, published_by) VALUES (?, ?, ?, ?)", videoId, child.id, nowIso(), parentId);
          } else if (!wanted.has(child.id) && has) {
            run(db, "DELETE FROM video_release WHERE video_id = ? AND child_id = ?", videoId, child.id);
          }
        }
        run(db, "UPDATE video SET published = ? WHERE id = ?", wanted.size ? 1 : 0, videoId);
        logAction(parentId, "release_video", "video", String(videoId), { childIds: [...wanted] });
        return { videoId, childIds: [...wanted], releases: releaseRows(videoId) };
      });
    },
    /** 家长后台「孩子」页的总览：每个孩子看片的情况，一行一个。 */
    childWatchOverviews() {
      const today = dateKeyOf(clock.now());
      return activeChildren().map((child) => {
        const releasedVideos = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM video_release r JOIN video v ON v.id = r.video_id
          WHERE r.child_id = ? AND v.status = 'ready'`, child.id)?.n ?? 0;
        const all = one<{ plays: number; seconds: number; completed: number }>(db, `SELECT COUNT(*) AS plays,
          COALESCE(SUM(watched_seconds), 0) AS seconds, COALESCE(SUM(completed), 0) AS completed
          FROM video_watch WHERE child_id = ?`, child.id) ?? { plays: 0, seconds: 0, completed: 0 };
        const day = one<{ plays: number; seconds: number }>(db, `SELECT COUNT(*) AS plays, COALESCE(SUM(watched_seconds), 0) AS seconds
          FROM video_watch WHERE child_id = ? AND started_at LIKE ?`, child.id, `${today}%`) ?? { plays: 0, seconds: 0 };
        const watchedVideos = one<{ n: number }>(db, "SELECT COUNT(DISTINCT video_id) AS n FROM video_watch WHERE child_id = ?", child.id)?.n ?? 0;
        const spend = one<{ s: number }>(db, "SELECT COALESCE(SUM(price), 0) AS s FROM video_purchase WHERE child_id = ?", child.id)?.s ?? 0;
        const lastAt = one<{ at: string }>(db, "SELECT started_at AS at FROM video_watch WHERE child_id = ? ORDER BY id DESC LIMIT 1", child.id)?.at ?? null;
        return {
          id: child.id,
          username: child.username,
          nickname: child.nickname,
          displayRole: child.display_role,
          layout: child.layout,
          balance: balanceOf(child.id),
          releasedVideos,
          watchedVideos,
          plays: all.plays,
          watchedSeconds: all.seconds,
          completedPlays: all.completed,
          completionRate: all.plays ? all.completed / all.plays : 0,
          todayPlays: day.plays,
          todaySeconds: day.seconds,
          spend,
          lastWatchAt: lastAt,
        };
      });
    },
    /** 「孩子」页点进去：这个孩子的视频列表 + 每条视频的观看数据 + 每一次播放的明细。 */
    childVideoReport(childId: number) {
      const child = this.publicUser(childId);
      if (child.role !== "child") throw new HttpError(400, "只有孩子账号有观看记录");
      const today = dateKeyOf(clock.now());
      const videos = many<{ id: number; title: string; duration_seconds: number; status: string; published: number; created_at: string }>(db,
        "SELECT id, title, duration_seconds, status, published, created_at FROM video ORDER BY id DESC");
      const released = new Map<number, string>();
      for (const row of many<{ video_id: number; published_at: string }>(db, "SELECT video_id, published_at FROM video_release WHERE child_id = ?", childId)) {
        released.set(row.video_id, row.published_at);
      }
      const watches = many<WatchRow>(db, `SELECT w.id, w.video_id, w.purchase_id, w.play_no, w.started_at, w.ended_at, w.watched_seconds,
          w.max_position_seconds, w.duration_seconds, w.completed, w.end_reason, w.seek_count, w.device, p.price, p.purchase_date
        FROM video_watch w LEFT JOIN video_purchase p ON p.id = w.purchase_id
        WHERE w.child_id = ? ORDER BY w.id DESC LIMIT 800`, childId);

      const durationOf = (watch: WatchRow, fallback: number) => watch.duration_seconds || fallback || 0;
      const percentOf = (watch: WatchRow, fallback: number) => {
        const total = durationOf(watch, fallback);
        if (!total) return 0;
        return Math.min(1, Math.max(0, watch.max_position_seconds / total));
      };
      const view = (watch: WatchRow, fallback: number) => ({
        id: watch.id,
        playNo: watch.play_no,
        startedAt: watch.started_at,
        endedAt: watch.ended_at,
        watchedSeconds: watch.watched_seconds,
        positionSeconds: watch.max_position_seconds,
        durationSeconds: durationOf(watch, fallback),
        percent: percentOf(watch, fallback),
        completed: watch.completed === 1,
        endReason: watch.end_reason,
        seeks: watch.seek_count,
        device: watch.device,
        price: watch.play_no === 1 ? (watch.price ?? 0) : 0,
        purchaseDate: watch.purchase_date,
        // 看了不到一半却标成看完，多半是拖动或异常，家长端会标出来
        suspicious: watch.completed === 1 && watch.watched_seconds > 0 && watch.watched_seconds < durationOf(watch, fallback) * 0.5,
      });

      const byVideo = new Map<number, WatchRow[]>();
      for (const watch of watches) byVideo.set(watch.video_id, [...(byVideo.get(watch.video_id) ?? []), watch]);

      const items = videos
        .filter((video) => released.has(video.id) || byVideo.has(video.id))
        .map((video) => {
          const list = (byVideo.get(video.id) ?? []).slice().sort((a, b) => b.id - a.id);
          const views = list.map((watch) => view(watch, video.duration_seconds));
          const plays = views.length;
          const seconds = views.reduce((sum, item) => sum + item.watchedSeconds, 0);
          const completedPlays = views.filter((item) => item.completed).length;
          const paid = views.filter((item) => item.price > 0);
          const days = new Set(views.map((item) => item.startedAt.slice(0, 10)));
          const latest = views[0] ?? null;
          return {
            id: video.id,
            title: video.title,
            durationSeconds: video.duration_seconds,
            status: video.status,
            released: released.has(video.id),
            releasedAt: released.get(video.id) ?? null,
            stats: {
              plays,
              paidPlays: paid.length,
              freeReplays: plays - paid.length,
              watchedSeconds: seconds,
              avgSeconds: plays ? Math.round(seconds / plays) : 0,
              longestSeconds: views.reduce((max, item) => Math.max(max, item.watchedSeconds), 0),
              avgPercent: plays ? views.reduce((sum, item) => sum + item.percent, 0) / plays : 0,
              maxPercent: views.reduce((max, item) => Math.max(max, item.percent), 0),
              completedPlays,
              completionRate: plays ? completedPlays / plays : 0,
              everCompleted: completedPlays > 0,
              closedEarly: views.filter((item) => item.endReason && item.endReason !== "finished" && !item.completed).length,
              seeks: views.reduce((sum, item) => sum + item.seeks, 0),
              days: days.size,
              spend: views.reduce((sum, item) => sum + item.price, 0),
              firstAt: views.length ? views[views.length - 1].startedAt : null,
              lastAt: latest?.startedAt ?? null,
              lastEndReason: latest?.endReason ?? null,
              lastPercent: latest?.percent ?? 0,
              suspicious: views.some((item) => item.suspicious),
            },
            watches: views.slice(0, 30).map((item) => ({ ...item, percent: Number(item.percent.toFixed(3)) })),
          };
        })
        .sort((a, b) => {
          if (a.released !== b.released) return a.released ? -1 : 1;
          return (b.stats.lastAt ?? "").localeCompare(a.stats.lastAt ?? "") || b.id - a.id;
        });

      const allViews = watches.map((watch) => {
        const video = videos.find((row) => row.id === watch.video_id);
        return view(watch, video?.duration_seconds ?? 0);
      });
      const plays = allViews.length;
      const seconds = allViews.reduce((sum, item) => sum + item.watchedSeconds, 0);
      const completedPlays = allViews.filter((item) => item.completed).length;
      const todayViews = allViews.filter((item) => item.startedAt.startsWith(today));
      const days: { date: string; plays: number; watchedSeconds: number; completedPlays: number }[] = [];
      for (let i = 6; i >= 0; i--) {
        const date = addDays(today, -i);
        const ofDay = allViews.filter((item) => item.startedAt.startsWith(date));
        days.push({
          date,
          plays: ofDay.length,
          watchedSeconds: ofDay.reduce((sum, item) => sum + item.watchedSeconds, 0),
          completedPlays: ofDay.filter((item) => item.completed).length,
        });
      }
      const releasedCount = items.filter((item) => item.released).length;
      return {
        child: {
          id: child.id,
          username: child.username,
          nickname: child.nickname,
          displayRole: child.displayRole,
          balance: child.balance ?? 0,
        },
        summary: {
          releasedVideos: releasedCount,
          unwatchedVideos: items.filter((item) => item.released && item.stats.plays === 0).length,
          watchedVideos: items.filter((item) => item.stats.plays > 0).length,
          finishedVideos: items.filter((item) => item.stats.everCompleted).length,
          plays,
          paidPlays: allViews.filter((item) => item.price > 0).length,
          watchedSeconds: seconds,
          avgSecondsPerPlay: plays ? Math.round(seconds / plays) : 0,
          longestPlaySeconds: allViews.reduce((max, item) => Math.max(max, item.watchedSeconds), 0),
          completedPlays,
          completionRate: plays ? completedPlays / plays : 0,
          closedEarlyPlays: allViews.filter((item) => item.endReason && item.endReason !== "finished" && !item.completed).length,
          seeks: allViews.reduce((sum, item) => sum + item.seeks, 0),
          spend: allViews.reduce((sum, item) => sum + item.price, 0),
          todayPlays: todayViews.length,
          todaySeconds: todayViews.reduce((sum, item) => sum + item.watchedSeconds, 0),
          lastWatchAt: allViews.reduce<string | null>((max, item) => (!max || item.startedAt > max ? item.startedAt : max), null),
        },
        last7Days: days,
        videos: items,
        generatedAt: nowIso(),
      };
    },
    addVideoFromShare(parentId: number, shareText: string) {
      const parsed = extractDouyin(shareText);
      if (!parsed.url) throw new HttpError(400, "没有找到抖音链接");
      const id = run(db, `INSERT INTO video (source_url, share_text, title, status, published, created_at) VALUES (?, ?, ?, 'queued', 0, ?)`,
        parsed.url, shareText, parsed.title || parsed.author || "抖音视频", nowIso()).id;
      logAction(parentId, "add_video", "video", String(id), { url: parsed.url });
      return { id, ...parsed };
    },
    markVideo(id: number, patch: { status?: string; error?: string | null; filePath?: string; durationSeconds?: number; title?: string; published?: boolean }) {
      const video = one(db, "SELECT id FROM video WHERE id = ?", id);
      if (!video) throw new HttpError(404, "视频不存在");
      if (patch.status) run(db, "UPDATE video SET status = ?, error = ? WHERE id = ?", patch.status, patch.error ?? null, id);
      if (patch.filePath) run(db, "UPDATE video SET file_path = ?, status = 'ready', error = NULL WHERE id = ?", patch.filePath, id);
      if (patch.durationSeconds != null) run(db, "UPDATE video SET duration_seconds = ? WHERE id = ?", Math.round(patch.durationSeconds), id);
      if (patch.title) run(db, "UPDATE video SET title = ? WHERE id = ?", patch.title.slice(0, 80), id);
      // published 是"上架给所有孩子"的快捷方式，单个孩子的名单用 setVideoRelease
      if (patch.published === true) {
        for (const child of activeChildren()) {
          run(db, "INSERT OR IGNORE INTO video_release (video_id, child_id, published_at, published_by) VALUES (?, ?, ?, NULL)", id, child.id, nowIso());
        }
      }
      if (patch.published != null) {
        if (!patch.published) run(db, "DELETE FROM video_release WHERE video_id = ?", id);
        run(db, "UPDATE video SET published = ? WHERE id = ?", patch.published ? 1 : 0, id);
      }
      return one(db, "SELECT * FROM video WHERE id = ?", id);
    },
    deleteVideo(parentId: number, id: number) {
      const video = one<{ file_path: string | null; status: string }>(db, "SELECT file_path, status FROM video WHERE id = ?", id);
      if (video && (video.status === "downloading" || video.status === "processing")) throw new HttpError(400, "视频还在处理，等一会儿再删");
      run(db, "DELETE FROM video WHERE id = ?", id);
      run(db, "DELETE FROM video_release WHERE video_id = ?", id);
      const videosDir = path.resolve(dataDir, "videos") + path.sep;
      if (video?.file_path && path.resolve(video.file_path).startsWith(videosDir)) rmSync(video.file_path, { force: true });
      rmSync(path.join(dataDir, "covers", `${id}.jpg`), { force: true });
      logAction(parentId, "delete_video", "video", String(id), {});
    },
    unfinishedVideos() {
      return many<{ id: number; status: string; source_url: string | null; file_path: string | null }>(db,
        "SELECT id, status, source_url, file_path FROM video WHERE status IN ('queued', 'downloading', 'processing') ORDER BY id");
    },
    saveUpload(parentId: number, filename: string, filePath: string, durationSeconds: number) {
      const id = run(db, `INSERT INTO video (title, file_path, duration_seconds, status, published, created_at) VALUES (?, ?, ?, 'ready', 0, ?)`,
        filename.replace(/\.[^.]+$/, "").slice(0, 80) || "相册视频", filePath, durationSeconds, nowIso()).id;
      logAction(parentId, "upload_video", "video", String(id), { filename });
      return { id };
    },
    /** 抖音链接下载失败后，家长从相册补上视频文件：沿用手动上传流程，但复用原来那条记录，标题和封面都保留。 */
    fillVideo(parentId: number, id: number, filePath: string, durationSeconds: number) {
      const video = one(db, "SELECT id FROM video WHERE id = ?", id);
      if (!video) throw new HttpError(404, "视频不存在");
      run(db, `UPDATE video SET file_path = ?, duration_seconds = ?, status = 'ready', error = NULL WHERE id = ?`,
        filePath, durationSeconds, id);
      logAction(parentId, "upload_video", "video", String(id), { fill: true });
      return { id };
    },
    events(filters: { childId?: number; type?: string }) {
      const clauses = ["1=1"];
      const params: unknown[] = [];
      if (filters.childId) { clauses.push("user_id = ?"); params.push(filters.childId); }
      if (filters.type) { clauses.push("type = ?"); params.push(filters.type); }
      return many(db, `SELECT id, user_id AS userId, type, page, props_json AS props, source, client_ts AS clientTs, server_ts AS serverTs
        FROM event_log WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT 200`, ...params);
    },
    recordEvents(userId: number, events: { clientEventId?: string; type: string; page?: string; props?: unknown; clientTs?: string }[]) {
      for (const event of events.slice(0, 50)) {
        if (!event.type) continue;
        try {
          run(db, `INSERT INTO event_log (client_event_id, user_id, type, page, props_json, source, client_ts, server_ts)
            VALUES (?, ?, ?, ?, ?, 'client', ?, ?)`, event.clientEventId ?? null, userId, String(event.type).slice(0, 40), event.page ?? null, JSON.stringify(event.props ?? {}), event.clientTs ?? null, nowIso());
        } catch {
          /* duplicate client event */
        }
      }
    },
    statsToday() {
      ensureCurrentWeeks();
      const key = dateKeyOf(clock.now());
      return children().map((child) => {
        const tasks = many<TaskRow>(db, "SELECT * FROM task_instance WHERE child_id = ? AND period_start <= ? AND period_end >= ?", child.id, key, key);
        const spent = one<{ s: number }>(db, "SELECT COALESCE(SUM(-amount),0) AS s FROM ledger_entry WHERE child_id = ? AND amount < 0 AND created_at LIKE ?", child.id, `${key}%`)?.s ?? 0;
        const earned = one<{ s: number }>(db, "SELECT COALESCE(SUM(amount),0) AS s FROM ledger_entry WHERE child_id = ? AND amount > 0 AND created_at LIKE ?", child.id, `${key}%`)?.s ?? 0;
        const watches = many<{ watched_seconds: number; video_id: number }>(db, "SELECT watched_seconds, video_id FROM video_watch WHERE child_id = ? AND started_at LIKE ?", child.id, `${key}%`);
        return {
          child,
          balance: balanceOf(child.id),
          tasks: tasks.map(publicTask),
          earned,
          spent,
          watchCount: watches.length,
          watchSeconds: watches.reduce((sum, row) => sum + row.watched_seconds, 0),
        };
      });
    },
    actionLogs() {
      return many(db, "SELECT id, parent_id AS parentId, action, target_type AS targetType, target_id AS targetId, detail_json AS detail, created_at AS createdAt FROM parent_action_log ORDER BY id DESC LIMIT 100");
    },
    users() {
      return many(db, `SELECT u.id, u.username, u.role, u.display_role AS displayRole, u.status, p.nickname
        FROM user u LEFT JOIN child_profile p ON p.user_id = u.id ORDER BY u.id`);
    },
    createUser(parentId: number, input: { username: string; password: string; role: "parent" | "child"; displayRole: string; nickname?: string }) {
      const username = input.username.trim();
      if (!/^[a-zA-Z0-9_]{2,20}$/.test(username)) throw new HttpError(400, "用户名用 2-20 位字母数字");
      if (input.password.length < 4) throw new HttpError(400, "密码至少 4 位");
      const id = run(db, "INSERT INTO user (username, password_hash, role, display_role, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)", username, hashPassword(input.password), input.role, input.displayRole || (input.role === "child" ? "孩子" : "家长"), nowIso()).id;
      if (input.role === "child") {
        // 新孩子默认和现在的孩子一样用 focus 布局（星球页只有背单词、奖励、影院），
        // 否则新建的账号会落回旧的每日任务版，页面看起来跟别的孩子不是一个 App。
        run(db, "INSERT INTO child_profile (user_id, nickname, outfit_id, layout) VALUES (?, ?, 'rocket', 'focus')", id, (input.nickname || input.displayRole || username).slice(0, 12));
        run(db, "INSERT INTO pity (child_id, counter) VALUES (?, 0)", id);
      }
      logAction(parentId, "create_user", "user", String(id), { username, role: input.role });
      return this.users();
    },
    updateUser(parentId: number, id: number, input: { password?: string; status?: string; displayRole?: string }) {
      if (input.password) {
        if (input.password.length < 4) throw new HttpError(400, "密码至少 4 位");
        run(db, "UPDATE user SET password_hash = ?, failed_login_count = 0, locked_until = NULL WHERE id = ?", hashPassword(input.password), id);
        const username = one<{ username: string }>(db, "SELECT username FROM user WHERE id = ?", id)?.username;
        for (const key of [...loginFailures.keys()]) if (username && key.startsWith("account:") && key.endsWith(`:${username}`)) loginFailures.delete(key);
      }
      if (input.status) run(db, "UPDATE user SET status = ? WHERE id = ?", input.status, id);
      if (input.displayRole) run(db, "UPDATE user SET display_role = ? WHERE id = ?", input.displayRole, id);
      logAction(parentId, "update_user", "user", String(id), { status: input.status, resetPassword: Boolean(input.password) });
      return this.users();
    },
    runJobs() {
      ensureCurrentWeeks();
      const stamp = nowIso();
      const eco = economy();
      // 切到 focus 之前留下的任务奖励（比如每晚 20:00 自动确认的游泳）会在孩子端变成
      // 「有 N 份奖励」——可这个模式下根本没有任务，孩子也没法再做一次。
      // 所以 focus 孩子的未领任务奖励一律作废，和当初小宇航员、小星的清理口径一致。
      run(db, `UPDATE reward_claim SET status = 'revoked', amount = 0
        WHERE status = 'unclaimed' AND source_type = 'task'
          AND child_id IN (SELECT user_id FROM child_profile WHERE layout = 'focus')`);
      // focus 模式的孩子已经不走任务体系，别让自动完成再给他们发奖励
      const pending = many<TaskRow>(db, `SELECT t.* FROM task_instance t
        JOIN child_profile p ON p.user_id = t.child_id
        WHERE t.status = 'pending' AND p.layout != 'focus'`);
      for (const period of pending) {
        if (period.task_code === "swim") {
          const autoAt = atShanghai(period.period_start, eco.swimAuto);
          if (stamp >= autoAt) {
            tx(db, () => finishTask(period.id, { completedAt: stamp, via: "auto", parentId: null }));
          }
          continue;
        }
        const end = `${period.period_end}T23:59:59+08:00`;
        if (stamp > end) run(db, "UPDATE task_instance SET status = 'missed', qualified = 0 WHERE id = ? AND status = 'pending'", period.id);
      }
    },
    activePeriodToday(task: "school_hw" | "houhai_hw" | "swim") {
      return activePeriod(task, dateKeyOf(clock.now()), economy());
    },
    // ---- 背单词 ----
    vocabOverview(childId: number) {
      return vocab.overview(childId);
    },
    vocabReport(childId: number) {
      return vocab.report(childId);
    },
    vocabToday(childId: number) {
      return vocab.today(childId);
    },
    vocabAnswer(childId: number, wordId: number, choice: string) {
      return vocab.answer(childId, wordId, choice);
    },
    vocabFinish(childId: number) {
      return vocab.finish(childId);
    },
    vocabSettings() {
      return vocab.settings();
    },
    vocabLists(childId: number) {
      return vocab.lists(childId);
    },
    vocabWords(childId: number, listId?: number) {
      return vocab.words(childId, listId);
    },
    vocabAddWords(parentId: number, childId: number, listName: string, text: string) {
      const result = vocab.addWords(childId, listName, text);
      logAction(parentId, "vocab_add_words", "vocab", String(childId), { listName, added: result.added, skipped: result.skipped });
      return result;
    },
    vocabSaveSettings(parentId: number, next: Partial<ReturnType<typeof vocab.settings>>) {
      const saved = vocab.saveSettings(next);
      logAction(parentId, "vocab_settings", "setting", "vocab", saved);
      return saved;
    },
    /** 把一张词表复制给另一个孩子：两个孩子念同一本书时，家长不用粘两遍。 */
    vocabCopyList(parentId: number, fromChildId: number, toChildId: number, listId: number) {
      return vocab.copyList(fromChildId, toChildId, listId);
    },
    vocabRemoveWord(parentId: number, wordId: number) {
      const result = vocab.removeWord(wordId);
      logAction(parentId, "vocab_remove_word", "vocab", String(wordId), {});
      return result;
    },
    addDays,
  };
}

export type Service = ReturnType<typeof createService>;
