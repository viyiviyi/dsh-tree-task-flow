/**
 * region.js 的折叠行为自测。
 *
 * 钉住的规则（纯表层、与计划树无关）：
 *
 *   终点 = 本次 `tree_task_done` 的调用之前；`tree_task_start` 只记位置，不触发折叠。
 *   起点（任务级）= 这次 done 之前的上一个边界调用（`done` / `start`），且不跨进别的
 *   需求的 `create`；区间有效内容少于 `MIN_FOLD_NODES` 条不折。
 *   起点（需求级）= 这条需求**自己的**那次 `create`（按 create 返回里写的需求编号认），
 *   收成一条通告；自己的 create 不在表层就不折。
 *   中间的 create / plan **不是切点**——它们连同过程一起收走。
 *   判定表见 `docs/06-折叠范围规则.md`。
 *
 * 由此推出必须成立的事：
 *
 *   1. 起点那次调用、以及本次 done 的调用与返回都留在表层上；
 *   2. 被跨过的 create / plan 的调用与返回随过程一起收走；
 *   3. 中间夹着真人消息就**整段不折**——往前折丢需求，往后折丢回应；
 *   4. 区间为空（create 与 done 紧邻、两次 done 紧邻）就**什么都不注入**；
 *   4b. 任务级区间有效内容少于 8 条就不折（通告体积不值）；
 *   5. 末尾最近的那次边界调用不是 done（比如刚调完 plan 或 start）就不折。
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

import { foldOnce, foldRange, previewFold, touchedFiles } from "./lib/region.js";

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

/** 落到 surface 上的摘要行，用来人工核对。 */
function surfaceLines(session) {
  return session.live().map((seq) => {
    const event = session.eventAt(seq);
    const text = textOf(event);
    return `#${seq} ${event?.type} ${text.slice(0, 64).replace(/\n/gu, " ⏎ ")}`;
  });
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

/** 四个边界调用。 */
const create = (session, id, requirement = "R1") =>
  toolCall(session, "tree_task_create", { title: "需求" }, id, `已记下需求草稿 ${requirement}。`);
const start = (session, id) => toolCall(session, "tree_task_start", { id: "R1" }, id);
const plan = (session, id) => toolCall(session, "tree_task_plan", { parentId: "g-1" }, id);
const done = (session, id) => toolCall(session, "tree_task_done", { id: "s-1", result: "结果" }, id);

/** 模拟一次文件类工具调用。 */
function fileCall(session, tool, path, id) {
  toolCall(session, tool, { file_path: path }, id);
}

/** 真人发言（带 source；插件注入的消息 source 是 plugin）。 */
function humanSay(session, text) {
  return session.append(
    "user/message",
    { content: [{ type: "text", text }], source: { kind: "user" } },
    { surfaceOp: "append" },
  ).seq;
}

/** 系统提示词 + 一条真人消息：真实会话的开头。 */
function boot(session) {
  session.append("system/message", { message: { content: [{ type: "text", text: "系统提示词" }] } }, { surfaceOp: "append" });
  humanSay(session, "帮我做件事");
}

/** surface 上最后一条折叠通告。 */
function lastNotice(session) {
  const live = session.live();
  for (let index = live.length - 1; index >= 0; index -= 1) {
    const text = textOf(session.eventAt(live[index]));
    if (text.startsWith("tree_task消息：此处隐藏了")) return { seq: live[index], text };
  }
  return null;
}

function countNotices(session) {
  return session.live().filter((seq) => textOf(session.eventAt(seq)).startsWith("tree_task消息：此处隐藏了")).length;
}

// ---------------------------------------------------------------- 场景 1

console.log("\\n场景 1 · 上一次 start / done 之前还夹着 create：这一轮不折");
{
  const session = makeSession();
  boot(session);
  humanSay(session, "开始吧");
  const c = create(session, "c1");
  work(session, 2);
  // 用户那句已经写进需求，所以挡折叠的原因只剩「区间里还夹着 create」。
  writeRequirement(session, "update", "w1");
  work(session, 6);
  const p = plan(session, "p1");
  work(session, 8);
  done(session, "d1");

  check("表层上还没有 start / done 可依：这个 done 不折",
    foldRange(session) === null, `range=${JSON.stringify(foldRange(session))}`);

  const before = JSON.stringify(session.live());
  check("整段不折：表层一个节点都没变",
    foldOnce(ctx, session) === false && JSON.stringify(session.live()) === before && countNotices(session) === 0,
    `surface = ${JSON.stringify(session.live())}`);
  check("create、plan、done 全都还在表层",
    [c, p].every((each) => session.live().includes(each.call) && session.live().includes(each.result)),
    `surface = ${JSON.stringify(session.live())}`);

  // 补一次 start 再完成：这一轮从 start 收起，create 与 done 都在区间外。
  const s1 = start(session, "s1");
  work(session, 8);
  const d2 = done(session, "d2");
  const folded = foldOnce(ctx, session);
  const after = session.live();
  check("start 之后再 done：照折",
    folded === true && lastNotice(session) !== null, JSON.stringify(after));
  check("create 与 start、done 的调用返回都还在",
    [c, s1, d2].every((each) => after.includes(each.call) && after.includes(each.result)),
    `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 2

console.log("\n场景 2 · 末尾最近的那次边界调用不是 done 就不折");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  work(session, 2);
  plan(session, "p1");
  work(session, 1);

  check("刚调完 plan，还没完成任何节点：这一轮不折",
    foldRange(session) === null && foldOnce(ctx, session) === false,
    `surface = ${JSON.stringify(session.live())}`);
  check("什么都没注入", countNotices(session) === 0);
  check("没有抛异常、没有 warn", warnings.length === 0, JSON.stringify(warnings));
}

// ---------------------------------------------------------------- 场景 3

console.log("\n场景 3 · start 之后的第一次 done：从 start 的返回之后收到 done 之前");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 2);
  const s1 = start(session, "s1");
  work(session, 8);
  const p = plan(session, "p1");
  work(session, 8);
  const d = done(session, "d1");

  const live = session.live();
  const range = foldRange(session);
  check("起点在 start 的返回之后，不是中间的 plan",
    range !== null && range.from === live.indexOf(s1.result) + 1, `range=${JSON.stringify(range)}`);
  check("终点在 done 调用之前",
    range !== null && range.to === live.indexOf(d.call) - 1, `range=${JSON.stringify(range)}`);

  const folded = foldOnce(ctx, session);
  const after = session.live();
  const notice = lastNotice(session);
  check("折了区间里的 34 个节点（20 条正文 + tool/result）",
    folded === true && notice?.text === "tree_task消息：此处隐藏了34条过程上下文。", JSON.stringify(notice?.text));
  check("start 与 done 的调用返回还在，plan 的不在了，create 的也在",
    after.includes(c.call) && after.includes(c.result) &&
      after.includes(s1.call) && after.includes(s1.result) &&
      after.includes(d.call) && after.includes(d.result) &&
      !after.includes(p.call) && !after.includes(p.result),
    `surface = ${JSON.stringify(after)}`);
}

console.log("\n场景 3b · create 与 done 紧邻：区间为空，什么都不注入");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  done(session, "d1");

  const before = session.live();
  check("中间没有过程，区间为空", foldRange(session) === null, `surface = ${JSON.stringify(before)}`);
  check("不折也不注入", foldOnce(ctx, session) === false && countNotices(session) === 0);
  check("表层一个节点都没变",
    JSON.stringify(session.live()) === JSON.stringify(before), JSON.stringify(session.live()));
}

// ---------------------------------------------------------------- 场景 3c

console.log("\n场景 3c · start 到 done 之间不足 8 条：不折，一条通告都不插");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 2);
  const s1 = start(session, "s1");
  work(session, 4);
  done(session, "d1");

  const before = session.live();
  check("有效内容只有 4 条，不到阈值", foldRange(session) === null, `surface = ${JSON.stringify(before)}`);
  check("不折也不注入", foldOnce(ctx, session) === false && countNotices(session) === 0);
  check("表层一个节点都没变",
    JSON.stringify(session.live()) === JSON.stringify(before), JSON.stringify(session.live()));
  check("start 与 create 都还在",
    session.live().includes(s1.call) && session.live().includes(c.call));
}

// ---------------------------------------------------------------- 场景 4

console.log("\n场景 4 · 中间夹着真人消息：整段不折");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 4);
  const ask = humanSay(session, "等等，先别写文件");
  work(session, 4);
  done(session, "d1");

  const before = session.live();
  const range = foldRange(session);
  check("区间确实横跨了那条真人消息",
    range !== null && range.shadowed.includes(ask), JSON.stringify(range));
  check("整段不折", foldOnce(ctx, session) === false, `surface = ${JSON.stringify(before)}`);
  check("一个节点都没动、也没注入",
    JSON.stringify(session.live()) === JSON.stringify(before) && countNotices(session) === 0);
}

// ---------------------------------------------------------------- 场景 5

console.log("\n场景 5 · 真人消息在区间之外不影响折叠");
{
  const session = makeSession();
  boot(session);
  humanSay(session, "换个说法");
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 8);
  done(session, "d1");

  const folded = foldOnce(ctx, session);
  const after = session.live();
  const notice = lastNotice(session);
  check("照折", folded === true && notice !== null, JSON.stringify(after));
  check("那条真人消息不在区间里、也还在表层上",
    after.includes(session.live()[1]), `surface = ${JSON.stringify(after)}`);
  check("create 的调用与返回也还在",
    after.includes(c.call) && after.includes(c.result), `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 6

console.log("\n场景 6 · 正文附上修改或生成了哪些文件");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 4);
  fileCall(session, "read", "C:/w/a.js", "r1");
  fileCall(session, "read", "C:/w/b.js", "r2");
  fileCall(session, "read", "C:/w/a.js", "r3");
  fileCall(session, "write", "C:/w/c.js", "w1");
  fileCall(session, "edit", "C:/w/c.js", "e1");
  toolCall(session, "pwsh", { command: "node x.js" }, "p1");
  work(session, 4);
  done(session, "d1");

  foldOnce(ctx, session);
  const notice = lastNotice(session);
  check("文件列表只列写入的文件，读完不算",
    notice.text.includes("其中修改或生成了文件：") &&
      notice.text.includes("C:/w/c.js") &&
      !notice.text.includes("C:/w/a.js"),
    JSON.stringify(notice.text));
  check("同一文件写了两次也只列一次",
    notice.text.split("C:/w/c.js").length - 1 === 1, JSON.stringify(notice.text));
  check("命令类调用不产生文件条目", !notice.text.includes("d.js"), JSON.stringify(notice.text));
  check("多行：条数一行、文件标题一行、文件一行", notice.text.split("\n").length === 3, JSON.stringify(notice.text));
}

// ---------------------------------------------------------------- 场景 7

console.log("\n场景 7 · done 之后又干活，区间仍止于新的那次 done 之前");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  work(session, 2);
  const d1 = done(session, "d1");
  work(session, 8);
  const d2 = done(session, "d2");

  foldOnce(ctx, session);
  const after = session.live();
  const notice = lastNotice(session);
  check("区间从 d1 调用之后收到 d2 调用之前（那 16 条）",
    notice !== null && notice.text === "tree_task消息：此处隐藏了16条过程上下文。", JSON.stringify(notice?.text));
  check("d1 与 d2 的调用和返回都还在",
    [d1, d2].every((each) => after.includes(each.call) && after.includes(each.result)),
    `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 8

console.log("\n场景 8 · 没有 start / done 可依：不折，也不碰前面那段");
{
  const session = makeSession();
  boot(session);
  work(session, 5);
  done(session, "d1");

  check("没有 start / done 可依：这一轮不折",
    foldRange(session) === null, JSON.stringify(foldRange(session)));
  check("折一次也不插通告",
    foldOnce(ctx, session) === false && countNotices(session) === 0);
  check("真人消息与系统提示词完好",
    textOf(session.eventAt(session.live()[1])) === "帮我做件事" &&
      textOf(session.eventAt(session.live()[0])) === "系统提示词");
}

// ---------------------------------------------------------------- 场景 9

console.log("\n场景 9 · 一轮只折一次，折完这一段就没了");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 8);
  done(session, "d1");

  check("第一次折成功", foldOnce(ctx, session) === true);
  check("紧接着再折一次：区间已经没了，什么都不做",
    foldOnce(ctx, session) === false && countNotices(session) === 1,
    `surface = ${JSON.stringify(session.live())}`);
}

// ---------------------------------------------------------------- 场景 10

console.log("\n场景 10 · 工具函数：foldRange 与 touchedFiles");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 4);
  fileCall(session, "read", "C:/w/a.js", "r1");
  fileCall(session, "write", "C:/w/b.js", "w1");
  work(session, 4);
  done(session, "d1");

  const range = foldRange(session);
  const files = touchedFiles(session, range.shadowed);
  check("touchedFiles 如实报出读与写",
    files.read.length === 1 && files.read[0] === "C:/w/a.js" &&
      files.write.length === 1 && files.write[0] === "C:/w/b.js",
    JSON.stringify(files));

  check("折一次", foldOnce(ctx, session) === true);
  check("折完之后，同一次调用之间再无可收的内容",
    foldOnce(ctx, session) === false && countNotices(session) === 1,
    `surface = ${JSON.stringify(session.live())}`);
  check("落下的那条通告没有被后来这一次折掉",
    lastNotice(session) !== null, `surface = ${JSON.stringify(session.live())}`);

  const empty = makeSession();
  empty.append("system/message", { message: { content: [{ type: "text", text: "系统提示词" }] } }, { surfaceOp: "append" });
  check("表层只有系统提示词时返回 null", foldRange(empty) === null);
}

// ---------------------------------------------------------------- 场景 11

console.log("\n场景 11 · 分阶段推进：plan 不是边界，上次 done 之后的整段一起收");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 8);
  const d1 = done(session, "d1");

  check("阶段 A：折掉 start 之后那 16 条",
    foldOnce(ctx, session) === true && lastNotice(session)?.text === "tree_task消息：此处隐藏了16条过程上下文。",
    JSON.stringify(lastNotice(session)?.text));

  work(session, 4);
  const gap = session.live().slice(-8);
  const p = plan(session, "p1");
  work(session, 8);
  const d2 = done(session, "d2");

  const range = foldRange(session);
  check("阶段 B：起点回退到上次 done 的返回之后（区间里没有 create）",
    range !== null && range.from === session.live().indexOf(d1.result) + 1,
    `range=${JSON.stringify(range)}`);
  check("阶段 B：区间覆盖 plan 的调用与返回",
    range !== null && range.shadowed.includes(p.call) && range.shadowed.includes(p.result),
    `range=${JSON.stringify(range)}`);
  check("阶段 B：起点不是那次**追加子节点**的 plan（否则它前面那几条永远收不走）",
    range !== null && range.from !== session.live().indexOf(p.result) + 1,
    `from=${range?.from} plan结果=${session.live().indexOf(p.result)}`);
  const folded = foldOnce(ctx, session);
  const after = session.live();
  check("阶段 B：收走 26 个节点（过程 24 + plan 的调用与返回 2）",
    folded === true && lastNotice(session)?.text === "tree_task消息：此处隐藏了26条过程上下文。",
    JSON.stringify(lastNotice(session)?.text));
  check("上次 done 与这次 plan 之间的 8 条也一起收走了",
    gap.every((seq) => !after.includes(seq)), `gap=${JSON.stringify(gap)} surface=${JSON.stringify(after)}`);
  check("create 与两次 done 的调用与返回都还在，plan 的不在了",
    [c, d1, d2].every((each) => after.includes(each.call) && after.includes(each.result)) &&
      !after.includes(p.call) && !after.includes(p.result),
    `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 13

console.log("\n场景 13 · done → 过程 → plan → 过程 → done：plan 随过程一起收走");
{
  const session = makeSession();
  boot(session);
  const d1 = done(session, "d1");
  work(session, 4);
  const p = plan(session, "p1");
  work(session, 4);
  const d2 = done(session, "d2");

  const range = foldRange(session);
  check("区间从上次 done 的返回之后开始",
    range !== null && range.from === session.live().indexOf(d1.result) + 1,
    `range=${JSON.stringify(range)}`);
  check("区间把 plan 的调用与返回都罩住了（假 session 的 replace 校验要求 sourceEventSeqs 全覆盖）",
    range !== null && range.shadowed.includes(p.call) && range.shadowed.includes(p.result),
    `range=${JSON.stringify(range)}`);

  const folded = foldOnce(ctx, session);
  const after = session.live();
  check("收走 18 条：过程 8 + plan 的调用与返回 2 + 过程 8",
    folded === true && lastNotice(session)?.text === "tree_task消息：此处隐藏了18条过程上下文。",
    JSON.stringify(lastNotice(session)?.text));
  check("plan 的调用与返回不在表层了",
    !after.includes(p.call) && !after.includes(p.result), `surface = ${JSON.stringify(after)}`);
  check("两次 done 的调用与返回都还在",
    [d1, d2].every((each) => after.includes(each.call) && after.includes(each.result)),
    `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 12

console.log("\n场景 12 · 两次 done 紧邻：区间为空，什么都不注入");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 8);
  done(session, "d1");

  check("先折掉 start 之后那 16 条", foldOnce(ctx, session) === true && countNotices(session) === 1);

  const d2 = done(session, "d2");
  check("两次 done 之间没有过程：区间为空",
    foldRange(session) === null, `surface = ${JSON.stringify(session.live())}`);
  check("不折，也不再注入第二条通告",
    foldOnce(ctx, session) === false && countNotices(session) === 1,
    `surface = ${JSON.stringify(session.live())}`);
  check("第二次 done 的调用与返回都还在",
    session.live().includes(d2.call) && session.live().includes(d2.result),
    `surface = ${JSON.stringify(session.live())}`);
}

// ---------------------------------------------------------------- 场景 14

console.log("\n场景 14 · 追加子节点的 plan 永远成不了起点");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 1);
  const d1 = done(session, "d1");
  foldOnce(ctx, session);

  // 下一次 done 之前，先来一次"给任务补步骤"的 plan，再来一次。
  const p1 = plan(session, "p1");
  work(session, 2);
  const p2 = plan(session, "p2");
  work(session, 8);
  const d2 = done(session, "d2");

  const range = foldRange(session);
  check("起点回退到上次 done 的返回之后，而不是任何一次 plan",
    range !== null && range.from === session.live().indexOf(d1.result) + 1,
    `range=${JSON.stringify(range)} plan结果=${session.live().indexOf(p1.result)}`);
  check("两次补步骤的 plan 都在区间里",
    range !== null && range.shadowed.includes(p1.call) && range.shadowed.includes(p2.result),
    `range=${JSON.stringify(range)}`);

  const folded = foldOnce(ctx, session);
  const after = session.live();
  check("照折，plan 的调用与返回一起收走",
    folded === true && lastNotice(session)?.text === "tree_task消息：此处隐藏了24条过程上下文。",
    JSON.stringify(lastNotice(session)?.text));
  check("起点那次 create 与两次 done 的调用返回都还在",
    [c, d1, d2].every((each) => after.includes(each.call) && after.includes(each.result)),
    `surface = ${JSON.stringify(after)}`);
}

// ---------------------------------------------------------------- 场景 15
//
// 这一组是「需求模型」那一轮的新口径（`docs/09` §7）：用户输入可以收了，
// 但前提是它已经写进需求；需求完成时整条收成一条。

/** 一次 `tree_task_done`，指向指定的节点 id。 */
function doneFor(session, nodeId, callId) {
  const call = session.append(
    "assistant/message",
    { message: { content: [{ type: "tool-call", id: callId, name: "tree_task_done", arguments: JSON.stringify({ id: nodeId, result: "结果" }) }] } },
    { surfaceOp: "append" },
  ).seq;
  const result = session.append(
    "tool/result",
    { message: { role: "tool", toolCallId: callId, content: [{ type: "text", text: `tree_task_done 的返回` }] } },
    { surfaceOp: "append" },
  ).seq;
  return { call, result };
}

/** 写需求：`tree_task_requirement`。action 决定算不算「把用户的话写进需求」。 */
function writeRequirement(session, action, callId) {
  return toolCall(session, "tree_task_requirement", { id: "R1", action }, callId);
}

/** 一条需求的最小形状（渲染指针与「当前」时要用到）。 */
function planWith(id = "R1", status = "pending") {
  return { version: 3, goals: [{ id, title: "甲", status, archived: false, prerequisites: [], versions: [], tasks: [] }] };
}

/** 假 store：笔记表是给定的。 */
function storeWithNotes(items = []) {
  return { readNotes: () => ({ version: 1, items, updatedAt: null }) };
}

console.log("\n场景 15 · 用户的话写进需求之后，那一段才可以收");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 3);
  const said = humanSay(session, "改成深色");
  work(session, 3);
  const w = writeRequirement(session, "update", "w1");
  work(session, 3);
  const d = doneFor(session, "t-1", "d1");

  const preview = previewFold(session, planWith());
  check("区间里有用户消息，但它后面写过需求 → 不挡", preview.folds === true && preview.blocked === null,
    JSON.stringify(preview));
  check("照折", foldOnce(ctx, session, planWith(), storeWithNotes()) === true);
  check("那条用户消息被收走了", !session.live().includes(said), `surface = ${JSON.stringify(session.live())}`);
  check("写需求的那次调用也随过程收走",
    !session.live().includes(w.call) && lastNotice(session) !== null);
  check("done 的调用与返回留在表层", session.live().includes(d.call) && session.live().includes(d.result));
}

console.log("\n场景 16 · 用户的话没写进需求，就不收，并且说得出是哪一条");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 4);
  const said = humanSay(session, "改成深色");
  work(session, 4);
  const d = doneFor(session, "t-1", "d1");

  const preview = previewFold(session, planWith());
  check("预览报出被挡住、以及是哪一条用户消息", preview.folds === true && preview.blocked?.seq === said,
    JSON.stringify(preview));
  check("一个节点都不动", foldOnce(ctx, session, planWith(), storeWithNotes()) === false);
  check("用户消息与那条过程都还在",
    session.live().includes(said) && countNotices(session) === 0 && session.live().includes(d.call),
    `surface = ${JSON.stringify(session.live())}`);
}

console.log("\n场景 17 · 需求完成后把它整条收成一条");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 8);
  const d1 = doneFor(session, "t-1", "d1"); // 任务完成：先折一段
  foldOnce(ctx, session);
  const midNotice = lastNotice(session);
  check("任务完成先折出一段通告", midNotice !== null);

  work(session, 4);
  const d2 = doneFor(session, "R1", "d2"); // 需求完成：整条收走
  const range = foldRange(session, planWith());
  check("起点一路退到这条需求开工的那次 create",
    range !== null && range.from === session.live().indexOf(c.result) + 1,
    `range=${JSON.stringify(range)}`);
  check("中间那条任务级通告也在区间里", range !== null && range.shadowed.includes(midNotice.seq));

  foldOnce(ctx, session, planWith(), storeWithNotes());
  check("收完只剩一条通告", countNotices(session) === 1, `surface = ${JSON.stringify(session.live())}`);
  check("通告只写条数，不点名需求", lastNotice(session)?.text === "tree_task消息：此处隐藏了13条过程上下文。",
    JSON.stringify(lastNotice(session)?.text));
  check("create 与需求 done 的调用返回都还在",
    [c, d2].every((each) => session.live().includes(each.call) && session.live().includes(each.result)));
  check("任务 done 的那次调用也被收走了（它属于这条需求的过程）",
    !session.live().includes(d1.call));
}

console.log("\n场景 17b · 需求折完之后，每个 step 都不能再空折一次");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 8);
  doneFor(session, "R1", "d1");
  check("第一次：需求整条收起", foldOnce(ctx, session, planWith(), storeWithNotes()) === true);
  check("收起后只有一条通告", countNotices(session) === 1, `surface = ${JSON.stringify(session.live())}`);

  // 以前这里会一直折下去：done 的调用留在表层，终点每次都落在它上面，而区间里只剩刚插进去的通告。
  const again = foldRange(session, planWith());
  check("紧接着再算一次区间：只剩通告，返回 null", again === null, `range = ${JSON.stringify(again)}`);
  check("不再折、也不再插第二条通告",
    foldOnce(ctx, session, planWith(), storeWithNotes()) === false && countNotices(session) === 1,
    `surface = ${JSON.stringify(session.live())}`);

  work(session, 2);
  check("后面又来了一段过程（没有新的边界调用）：仍然不折",
    foldOnce(ctx, session, planWith(), storeWithNotes()) === false && countNotices(session) === 1,
    `surface = ${JSON.stringify(session.live())}`);
  check("那次 create 的调用与返回都还在", session.live().includes(c.call) && session.live().includes(c.result));
}

console.log("\n场景 17c · 需求整条全是工具调用、没有一段正文，也要收");
{
  // 生产现场就是这样：确认、开工、建计划、完成，一路只有工具调用，
  // 没有 assistant 的正文。照「只数正文」判会永远判成没内容，整条收不走。
  const session = makeSession();
  boot(session);
  const c = create(session, "c1", "R1");
  writeRequirement(session, "confirm", "w1");
  start(session, "s1");
  plan(session, "p1");
  const d = doneFor(session, "R1", "d1");

  const range = foldRange(session, planWith());
  check(
    "只有调用没有正文：照样从 create 之后收起",
    range !== null && range.from === session.live().indexOf(c.result) + 1,
    `range=${JSON.stringify(range)}`,
  );
  check("照折，只留一条通告", foldOnce(ctx, session, planWith(), storeWithNotes()) === true && countNotices(session) === 1);
  check("create 与需求 done 的调用返回还在", session.live().includes(c.call) && session.live().includes(d.call) && session.live().includes(d.result));
}

console.log("\n场景 18 · 通告带上区间里写过或改过的笔记");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 8);
  // 笔记写在 done 之前：位置落在第一次折叠的区间里（done 的调用与返回不进区间）。
  const noteSeq = session.live()[session.live().length - 1];
  doneFor(session, "t-1", "d1");

  const firstNotes = [{ key: "构建入口", text: "用 build.ps1", rev: 1, at: 1, seq: noteSeq }];
  foldOnce(ctx, session, planWith(), storeWithNotes(firstNotes));
  const first = lastNotice(session);
  check("第一次折叠的通告带上笔记",
    first !== null &&
      first.text.includes("这段里写过或改过的笔记：") &&
      first.text.includes("· 构建入口 (r1)：用 build.ps1"),
    JSON.stringify(first?.text));

  work(session, 4);
  const noteSeq2 = session.live()[session.live().length - 1];
  doneFor(session, "R1", "d2");
  // 需求级折叠把旧通告一起收走：笔记从旧通告正文里捡回来，
  // 同一名字以修订号大的那份为准。
  const secondNotes = [{ key: "构建入口", text: "改用 build2.ps1", rev: 2, at: 2, seq: noteSeq2 }];
  foldOnce(ctx, session, planWith(), storeWithNotes(secondNotes));
  const second = lastNotice(session);
  check("需求级折叠从旧通告捡回笔记，并带上新值",
    second !== null &&
      second.text.includes("· 构建入口 (r2)：改用 build2.ps1") &&
      !second.text.includes("用 build.ps1"),
    JSON.stringify(second?.text));
  check("上下文里仍然只有一条通告", countNotices(session) === 1);
  check("create 还在", session.live().includes(c.call));
}

console.log("\n场景 19 · 通告不带活跃需求指针");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  start(session, "s1");
  work(session, 8);
  doneFor(session, "t-1", "d1");
  foldOnce(ctx, session, { version: 3, goals: [{ id: "R9", title: "别的", status: "done", archived: false, prerequisites: [], versions: [], tasks: [] }] }, storeWithNotes());
  check("通告只讲折叠，不提示还有几条需求",
    lastNotice(session) !== null && !lastNotice(session)?.text.includes("活跃需求"),
    JSON.stringify(lastNotice(session)?.text));
  check("没有需求时也没有这句", activePointerIsSilent());

  function activePointerIsSilent() {
    const other = makeSession();
    boot(other);
    create(other, "c2");
    start(other, "s2");
    work(other, 8);
    doneFor(other, "t-1", "d2");
    foldOnce(ctx, other, { version: 3, goals: [] }, storeWithNotes());
    return !lastNotice(other)?.text.includes("活跃需求");
  }
}

// ---------------------------------------------------------------- 场景 20

console.log("\n场景 20 · start 只记录位置，不触发折叠");
{
  const session = makeSession();
  boot(session);
  create(session, "c1");
  work(session, 4);
  const s1 = start(session, "s1");

  check("start 之后没有 done：这一轮不折", foldRange(session) === null, JSON.stringify(foldRange(session)));
  check("折一次也不会插通告", foldOnce(ctx, session) === false && countNotices(session) === 0);
  check("start 的调用与返回都在", session.live().includes(s1.call) && session.live().includes(s1.result));
}

// ---------------------------------------------------------------- 场景 21

console.log("\n场景 21 · start 之后的第一次 done：从 start 折到 done");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 4);
  const s1 = start(session, "s1");
  work(session, 8);
  const d = doneFor(session, "t-1", "d1");
  const live = session.live();

  const range = foldRange(session);
  check(
    "起点在 start 的返回之后",
    range !== null && range.from === live.indexOf(s1.result) + 1,
    `range=${JSON.stringify(range)}`,
  );
  check("终点在 done 调用之前", range !== null && range.to === live.indexOf(d.call) - 1);
  check(
    "收走 start 之后的 16 个节点（8 条正文 + tool/result）",
    foldOnce(ctx, session) === true && lastNotice(session)?.text === "tree_task消息：此处隐藏了16条过程上下文。",
    JSON.stringify(lastNotice(session)?.text),
  );
  check(
    "start 与 done 的调用返回都在",
    [s1, d].every((each) => session.live().includes(each.call) && session.live().includes(each.result)),
  );
  check("create 没有进区间", session.live().includes(c.call) && session.live().includes(c.result));
}

// ---------------------------------------------------------------- 场景 22

console.log("\n场景 22 · 需求完成时把 start 之前那段一起收走");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  work(session, 2);
  const s1 = start(session, "s1");
  work(session, 8);
  doneFor(session, "t-1", "d1");
  foldOnce(ctx, session);
  const mid = lastNotice(session);

  work(session, 2);
  const d2 = doneFor(session, "R1", "d2");
  const range = foldRange(session, planWith());
  check(
    "起点退到这条需求开工的那次 create",
    range !== null && range.from === session.live().indexOf(c.result) + 1,
    `range=${JSON.stringify(range)}`,
  );
  check("中间那条任务级通告也在区间里", range !== null && range.shadowed.includes(mid.seq));

  foldOnce(ctx, session, planWith());
  check("收完只剩一条通告", countNotices(session) === 1, `surface = ${JSON.stringify(session.live())}`);
  check(
    "create 与需求 done 的调用返回都还在",
    [c, d2].every((each) => session.live().includes(each.call) && session.live().includes(each.result)),
  );
  check("start 的调用随过程收走", !session.live().includes(s1.call));
}

// ---------------------------------------------------------------- 场景 23

console.log("\n场景 23 · 被挡的段落等需求完成时补收");
{
  const session = makeSession();
  boot(session);
  const c = create(session, "c1");
  start(session, "s1");
  work(session, 2);
  const said = humanSay(session, "改成深色");
  work(session, 8);
  doneFor(session, "t-1", "d1");
  check("被挡：普通 done 不折", foldOnce(ctx, session, planWith()) === false && countNotices(session) === 0);

  writeRequirement(session, "update", "w1");
  work(session, 1);
  const d2 = doneFor(session, "R1", "d2");
  check(
    "需求完成时区间里写过需求，不挡",
    previewFold(session, planWith()).blocked === null,
    JSON.stringify(previewFold(session, planWith())),
  );
  check("照折", foldOnce(ctx, session, planWith()) === true);
  check("用户消息被收走", !session.live().includes(said));
  check("只剩一条通告", countNotices(session) === 1);
  check(
    "create 与需求 done 的调用返回还在",
    [c, d2].every((each) => session.live().includes(each.call) && session.live().includes(each.result)),
  );
}

// ---------------------------------------------------------------- 场景 24

console.log("\n场景 24 · 阈值按这一次 done 的区间算：不足 8 条不折，够了当场折");
{
  // start 之后 7 轮，一次 done —— 7 条正文，不够
  const short = makeSession();
  boot(short);
  create(short, "c1");
  start(short, "s1");
  work(short, 7);
  done(short, "d1");
  check("区间里 7 条正文，不到 8 条：不折",
    foldRange(short) === null && foldOnce(ctx, short) === false && countNotices(short) === 0,
    `range=${JSON.stringify(foldRange(short))}`);

  // 接着再 1 轮、第二个 done —— 区间从上一次 done 起算，只剩 1 条，仍然不折
  work(short, 1);
  done(short, "d2");
  check("第二次 done 的区间只有 1 条：仍然不折",
    foldRange(short) === null && foldOnce(ctx, short) === false && countNotices(short) === 0,
    `range=${JSON.stringify(foldRange(short))}`);

  // 一次性 8 轮，一次 done —— 8 条正文，当场折
  const enough = makeSession();
  boot(enough);
  create(enough, "c1");
  start(enough, "s1");
  work(enough, 8);
  const d3 = done(enough, "d3");
  check("区间里正好 8 条正文：当场折",
    foldOnce(ctx, enough) === true && countNotices(enough) === 1,
    `range=${JSON.stringify(foldRange(enough))}`);
  check("折走 16 个节点（8 条正文 + 8 条工具结果）",
    lastNotice(enough)?.text === "tree_task消息：此处隐藏了16条过程上下文。",
    JSON.stringify(lastNotice(enough)?.text));
  check("done 的调用返回还在表层",
    enough.live().includes(d3.call) && enough.live().includes(d3.result),
    `surface = ${JSON.stringify(enough.live())}`);

  // 三个步骤各 2–4 轮：每次 done 的区间都不到 8 条，一条都不折
  const steps = makeSession();
  boot(steps);
  create(steps, "c1");
  start(steps, "s1");
  work(steps, 3);
  done(steps, "e1");
  work(steps, 4);
  done(steps, "e2");
  work(steps, 2);
  done(steps, "e3");
  check("三个步骤各 2–4 轮：每次区间都不到 8 条，全程一条通告都没有",
    foldOnce(ctx, steps) === false && countNotices(steps) === 0,
    `surface = ${JSON.stringify(steps.live())}`);
}

// ---------------------------------------------------------------- 场景 25

console.log("\n场景 25 · 两条需求交错：R2 的折叠不碰 R1 的 create 与通告");
{
  const session = makeSession();
  boot(session);

  // R1 开场，做完一段并折过一次（留下一条通告）。
  const r1 = create(session, "c1", "R1");
  start(session, "s1");
  work(session, 8);
  done(session, "d1");
  foldOnce(ctx, session);
  const r1Notice = lastNotice(session);
  check("R1 先折出一段", r1Notice !== null);

  // R2 开场：它的 create 落在 R1 的通告之后。
  const r2 = create(session, "c2", "R2");
  work(session, 8);
  const d2 = done(session, "d2");

  check("R2 还没有 start / done 打头：这一轮不折",
    foldRange(session) === null, `range=${JSON.stringify(foldRange(session))}`);
  check("R1 的 create 与通告都还在",
    session.live().includes(r1.call) && session.live().includes(r1.result) &&
      session.live().includes(r1Notice.seq),
    `surface = ${JSON.stringify(session.live())}`);

  // R2 补一次 start，再完成：这一轮只收 R2 start 之后那段。
  start(session, "s2");
  work(session, 8);
  const d3 = done(session, "d3");
  const range = foldRange(session);
  check("R2 的折叠起点在它自己的 start 之后",
    range !== null && range.from === session.live().indexOf(session.live().find((seq) => seq === d3.call) ?? -1) - 16,
    `range=${JSON.stringify(range)}`);
  check("区间里没有 R1 的 create、通告，也没有 R2 自己的 create",
    range !== null &&
      !range.shadowed.includes(r1.call) &&
      !range.shadowed.includes(r1.result) &&
      !range.shadowed.includes(r1Notice.seq) &&
      !range.shadowed.includes(r2.call),
    `shadowed=${JSON.stringify(range?.shadowed)}`);

  const folded = foldOnce(ctx, session);
  const after = session.live();
  check("折完之后 R1 的 create、R1 的通告、R2 的 create 都还在",
    folded === true &&
      after.includes(r1.call) && after.includes(r1.result) &&
      after.includes(r1Notice.seq) &&
      after.includes(r2.call) && after.includes(r2.result),
    `surface = ${JSON.stringify(after)}`);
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
