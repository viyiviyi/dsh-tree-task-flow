/**
 * region.js 的折叠行为自测。
 *
 * 钉住的规则：
 *
 *   - 完成任务，或者只调用 `create` / `start` / `plan`：一律不折叠，表层一个节点都不动；
 *   - 完成需求：先找到这条需求自己的 `create` 确定「开始记录」的位置，再找它之前最近的一张
 *     折叠通告；新折叠从那张通告之后开始，到这次 `done` 的调用之前为止；此前没折叠过就
 *     从最前面（系统提示词之后）开始收起；
 *   - 上一张现行折叠通告留在原位、不并入新通告；区间内夹着的旧版折叠通告随区间一起收走，
 *     其中的笔记捡回来；
 *   - 折叠提示是「需求<编号>完成后此处自动隐藏了相关过程上下文。」（正文带
 *     `tree_task消息：` 抬头，界面摘要带 `树形任务流 · ` 前缀），不再报条数或文件数；
 *     只有现行通告能当锚点；恢复续行、中断拉起、压缩提醒等插件通知不算；
 *   - 旧版折叠通告不能当锚点。表层还留着旧版通告、或第一张折叠通告之前有系统提示词
 *     以外的内容，都算受污染的旧历史：从最前面重折一次，把旧通告与残留的旧真人消息
 *     一起收走；修好后后续需求再按「上一张现行通告之后」接着折。已受 0.3.27 影响的
 *     会话（自己的 create 已被收走、但表层还留着写着本需求的现行通告）也能这样修复；
 *   - 中间夹着真人消息且其后没有写进需求：整段不折；
 *   - 区间为空或只剩插件通知：什么都不注入。
 *
 * 假 session 忠实复刻 DSH 的三条硬规则，否则测出来的东西不算数：
 *
 *   1. `replace` 用 `nodes.splice(startIdx, count, seq)` —— **保持位置**，
 *      所以 surface 的 seq 不递增。
 *   2. 起止 seq 必须都能在 surface 上按 `indexOf` 找到，且都在本次事件之前。
 *   3. `sourceEventSeqs` 必须覆盖每一个被遮蔽的 surface 节点，少一个就抛。
 *
 * 跑：node verify-region.mjs
 */

import { foldOnce, foldRange, previewFold, registerRegion, touchedFiles } from "./lib/region.js";

let pass = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(detail ? `${name} — ${detail}` : name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const warnings = [];
const ctx = { logger: { warn: (...parts) => warnings.push(parts.join(" ")) } };

/** 假 session：位置顺序的 surface + 与 DSH 一致的校验。 */
function makeSession(id = "session-test") {
  const events = [];
  const nodes = [];
  let next = 0;

  function append(type, data, opts) {
    const o = opts ?? {};
    const seq = next;
    next += 1;
    const op = o.surfaceOp;

    if (op === undefined) {
      events[seq] = { type, data };
      return { seq, type, data };
    }
    if (op === "append") {
      nodes.push(seq);
    } else {
      if (op.startSeq >= seq || op.endSeq >= seq) {
        throw new Error(`startSeq/endSeq must reference earlier events (seq ${seq})`);
      }
      const startIdx = nodes.indexOf(op.startSeq);
      if (startIdx === -1) throw new Error(`start seq ${op.startSeq} not found in surface`);
      const endIdx = nodes.indexOf(op.endSeq);
      if (endIdx === -1) throw new Error(`end seq ${op.endSeq} not found in surface`);
      if (startIdx > endIdx) throw new Error(`start ${op.startSeq} (index ${startIdx}) is after end ${op.endSeq} (index ${endIdx})`);
      const shadowed = nodes.slice(startIdx, endIdx + 1);
      const sources = new Set(o.sourceEventSeqs ?? []);
      const missing = shadowed.filter((s) => !sources.has(s));
      if (missing.length > 0) {
        throw new Error(`sourceEventSeqs must include every shadowed surface node; missing ${missing.join(", ")}`);
      }
      nodes.splice(startIdx, endIdx - startIdx + 1, seq);
    }
    events[seq] = { type, data, surfaceOp: op, sourceEventSeqs: o.sourceEventSeqs };
    return { seq, type, data };
  }

  return {
    id,
    get surface() {
      return { nodes: [...nodes] };
    },
    eventAt(seq) {
      return events[seq];
    },
    append,
    /** 测试用：当前 surface 的 seq（位置顺序）。 */
    live: () => [...nodes],
  };
}

function textOf(event) {
  if (!event) return "";
  const d = event.data ?? {};
  const message = d.message ?? d;
  return (message.content ?? []).map((block) => block.text ?? "").join("");
}

/** 模拟一段执行过程：assistant 消息 + 工具结果。 */
function work(session, rounds) {
  for (let index = 0; index < rounds; index += 1) {
    session.append("assistant/message", { message: { content: [{ type: "text", text: `执行第 ${index} 轮` }] } }, { surfaceOp: "append" });
    session.append("tool/result", { message: { content: [{ type: "text", text: `工具结果 ${index}` }] } }, { surfaceOp: "append" });
  }
}

/** 模拟一次工具调用：assistant/message（tool-call）+ tool/result。 */
function toolCall(session, name, args, id, resultText) {
  const call = session.append(
    "assistant/message",
    { message: { content: [{ type: "tool-call", id, name, arguments: JSON.stringify(args ?? {}) }] } },
    { surfaceOp: "append" },
  ).seq;
  const result = session.append(
    "tool/result",
    // 真实会话里的工具结果：调用编号在 message 上，正文是 text 块（不是 tool-result 包一层）。
    { message: { role: "tool", toolCallId: id, content: [{ type: "text", text: resultText ?? `${name} 的返回` }] } },
    { surfaceOp: "append" },
  ).seq;
  return { call, result };
}

/** 常用调用。 */
const create = (session, id, requirement = "R1") =>
  toolCall(session, "tree_task_create", { title: "需求" }, id, `已记下需求草稿 ${requirement}。`);
const start = (session, id, requirement = "R1") => toolCall(session, "tree_task_start", { id: requirement }, id);
const plan = (session, id, parentId = "R1") => toolCall(session, "tree_task_plan", { parentId }, id);
const doneFor = (session, nodeId, id) => toolCall(session, "tree_task_done", { id: nodeId, result: "结果" }, id);
const writeRequirement = (session, action, id, requirement = "R1") =>
  toolCall(session, "tree_task_requirement", { id: requirement, action }, id);

/** 模拟一次文件类工具调用。 */
function fileCall(session, tool, path, id) {
  return toolCall(session, tool, { file_path: path }, id);
}

/** 真人发言。 */
function humanSay(session, text) {
  return session.append(
    "user/message",
    { content: [{ type: "text", text }], source: { kind: "user" } },
    { surfaceOp: "append" },
  ).seq;
}

/** 系统提示词 + 一条真人消息：真实会话的开头。返回那条真人消息的 seq。 */
function boot(session) {
  session.append("system/message", { message: { content: [{ type: "text", text: "系统提示词" }] } }, { surfaceOp: "append" });
  return humanSay(session, "帮我做件事");
}

/** 系统提示词（不带真人消息）。 */
function systemOnly(session) {
  session.append("system/message", { message: { content: [{ type: "text", text: "系统提示词" }] } }, { surfaceOp: "append" });
}

/** 模拟其他插件通知（不是折叠计数通告）。 */
function otherNotice(session, label, text, id) {
  return session.append(
    "user/message",
    {
      id: id ?? `tt-other-${label}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "plugin:dsh-tree-task-flow", form: "notice", summary: `树形任务流 · ${label}` },
    },
    { surfaceOp: "append" },
  ).seq;
}

/** 模拟旧版折叠留下的通告（旧文案、旧摘要）。 */
function legacyNotice(session, count, id) {
  return session.append(
    "user/message",
    {
      id: id ?? `tt-fold-legacy-${count}`,
      role: "user",
      content: [{ type: "text", text: `tree_task消息：此处隐藏了${count}条过程上下文。` }],
      source: { kind: "plugin:dsh-tree-task-flow", form: "notice", summary: `树形任务流 · 此处隐藏了${count}条过程上下文` },
    },
    { surfaceOp: "append" },
  ).seq;
}

/** 模拟现行插件留下的折叠通告（只用于构造已有历史，不经过 foldOnce）。 */
function currentNotice(session, requirementId, id) {
  return session.append(
    "user/message",
    {
      id: id ?? `tt-fold-current-${requirementId}`,
      role: "user",
      content: [{ type: "text", text: noticeText(requirementId) }],
      source: { kind: "plugin:dsh-tree-task-flow", form: "notice", summary: noticeSummary(requirementId) },
    },
    { surfaceOp: "append" },
  ).seq;
}

/** 折叠提示的那句话（不含抬头、前缀与句号）。 */
const foldLead = (requirementId) => `需求${requirementId}完成后此处自动隐藏了相关过程上下文`;
/** 注入上下文里的通告正文首行。 */
const noticeText = (requirementId) => `tree_task消息：${foldLead(requirementId)}。`;
/** 界面上那一行摘要。 */
const noticeSummary = (requirementId) => `树形任务流 · ${foldLead(requirementId)}。`;
/** 一条事件是不是现行折叠通告。 */
const isNewFoldNotice = (event) => {
  if (event?.type !== "user/message") return false;
  const text = textOf(event);
  return text.startsWith("tree_task消息：需求") && text.includes("完成后此处自动隐藏了相关过程上下文");
};

/** surface 上的折叠通告。 */
function countNotices(session) {
  return session.live().filter((seq) => isNewFoldNotice(session.eventAt(seq))).length;
}

function noticesOf(session) {
  return session.live()
    .map((seq) => ({ seq, text: textOf(session.eventAt(seq)), summary: session.eventAt(seq)?.data?.source?.summary }))
    .filter((item) => isNewFoldNotice(session.eventAt(item.seq)));
}

function lastNotice(session) {
  const items = noticesOf(session);
  return items.length === 0 ? null : items[items.length - 1];
}

/** 一条需求的最小形状。 */
function planWith(id = "R1", status = "pending") {
  return { version: 3, goals: [{ id, title: "甲", status, archived: false, prerequisites: [], versions: [], tasks: [] }] };
}

/** 假 store：只提供笔记表。 */
function storeWithNotes(items = []) {
  return { readNotes: () => ({ version: 1, items, updatedAt: null }) };
}

const before = (session) => JSON.stringify(session.live());

// ---------------------------------------------------------------- 场景 1

console.log("\n场景 1 · 完成任务：过程再长也不折叠");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  const s = start(session, "s1");
  work(session, 5);
  const p = plan(session, "p1");
  work(session, 20);
  work(session, 20);
  const task = doneFor(session, "t-1", "d-task");
  const snap = before(session);

  check("完成任务后：foldRange 返回 null", foldRange(session, planWith()) === null, JSON.stringify(foldRange(session, planWith())));
  check("完成任务后：previewFold 报不折叠", previewFold(session, planWith()).folds === false);
  check("foldOnce 不折、表层一个节点都不动",
    foldOnce(ctx, session, planWith(), storeWithNotes()) === false && before(session) === snap,
    `surface = ${before(session)}`);
  check("create / start / plan / 任务 done 的调用与返回全都还在",
    [c, s, p, task].every((each) => session.live().includes(each.call) && session.live().includes(each.result)),
    `surface = ${before(session)}`);
  check("没有抛异常、没有 warn", warnings.length === 0, JSON.stringify(warnings));
}

// ---------------------------------------------------------------- 场景 2

console.log("\n场景 2 · 还没完成需求：create / start / plan 都不触发折叠");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 4);
  check("create 之后：不折", foldRange(session, planWith()) === null && foldOnce(ctx, session, planWith()) === false);
  const s = start(session, "s1");
  work(session, 10);
  check("start 之后：不折", foldRange(session, planWith()) === null && foldOnce(ctx, session, planWith()) === false);
  const p = plan(session, "p1");
  work(session, 10);
  check("plan 之后：不折", foldRange(session, planWith()) === null && foldOnce(ctx, session, planWith()) === false);
  check("create / start / plan 的调用与返回都在，一条通告都没有",
    [c, s, p].every((each) => session.live().includes(each.call) && session.live().includes(each.result)) && countNotices(session) === 0);
}

// ---------------------------------------------------------------- 场景 3

console.log("\n场景 3 · 首次完成需求：没有折叠通告，从最前面（系统提示词之后）收到这次 done 之前");
{
  const session = makeSession();
  const u1 = boot(session);
  const c = create(session, "c1");
  work(session, 2);
  const s = start(session, "s1");
  work(session, 4);
  const p = plan(session, "p1");
  work(session, 4);
  const task = doneFor(session, "t-1", "d-task");
  work(session, 2);
  const d = doneFor(session, "R1", "d-req");
  const live = session.live();

  const range = foldRange(session, planWith());
  check("区间从最前面开始：系统提示词之后的下标 1",
    range !== null && range.from === 1, `range=${JSON.stringify(range)}`);
  check("区间到需求 done 的调用之前结束",
    range !== null && range.to === live.indexOf(d.call) - 1, `range=${JSON.stringify(range)}`);
  check("区间里包含真人消息、create、start、plan、任务 done 的调用与返回",
    range !== null &&
      [u1, c.call, c.result, s.call, s.result, p.call, p.result, task.call, task.result]
        .every((seq) => range.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range?.shadowed)}`);
  check("区间不含系统提示词，也不含需求 done 的调用与返回",
    range !== null && ![0, d.call, d.result].some((seq) => range.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range?.shadowed)}`);
  check("预览认出这是一次需求完成折叠",
    previewFold(session, planWith()).folds === true &&
      previewFold(session, planWith()).requirementId === "R1" &&
      previewFold(session, planWith()).trigger === "done");

  const expectedHidden = range.shadowed.length;
  const cursors = {};
  check("foldOnce 折成功", foldOnce(ctx, session, planWith(), storeWithNotes(), cursors) === true);
  const notice = lastNotice(session);
  check(`从最前面的整段 ${expectedHidden} 条收成一条通告`,
    notice !== null && notice.text === noticeText("R1"),
    JSON.stringify(notice?.text));
  check("通告摘要写的是「树形任务流 · 需求R1完成后此处自动隐藏了相关过程上下文。」",
    notice !== null && notice.summary === noticeSummary("R1"), JSON.stringify(notice?.summary));
  check("上下文只剩系统提示词、通告、需求 done 的调用与返回",
    before(session) === JSON.stringify([0, notice.seq, d.call, d.result]), before(session));
  check("create 已随第一次折叠收走，需求 done 的调用返回还在",
    session.live().includes(d.call) && session.live().includes(d.result) &&
      !session.live().includes(c.call) && !session.live().includes(c.result));
  check("真人消息、start、plan、任务 done 都被收走",
    [u1, s, p, task].every((each) => !session.live().includes(typeof each === "number" ? each : each.call) &&
      !session.live().includes(typeof each === "number" ? each : each.result)));
  check("游标记下的是刚插入的通告", cursors.foldedAt === notice.seq, JSON.stringify(cursors));
  check("只有一条通告", countNotices(session) === 1);
}

// ---------------------------------------------------------------- 场景 4

console.log("\n场景 4 · 需求折完之后不再重复折，之后的过程也不再折");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 8);
  const d = doneFor(session, "R1", "d1");
  check("第一次：没有上一张通告，从最前面收起", foldOnce(ctx, session, planWith(), storeWithNotes()) === true);
  const notice = lastNotice(session);
  const snap = before(session);

  check("紧接着算区间：自己的 create 已收走，返回 null", foldRange(session, planWith()) === null);
  check("再折一次不折、不插第二条通告、表层不变",
    foldOnce(ctx, session, planWith(), storeWithNotes()) === false && countNotices(session) === 1 && before(session) === snap,
    before(session));

  work(session, 6);
  check("需求完成后又干活（没有新的 done）：仍然不折",
    foldOnce(ctx, session, planWith(), storeWithNotes()) === false && countNotices(session) === 1,
    before(session));
  const t = doneFor(session, "t-next", "d-task");
  check("之后的任务 done 也不折",
    foldRange(session, planWith()) === null && foldOnce(ctx, session, planWith(), storeWithNotes()) === false,
    `range=${JSON.stringify(foldRange(session, planWith()))}`);
  check("需求 done、后一段过程与任务 done 都还在，通告仍只有一条",
    [d, t].every((each) => session.live().includes(each.call) && session.live().includes(each.result)) &&
      session.live().includes(t.call) && countNotices(session) === 1 &&
      !session.live().includes(c.call),
    before(session));
  check("原来的通告与正文都没变", notice !== null && noticesOf(session).length === 1 && lastNotice(session).text === notice.text);
}

// ---------------------------------------------------------------- 场景 5

console.log("\n场景 5 · 连续完成多条需求：上一张通告保留，新折叠从最近一张通告之后开始");
{
  const session = makeSession();
  boot(session);
  const c1 = create(session, "c1", "R1");
  fileCall(session, "write", "C:/w/r1.js", "w-r1");
  work(session, 2);
  const d1 = doneFor(session, "R1", "d-r1");
  check("R1 首次折成功", foldOnce(ctx, session, planWith("R1", "done"), storeWithNotes()) === true);
  const n1 = lastNotice(session);
  const afterR1 = before(session);
  check("R1 折完后：系统提示词、通告、R1 done 的调用与返回",
    session.live().length === 4 && n1 !== null && n1.text.includes("C:/w/r1.js"), afterR1);
  check("R1 的通告里含 R1 写的文件", n1 !== null && n1.text.includes("C:/w/r1.js") && !n1.text.includes("r2.js"), JSON.stringify(n1?.text));

  // R2：真人消息、create、start、文件写入、任务 done 都要进这次折叠；R1 的 done 调用返回也在上一张通告之后。
  const u2 = humanSay(session, "第二个需求");
  const c2 = create(session, "c2", "R2");
  work(session, 2);
  const s2 = start(session, "s2", "R2");
  fileCall(session, "write", "C:/w/r2.js", "w-r2");
  const p2 = plan(session, "p2", "R2");
  work(session, 4);
  const t2 = doneFor(session, "t-2", "d-t2");
  work(session, 2);
  const d2 = doneFor(session, "R2", "d-r2");
  const live2 = session.live();

  const range2 = foldRange(session, planWith("R2", "done"));
  check("第二条需求：起点是上一张通告（N1）之后",
    range2 !== null && range2.from === live2.indexOf(n1.seq) + 1, `range=${JSON.stringify(range2)}`);
  check("第二条需求：终点是这次 done 的调用之前",
    range2 !== null && range2.to === live2.indexOf(d2.call) - 1, `range=${JSON.stringify(range2)}`);
  check("区间包含 R1 的 done 调用返回、新真人消息、create、start、plan、任务 done 与写文件",
    range2 !== null &&
      [d1.call, d1.result, u2, c2.call, c2.result, s2.call, s2.result, p2.call, p2.result, t2.call, t2.result]
        .every((seq) => range2.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range2?.shadowed)}`);
  check("区间不含系统提示词、N1、R2 done 的调用与返回",
    range2 !== null && ![0, n1.seq, d2.call, d2.result].some((seq) => range2.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range2?.shadowed)}`);
  check("预览认出是 R2 的需求完成折叠",
    previewFold(session, planWith("R2", "done")).folds === true &&
      previewFold(session, planWith("R2", "done")).requirementId === "R2" &&
      previewFold(session, planWith("R2", "done")).blocked === null);

  const hidden2 = range2.shadowed.length;
  check("第二次折叠成功", foldOnce(ctx, session, planWith("R2", "done"), storeWithNotes()) === true);
  const notices2 = noticesOf(session);
  const n2 = notices2[notices2.length - 1];
  check("现在有两张通告，第一张原样保留在原来的位置",
    notices2.length === 2 && notices2[0].seq === n1.seq && notices2[0].text === n1.text, JSON.stringify(notices2));
  check(`第二张通告写 R2 的新提示，并附上本次写入的文件（本次收走 ${hidden2} 条）`,
    hidden2 > 0 && n2.text === `${noticeText("R2")}\n其中修改或生成了文件：\nC:/w/r2.js`,
    JSON.stringify(n2?.text));
  check("第二张通告的摘要带的是 R2 的编号", n2.summary === noticeSummary("R2"), JSON.stringify(n2?.summary));
  check("新通告不重复列上一张通告里的文件",
    !n2.text.includes("r1.js"), JSON.stringify(n2.text));
  check("上下文变成：系统提示词、N1、N2、R2 done 的调用与返回",
    before(session) === JSON.stringify([0, n1.seq, n2.seq, d2.call, d2.result]), before(session));
  check("R1 的 done 与 R2 的 create / start / plan / 任务 done 都已被收走",
    [d1.call, d1.result, c2.call, c2.result, s2.call, s2.result, p2.call, p2.result, t2.call, t2.result]
      .every((seq) => !session.live().includes(seq)), before(session));
  check("刚折完不会重复折", foldRange(session, planWith("R2", "done")) === null);

  // R3：锚点必须是最新的一张 N2，而不是更早的 N1。
  const u3 = humanSay(session, "第三个需求");
  const c3 = create(session, "c3", "R3");
  work(session, 1);
  const d3 = doneFor(session, "R3", "d-r3");
  const live3 = session.live();
  const range3 = foldRange(session, planWith("R3", "done"));
  check("第三条需求：起点是最新一张通告（N2）之后，不是 N1",
    range3 !== null && range3.from === live3.indexOf(n2.seq) + 1 && range3.from > live3.indexOf(n1.seq),
    `range=${JSON.stringify(range3)}`);
  check("第三条需求的区间包含 R2 done、新真人消息、create、过程",
    range3 !== null && [d2.call, d2.result, u3, c3.call, c3.result].every((seq) => range3.shadowed.includes(seq)) &&
      ![n1.seq, n2.seq, d3.call, d3.result].some((seq) => range3.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range3?.shadowed)}`);
  check("第三次折叠成功", foldOnce(ctx, session, planWith("R3", "done"), storeWithNotes()) === true);
  const notices3 = noticesOf(session);
  const n3 = notices3[notices3.length - 1];
  check("三张通告：前两张原样保留，第三张接在最后",
    notices3.length === 3 && notices3[0].seq === n1.seq && notices3[0].text === n1.text &&
      notices3[1].seq === n2.seq && notices3[1].text === n2.text,
    JSON.stringify(notices3));
  check("三张通告按顺序都还在表层，R3 done 在最末",
    before(session) === JSON.stringify([0, n1.seq, n2.seq, n3.seq, d3.call, d3.result]), before(session));
  check("第三张通告写的是 R3 的编号、不再报条数",
    n3.text === noticeText("R3"), JSON.stringify(n3.text));
  check("三张通告的摘要分别写着自己需求的编号",
    n1.summary === noticeSummary("R1") && n2.summary === noticeSummary("R2") && n3.summary === noticeSummary("R3"),
    JSON.stringify([n1.summary, n2.summary, n3.summary]));
}

// ---------------------------------------------------------------- 场景 6

console.log("\n场景 6 · 首条需求紧接 create 就完成：从最前面收起，create 也被收走");
{
  const session = makeSession();
  systemOnly(session);
  const c = create(session, "c1");
  const d = doneFor(session, "R1", "d1");
  const range = foldRange(session, planWith("R1", "done"));
  check("区间是 create 的调用与返回两条（系统提示词之后）",
    range !== null && range.from === 1 && range.shadowed.length === 2 && range.shadowed.includes(c.call) && range.shadowed.includes(c.result),
    JSON.stringify(range));
  check("没有真人消息，照折成 2 条通告", foldOnce(ctx, session, planWith("R1", "done")) === true &&
    lastNotice(session)?.text === noticeText("R1"), JSON.stringify(lastNotice(session)));
  const after = session.live();
  check("折后只剩系统提示词、通告、done 的调用与返回",
    after.length === 4 && after[0] === 0 && after[1] === lastNotice(session).seq && after[2] === d.call && after[3] === d.result,
    JSON.stringify(after));
}

// ---------------------------------------------------------------- 场景 7

console.log("\n场景 7 · 只有工具调用、没有任何正文的需求照样整段收起");
{
  const session = makeSession();
  systemOnly(session);
  const c = create(session, "c1", "R1");
  const w = writeRequirement(session, "confirm", "w1");
  const s = start(session, "s1");
  const p = plan(session, "p1");
  const d = doneFor(session, "R1", "d1");
  const range = foldRange(session, planWith("R1", "done"));
  check("只有调用与返回：区间是 create / confirm / start / plan 的 8 个节点",
    range !== null && range.from === 1 && range.shadowed.length === 8, JSON.stringify(range));
  check("照折成一条通告", foldOnce(ctx, session, planWith("R1", "done")) === true &&
    lastNotice(session)?.text === noticeText("R1"), JSON.stringify(lastNotice(session)));
  check("所有调用返回都被收走，需求 done 的调用返回还在",
    [c, w, s, p].every((each) => !session.live().includes(each.call) && !session.live().includes(each.result)) &&
      session.live().includes(d.call) && session.live().includes(d.result));
}

// ---------------------------------------------------------------- 场景 8

console.log("\n场景 8 · 夹着没写进需求的真人消息：需求完成时也不折");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 4);
  const said = humanSay(session, "改成深色");
  work(session, 4);
  const d = doneFor(session, "R1", "d1");
  const snap = before(session);

  const preview = previewFold(session, planWith());
  check("预览报出被挡住、以及是哪一条用户消息",
    preview.folds === true && preview.blocked?.seq === said, JSON.stringify(preview));
  check("一个节点都不动", foldOnce(ctx, session, planWith(), storeWithNotes()) === false);
  check("用户消息与整段过程都还在，也没有注入通告",
    before(session) === snap && session.live().includes(said) && countNotices(session) === 0 && session.live().includes(d.call),
    before(session));
}

// ---------------------------------------------------------------- 场景 9

console.log("\n场景 9 · 用户消息写进需求之后再完成需求：从最前面整段照折");
{
  const session = makeSession();
  const u1 = boot(session);
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 3);
  const said = humanSay(session, "改成深色");
  work(session, 3);
  const w = writeRequirement(session, "update", "w1");
  work(session, 3);
  const d = doneFor(session, "R1", "d1");

  const preview = previewFold(session, planWith());
  check("最新的用户消息之后写过需求 → 不挡", preview.folds === true && preview.blocked === null, JSON.stringify(preview));
  const range = foldRange(session, planWith());
  check("起点是最前面（系统提示词之后）", range !== null && range.from === 1, JSON.stringify(range));
  check("照折", foldOnce(ctx, session, planWith(), storeWithNotes()) === true);
  check("前后两条用户消息、create、写需求的调用都被收走",
    [u1, said, c.call, c.result, w.call, w.result].every((seq) => !session.live().includes(seq)), before(session));
  check("上下文只剩系统提示词、通告、需求 done 的调用返回",
    before(session) === JSON.stringify([0, lastNotice(session).seq, d.call, d.result]), before(session));
  check("只剩一条通告", countNotices(session) === 1);
}

// ---------------------------------------------------------------- 场景 10

console.log("\n场景 10 · 需求完成的通告附上改动文件与笔记");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 3);
  fileCall(session, "read", "C:/w/a.js", "r1");
  fileCall(session, "read", "C:/w/a.js", "r2");
  fileCall(session, "write", "C:/w/c.js", "w1");
  fileCall(session, "edit", "C:/w/c.js", "e1");
  fileCall(session, "write", "C:/w/d.js", "w2");
  toolCall(session, "pwsh", { command: "node x.js" }, "p1");
  work(session, 3);
  const noteSeq = session.live()[session.live().length - 1];
  const d = doneFor(session, "R1", "d1");

  const range = foldRange(session, planWith("R1", "done"));
  const files = touchedFiles(session, range.shadowed);
  check("touchedFiles 如实报出读与写",
    files.read.length === 1 && files.read[0] === "C:/w/a.js" &&
      files.write.length === 2 && files.write[0] === "C:/w/c.js" && files.write[1] === "C:/w/d.js",
    JSON.stringify(files));

  const notes = [
    { key: "构建入口", text: "用 build.ps1", rev: 1, at: 1, seq: noteSeq },
    { key: "构建入口", text: "改用 build2.ps1", rev: 2, at: 2, seq: noteSeq },
    { key: "代码风格", text: "先读再改", rev: 1, at: 1, seq: noteSeq },
  ];
  check("照折", foldOnce(ctx, session, planWith("R1", "done"), storeWithNotes(notes)) === true);
  const notice = lastNotice(session);
  check("只列写入的文件、去重、不列读过的文件",
    notice.text.includes("其中修改或生成了文件：") &&
      notice.text.includes("C:/w/c.js") && notice.text.includes("C:/w/d.js") &&
      notice.text.split("C:/w/c.js").length - 1 === 1 &&
      !notice.text.includes("C:/w/a.js"),
    JSON.stringify(notice.text));
  check("同名笔记取修订号大的，另一条也在",
    notice.text.includes("这段里写过或改过的笔记：") &&
      notice.text.includes("· 构建入口 (r2)：改用 build2.ps1") &&
      notice.text.includes("· 代码风格 (r1)：先读再改") &&
      !notice.text.includes("用 build.ps1"),
    JSON.stringify(notice.text));
  check("通告不带活跃需求指针", !notice.text.includes("活跃需求"));
  check("有文件与笔记时首行仍是新提示，条数不再出现",
    notice.text.startsWith(`${noticeText("R1")}\n其中修改或生成了文件：`) &&
      !notice.text.includes("条过程上下文") && notice.summary === noticeSummary("R1"),
    JSON.stringify(notice));
  check("上下文只剩系统提示词、通告、需求 done 的调用返回",
    before(session) === JSON.stringify([0, notice.seq, d.call, d.result]), before(session));
}

// ---------------------------------------------------------------- 场景 11

console.log("\n场景 11 · 区间内旧版任务级折叠通告随需求一起收走，里面的笔记捡回来");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 2);
  // 旧版任务级折叠落下的通告（真实形状：user/message + plugin notice + 可解析的笔记行）。
  // 它落在当前需求的 create 之后，是当前过程的中间产物，不是上一张折叠通告。
  const oldText =
    "tree_task消息：此处隐藏了4条过程上下文。\n这段里写过或改过的笔记：\n" +
    "· 构建入口 (r1)：用 build.ps1\n· 发布约定 (r1)：只在周五发布";
  const oldNotice = session.append(
    "user/message",
    {
        id: "tt-fold-old",
        role: "user",
        content: [{ type: "text", text: oldText }],
        source: { kind: "plugin:dsh-tree-task-flow", form: "notice", summary: "树形任务流 · 此处隐藏了4条过程上下文" },
    },
    { surfaceOp: "append" },
  ).seq;
  work(session, 2);
  const d = doneFor(session, "R1", "d1");

  const range = foldRange(session, planWith("R1", "done"));
  check("create 之后、done 之前的旧通告算区间内：从最前面收起并包含它",
    range !== null && range.from === 1 && range.shadowed.includes(oldNotice), JSON.stringify(range));
  const newer = [{ key: "构建入口", text: "改用 build2.ps1", rev: 2, at: 2, seq: oldNotice }];
  check("照折", foldOnce(ctx, session, planWith("R1", "done"), storeWithNotes(newer)) === true);
  const notice = lastNotice(session);
  check("旧通告不在了，只剩一条新通告", !session.live().includes(oldNotice) && countNotices(session) === 1, before(session));
  check("新通告用的是现行提示与 R1 编号", notice.text.startsWith(`${noticeText("R1")}\n这段里写过或改过的笔记：`), JSON.stringify(notice.text));
  check("旧通告里的笔记被捡回来：同名取新修订，没有新值的保留旧值",
    notice.text.includes("· 构建入口 (r2)：改用 build2.ps1") &&
      !notice.text.includes("用 build.ps1") &&
      notice.text.includes("· 发布约定 (r1)：只在周五发布"),
    JSON.stringify(notice.text));
  check("create 已被收走，需求 done 的调用返回还在",
    !session.live().includes(c.call) && !session.live().includes(c.result) &&
      session.live().includes(d.call) && session.live().includes(d.result));
}

// ---------------------------------------------------------------- 场景 12

console.log("\n场景 12 · 其他插件通知不是折叠位置：没有真正的折叠通告时仍从最前面收起");
{
  const session = makeSession();
  const u1 = boot(session);
  const resumed = otherNotice(session, "恢复续行", "继续上次中断的工作。", "tt-resume-1");
  const compacted = otherNotice(session, "上下文被压缩，计划树仍在", "tree_task消息：上下文刚被压缩过，计划树没有被压缩。", "tt-compact-1");
  const c = create(session, "c1");
  work(session, 2);
  const d = doneFor(session, "R1", "d1");

  const range = foldRange(session, planWith("R1", "done"));
  check("恢复续行、压缩提醒都不算发生折叠的位置：起点仍是下标 1",
    range !== null && range.from === 1, JSON.stringify(range));
  check("这两条插件通知落在区间里，会被一起收走",
    range !== null && range.shadowed.includes(resumed) && range.shadowed.includes(compacted), JSON.stringify(range?.shadowed));
  check("照折，真实真人消息与 create 一起收走", foldOnce(ctx, session, planWith("R1", "done")) === true);
  check("折后只有系统提示词、一条折叠通告、R1 done 的调用返回",
    before(session) === JSON.stringify([0, lastNotice(session).seq, d.call, d.result]), before(session));
  check("恢复续行与压缩提醒没有留下来，也没有被误算成第二条折叠通告",
    !session.live().includes(resumed) && !session.live().includes(compacted) && countNotices(session) === 1 &&
      !session.live().includes(u1) && !session.live().includes(c.call), before(session));
}

// ---------------------------------------------------------------- 场景 13

console.log("\n场景 13 · 上一张通告之后又来了其他插件通知：锚点仍是上一张折叠通告");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  work(session, 2);
  doneFor(session, "R1", "d-r1");
  check("R1 先折出第一张通告", foldOnce(ctx, session, planWith("R1", "done")) === true && countNotices(session) === 1);
  const n1 = lastNotice(session);

  const resumed = otherNotice(session, "恢复续行", "继续上次中断的工作。", "tt-resume-2");
  const u2 = humanSay(session, "第二个需求");
  const c2 = create(session, "c2", "R2");
  work(session, 3);
  const d2 = doneFor(session, "R2", "d-r2");
  const live = session.live();
  const range = foldRange(session, planWith("R2", "done"));
  check("起点是上一张折叠通告之后，不是恢复续行通知之后",
    range !== null && range.from === live.indexOf(n1.seq) + 1 && range.from < live.indexOf(resumed), JSON.stringify(range));
  check("区间包含 R1 done 调用返回、恢复续行通知、新真人消息、create 与过程",
    range !== null &&
      [resumed, u2, c2.call, c2.result].every((seq) => range.shadowed.includes(seq)) &&
      ![n1.seq, d2.call, d2.result].some((seq) => range.shadowed.includes(seq)),
    JSON.stringify(range?.shadowed));
  check("照折", foldOnce(ctx, session, planWith("R2", "done")) === true);
  const notices = noticesOf(session);
  check("N1 保留、N2 接在它后面，恢复续行被收进 N2",
    notices.length === 2 && notices[0].seq === n1.seq && notices[0].text === n1.text &&
      !session.live().includes(resumed) &&
      before(session) === JSON.stringify([0, n1.seq, notices[1].seq, d2.call, d2.result]),
    before(session));
}

// ---------------------------------------------------------------- 场景 14

console.log("\n场景 14 · 两条需求交错：先完成的按规则从最前面收起，后来者自己的 create 已不在就不再折");
{
  const session = makeSession();
  boot(session);

  // R1 先开场、做了一段，还没完成。
  const r1 = create(session, "c1", "R1");
  work(session, 4);
  const r1Work = session.live()[session.live().length - 1];

  // 中途开 R2 并完成它。此前没有折叠过，所以按「没有就折到最前面」处理。
  const r2 = create(session, "c2", "R2");
  work(session, 4);
  const d2 = doneFor(session, "R2", "d2");
  const live = session.live();

  const range = foldRange(session, planWith("R2", "done"));
  check("起点是最前面（系统提示词之后），此前 R1 的 create 与过程也在此前未折叠的区间里",
    range !== null && range.from === 1, JSON.stringify(range));
  check("区间包含 R1 的 create 与过程、R2 的 create 与过程，不含 R2 done 的调用返回",
    range !== null && [r1.call, r1.result, r1Work, r2.call, r2.result].every((seq) => range.shadowed.includes(seq)) &&
      ![0, d2.call, d2.result].some((seq) => range.shadowed.includes(seq)),
    `shadowed=${JSON.stringify(range?.shadowed)}`);

  check("照折", foldOnce(ctx, session, planWith("R2", "done")) === true);
  check("折后只剩系统提示词、通告、R2 done 的调用返回",
    before(session) === JSON.stringify([0, lastNotice(session).seq, d2.call, d2.result]), before(session));

  // R1 之后才完成：它自己的 create 已经不在表层，不折也不越界。
  doneFor(session, "R1", "d1");
  const snap = before(session);
  check("R1 的 create 已不在表层：不再折、不再插新通告",
    foldRange(session, planWith("R1", "done")) === null &&
      foldOnce(ctx, session, planWith("R1", "done")) === false &&
      countNotices(session) === 1 && before(session) === snap, before(session));
}

// ---------------------------------------------------------------- 场景 15

console.log("\n场景 15 · 找不到自己的 create：不折，也不拿别的需求的 create 顶替");
{
  const session = makeSession();
  boot(session);
  work(session, 3);
  doneFor(session, "R1", "d1");
  const snap = before(session);
  check("表层根本没有 create：不折", foldRange(session, planWith()) === null && foldOnce(ctx, session, planWith()) === false && before(session) === snap);

  const other = makeSession();
  boot(other);
  const c = create(other, "c1", "R9");
  work(other, 3);
  doneFor(other, "R1", "d1");
  const snap2 = before(other);
  check("只有 R9 的 create、完成的是 R1：不折",
    foldRange(other, planWith("R1", "done")) === null &&
      foldOnce(ctx, other, planWith("R1", "done")) === false &&
      countNotices(other) === 0 && before(other) === snap2 && other.live().includes(c.call));
}

// ---------------------------------------------------------------- 场景 16

console.log("\n场景 16 · 没有计划树或 done 指向的不是需求：一律不折");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  work(session, 8);
  doneFor(session, "t-1", "d1");
  const snap = before(session);
  check("plan 为 null：不折", foldRange(session, null) === null && foldOnce(ctx, session, null) === false && before(session) === snap);
  check("完成的是任务：不折", foldRange(session, planWith("R1", "pending")) === null && before(session) === snap && countNotices(session) === 0);

  // 空表层 / 只有系统提示词。
  const empty = makeSession();
  check("空表层返回 null", foldRange(empty, planWith()) === null);
  systemOnly(empty);
  check("只有系统提示词时返回 null", foldRange(empty, planWith()) === null && foldOnce(ctx, empty, planWith()) === false);
}

// ---------------------------------------------------------------- 场景 17

console.log("\n场景 17 · 注册到 agent/pre-step：完成任务不动，完成需求才折；连续需求逐张保留通告");
{
  const session = makeSession();
  const handlers = [];
  const fakeCtx = {
    on(name, fn) {
      if (name === "agent/pre-step") handlers.push(fn);
    },
    logger: ctx.logger,
  };
  let persisted = {};
  let currentPlan = planWith("R1");
  const fakeStore = {
    readPlan: () => currentPlan,
    readSurfaces: () => persisted,
    writeSurfaces: (_id, value) => {
      persisted = value;
    },
    readNotes: () => ({ version: 1, items: [], updatedAt: null }),
  };
  registerRegion(fakeCtx, { store: fakeStore });
  check("注册了一个 agent/pre-step 监听", handlers.length === 1);
  const payload = { agent: { session } };
  const next = async () => ({ kind: "proceed" });

  boot(session);
  const c = create(session, "c1");
  const s = start(session, "s1");
  work(session, 10);
  doneFor(session, "t-1", "d-task-1");
  const snap1 = before(session);
  await handlers[0](payload, next);
  check("pre-step 遇到任务 done：表层一个节点都不动",
    before(session) === snap1 && countNotices(session) === 0, before(session));

  work(session, 10);
  doneFor(session, "t-2", "d-task-2");
  const snap2 = before(session);
  await handlers[0](payload, next);
  check("pre-step 遇到第二个任务 done：表层一个节点都不动",
    before(session) === snap2 && countNotices(session) === 0, before(session));

  work(session, 2);
  const d = doneFor(session, "R1", "d-req");
  await handlers[0](payload, next);
  check("pre-step 遇到首次需求 done：从最前面折成一条通告", countNotices(session) === 1, before(session));
  const n1 = lastNotice(session);
  check("折后 create 与 start 已被收走，需求 done 的调用返回还在",
    before(session) === JSON.stringify([0, n1.seq, d.call, d.result]),
    before(session));
  check("游标记下折叠通告位置并落盘",
    persisted.foldedAt !== undefined && persisted.foldedAt === n1.seq,
    JSON.stringify(persisted));
  await handlers[0](payload, next);
  check("再跑一轮 pre-step：不重复折", countNotices(session) === 1);
  check("R1 的 create 与 start 已不在表层（确认第一次折叠把它们收走了）",
    !session.live().includes(c.call) && !session.live().includes(c.result) && !session.live().includes(s.call) && !session.live().includes(s.result));

  // 第二条需求：N1 保留，新通告接在 N1 之后，新游标指向新通告。
  currentPlan = planWith("R2", "done");
  humanSay(session, "第二个需求");
  create(session, "c2", "R2");
  work(session, 6);
  const d2 = doneFor(session, "R2", "d-req-2");
  await handlers[0](payload, next);
  const afterR2 = noticesOf(session);
  const n2 = afterR2[afterR2.length - 1];
  check("第二条需求完成：N1 原样保留，新增一张 N2",
    afterR2.length === 2 && afterR2[0].seq === n1.seq && afterR2[0].text === n1.text,
    JSON.stringify(afterR2));
  check("折后表层是系统提示词、N1、N2、R2 done 的调用返回",
    before(session) === JSON.stringify([0, n1.seq, n2.seq, d2.call, d2.result]),
    before(session));
  check("游标改为记下新的通告 N2", persisted.foldedAt === n2.seq, JSON.stringify(persisted));
  await handlers[0](payload, next);
  check("第二条需求折完后再跑 pre-step：仍只有两张通告", countNotices(session) === 2);
}

// ---------------------------------------------------------------- 场景 18

console.log("\n场景 18 · 旧版折叠通告不能当锚点：受污染的旧历史从最前面重折，修好后后续需求恢复按锚点接");
{
  const session = makeSession();
  const uOld = boot(session);
  work(session, 2);
  // 旧版算法从 create 返回之后起折：旧真人消息、早期过程留在前头，旧格式通告接在后面。
  const legacy = legacyNotice(session, 7);
  const dOld = doneFor(session, "R1", "d-old");
  const u2 = humanSay(session, "第二个需求");
  const c2 = create(session, "c2", "R2");
  work(session, 2);
  const d2 = doneFor(session, "R2", "d-r2");

  const range = foldRange(session, planWith("R2", "done"));
  check("旧通告不被认成锚点：区间从最前面（下标 1）开始",
    range !== null && range.from === 1, JSON.stringify(range));
  check("旧真人消息、旧通告、新建过程都被收进本次区间，不含 R2 done 的调用返回和系统提示词",
    range !== null && [uOld, legacy, dOld.call, u2, c2.call, c2.result].every((seq) => range.shadowed.includes(seq)) &&
      ![0, d2.call, d2.result].some((seq) => range.shadowed.includes(seq)),
    JSON.stringify(range?.shadowed));
  check("照折", foldOnce(ctx, session, planWith("R2", "done")) === true);
  const n2 = lastNotice(session);
  check("折后只剩一张现行 R2 通告：旧通告与旧真人消息全部消失",
    countNotices(session) === 1 && !session.live().includes(legacy) && !session.live().includes(uOld) &&
      !session.live().includes(u2) && n2.text === noticeText("R2") && n2.summary === noticeSummary("R2"),
    JSON.stringify(noticesOf(session)));
  check("表层是系统提示词、新通告 R2、R2 done 的调用返回",
    before(session) === JSON.stringify([0, n2.seq, d2.call, d2.result]), before(session));

  // 修好之后历史干净：R3 应恢复「上一张现行通告之后」的锚点规则，不再重折。
  humanSay(session, "第三个需求");
  const c3 = create(session, "c3", "R3");
  work(session, 2);
  const d3 = doneFor(session, "R3", "d-r3");
  const live = session.live();
  const range3 = foldRange(session, planWith("R3", "done"));
  check("后续需求：起点是上一张现行通告 N2 之后，不是最前面",
    range3 !== null && range3.from === live.indexOf(n2.seq) + 1, JSON.stringify(range3));
  check("照折", foldOnce(ctx, session, planWith("R3", "done")) === true);
  const n3 = lastNotice(session);
  check("N2 原样保留、新通告 N3 接在后面，表层只剩系统提示词与两张通告及 R3 done 返回",
    countNotices(session) === 2 && session.live()[1] === n2.seq && session.live()[2] === n3.seq &&
      !session.live().includes(c3.call) &&
      before(session) === JSON.stringify([0, n2.seq, n3.seq, d3.call, d3.result]), before(session));
}

// ---------------------------------------------------------------- 场景 19

console.log("\n场景 19 · Neutts 真实形状：旧版通告被当锚点后已折错的历史，自动从最前面重折修复");
{
  const session = makeSession();
  const ctxHandlers = [];
  const fakeCtx = {
    on(name, fn) {
      if (name === "agent/pre-step") ctxHandlers.push(fn);
    },
    logger: ctx.logger,
  };
  // 到 R6 完成那一步为止，表层按真实 Neutts 会话的最终形状构造：
  // 系统提示词、开头残留的旧真人消息、旧版通告 N1/N2、0.3.27 折出的 N3–N6、R6 done 调用返回。
  systemOnly(session);
  const oldHuman = humanSay(session, "tts得支持get请求。");
  const oldWork = session.append(
    "assistant/message",
    { message: { content: [{ type: "text", text: "旧的回答与早先的执行过程" }] } },
    { surfaceOp: "append" },
  ).seq;
  const n1 = legacyNotice(session, 377, "tt-legacy-n1");
  const n2 = legacyNotice(session, 112, "tt-legacy-n2");
  const n3 = currentNotice(session, "R3");
  const n4 = currentNotice(session, "R4");
  const n5 = currentNotice(session, "R5");
  const n6 = currentNotice(session, "R6");
  const d6 = doneFor(session, "R6", "d-r6");
  const answer = session.append(
    "assistant/message",
    { message: { content: [{ type: "text", text: "已经支持了。GET /v1/tts ……（答错成旧请求）" }] } },
    { surfaceOp: "append" },
  ).seq;
  // R6 自己的 create 已被 0.3.27 的错误折叠收走。
  const fakeStore = {
    readPlan: () => planWith("R6", "done"),
    readSurfaces: () => ({}),
    writeSurfaces: () => {},
    readNotes: () => ({ version: 1, items: [], updatedAt: null }),
  };
  registerRegion(fakeCtx, { store: fakeStore });
  const payload = { agent: { session } };
  const next = async () => ({ kind: "proceed" });
  await (async () => {
    const range = foldRange(session, planWith("R6", "done"));
    check("受污染历史 + create 已不在 + 有写着 R6 的现行通告：仍能算出修复区间，从最前面开始",
      range !== null && range.from === 1 && range.requirementId === "R6", JSON.stringify(range));
    check("修复区间收走残留旧真人消息、旧过程、六张旧通告，不含 R6 done 调用返回与它之后的回答",
      range !== null && [oldHuman, oldWork, n1, n2, n3, n4, n5, n6].every((seq) => range.shadowed.includes(seq)) &&
        ![0, d6.call, d6.result, answer].some((seq) => range.shadowed.includes(seq)),
      JSON.stringify(range?.shadowed));
    await ctxHandlers[0](payload, next);
    const notices = noticesOf(session);
    const fixed = notices[0];
    check("pre-step 自动重折：只剩一张新的 R6 现行通告",
      notices.length === 1 && fixed.text === noticeText("R6") && fixed.summary === noticeSummary("R6"),
      JSON.stringify(notices));
    check("旧真人消息与所有旧通告都被收走，不再有把旧 GET 请求当成当前请求的残留",
      [oldHuman, oldWork, n1, n2, n3, n4, n5, n6].every((seq) => !session.live().includes(seq)), before(session));
    check("修好后表层是系统提示词、新的 R6 通告、R6 done 调用返回、之后已有的回答",
      before(session) === JSON.stringify([0, fixed.seq, d6.call, d6.result, answer]), before(session));

    const snap = before(session);
    await ctxHandlers[0](payload, next);
    check("修好后再跑 pre-step：不重复折、一个节点都不动",
      before(session) === snap && noticesOf(session).length === 1, before(session));

    // 修复后的会话下一轮需求：回到正常的锚点规则，保留修复通告。
    humanSay(session, "新的需求");
    create(session, "c7", "R7");
    work(session, 2);
    const d7 = doneFor(session, "R7", "d-r7");
    const range7 = foldRange(session, planWith("R7", "done"));
    check("修复后的下一条需求从新 R6 通告之后开始折",
      range7 !== null && range7.from === session.live().indexOf(fixed.seq) + 1, JSON.stringify(range7));
    check("照折", foldOnce(ctx, session, planWith("R7", "done")) === true);
    const r7notice = lastNotice(session);
    check("新 R6 通告保留、R7 通告接在后面",
      noticesOf(session).length === 2 && session.live()[1] === fixed.seq && session.live()[2] === r7notice.seq &&
        session.live().includes(d7.result), before(session));
  })();
}

// ---------------------------------------------------------------- 场景 20

console.log("\n场景 20 · 没有旧版通告，但第一张现行通告之前残留旧内容：同样从最前面重折");
{
  const session = makeSession();
  const oldHuman = boot(session);
  work(session, 2);
  const oldWork = session.live().at(-1);
  const first = currentNotice(session, "R1");
  const u2 = humanSay(session, "第二个需求");
  const c2 = create(session, "c2", "R2");
  work(session, 2);
  const d2 = doneFor(session, "R2", "d-r2");
  const range = foldRange(session, planWith("R2", "done"));
  check("首张通告之前有不是系统提示词的内容：判为受污染，区间从最前面开始",
    range !== null && range.from === 1 && range.shadowed.includes(oldHuman) && range.shadowed.includes(first),
    JSON.stringify(range));
  check("照折", foldOnce(ctx, session, planWith("R2", "done")) === true);
  const notice = lastNotice(session);
  check("旧的残留内容与旧通告一起被收走，只剩新的 R2 通告",
    countNotices(session) === 1 && !session.live().includes(first) && !session.live().includes(oldHuman) &&
      !session.live().includes(u2) && !session.live().includes(oldWork) &&
      before(session) === JSON.stringify([0, notice.seq, d2.call, d2.result]), before(session));
}

// ---------------------------------------------------------------- 汇总

console.log(`\n${"─".repeat(60)}`);
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项`);
} else {
  console.log(`通过 ${pass} 项，失败 ${failures.length} 项：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exitCode = 1;
}
