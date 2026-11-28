// 生产库体检 + 快照备份。
//
// 为什么不能直接 cp：库跑在 WAL 模式下，主文件 growth.sqlite 只有 132KB（还停在 11 月 7 日），
// 真正的数据在 growth.sqlite-wal（3MB+）里。只拷主文件等于拷了个空库。
// VACUUM INTO 会写出一个包含全部数据、已经整理好的单文件快照。
//
// 用法：node scripts/backup.mjs [数据目录，默认 data]
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.argv[2] || "data";
const dbFile = path.join(dataDir, "growth.sqlite");
const backupDir = path.join(dataDir, "backups");
const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace(/[:]/g, "").replace("T", "-");
const target = path.join(backupDir, `growth-${stamp}.sqlite`);

fs.mkdirSync(backupDir, { recursive: true });

const db = new DatabaseSync(dbFile);
const check = db.prepare("PRAGMA integrity_check").get();
console.log("完整性检查：", Object.values(check ?? {})[0] ?? "（无输出）");
console.log("日志模式：", JSON.stringify(db.prepare("PRAGMA journal_mode").get()));

const tables = ["user", "child_profile", "task_instance", "reward_claim", "ledger_entry", "video",
  "vocab_list", "vocab_word", "vocab_progress", "vocab_session", "vocab_answer", "child_card"];
console.log("\n表              行数");
console.log("-".repeat(26));
for (const table of tables) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    console.log(`${table.padEnd(16)}${String(row.n).padStart(5)}`);
  } catch (error) {
    console.log(`${table.padEnd(16)}  读取失败：${error.message}`);
  }
}

// 先把 WAL 尽量并回主文件：这样即使有人直接 cp growth.sqlite（不带 -wal），数据也是全的。
// PASSIVE 不会阻塞正在读写的连接，并多少算多少。
const merged = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
console.log("WAL 合并：", JSON.stringify(merged), "（log=WAL 里总帧数，checkpointed=已并入主文件的帧数）");

// 快照：一条语句写出完整、自洽的单文件备份（含 WAL 里还没落盘的部分）
db.exec(`VACUUM INTO '${target}'`);
const size = fs.statSync(target).size;
console.log(`\n备份已生成：${target}（${(size / 1024 / 1024).toFixed(2)} MB）`);

// 顺手验一下备份本身能不能打开、数据对不对
const copy = new DatabaseSync(target, { readOnly: true });
const checkCopy = copy.prepare("PRAGMA integrity_check").get();
const words = copy.prepare("SELECT COUNT(*) AS n FROM vocab_word").get();
console.log("备份自检：完整性", Object.values(checkCopy ?? {})[0], `／ vocab_word ${words.n} 行`);
copy.close();

// 只留最近 14 份
const files = fs.readdirSync(backupDir).filter((name) => name.startsWith("growth-") && name.endsWith(".sqlite")).sort();
const stale = files.slice(0, Math.max(0, files.length - 14));
for (const name of stale) {
  fs.unlinkSync(path.join(backupDir, name));
  console.log("清理旧备份：", name);
}
console.log(`目录里现有 ${files.length - stale.length} 份备份`);
db.close();
