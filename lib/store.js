/**
 * 插件自有状态的读写。
 *
 * 三类状态，都**以 `sessionId` 为键**：
 *
 *   - `plans/<sessionId>.json`     计划树（需求都在里面的 `goals` 里）
 *   - `notes/<sessionId>.json`     笔记，按会话一份
 *   - `surfaces/<sessionId>.json`  两层的折叠游标（只给界面看，不参与折叠）
 *   - `held/<sessionId>.json`      「被按住」：暂停 / 停止，**要跨重启保留**
 *   - `revive/<sessionId>.json`    意外中断的拉起重试链，**要跨重启保留**
 *   - `settings.json`              界面上的开关，**跟会话无关**，整个状态根一份
 *
 * 计划属于建立它的那个会话。放到会话无关的位置，任何一个会话的计划都会被
 * 所有会话的 `agent/pre-step` 读到——那等于把不相干的节点指派塞进别人的上下文，
 * 还会让别的会话顺手改掉这棵树。
 *
 * 上下文里唯一需要跨轮记住的东西，是"每一层总结到哪儿了"，
 * 那就是游标。
 *
 * **绝不直接写会话日志**。会话日志是后端内部格式（多帧 zstd、世代命名、lease），
 * 绕过去只会写坏它；会话里的东西一律走 `session.append()`。
 *
 * 写入一律走「临时文件 + rename」：同一文件系统内 rename 是原子的，
 * 所以进程崩在写入中途也不会留下半截 JSON。
 *
 * @module dsh-tree-task-flow/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeNotes } from "./notes.js";
import { normalizeRequirement } from "./requirement.js";

/**
 * 没有显式配置时的状态根目录。
 * @returns `$DSH_HOME/dsh-task-tree`，没有 DSH_HOME 时退回 `~/.dsh/dsh-task-tree`。
 *   目录名沿用插件改名前的标识，为的是不让既有的计划文件失联。
 */
export function defaultRoot() {
  return join(process.env.DSH_HOME ?? join(homedir(), ".dsh"), "dsh-task-tree");
}

/**
 * 读一个 JSON 文件，任何异常都退回 fallback。
 * 坏文件不能拖垮会话——当作空状态继续，下一次写入会覆盖它。
 */
function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** 原子写：临时文件 + rename。 */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

/**
 * 老结构（整棵树只有一个 `goal` 字段）读进来时升级成 `goals` 数组，
 * 再给每条记录补上需求那一层缺的字段。
 *
 * 计划文件是插件自己的持久状态，换个版本不该让既有的树失联——所以**读的时候补，
 * 不迁移磁盘上的老文件**：老会话的计划文件保持原样，缺什么字段就在内存里补什么，
 * 下一次写入自然带上（见 `requirement.normalizeRequirement`）。
 *
 * @param plan - 磁盘上读到的对象，可能是 null。
 * @returns 归一化后的计划树。
 */
function normalizePlan(plan) {
  if (plan === null || typeof plan !== "object") return plan;
  let upgraded = plan;
  if (!Array.isArray(plan.goals)) {
    if (plan.goal === undefined || plan.goal === null) {
      upgraded = { ...plan, goals: [] };
    } else {
      const { goal, ...rest } = plan;
      upgraded = { ...rest, version: 2, goals: [goal] };
    }
  }
  for (const goal of upgraded.goals) normalizeRequirement(goal);
  return upgraded;
}

/**
 * 建一个 store。一个插件实例一个，所有路径都在 root 下。
 *
 * @param root - 状态根目录。
 * @returns 读写两类状态的接口：计划树 / 折叠游标。
 */
export function createStore(root) {
  const file = (...parts) => join(root, ...parts);

  /** 「被按住」状态的文件路径。 */
  const heldFile = (sessionId) => file("held", `${sessionId}.json`);

  /** 意外中断重试链的文件路径。 */
  const reviveFile = (sessionId) => file("revive", `${sessionId}.json`);

  /** 设置文件的路径（与会话无关，整个状态根一份）。 */
  const settingsFile = () => file("settings.json");

  /** 笔记文件的路径（按会话一份）。 */
  const notesFile = (sessionId) => file("notes", `${sessionId}.json`);

  /** 读「被按住」状态；读不到或文件坏了，一律按"没被按住"处理。 */
  function readHeldState(sessionId) {
    if (!sessionId) return { paused: false, stopped: false, at: null };
    const value = readJson(heldFile(sessionId), null);
    if (value === null || typeof value !== "object") {
      return { paused: false, stopped: false, at: null };
    }
    return {
      paused: value.paused === true,
      stopped: value.stopped === true,
      at: typeof value.at === "number" ? value.at : null,
    };
  }

  /** 写「被按住」状态；两份都不是 true 就把文件删掉，不留空壳。 */
  function writeHeldState(sessionId, value) {
    if (!sessionId) return;
    const paused = value?.paused === true;
    const stopped = value?.stopped === true;
    if (!paused && !stopped) {
      rmSync(heldFile(sessionId), { force: true });
      return;
    }
    writeJson(heldFile(sessionId), { sessionId, paused, stopped, at: Date.now() });
  }

  return {
    /** 状态根目录。 */
    root,

    // ---- 计划树：**按会话**，每个会话一棵 ----
    // 按会话隔离是硬要求，理由见文件头注释。

    /**
     * @param sessionId - 会话 id。这个会话还没有计划时返回 null。
     * @returns 计划树对象。
     */
    readPlan(sessionId) {
      if (!sessionId) return null;
      return normalizePlan(readJson(file("plans", `${sessionId}.json`), null));
    },

    /**
     * @param sessionId - 会话 id。
     * @param plan - 完整计划树。
     */
    writePlan(sessionId, plan) {
      if (!sessionId) return;
      writeJson(file("plans", `${sessionId}.json`), plan);
    },

    // ---- 折叠游标：按会话分文件；记两层各自"总结到哪儿了" ----

    /**
     * 层级固定为 需求 → 任务，每层一个槽。槽的形状是 `{ key, cursor }`：
     *
     *   - `key`    该层当前节点的 id。与上一轮不同就说明这一层换了节点。
     *   - `cursor` 进入这一层那一刻 surface 的末尾节点。
     *
     * 槽本身为 null 表示这一层还没开始，或整棵树已经结束。
     *
     * 它**不参与折叠**：折叠区间由 `region.foldRange()` 在表层上现算（边界调用之间那
     * 一段过程）。这里记的只是"这一层走到哪儿了"，给界面和排查用。
     *
     * 另有一个与游标同住一处的去重位置：`compactionNoticeAt`，记着"压缩提示
     * 已经提示到哪个 `compaction/summary` 节点了"（见 `lib/compaction.js`）。
     * 它同样不参与折叠，只是让同一段压缩不会被反复提示。
     *
     * @param sessionId - 会话 id。
     * @returns `{ sessionId, goal, task, compactionNoticeAt, updatedAt }`。
     *   旧文件里可能还留着 `step` 槽，读进来不使用，下次写入自然仍按原对象带回。
     */
    readSurfaces(sessionId) {
      return readJson(file("surfaces", `${sessionId}.json`), {
        sessionId,
        goal: null,
        task: null,
        compactionNoticeAt: null,
        updatedAt: null,
      });
    },

    /** @param sessionId - 会话 id。 @param value - 完整游标状态。 */
    writeSurfaces(sessionId, value) {
      writeJson(file("surfaces", `${sessionId}.json`), value);
    },

    // ---- 设置：**与会话无关**，整个状态根一份 ----

    /**
     * 读界面上的开关。
     *
     * 为什么落盘：开关是"这台机器上的偏好"，重启一次就忘掉等于没有这个开关。
     * 它在 `apply()` 里盖在 profile 的 config 之上——**人在界面上的选择优先**，
     * 否则界面改完、profile 一改又被顶回去，人会以为开关坏了。
     *
     * 只认自己认识的键：文件里多出别的字段一律忽略，坏文件当空。
     *
     * @returns `{ autoContinue?, interruptRecovery?, at? }`；没改过就是 `{}`。
     */
    readSettings() {
      const value = readJson(settingsFile(), null);
      if (value === null || typeof value !== "object") return {};
      return value;
    },

    /**
     * 改几个开关，其余保持磁盘上的原样（读改写，与 `patchHeld` 同一个道理：
     * 两个开关分属两条路径，谁都不能整份覆盖）。
     *
     * @param patch - `{ autoContinue?, interruptRecovery? }`；没给的键不动。
     * @returns 写入后的完整设置对象。
     */
    patchSettings(patch) {
      const current = readJson(settingsFile(), null);
      const next = current !== null && typeof current === "object" ? { ...current } : {};
      for (const [key, value] of Object.entries(patch ?? {})) {
        if (typeof value === "boolean") next[key] = value;
      }
      next.at = Date.now();
      writeJson(settingsFile(), next);
      return next;
    },

    // ---- 笔记：**按会话**，一个会话一份 ----

    /**
     * 读这个会话的笔记。
     *
     * 笔记跟着会话走：它记的是"这次工作的上下文里必须一直记着的几句话"，
     * 换一个会话就等于换了一份工作，旧笔记跟过去只会变成噪声。
     *
     * @param sessionId - 会话 id。
     * @returns `{ version, items, updatedAt }`；没有笔记时 `items` 是空数组。
     */
    readNotes(sessionId) {
      if (!sessionId) return normalizeNotes(null);
      return normalizeNotes(readJson(notesFile(sessionId), null));
    },

    /**
     * 整份写回笔记表。调用方（`lib/notes.js` 的 `upsertNote`）已经改好了内容。
     *
     * @param sessionId - 会话 id。
     * @param state - 完整笔记表。
     */
    writeNotes(sessionId, state) {
      if (!sessionId) return;
      writeJson(notesFile(sessionId), state);
    },

    // ---- 「被按住」：暂停 / 停止。**要跨重启保留**，所以落盘 ----

    /**
     * 读「被按住」状态。
     *
     * 暂停闸门挂住的是进程里的一个 Promise，重启就把"挂住"这件事本身抹掉了，
     * 于是既没有 waiter 可放行、也没有标记可清。这份状态因此必须落盘——
     * 否则重启后条目看不到「继续」按钮，人连恢复的入口都没有。
     *
     * @param sessionId - 会话 id。
     * @returns `{ paused, stopped, at }`；`at` 是最后一次写入的时间，没有则为 null。
     */
    readHeld(sessionId) {
      return readHeldState(sessionId);
    },

    /**
     * 写「被按住」状态。
     *
     * @param sessionId - 会话 id。
     * @param value - `{ paused?, stopped? }`。
     */
    writeHeld(sessionId, value) {
      writeHeldState(sessionId, value);
    },

    /**
     * 只改某几个字段，其余保持磁盘上的原样。
     *
     * 暂停与停止分属两个模块，各自只知道自己那一半：谁都用整份覆盖写，
     * 就会把对方刚落下的那一半抹掉。所以两份状态一律走这里读改写。
     *
     * @param sessionId - 会话 id。
     * @param patch - `{ paused?, stopped? }`；没给的字段不动。
     * @returns 写入后的完整状态。
     */
    patchHeld(sessionId, patch) {
      const current = readHeldState(sessionId);
      writeHeldState(sessionId, {
        paused: patch?.paused ?? current.paused,
        stopped: patch?.stopped ?? current.stopped,
      });
      return readHeldState(sessionId);
    },

    // ---- 意外中断的拉起重试链：**要跨重启保留** ----

    /**
     * 读这个会话的重试链状态。
     *
     * 为什么不放内存：网络类中断的时刻表横跨 30 分钟，而这台机器上重启 dsh 是常事。
     * 只留内存的话，重启一次这条链就断了，正好落在最需要它的场景上。
     *
     * @param sessionId - 会话 id。
     * @returns `{ sessionId, turn, class, code, pending, attempts, hidden, updatedAt }`，
     *   没有链时为 null。`class` 是 `network` / `tool` / `malformed` 之一。
     */
    readRevive(sessionId) {
      if (!sessionId) return null;
      const value = readJson(reviveFile(sessionId), null);
      if (value === null || typeof value !== "object") return null;
      return value;
    },

    /**
     * 写重试链状态。
     *
     * @param sessionId - 会话 id。
     * @param value - 完整状态；`null` 等同于 {@link clearRevive}。
     */
    writeRevive(sessionId, value) {
      if (!sessionId) return;
      if (value === null || typeof value !== "object") {
        rmSync(reviveFile(sessionId), { force: true });
        return;
      }
      writeJson(reviveFile(sessionId), { sessionId, ...value, updatedAt: Date.now() });
    },

    /**
     * 丢掉这个会话的重试链。链正常结束（这一轮跑完了）或该停手时调用。
     *
     * @param sessionId - 会话 id。
     */
    clearRevive(sessionId) {
      if (!sessionId) return;
      rmSync(reviveFile(sessionId), { force: true });
    },
  };
}
