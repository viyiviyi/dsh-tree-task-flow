/**
 * 折叠：把一段执行过程从上下文里收起来，换成一条说明收走了什么的短消息。
 *
 * 规则只有一条：**只有完成需求时才折叠**。完成任务或其他过程都不折叠，
 * 它们原样留在上下文里，直到这条需求完成时才一起收走。
 *
 *   - `tree_task_create`：**不折叠**，只记下需求的开篇；
 *   - `tree_task_start`：**不折叠**，只记录开工位置；
 *   - `tree_task_done` 完成的是任务：**不折叠**；
 *   - `tree_task_done` 完成的是**需求**：从这条需求开始记录之前最近的那张现行折叠通告之后
 *     起，到这次 `done` 调用之前为止，整段收成一条新通告；此前没有折叠过，就从最前面
 *     （系统提示词之后）收起。
 *
 * 上一张折叠通告留在原位、不并入新通告；触发折叠的那次需求 `done` 的调用与返回留在表层。
 * 新通告会收走上一张通告之后的内容：上一条需求的 `done` 调用与返回、它之后的对话与过程、
 * 这条需求自己的 `create` / `start` / `plan`、各次任务的 `done`，以及夹在其中的旧版折叠通告。
 *
 * 旧版折叠通告不能当锚点：旧版算法从 create 返回之后起折，旧通告之前还留着旧真人消息；
 * 继续从旧通告之后折会让这些旧请求永远留在表层，模型会把旧请求当成当前请求。表层上还有
 * 旧版通告、或第一张折叠通告之前有系统提示词以外的内容，都视为受污染历史，从最前面重折
 * 一次把旧前缀和旧通告一起收走；已经折错且自己的 create 已收走的会话也按这条路径修复。
 *
 * 判定见 `docs/06-折叠范围规则.md`。
 *
 * 两条硬约束：
 *
 *   - 中间夹着真人消息、且之后没有把话写进需求就**整段不折**：往前折丢了需求，往后折丢了回应；
 *   - 中间没有可收的内容就**什么都不注入**，不追加、不留空消息。
 *
 * 于是上下文长成这样：
 *
 *     [节点 0] 系统提示词
 *     [用户消息]
 *     [tree_task_create 调用]  [返回：草稿编号]
 *     [tree_task_start 调用]   [返回：需求详情]
 *     [tree_task_plan 调用]    [返回：任务]
 *     [tree_task消息：需求R1完成后此处自动隐藏了相关过程上下文。]   ← 第一次完成需求后落下
 *     [tree_task_done 调用（需求）] [返回：R1 需求已完成。…]
 *     [下一条需求的 create / start / 过程 ……]
 *     [tree_task消息：需求R2完成后此处自动隐藏了相关过程上下文。]   ← 第二次折叠，上一张通告保留
 *     [tree_task_done 调用（需求）] [返回：R2 需求已完成。…]
 *
 * 时机是 `agent/pre-step`：上一轮已结束、下一个请求还没构造。工具执行中途不能折叠
 * ——那一刻 surface 还在增长，替换会把自己卷进去。
 *
 * @module dsh-tree-task-flow/region
 */

import { notesInRange, parseNoteLines, renderNoteLines } from "./notes.js";
import { activePath } from "./plan.js";
import { requirementOf } from "./requirement.js";

/** 本插件放下的消息都带这个身份。 */
export const PLUGIN = "dsh-tree-task-flow";

/**
 * 本插件消息的 source kind。
 *
 * DSH 的会话格式 v4 要求消息来源带**生产者自有的** kind：老写法
 * `{ kind: "plugin", plugin: "包名" }` 只在 v3 → v4 迁移那一刻被改写成
 * `plugin:<包名>`（第三方插件一律加前缀，见 `dsh-session-format-v3-to-v4`
 * 的转换表）。**已经是 v4 的会话不再经过迁移**，写入时直接按 v4 校验，
 * 于是老写法被拒：
 *
 *     format v4 message requires a producer-owned source kind
 *
 * 这条错误来自 DSH 自己的编码路径（`releasedV4SessionFormatCodec.encodeEvent`
 * → `assertV4RowAdmission` → `assertV4SourceRowAdmission`），位置在会话落盘那一段，
 * 插件自己的 try/catch 拦不住。所以从这里起**直接写迁移后的那个 kind**——
 * 它在 v4 里合法，在 v3 里是"非空且非 plugin 的直接来源"，原样保留、同样合法。
 */
export const PLUGIN_SOURCE_KIND = `plugin:${PLUGIN}`;

/**
 * 界面上那一行摘要的统一前缀。
 *
 * 折叠、压缩、恢复续行、计划续行、中断拉起、中断重试——本插件往会话里放的通知不止一种，
 * 界面上都是一行摘要。**前缀只在这里加一次**：调用点写自己的裸标签
 * （「恢复续行」「中断拉起」），谁都别再手写它，否则迟早有一条漏掉或者写成两遍。
 */
export const SUMMARY_PREFIX = "树形任务流 · ";

/**
 * 给一个裸标签配上统一前缀，得到界面上真正显示的那一行。
 *
 * @param label - 裸标签，例如「恢复续行」。
 * @returns 带前缀的摘要文本。
 */
export function noticeSummary(label) {
  return `${SUMMARY_PREFIX}${label}`;
}

/**
 * 这条 source 的摘要是不是某个标签。
 *
 * **带不带前缀都认**：升级之前落在会话里的那几条摘要没有前缀，
 * 而按摘要做匹配的地方（收走失败尝试时找那条拉起消息）得能认出它们。
 *
 * @param source - 消息的 source。
 * @param label - 裸标签。
 * @returns 命中为 true。
 */
export function hasSummary(source, label) {
  if (typeof source?.summary !== "string") return false;
  return source.summary === label || source.summary === noticeSummary(label);
}

/**
 * 本插件一条 notice 消息的 source。
 *
 * 字段与老写法保持一致：`form: "notice"` 让界面渲染成可展开的一行说明，
 * `summary` 是那一行的文字。**摘要一律走 {@link noticeSummary} 加前缀**——
 * 界面上那一行必须自己说清是哪个插件发的，不能只写「恢复续行」。
 *
 * @param label - 界面上显示的那一行（不含前缀）。
 * @returns 消息 source。
 */
export function pluginSource(label) {
  return { kind: PLUGIN_SOURCE_KIND, form: "notice", summary: noticeSummary(label) };
}

/**
 * 这条 source 是不是本插件留下的。
 *
 * **两种写法都认**：v4 起写 `plugin:dsh-tree-task-flow`，而旧版留在 v3 会话里、
 * 或压缩折叠区间里带着的老消息仍是 `{ kind: "plugin", plugin: "dsh-tree-task-flow" }`。
 * 只认新写法会让老会话里的历史通告被当成普通过程，只认老写法会让新会话里的通告
 * 被反复折叠。
 *
 * @param source - 消息的 source。
 * @returns 是否本插件所留。
 */
export function isPluginSource(source) {
  if (source === undefined || source === null) return false;
  if (source.kind === PLUGIN_SOURCE_KIND) return true;
  return source.kind === "plugin" && source.plugin === PLUGIN;
}

/** 两层固定的名字。只给界面用的游标同步按这个顺序走。 */
const LEVELS = ["goal", "task"];

/** 注入消息的抬头。 */
const NOTICE_PREFIX = "tree_task消息：";

/** 折叠通告正文里的固定说法（前面带「需求<编号>完成后」）。 */
const AUTO_FOLD_PHRASE = "此处自动隐藏了相关过程上下文";

/**
 * 折叠通告的那句话：`需求<编号>完成后此处自动隐藏了相关过程上下文`（不带句号）。
 *
 * @param requirementId - 这次完成的需求编号，例如 `R1`。
 * @returns 通告正文与摘要共用的一句话。
 */
function foldLead(requirementId) {
  return `需求${requirementId}完成后${AUTO_FOLD_PHRASE}`;
}

/** 会改动文件的工具：它们的调用参数里带路径，算进"写入"列表。 */
const WRITE_TOOLS = new Set(["write", "edit", "str_replace_editor"]);

/** 只读取文件的工具：算进"读取"列表。 */
const READ_TOOLS = new Set(["read", "read_image"]);

/** 折叠消息的编号，保证同一毫秒内连折两次也不会撞 id。 */
let foldSeq = 0;

function foldId() {
  foldSeq += 1;
  return `tt-fold-${Date.now().toString(36)}-${foldSeq.toString(36)}`;
}

/** 取当前 surface 的最后一个节点 seq；surface 为空时返回 null。 */
export function tailSeq(session) {
  const nodes = session.surface?.nodes;
  return nodes !== undefined && nodes.length > 0 ? nodes[nodes.length - 1] : null;
}

/** 这条 assistant 消息里调用了哪些工具。 */
function toolNamesOf(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === "tool-call").map((part) => part.name);
}

/** 这条 assistant 消息里有没有 `tree_task_done`。 */
function isDoneCall(event) {
  return toolNamesOf(event).includes("tree_task_done");
}

/** 这条消息是不是真人发的——插件注入的消息 source 是 plugin，不算。 */
function isHumanMessage(event) {
  return event?.type === "user/message" && event.data?.source?.kind === "user";
}

/** 这条消息是不是本插件自己落下的通知。 */
function isPluginNotice(event) {
  return event?.type === "user/message" && isPluginSource(event.data?.source);
}

/**
 * 这张通告是不是现行折叠落下的通告。
 *
 * 本插件落下的通知不止折叠一种（恢复续行、中断拉起、压缩提醒……），只有折叠通告能当锚点。
 * 现行通告的正文以 `tree_task消息：需求<编号>完成后此处自动隐藏了相关过程上下文` 开头，
 * 摘要是 `树形任务流 · 需求<编号>完成后此处自动隐藏了相关过程上下文。`。
 *
 * @param event - 表层事件。
 * @returns 是现行折叠通告为 true。
 */
function isCurrentFoldNotice(event) {
  if (!isPluginNotice(event)) return false;
  const summary = event.data?.source?.summary;
  if (typeof summary === "string" && summary.includes(AUTO_FOLD_PHRASE)) return true;
  const text = textOfEvent(event);
  return text.startsWith(`${NOTICE_PREFIX}需求`) && text.includes(AUTO_FOLD_PHRASE);
}

/**
 * 这张通告是不是旧版折叠留下的通告。
 *
 * 旧版通告正文以 `tree_task消息：此处隐藏了` 开头、摘要带 `此处隐藏了`；它只用于识别
 * 「这段历史被旧算法折过、开头还留着没折的旧内容」。**不能当锚点**：旧算法从
 * create 返回之后起折，通告之前留着真人消息；现行算法若从旧通告之后接着折，那些旧
 * 真人消息会永远留在表层，越积越多，模型会把旧请求当成当前请求。
 *
 * @param event - 表层事件。
 * @returns 是旧版折叠通告为 true。
 */
function isLegacyFoldNotice(event) {
  if (!isPluginNotice(event) || isCurrentFoldNotice(event)) return false;
  const summary = event.data?.source?.summary;
  if (typeof summary === "string" && summary.includes("此处隐藏了")) return true;
  return textOfEvent(event).startsWith(`${NOTICE_PREFIX}此处隐藏了`);
}

/**
 * 旧版折叠之后的表层是不是「受污染历史」：折叠历史不干净，不能再从旧锚点往后接着折。
 *
 * 两种情形：
 *
 *   - 表层上还有任何旧版折叠通告（旧版从 create 返回之后起折，它之前的内容没被收走）；
 *   - 第一张折叠通告之前有系统提示词以外的内容（旧算法留下的开头残留）。
 *
 * 干净的新会话第一次折叠从下标 1 开始，第一张通告就落在下标 1、它之前只有系统提示词；
 * 此后每张通告都从这张通告之后接上，前提始终成立。受污染历史则必须从最前面重折一次，
 * 把旧通告与残留的旧内容一起收进新通告；收完后不变量恢复，后续需求继续按锚点接。
 *
 * @param session - 当前会话。
 * @param nodes - 表层节点。
 * @returns 受污染为 true。
 */
function hasContaminatedHistory(session, nodes) {
  let firstCurrent = -1;
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index]);
    if (isLegacyFoldNotice(event)) return true;
    if (firstCurrent === -1 && isCurrentFoldNotice(event)) firstCurrent = index;
  }
  if (firstCurrent === -1) return false;
  for (let before = 0; before < firstCurrent; before += 1) {
    if (session.eventAt(nodes[before])?.type !== "system/message") return true;
  }
  return false;
}

/**
 * 表层上有没有写着某条需求的现行折叠通告。
 *
 * 用于修复已被 0.3.27 折错的历史：它把需求自己的 create 收进了通告，之后想从最前面重折
 * 时找不到 create；只要通告确实写着这条需求，就说明是上一步折掉的，可以重折。
 *
 * @param session - 当前会话。
 * @param nodes - 表层节点。
 * @param requirementId - 需求编号。
 * @returns 有则为 true。
 */
function hasCurrentNoticeFor(session, nodes, requirementId) {
  const lead = foldLead(requirementId);
  return nodes.some((seq) => {
    const event = session.eventAt(seq);
    if (!isCurrentFoldNotice(event)) return false;
    const summary = event.data?.source?.summary;
    return textOfEvent(event).includes(lead) ||
      (typeof summary === "string" && summary.includes(lead));
  });
}

/**
 * `tree_task_requirement` 里算得上「把用户的话写进需求」的那几个动作。
 *
 * `archive` / `prerequisites` / `question` 不算：归档与设前置改的是关联，不是需求正文；
 * `question` 是"我还没看懂"，正好相反——那一段更不该被收走。
 */
const REQUIREMENT_WRITE_ACTIONS = new Set(["confirm", "update", "confirmChange"]);

/** 解析一次工具调用的实参；坏 JSON 返回 null。 */
function argsOf(call) {
  if (typeof call?.arguments !== "string") return null;
  try {
    const value = JSON.parse(call.arguments);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/**
 * 这条 assistant 消息里有没有「写需求」的调用。
 *
 * 这是 `docs/09` §7.2 那条前提的判据：区间里最晚的一条用户消息之后，必须有过一次写需求，
 * 那段过程才可以收。**它挡的是"忘了写"，挡不住"糊弄写"**——写进去的内容有没有真吸收，
 * 只有模型自己知道。
 *
 * @param event - 表层事件。
 * @returns 有写需求调用为 true。
 */
function isRequirementWriteCall(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (part?.type !== "tool-call") return false;
    if (part.name === "tree_task_create") return true;
    if (part.name !== "tree_task_requirement") return false;
    const args = argsOf(part);
    // 实参解析不出来就**不当**写入：宁可这次不折，也别把没吸收的过程收走。
    return args !== null && REQUIREMENT_WRITE_ACTIONS.has(String(args.action ?? ""));
  });
}

/**
 * 一次 `tree_task_done` 调用指向的节点 id。
 *
 * @param event - 表层事件。
 * @returns id；不是 done 调用或没给 id 时返回 null。
 */
function doneTargetId(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return null;
  const call = content.find((part) => part?.type === "tool-call" && part.name === "tree_task_done");
  if (call === undefined) return null;
  const args = argsOf(call);
  const id = typeof args?.id === "string" ? args.id.trim() : "";
  return id === "" ? null : id;
}

/**
 * 这次 done 是不是在完成一条**需求**（而不是任务）。
 *
 * 只有完成需求才收走整段：从上一张折叠通告之后（没有就从最前面）到这次 done 之前。
 *
 * @param event - 表层事件。
 * @param plan - 计划树（`null` 时一律当作不是需求完成）。
 * @returns 是需求完成返回它的编号，否则 null。
 */
function requirementDoneId(event, plan) {
  if (plan === null) return null;
  const id = doneTargetId(event);
  if (id === null) return null;
  return requirementOf(plan, id) === null ? null : id;
}

/** 从一次工具调用的参数里取它指向的文件路径；不是文件类调用就返回 null。 */
function filePathOf(call) {
  if (typeof call?.arguments !== "string") return null;
  let args;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return null;
  }
  const value = args?.file_path ?? args?.path;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * 被这次替换收走的那一段里，读过和写过哪些文件。
 *
 * 路径取自工具调用的 `file_path` / `path` 参数——界面列出文件变更用的是同一个来源。
 * 只认读写文件的工具：`pwsh` / `bash` 这类命令里碰过什么文件看不出来，不计入。
 *
 * @param session - 当前会话。
 * @param shadowed - 被收走的节点 seq，按位置顺序。
 * @returns `{ read, write }`，各是去重后的路径数组，按出现顺序。
 */
export function touchedFiles(session, shadowed) {
  const read = new Set();
  const write = new Set();
  for (const seq of shadowed) {
    const event = session.eventAt(seq);
    if (event?.type !== "assistant/message") continue;
    for (const part of event.data?.message?.content ?? []) {
      if (part?.type !== "tool-call") continue;
      const path = filePathOf(part);
      if (path === null) continue;
      if (WRITE_TOOLS.has(part.name)) write.add(path);
      else if (READ_TOOLS.has(part.name)) read.add(path);
    }
  }
  return { read: [...read], write: [...write] };
}

/**
 * 造一条汇总消息：它取代的是一段执行过程，携带的是"收走了什么"。
 *
 * 形态是 `notice` + `summary`：界面把它渲染成一行可读的说明，展开才是正文。
 * 刻意**不用** `snapshot`——那个形态是"运行时上下文快照"的专属标签，
 * 借用它会让任务汇总在界面上冒充系统提示词/运行环境快照。
 *
 * source 走 {@link pluginSource}：**必须是生产者自有的 kind**，否则 v4 会话
 * 会拒绝这条消息（见 `PLUGIN_SOURCE_KIND` 的说明）。
 */
export function summaryMessage(id, text, summary) {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
    source: pluginSource(summary),
  };
}

/**
 * 汇总消息的正文：先是「需求R1完成后此处自动隐藏了相关过程上下文。」这句提示，
 * 后面附上那一段里修改或生成了哪些文件、那一段里写过或改过的笔记（没有就不列）。
 *
 * 文件列表是给后面用的：过程收走了，"这活改过哪些文件"得留下，否则模型要从头再找一遍。
 * 只列**写入**的文件：读取过的文件在后续任务里通常还要再读一次，列出来只是噪音。
 *
 * 笔记按 `notes.js` 的固定格式逐行带出（`· 名字 (r修订号)：正文`）：需求完成折叠时会把
 * 区间里已有的旧折叠通告（如旧版任务级留下的）一起收走，靠这个格式把其中的笔记捡回来，
 * 所以格式不能改。
 *
 * 任务与需求的提示不由通告携带——那些由工具返回负责。
 *
 * @param requirementId - 这次完成的需求编号，写进提示里。
 * @param files - `touchedFiles()` 的结果。
 * @param notes - 这个区间里写过或改过的笔记（`{ key, rev, text }`）。
 * @returns 正文文本，可能多行。
 */
function renderSummary(requirementId, files, notes) {
  const lines = [`${NOTICE_PREFIX}${foldLead(requirementId)}。`];
  if (files.write.length > 0) {
    lines.push("其中修改或生成了文件：");
    lines.push(...files.write);
  }
  const noteLines = renderNoteLines(notes ?? []);
  if (noteLines !== "") {
    lines.push("这段里写过或改过的笔记：");
    lines.push(noteLines);
  }
  return lines.join("\n");
}

/**
 * 一条事件的文本正文（通告正文从这里捡笔记）。
 *
 * @param event - 表层上的事件。
 * @returns 正文；取不到时是空串。
 */
function textOfEvent(event) {
  const message = event?.data?.message ?? event?.data;
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.map((block) => block?.text ?? "").join("\n");
}

/**
 * 这个折叠区间里写过或改过的笔记。
 *
 * 两个来源合起来：
 *
 *   - 区间里现存的笔记：`seq` 落在 `(区间起点, 区间终点]` 内；
 *   - 区间里旧折叠通告正文里捡回来的笔记——需求完成时会把区间里的旧通告一起收走，
 *     其中的笔记不能跟着消失。作为锚点的上一张折叠通告不在区间里，它的笔记原样留在那里。
 *
 * 同名笔记取修订号大的那份：上下文里同时出现两版时，以新值为准。
 *
 * @param store - 状态读写；没有 `readNotes` 时（单元测试的简化 store）当没有笔记。
 * @param session - 当前会话。
 * @param range - `foldRange()` 的结果。
 * @returns 笔记数组，按写入顺序。
 */
function collectNotes(store, session, range) {
  if (store === null || typeof store?.readNotes !== "function") return [];
  const state = store.readNotes(session.id);
  const from = session.surface.nodes[range.from];
  const to = session.surface.nodes[range.to];
  const rows = new Map();
  const remember = (note) => {
    const previous = rows.get(note.key);
    if (previous === undefined || note.rev >= previous.rev) rows.set(note.key, note);
  };
  for (const seq of range.shadowed) {
    const event = session.eventAt(seq);
    if (!isPluginNotice(event)) continue;
    for (const note of parseNoteLines(textOfEvent(event))) remember(note);
  }
  for (const note of notesInRange(state, from, to)) remember(note);
  return [...rows.values()];
}

/**
 * 汇总消息的一行摘要（**不含统一前缀**——前缀由 `pluginSource` 加）：直接写
 * `需求<编号>完成后此处自动隐藏了相关过程上下文。`，不再报收走的条数或文件数。
 *
 * @param requirementId - 这次完成的需求编号。
 * @returns 一行摘要。
 */
function summaryLine(requirementId) {
  return `${foldLead(requirementId)}。`;
}

/** 这条 assistant 消息里有没有**新建需求**的那次 `tree_task_create`。 */
function isCreateCall(event) {
  return toolNamesOf(event).includes("tree_task_create");
}

/**
 * 找这一次要折叠的区间。
 *
 * 只看末尾最近的一次 `tree_task_done`：
 *
 *   - 它完成的是任务：**不折叠**，返回 null；
 *   - 它完成的是需求：先找到这条需求**自己的**那次 `tree_task_create`（按 create 返回里写的
 *     需求编号认），把它当作「需求开始记录」的位置；再从它之前往前找最近的一张折叠通告，
 *     新折叠从那张通告**之后**开始；找不到折叠通告，就从最前面（系统提示词之后）开始。
 *     终点是这次 `done` 调用之前；上一张折叠通告留在原位，不并入新通告；
 *   - 自己的 create 已经不在表层上（比如它的第一次折叠已把 create 收走，或已被别的折叠
 *     收走）：正常历史下**不折**，这样折完不会重复折，也不会认错需求从哪儿开始记录；
 *     唯一的例外是受污染历史（见 `hasContaminatedHistory`）且表层上已有写着这条需求的
 *     现行通告——那是 0.3.27 把旧历史接着折时留下的，从最前面重折一次完成修复。
 *
 * `create`、`start` 与任务的 `done` 都不触发折叠。不设条数阈值，也不跳过区间里已有的
 * 旧折叠通告（如旧版任务级留下的）——它们是这段过程的一部分，连同其中的笔记一起收成一条。
 *
 * @param session - 当前会话。
 * @param plan - 计划树，只用来认出 `done` 指向的是不是一条需求。
 * @param cursors - 保留参数，当前不参与区间计算。
 * @returns `{ from, to, shadowed, trigger, requirementId }`；这一轮不该折时返回 null。
 */
export function foldRange(session, plan = null, cursors = null) {
  const nodes = session.surface?.nodes ?? [];
  if (typeof session.eventAt !== "function" || nodes.length === 0) return null;

  // 终点：末尾最近的一次 done。start 只记录位置，不触发折叠。
  let endIdx = -1;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (isDoneCall(session.eventAt(nodes[index]))) {
      endIdx = index;
      break;
    }
  }
  if (endIdx === -1) return null;

  // 只有完成需求才折叠；完成任务的过程都原样保留。
  const requirementId = requirementDoneId(session.eventAt(nodes[endIdx]), plan);
  if (requirementId === null) return null;

  const ownCreateIdx = findCreateIdx(session, nodes, endIdx, requirementId);
  const contaminated = hasContaminatedHistory(session, nodes);
  if (ownCreateIdx === -1) {
    if (!contaminated || !hasCurrentNoticeFor(session, nodes, requirementId)) return null;
    return buildRange(session, nodes, -1, endIdx, requirementId, true);
  }
  const anchorIdx = contaminated ? -1 : findPreviousFoldIdx(session, nodes, ownCreateIdx);
  return buildRange(session, nodes, anchorIdx, endIdx, requirementId, contaminated);
}

/**
 * 找一条需求自己的那次 `tree_task_create`。
 *
 * 只认「调用 + 紧跟的返回」成对出现、且返回里写的需求编号对得上的那一对；表层上找不到
 * 就返回 -1，调用方据此放弃这次折叠。
 *
 * @param session - 当前会话。
 * @param nodes - 表层节点。
 * @param endIdx - 这次 done 的下标，只在它之前找。
 * @param requirementId - 这次完成的需求编号。
 * @returns create 调用的下标；找不到为 -1。
 */
function findCreateIdx(session, nodes, endIdx, requirementId) {
  for (let index = endIdx - 1; index >= 0; index -= 1) {
    const event = session.eventAt(nodes[index]);
    if (!isCreateCall(event)) continue;
    const result = index + 1 < endIdx ? session.eventAt(nodes[index + 1]) : null;
    if (createdRequirementId(event, result) === requirementId) return index;
  }
  return -1;
}

/**
 * 找需求开始记录之前最近的一张现行折叠通告。
 *
 * 只在这条需求自己的 create 调用之前找，锚点必须是真正的折叠通告——恢复续行、
 * 中断拉起、压缩提醒等其他插件通知不算发生折叠的位置；旧版折叠通告也不算，旧历史
 * 由 `hasContaminatedHistory` 判定后从最前面重折，不在这里接着旧通告继续。
 *
 * @param session - 当前会话。
 * @param nodes - 表层节点。
 * @param createIdx - 这条需求自己的 create 调用下标。
 * @returns 上一张折叠通告的下标；此前没折叠过为 -1。
 */
function findPreviousFoldIdx(session, nodes, createIdx) {
  for (let index = createIdx - 1; index >= 0; index -= 1) {
    if (isCurrentFoldNotice(session.eventAt(nodes[index]))) return index;
  }
  return -1;
}

/**
 * 从锚点算出要收的区间。
 *
 * @param session - 当前会话。
 * @param nodes - 表层节点。
 * @param anchorIdx - 上一张折叠通告的下标；此前没折叠过为 -1。
 * @param endIdx - 完成需求那次 done 的下标。
 * @param requirementId - 这次完成的需求编号。
 * @param repair - 是不是修复受污染历史的从最前面重折。
 * @returns 区间或 null。
 */
function buildRange(session, nodes, anchorIdx, endIdx, requirementId, repair = false) {
  // 上一张折叠通告留在原位，区间从它之后开始；此前没折叠过就从最前面开始。
  // 节点 0 是系统提示词，受 DSH 的重写保护，不能进替换区间，所以从下标 1 起。
  const from = anchorIdx === -1 ? 1 : anchorIdx + 1;
  const to = endIdx - 1;
  if (from > to) return null;

  // 区间里只剩插件通知时，没有可收的内容，什么都不做。
  // 工具调用与返回也算过程：一条需求可能全程只有工具调用、没有正文。
  let hasContent = false;
  for (let index = from; index <= to; index += 1) {
    const event = session.eventAt(nodes[index]);
    if (isPluginNotice(event)) continue;
    hasContent = true;
    break;
  }
  if (!hasContent) return null;

  return {
    from,
    to,
    endIdx,
    requirementId,
    trigger: "done",
    repair,
    shadowed: nodes.slice(from, to + 1),
  };
}
/**
 * 一次工具调用的编号（`tool-call` 的 `id`）；不是工具调用或没给编号时返回 null。
 *
 * @param event - 表层事件。
 * @returns 调用编号或 null。
 */
function toolCallId(event) {
  const content = event?.data?.message?.content;
  if (!Array.isArray(content)) return null;
  const call = content.find((part) => part?.type === "tool-call");
  const id = typeof call?.id === "string" ? call.id.trim() : "";
  return id === "" ? null : id;
}

/**
 * 一次 `tree_task_create` 建出来的需求编号。
 *
 * 从它自己的返回里读：正文以 `已记下需求草稿 <编号>` 开头。读不出来返回 null——
 * 那种 create 不归任何一次需求级折叠认领，宁可少收一段，也不能把别人的 create 收走。
 *
 * @param call - `tree_task_create` 的调用事件。
 * @param result - 跟在它后面的那条 `tool/result` 事件。
 * @returns 需求编号或 null。
 */
function createdRequirementId(call, result) {
  const callPart = call?.data?.message?.content?.find(
    (part) => part?.type === "tool-call" && part.name === "tree_task_create",
  );
  if (callPart === undefined || typeof callPart.id !== "string") return null;

  const message = result?.data?.message;
  if (message === undefined || message === null) return null;
  const content = message.content;
  if (!Array.isArray(content)) return null;

  // 真实会话里工具结果是 `role: "tool"` 的消息：调用编号在 message 上，正文是普通的
  // `text` 块。**不是**包在 `tool-result` 块里的——那是早先自检假事件编出来的形状，
  // 照着它写会让需求级折叠在生产里永远找不到自己的 create（0.3.23 就是这样）。
  if (typeof message.toolCallId === "string" && message.toolCallId !== callPart.id) return null;

  let text = "";
  for (const part of content) {
    if (part?.type === "tool-result") {
      if (part.toolCallId === callPart.id) {
        text += (part.content ?? []).map((block) => block?.text ?? "").join("");
      }
      continue;
    }
    if (part?.type === "text") text += String(part.text ?? "");
  }

  const match = /已记下需求草稿\s*([A-Za-z]*\d+)/u.exec(text);
  return match === null ? null : match[1];
}

/**
 * 这一次折叠会不会被「用户的话还没写进需求」挡住。
 *
 * 判据（`docs/09` §7.2）：区间里**最晚的那条用户消息之后**必须有过一次写需求。
 * 一次写需求盖住它之前的所有用户消息，所以只比最晚那一条就够。
 *
 * @param session - 当前会话。
 * @param range - `foldRange()` 的结果。
 * @returns `{ seq }`（被挡住时）或 null。
 */
export function foldBlockReason(session, range) {
  const nodes = session.surface.nodes;

  // 从后往前找区间里最晚的一条真人消息。
  let humanSeq = null;
  for (let index = range.to; index >= range.from; index -= 1) {
    if (isHumanMessage(session.eventAt(nodes[index]))) {
      humanSeq = nodes[index];
      break;
    }
  }
  if (humanSeq === null) return null;

  for (let index = range.from; index < range.endIdx; index += 1) {
    if (nodes[index] <= humanSeq) continue;
    if (isRequirementWriteCall(session.eventAt(nodes[index]))) return null;
  }
  return { seq: humanSeq };
}

/**
 * 给调用方看的一眼预览：这一次会不会折、被挡的话是哪一条用户消息。
 *
 * `tree_task_done` 完成需求时用它说明「这段为什么没收走」。
 *
 * @param session - 当前会话。
 * @param plan - 计划树。
 * @param cursors - 保留参数，当前不参与区间计算。
 * @returns `{ folds, blocked, requirementId, trigger }`。
 */
export function previewFold(session, plan, cursors = null) {
  const range = foldRange(session, plan, cursors);
  if (range === null) return { folds: false, blocked: null, requirementId: null, trigger: null };
  return {
    folds: true,
    blocked: range.repair ? null : foldBlockReason(session, range),
    requirementId: range.requirementId,
    trigger: range.trigger,
  };
}

/**
 * 折一次：把上一张折叠通告之后到这次需求 done 之前的过程收走（此前没折叠过就从头收），
 * 换成一条说明收走了什么的短消息。
 *
 * 一轮最多折一次——折完这一段就已经不在上下文里了。
 *
 * @param ctx - 挂载本行的 Cordis 上下文，只用来记日志。
 * @param session - 当前会话。
 * @param plan - 计划树，用来认出「这次完成的是不是一条需求」并拼出活跃需求指针。
 * @param store - 状态读写（笔记要跟着通告走）。
 * @param cursors - 游标；给了就把这次折叠成功的位置记进 `foldedAt`。
 * @returns 是否真的替换了内容。
 */
export function foldOnce(ctx, session, plan = null, store = null, cursors = null) {
  const range = foldRange(session, plan, cursors);
  if (range === null) return false;

  // 用户的话还没写进需求：整段不折（`docs/09` §7.2）。不说出来，模型就永远不知道该先写需求。
  // 修复受污染旧历史例外：区间里的旧真人消息都是旧折叠留下的、已经处理过的内容，
  // 它们所在的旧过程本身不是现行写入检查能证明的，必须允许连同旧通告一起收走。
  if (!range.repair && foldBlockReason(session, range) !== null) return false;

  const nodes = session.surface.nodes;
  const files = touchedFiles(session, range.shadowed);
  const notes = collectNotes(store, session, range);
  try {
    session.append(
      "user/message",
      summaryMessage(
        foldId(),
        renderSummary(range.requirementId, files, notes),
        summaryLine(range.requirementId),
      ),
      {
        surfaceOp: { op: "replace", startSeq: nodes[range.from], endSeq: nodes[range.to] },
        sourceEventSeqs: range.shadowed,
      },
    );
    // 这次折叠成功的位置 = 刚插进去的那条通告。
    if (cursors !== null && typeof cursors === "object") {
      const notice = session.surface?.nodes?.[range.from];
      if (notice !== undefined) cursors.foldedAt = notice;
    }
    return true;
  } catch (error) {
    // 注入失败不能拖垮会话，原区间原样留着，下一轮还有机会。
    ctx.logger?.warn?.(`dsh-tree-task-flow: 折叠失败，保留原区间：${String(error?.message ?? error)}`);
    return false;
  }
}

/**
 * 把两层游标对齐到当前的节点路径。
 *
 * 游标**不参与折叠区间的计算**（那由 `foldRange` 在表层上现算），它只记"这一层走到
 * 哪儿了"，给界面和排查用。一层的 key 变了（换节点了）就重建这个槽，游标落在
 * **进入这一层那一刻的末尾节点**上。
 *
 * 上层重建会顺带重建下层：上层一换，下层的边界就已经并进上层了。
 *
 * @param session - 当前会话。
 * @param cursors - `store.readSurfaces()` 读出来的游标对象，**就地修改**。
 * @param active - `activePath(plan)` 的结果；`null` 表示整棵树已结束。
 * @returns 是否有改动（调用方据此决定要不要写盘）。
 */
export function syncCursors(session, cursors, active) {
  const tail = tailSeq(session);
  let changed = false;
  let outerRebuilt = false;

  for (const level of LEVELS) {
    const key = active?.[level]?.id ?? null;
    const slot = cursors[level] ?? null;
    // `Object.hasOwn` 同时挡住旧格式留下的槽：那种槽没有 cursor 字段，
    // 直接当成没对齐、重建一次就好，不必迁移磁盘上的文件。
    const aligned =
      slot !== null && key !== null && slot.key === key && Object.hasOwn(slot, "cursor");
    if (aligned && !outerRebuilt) continue;

    // 外层一旦重建（或清空），内层的边界就已经并进外层了，无论 key 是否相同都要重来。
    outerRebuilt = true;
    if (key === null) {
      if (slot !== null) {
        cursors[level] = null;
        changed = true;
      }
      continue;
    }
    cursors[level] = { key, cursor: tail };
    changed = true;
  }

  return changed;
}

/**
 * 注册折叠。
 *
 * @param ctx - 挂载本行的 Cordis 上下文。
 * @param options - `{ store }`。
 */
export function registerRegion(ctx, { store }) {
  ctx.on("agent/pre-step", async (payload, next) => {
    // 先让其余监听器跑完，此时本步的一切决定都已落定。
    const decision = await next();
    if (decision?.kind === "reject" || payload?.signal?.aborted) return decision;

    const session = payload?.agent?.session;
    if (session === undefined) return decision;

    const sessionId = session.id;
    const plan = store.readPlan(sessionId);
    if (plan === null) return decision;

    // 折叠只看表层：只有完成需求时才折，把上一张折叠通告之后到这次 done 之前的过程收走。
    const cursors = store.readSurfaces(sessionId);
    let changed = foldOnce(ctx, session, plan, store, cursors);

    // 两层游标照旧维护，它是给界面看的，不参与上面那次判断。
    if (syncCursors(session, cursors, activePath(plan))) changed = true;

    if (changed) {
      cursors.sessionId = sessionId;
      cursors.updatedAt = Date.now();
      store.writeSurfaces(sessionId, cursors);
    }
    return decision;
  });
}
