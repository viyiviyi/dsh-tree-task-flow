/**
 * tools.js 的工具层自测（需求模型这一版）。
 *
 * 用假 ctx 与假 store 把工具层单独拎出来跑，覆盖这些事：
 *
 *   1. 十个工具都在；边界仍按工具名区分（`create` / `start` / `done`），`requirement` 不是边界。
 *   2. 提出需求先落**草稿**，确认之后才进活跃列表。
 *   3. 需求的改法：AI 直接改（版本 +1）/ 确认用户暂定版本 / 有歧义就退回。
 *   4. 归档与完成正交；归档不返回整棵树。
 *   5. 给需求加任务、任务不能再拆、完成时必须带 `result`、完成后的提示。
 *   6. 查询：列表（含计数与展开）、一次查多条、版本历史、关键词。
 *   7. 笔记：写、覆盖、查。
 *   8. 任何返回都**不截断**结果文本。
 *
 * 工具层不拦任何别的工具——检查点只是提示，没有 `tools/pre-execute` 闸门，
 * 所以假 ctx 只需要 `tools.register`。
 *
 * 跑：node verify-tools.mjs
 */

import { registerTools } from "./lib/tools.js";
import { updateByUser } from "./lib/requirement.js";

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

/** 现在这十个工具，顺序无关，只用来核对集合。 */
const NINE_TOOLS = [
  "tree_task_status",
  "tree_task_create",
  "tree_task_requirement",
  "tree_task_start",
  "tree_task_plan",
  "tree_task_done",
  "tree_task_update",
  "tree_task_drop",
  "tree_task_delete",
  "tree_task_note",
];

/** 已经删掉的工具——它们出现在注册表里就说明删漏了。 */
const REMOVED_TOOLS = ["tree_task_save", "tree_task_recall", "tree_task_forget"];

/** 假 ctx + 假 store + 假会话。 */
function makeHarness() {
  const plans = new Map();
  const notes = new Map();
  const tools = new Map();

  const ctx = {
    tools: {
      register(def) {
        if (tools.has(def.name)) throw new Error(`重复注册工具 ${def.name}`);
        tools.set(def.name, def);
      },
    },
  };

  const store = {
    readPlan: (sessionId) => plans.get(sessionId) ?? null,
    writePlan: (sessionId, plan) => {
      plans.set(sessionId, plan);
    },
    readNotes: (sessionId) => notes.get(sessionId) ?? { version: 1, items: [], updatedAt: null },
    writeNotes: (sessionId, state) => {
      notes.set(sessionId, state);
    },
  };

  registerTools(ctx, { store, cfg: {} });
  return { tools, store, plans, notes };
}

const execFor = (sessionId, name) => ({
  name,
  agent: { session: { id: sessionId, surface: { nodes: [0] } } },
});

/** 调一个工具，返回它的文本。 */
async function call(h, sessionId, name, args) {
  const def = h.tools.get(name);
  if (def === undefined) throw new Error(`没有工具 ${name}`);
  const value = await def.execute(args ?? {}, execFor(sessionId, name));
  return String(value?.text ?? "");
}

// ---------------------------------------------------------------- 场景 1

console.log("\n场景 1 · 十个工具的注册表与 schema");
{
  const h = makeHarness();

  check("恰好注册十个工具", h.tools.size === 10, `实际 ${h.tools.size}`);
  for (const name of NINE_TOOLS) check(`  ${name} 已注册`, h.tools.has(name));
  check(
    "记忆三工具都已移除",
    REMOVED_TOOLS.every((name) => !h.tools.has(name)),
    REMOVED_TOOLS.filter((name) => h.tools.has(name)).join(", "),
  );

  const done = h.tools.get("tree_task_done");
  check(
    "tree_task_done 把 result 列为必填",
    (done.parameters.required ?? []).includes("result"),
    JSON.stringify(done.parameters.required),
  );

  const create = h.tools.get("tree_task_create");
  check(
    "create 收 title / intro / detail / tasks，一个都不必填（草稿可以先只有详情）",
    Object.keys(create.parameters.properties).sort().join(",") === "detail,intro,tasks,title" &&
      create.parameters.required === undefined,
    JSON.stringify(create.parameters),
  );
  check(
    "create 的说明写清了先落草稿、要确认",
    create.description.includes("草稿") && create.description.includes("confirm"),
    create.description,
  );
  check(
    "create 的说明写明需求是任务的容器，不再提步骤",
    create.description.includes("需求是任务的容器") &&
      create.description.includes("挂在需求下面") &&
      !create.description.includes("步骤"),
    create.description,
  );

  const requirement = h.tools.get("tree_task_requirement");
  const actions = requirement.parameters.properties.action.enum.join(",");
  check(
    "requirement 的 action 枚举齐了七种",
    actions === "confirm,update,confirmChange,question,archive,unarchive,prerequisites",
    actions,
  );
  check(
    "requirement 只要求 action 必填（id 可换成 ids 批量归档）",
    (requirement.parameters.required ?? []).join(",") === "action",
    JSON.stringify(requirement.parameters.required),
  );
  check(
    "requirement 的说明写明归档支持批量",
    requirement.description.includes("可批量") &&
      requirement.parameters.properties.ids.description.includes("批量"),
    requirement.parameters.properties.ids.description,
  );
  check(
    "requirement 的说明写明暂定版本要确认、确认后版本号加一",
    requirement.description.includes("暂定版本") && requirement.description.includes("版本号加一"),
    requirement.description,
  );

  const plan = h.tools.get("tree_task_plan");
  check(
    "plan 只收 parentId 与 children，两个都必填",
    Object.keys(plan.parameters.properties).sort().join(",") === "children,parentId" &&
      (plan.parameters.required ?? []).sort().join(",") === "children,parentId",
  );
  check("plan 的说明撇清「建新需求」——那是 create", plan.description.includes("tree_task_create"));
  check(
    "plan 的说明讲明白调用前先读完资料",
    plan.description.includes("读完所需资料"),
    plan.description,
  );
  check(
    "plan 的说明写明只能给需求加任务、任务不能再拆、需求须已确认",
    plan.description.includes("向需求追加任务") &&
      plan.description.includes("parentId 是需求编号") &&
      plan.description.includes("不能再拆") &&
      plan.description.includes("须已确认") &&
      !plan.description.includes("步骤"),
    plan.description,
  );
  check(
    "start 的说明要求调用前先读取文件与文档，并写明完成任务不折叠、完成需求时从上一张折叠通告之后收到那次 done 之前且保留上一张通告",
    h.tools.get("tree_task_start").description.includes("调用前先读取") &&
      h.tools.get("tree_task_start").description.includes("完成任务也不折叠") &&
      h.tools.get("tree_task_start").description.includes("完成需求时") &&
      h.tools.get("tree_task_start").description.includes("从上一张折叠通告之后（此前没折叠过就从最前面）收到那次 done 之前") &&
      h.tools.get("tree_task_start").description.includes("上一张折叠通告保留"),
    h.tools.get("tree_task_start").description,
  );

  check(
    "done 的说明开头就是「完成任务或需求」",
    done.description.startsWith("完成任务或需求"),
    done.description.slice(0, 40),
  );
  check(
    "done 的说明讲清只有完成需求才折叠、从上一张折叠通告之后收到这次 done 之前并保留上一张通告，且 result 要能独立看懂",
    done.description.includes("折叠只在完成需求时发生") &&
      done.description.includes("完成任务不折叠") &&
      done.description.includes("从上一张折叠通告之后（此前没折叠过就从最前面）到这次 done 之前") &&
      done.description.includes("上一张折叠通告保留") &&
      done.description.includes("result 仍留在计划树里") &&
      !done.description.includes("步骤") &&
      done.description.includes("独立看懂"),
    done.description.slice(-80),
  );
  check(
    "done 的说明要求每完成一个任务或需求调用一次，不合并",
    done.description.includes("每完成一个任务或需求调用一次") && done.description.includes("不要合并"),
    done.description,
  );
  check(
    "done 的说明写明先有需求才有任务、不要干完活再补建",
    done.description.includes("先有需求才有任务") && done.description.includes("不要干完活再补建"),
    done.description,
  );
  check(
    "「折叠」只出现在 start 与 done 的描述里",
    [...h.tools]
      .filter(([, def]) => (def.description ?? "").includes("折叠"))
      .map(([name]) => name)
      .sort()
      .join(",") === "tree_task_done,tree_task_start",
    [...h.tools]
      .filter(([, def]) => (def.description ?? "").includes("折叠"))
      .map(([name]) => name)
      .join(", "),
  );

  check(
    "note 只收 key / text / query，都不是必填",
    Object.keys(h.tools.get("tree_task_note").parameters.properties).sort().join(",") === "key,query,text",
  );
  check(
    "status 支持一次查多条（ids 是数组）",
    h.tools.get("tree_task_status").parameters.properties.ids.type === "array",
  );

  const descHits = [...h.tools].filter(([, def]) => /needs/u.test(def.description ?? "")).map(([name]) => name);
  check("所有 description 都不提 needs", descHits.length === 0, descHits.join(", "));
}

// ---------------------------------------------------------------- 场景 2

console.log("\n场景 2 · 提出需求（草稿）");
{
  const h = makeHarness();
  const text = await call(h, "s1", "tree_task_create", { detail: "用户说：把菜单改成深色" });

  check("create 返回草稿编号", text.includes("R1"), text);
  check("create 提示：当前还是草稿，不能开始", text.includes("当前还是草稿，不能开始"), text);
  check(
    "create 提示：必要时先和用户沟通明确需求，确认后才能正式开始",
    text.includes("如有必要，请和用户沟通明确需求后再确认需求") &&
      text.includes("确认需求后才能正式开始。") &&
      !text.includes("下一步："),
    text,
  );

  const plan = h.plans.get("s1");
  check(
    "草稿落盘：状态 draft、没有版本历史、没有标题",
    plan.goals[0].status === "draft" && plan.goals[0].versions.length === 0 && plan.goals[0].title === "",
  );

  const list = await call(h, "s1", "tree_task_status", {});
  check("草稿不出现在活跃列表里，只在草稿区", list.includes("active: []") && list.includes("drafts:") && list.includes("id: R1"), list);

  const withTasks = await call(h, "s2", "tree_task_create", {
    title: "一口气写全",
    tasks: [{ title: "任务甲" }, { title: "任务乙" }],
  });
  const plan2 = h.plans.get("s2");
  check(
    "create 可以顺手带任务，任务是真任务（有自己的 id）",
    plan2.goals[0].tasks.length === 2 && /^t-/u.test(plan2.goals[0].tasks[0].id),
    withTasks,
  );
  check("带任务也还是草稿", plan2.goals[0].status === "draft");

  const draftDone = await call(h, "s1", "tree_task_done", { id: "R1", result: "做完了" });
  check(
    "done 对草稿给出可选的确认路径，而不是命令式下一步",
    draftDone.includes("还是草稿") &&
      draftDone.includes("可先调用 tree_task_requirement action=confirm id=R1 确认") &&
      draftDone.includes("再用 tree_task_done 完成。") &&
      !draftDone.includes("下一步："),
    draftDone,
  );
}

// ---------------------------------------------------------------- 场景 3

console.log("\n场景 3 · 确认草稿成正式需求");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "原话" });

  const noTitle = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm" });
  check(
    "confirm 缺标题被拒，并说明可在 confirm 时传入 title",
    noTitle.includes("没有确认") && noTitle.includes("标题") && noTitle.includes("可在 confirm 时传入 title（不超过 50 字）。"),
    noTitle,
  );

  const tooLong = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "confirm",
    title: "字".repeat(60),
  });
  check("confirm 标题超 50 字被拒", tooLong.includes("超过"), tooLong);

  const okText = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "confirm",
    title: "菜单改深色",
    intro: "菜单太亮，改成深色",
  });
  check("confirm 成功并报版本 v1", okText.includes("v1"), okText);
  check(
    "confirm 的提示：开始前需查阅必要信息后再 start，变更需求需再与用户确认",
    okText.includes("开始前需要查阅需求相关文件、文档等必要信息后，再调用 tree_task_start id=R1 开始工作") &&
      okText.includes("如有必要变更需求，需再次与用户确认。") &&
      !okText.includes("下一步："),
    okText,
  );

  const plan = h.plans.get("s1");
  check(
    "确认后：状态 pending、版本历史一条、by 是 ai",
    plan.goals[0].status === "pending" &&
      plan.goals[0].versions.length === 1 &&
      plan.goals[0].versions[0].by === "ai",
  );

  const list = await call(h, "s1", "tree_task_status", {});
  check("确认后出现在活跃列表里", list.includes("active:") && !list.includes("active: []") && list.includes("菜单改深色"), list);
}

// ---------------------------------------------------------------- 场景 4

console.log("\n场景 4 · 改需求（AI 改 / 确认用户改动 / 退回）");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "原话" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲", intro: "第一版" });

  const updated = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "update",
    intro: "第二版",
    change: "用户说要更深",
  });
  check("update 改正文后回到草稿，不升版", updated.includes("仍是草稿") && updated.includes("第二版"), updated);
  check(
    "update 回到草稿后提示可用 confirm 确认",
    updated.includes("要确认时可调用 tree_task_requirement action=confirm id=R1。") && !updated.includes("下一步："),
    updated,
  );
  check(
    "update 后状态是草稿、版本仍是一条",
    h.plans.get("s1").goals[0].status === "draft" && h.plans.get("s1").goals[0].versions.length === 1,
  );

  const reconfirmed = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm" });
  check("再次 confirm 生成 v2", reconfirmed.includes("v2"), reconfirmed);
  check(
    "再次 confirm（未开工）同样提示查阅必要信息后再 start",
    reconfirmed.includes("开始前需要查阅需求相关文件、文档等必要信息后，再调用 tree_task_start id=R1 开始工作") &&
      reconfirmed.includes("如有必要变更需求，需再次与用户确认。") &&
      !reconfirmed.includes("下一步："),
    reconfirmed,
  );

  // 造一份"用户提交的暂定版本"：工具层没有这个动作，那是面板按钮，直接改状态。
  const plan = h.plans.get("s1");
  updateByUser(plan, "R1", { intro: "用户自己改的", change: "改成夜间" });

  const blocked = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "update",
    intro: "AI 还想改",
  });
  check("有暂定版本时 AI 改正文被拒", blocked.includes("暂定版本"), blocked);

  const doneBlocked = await call(h, "s1", "tree_task_done", { id: "R1", result: "总结" });
  check("有暂定版本时完成需求被拒", doneBlocked.includes("先确认"), doneBlocked);

  const questioned = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "question",
    question: "「夜间」指配色还是自动切换？",
  });
  check("question 把疑问记下来", questioned.includes("等用户改"), questioned);
  check(
    "question 提示：可询问用户，回复调整后再 confirmChange 确认",
    questioned.includes("可询问用户；等用户回复并调整后，再用 tree_task_requirement action=confirmChange 确认。") &&
      !questioned.includes("下一步："),
    questioned,
  );
  check("question 不升版", h.plans.get("s1").goals[0].versions.length === 2);

  const confirmed = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "confirmChange",
  });
  check("confirmChange 转正并报 v3", confirmed.includes("v3"), confirmed);
  check(
    "confirmChange（未开工）提示查阅必要信息后再 start，不重复要求与用户确认变更",
    confirmed.includes("开始前需要查阅需求相关文件、文档等必要信息后，再调用 tree_task_start id=R1 开始工作。") &&
      !confirmed.includes("如有必要变更需求") &&
      !confirmed.includes("下一步："),
    confirmed,
  );
  check(
    "转正后正文是用户改的那一版，by 记 user",
    h.plans.get("s1").goals[0].intro.includes("用户自己改的") && h.plans.get("s1").goals[0].versions[2].by === "user",
  );
  check("转正后暂定版本清空", h.plans.get("s1").goals[0].pending === null);
}

// ---------------------------------------------------------------- 场景 5

console.log("\n场景 5 · 归档与前置");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });
  await call(h, "s1", "tree_task_create", { detail: "y" });
  await call(h, "s1", "tree_task_requirement", { id: "R2", action: "confirm", title: "乙" });

  const archived = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "archive" });
  check("archive 报一句结果，不倒整棵树", archived.includes("已归档") && !archived.includes("已归档（"), archived);

  const list = await call(h, "s1", "tree_task_status", {});
  check("归档后活跃剩一条、已归档一条", list.includes("archived:") && !list.includes("archived: []") && list.includes("乙"), list);
  check(
    "归档的未完成需求在列表里写「已归档」，只有活跃那条还写「进行中」",
    list.includes("status: 已归档") && list.split("status: 进行中").length - 1 === 1,
    list,
  );

  const archivedDetail = await call(h, "s1", "tree_task_status", { ids: ["R1"] });
  check(
    "查一条已归档的未完成需求：状态也是「已归档」",
    archivedDetail.includes("status: 已归档") && archivedDetail.includes("archived: true"),
    archivedDetail,
  );

  const again = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "archive" });
  check("重复归档说「本来就是归档状态」", again.includes("本来就是归档状态"), again);

  const back = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "unarchive" });
  check("unarchive 把它放回活跃", back.includes("取消归档"), back);

  const pre = await call(h, "s1", "tree_task_requirement", {
    id: "R2",
    action: "prerequisites",
    ids: ["R1"],
  });
  check("设前置成功并报出来", pre.includes("R1"), pre);
  check(
    "前置那一行不把同一个编号说两遍",
    pre.includes("prerequisites:") && pre.includes("R1（未完成）") && !pre.includes("缺 R1（"),
    pre,
  );
  const cycle = await call(h, "s1", "tree_task_requirement", {
    id: "R1",
    action: "prerequisites",
    ids: ["R2"],
  });
  check("成环被拒", cycle.includes("成环"), cycle);
  const unknownAction = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "nope" });
  check("不认识的动作被拒", unknownAction.includes("不认识的动作"), unknownAction);
}

// ---------------------------------------------------------------- 场景 6

console.log("\n场景 6 · 任务");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });

  const added = await call(h, "s1", "tree_task_plan", {
    parentId: "R1",
    children: [{ title: "任务一" }, { title: "任务二" }],
  });
  check("给需求加任务报「任务」", added.includes("added_tasks:") && added.includes("任务一"), added);
  check(
    "加任务后（未开工）提示：可用 start、任务完成后可用 done，且不再提步骤",
    added.includes("开始这条需求可用 tree_task_start id=R1；任务完成后可用 tree_task_done 记录结果。") &&
      !added.includes("步骤") &&
      !added.includes("下一步："),
    added,
  );
  check("返回只给这条需求的进度，不是整个列表", added.includes("R1") && !added.includes("需求列表"));

  const plan = h.plans.get("s1");
  const taskA = plan.goals[0].tasks[0];
  check("新任务不带 steps 字段", !Object.hasOwn(taskA, "steps"), JSON.stringify(taskA));
  const tooDeep = await call(h, "s1", "tree_task_plan", { parentId: taskA.id, children: [{ title: "更深" }] });
  check(
    "任务是最低一级，不能再往下加",
    tooDeep.includes("最低一级") && tooDeep.includes("不能再拆") && tooDeep.includes("只能给需求追加任务"),
    tooDeep,
  );
  check("被拒后任务下没有多出任何东西", h.plans.get("s1").goals[0].tasks.length === 2 && !Object.hasOwn(taskA, "steps"));

  const noResult = await call(h, "s1", "tree_task_done", { id: taskA.id });
  check("done 缺 result 被拒", noResult.includes("没有完成"), noResult);
  check("被拒后节点状态不变", h.plans.get("s1").goals[0].tasks[0].status === "pending");

  const doneTask = await call(h, "s1", "tree_task_done", { id: taskA.id, result: "这个任务做了" });
  check(
    "完成任务后记下结果并提示下一个任务还在",
    doneTask.includes("任务已完成") &&
      doneTask.includes("接下来需要进行任务") &&
      doneTask.includes("任务二") &&
      doneTask.includes("还剩 1 个任务") &&
      !doneTask.includes("步骤") &&
      taskA.status === "done" &&
      taskA.result.text === "这个任务做了",
    doneTask,
  );
  const stepsField = await call(h, "s1", "tree_task_status", { ids: ["R1"] });
  check(
    "状态详情里的任务没有 steps 字段",
    stepsField.includes("tasks:") && stepsField.includes(taskA.id) && !stepsField.includes("steps:"),
    stepsField,
  );

  const rename = await call(h, "s1", "tree_task_update", { id: taskA.id, title: "任务一（改名）" });
  check("update 能改任务标题", rename.includes("title"), rename);
  check(
    "改任务标题恢复原样，不附下一步提示",
    !rename.includes("检查点") && !rename.includes("接下来需要进行") && rename.includes("任务一（改名）"),
    rename,
  );

  const refuseRequirement = await call(h, "s1", "tree_task_update", { id: "R1", title: "改需求" });
  check("update 拒绝改需求（要留版本历史）", refuseRequirement.includes("tree_task_requirement"), refuseRequirement);
}

// ---------------------------------------------------------------- 场景 6b

console.log("\n场景 6b · 开始需求");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });

  const draft = await call(h, "s1", "tree_task_start", { id: "R1" });
  check("草稿不能开工，先确认", draft.includes("仍是草稿") && draft.includes("confirm"), draft);
  check("草稿没有被记上开始时间", h.plans.get("s1").goals[0].startedAt === undefined);

  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲", intro: "简介一句" });
  await call(h, "s1", "tree_task_plan", { parentId: "R1", children: [{ title: "任务一" }] });
  const taskA = h.plans.get("s1").goals[0].tasks[0];
  await call(h, "s1", "tree_task_done", { id: taskA.id, result: "这个任务做了" });

  const text = await call(h, "s1", "tree_task_start", { id: "R1" });
  check("开始需求返回这条需求的详情",
    text.includes("R1 需求开始，需求详情：") && text.includes("requirement:") && text.includes("简介一句") && text.includes("任务一"),
    text);
  check("任务的 result 缩进在任务节点内（与 status 同级）",
    text.includes("\n      result: 这个任务做了"), text);
  check("记下开始时间", typeof h.plans.get("s1").goals[0].startedAt === "number");
  check(
    "start 返回附可选提示：任务可按需拆分，每完成一个任务或需求调一次 done",
    text.includes("任务是可选的拆分方式：需要时可用 tree_task_plan 添加任务（parentId=R1）；每完成一个任务或需求调用一次 tree_task_done。") &&
      !text.includes("步骤") &&
      !text.includes("下一步："),
    text,
  );
  check("找不到的需求开工被拒", (await call(h, "s1", "tree_task_start", { id: "R9" })).includes("找不到需求"));

  await call(h, "s1", "tree_task_done", { id: "R1", result: "做完了" });
  const again = await call(h, "s1", "tree_task_start", { id: "R1" });
  check("已经完成的需求不能再开工", again.includes("不能再开工"), again);
}

// ---------------------------------------------------------------- 场景 7

console.log("\n场景 6c · 提示随状态变化");
{
  const h = makeHarness();
  const created = await call(h, "s5", "tree_task_create", { title: "导出的需求" });
  check(
    "create 即使带了标题，也提示草稿不能开始、必要时先与用户沟通确认",
    created.includes("当前还是草稿，不能开始") &&
      created.includes("如有必要，请和用户沟通明确需求后再确认需求；确认需求后才能正式开始。") &&
      !created.includes("下一步："),
    created,
  );

  const confirmed = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "confirm" });
  check(
    "首次确认：开始前需查阅必要信息后 start，变更需求需再与用户确认",
    confirmed.includes("开始前需要查阅需求相关文件、文档等必要信息后，再调用 tree_task_start id=R1 开始工作，如有必要变更需求，需再次与用户确认。") &&
      !confirmed.includes("下一步："),
    confirmed,
  );

  const started = await call(h, "s5", "tree_task_start", { id: "R1" });
  check(
    "开工返回：任务是可选的拆分方式，每完成一个任务或需求调一次 done",
    started.includes("任务是可选的拆分方式：需要时可用 tree_task_plan 添加任务（parentId=R1）；每完成一个任务或需求调用一次 tree_task_done。") &&
      !started.includes("步骤"),
    started,
  );

  const addedTasks = await call(h, "s5", "tree_task_plan", { parentId: "R1", children: [{ title: "任务甲" }] });
  check(
    "已开工加任务：提示任务完成后可用 done，不再提步骤",
    addedTasks.includes("任务完成后可用 tree_task_done 记录结果。") &&
      !addedTasks.includes("tree_task_start") &&
      !addedTasks.includes("步骤") &&
      !addedTasks.includes("下一步："),
    addedTasks,
  );

  const updated = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "update", intro: "用户补充" });
  check(
    "已开工的需求被改正文：仍是草稿，提示要确认时可调用 confirm",
    updated.includes("要确认时可调用 tree_task_requirement action=confirm id=R1。") && !updated.includes("下一步："),
    updated,
  );
  const reconfirmed = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "confirm" });
  check(
    "已开工的需求重新确认：按新版本继续推进，不再提示 start",
    reconfirmed.includes("修改后的版本已生效，可按新版本继续推进；每完成一个任务或需求调用一次 tree_task_done。") &&
      !reconfirmed.includes("tree_task_start") &&
      !reconfirmed.includes("下一步："),
    reconfirmed,
  );

  updateByUser(h.plans.get("s5"), "R1", { intro: "用户自己改的", change: "改一下" });
  const questioned = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "question", question: "指什么？" });
  check(
    "question：可询问用户，回复调整后再 confirmChange 确认",
    questioned.includes("可询问用户；等用户回复并调整后，再用 tree_task_requirement action=confirmChange 确认。") &&
      !questioned.includes("下一步："),
    questioned,
  );
  const changed = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "confirmChange" });
  check(
    "已开工的需求确认变更：按新版本继续推进",
    changed.includes("修改后的版本已生效，可按新版本继续推进；每完成一个任务或需求调用一次 tree_task_done。") &&
      !changed.includes("下一步："),
    changed,
  );

  const noop = await call(h, "s5", "tree_task_requirement", { id: "R1", action: "update", change: "只登记说明" });
  check("只登记说明的 update 不改变状态，也不提示 confirm", noop.includes("没有变化") && !noop.includes("action=confirm"), noop);

  await call(h, "s6", "tree_task_create", { detail: "只有详情" });
  const missing = await call(h, "s6", "tree_task_requirement", { id: "R1", action: "confirm" });
  check(
    "confirm 缺标题被拒时说明怎么补",
    missing.includes("标题") && missing.includes("可在 confirm 时传入 title（不超过 50 字）。"),
    missing,
  );
}

console.log("\n场景 7 · 完成任务与需求时的提示");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });
  await call(h, "s1", "tree_task_plan", { parentId: "R1", children: [{ title: "任务一" }, { title: "任务二" }] });
  const plan = h.plans.get("s1");
  const [taskA, taskB] = plan.goals[0].tasks;

  const first = await call(h, "s1", "tree_task_done", { id: taskA.id, result: "甲完成" });
  check("完成一个任务时提示还剩几个", first.includes("还剩 1 个任务"), first);

  const last = await call(h, "s1", "tree_task_done", { id: taskB.id, result: "乙完成" });
  check(
    "任务都完了：只由检查点给一次下一步，不叠加「可以写总结」那句",
    last.includes("请确认需求 R1 是否完成") && !last.includes("任务都完了") && !last.includes("可以写总结"),
    last,
  );

  const noSummary = await call(h, "s1", "tree_task_done", { id: "R1", result: "   " });
  check("完成需求必须有总结", noSummary.includes("没有完成"), noSummary);

  const summary = await call(h, "s1", "tree_task_done", { id: "R1", result: "做完了，坑在 README" });
  check(
    "需求完成时返回固定句式，结果不再重复",
    summary.includes("R1 需求已完成。") &&
      !summary.includes("已完成，结果：") &&
      !summary.includes("做完了，坑在 README"),
    summary,
  );
  const saved = h.plans.get("s1").goals[0];
  check(
    "总结落进 result，状态 done",
    saved.status === "done" && saved.result.text.includes("坑在 README"),
  );
  check("整个会话结束时有收尾提示", summary.includes("全部完成"), summary);
}

// ---------------------------------------------------------------- 场景 8

console.log("\n场景 8 · 放弃与删除");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });
  const confirmed = await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });
  check(
    "confirm 的返回报版本与提示，不拼需求详情",
    confirmed.includes("已确认 R1 为正式需求（v1）") &&
      confirmed.includes("开始前需要查阅需求相关文件、文档等必要信息后，再调用 tree_task_start id=R1 开始工作") &&
      !confirmed.includes("requirement:"),
    confirmed,
  );
  await call(h, "s1", "tree_task_plan", { parentId: "R1", children: [{ title: "任务一" }] });
  const taskId = h.plans.get("s1").goals[0].tasks[0].id;

  const dropped = await call(h, "s1", "tree_task_drop", { id: "R1" });
  check("放弃需求会报出被放弃的东西", dropped.includes("已放弃需求 R1"), dropped);
  check("任务也跟着放弃", h.plans.get("s1").goals[0].tasks[0].status === "dropped");

  const list = await call(h, "s1", "tree_task_status", {});
  check("放弃的需求仍在活跃列表里（划掉）", list.includes("已放弃"), list);

  await call(h, "s2", "tree_task_create", { detail: "y" });
  await call(h, "s2", "tree_task_requirement", { id: "R1", action: "confirm", title: "乙" });
  const dropUnknown = await call(h, "s2", "tree_task_drop", { id: "R7" });
  check("放弃不存在的节点说清楚", dropUnknown.includes("没有放弃") && dropUnknown.includes("R7"), dropUnknown);
  const removed = await call(h, "s2", "tree_task_delete", { id: "R1" });
  check("删掉最后一条需求后说「现在没有需求了」", removed.includes("现在没有需求了"), removed);

  const draftDelete = await call(h, "s3", "tree_task_create", { detail: "z" });
  const delDraft = await call(h, "s3", "tree_task_delete", { id: "R1" });
  check("草稿也能直接删", delDraft.includes("已删除") && h.plans.get("s3").goals.length === 0);
}

console.log("\n场景 8b · 批量放弃 / 删除 / 归档");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "a" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });
  await call(h, "s1", "tree_task_plan", {
    parentId: "R1",
    children: [{ title: "一" }, { title: "二" }, { title: "三" }],
  });
  const plan = h.plans.get("s1");
  const [t1, t2, t3] = plan.goals[0].tasks.map((each) => each.id);

  const dropped = await call(h, "s1", "tree_task_drop", { ids: [t1, t2, t2, "nope"] });
  check(
    "批量放弃一次处理多个",
    dropped.includes("已放弃 2 个节点") && dropped.includes("任务「一」") && dropped.includes("任务「二」"),
    dropped,
  );
  check("同一个 id 给两遍只算一次", !dropped.includes("已放弃 3 个"), dropped);
  check("找不到的 id 单独报出来", dropped.includes("已经不在了") && dropped.includes("nope"), dropped);
  check(
    "该放弃的都真的放弃了，没点的没动",
    plan.goals[0].tasks[0].status === "dropped" &&
      plan.goals[0].tasks[1].status === "dropped" &&
      plan.goals[0].tasks[2].status !== "dropped",
  );

  const removed = await call(h, "s1", "tree_task_delete", { ids: ["R1", t3] });
  check("批量删除：父节点连子孙一起摘掉", removed.includes("已删除") && h.plans.get("s1").goals.length === 0, removed);
  check("被父节点带走的子节点记成「已经不在了」", removed.includes("已经不在了") && removed.includes(t3), removed);

  const h2 = makeHarness();
  for (const title of ["甲", "乙", "丙"]) {
    const created = await call(h2, "s1", "tree_task_create", { detail: title });
    const id = created.match(/R\d+/u)[0];
    await call(h2, "s1", "tree_task_requirement", { id, action: "confirm", title });
  }
  const archived = await call(h2, "s1", "tree_task_requirement", { action: "archive", ids: ["R1", "R2", "R9"] });
  check(
    "批量归档一次处理多条",
    archived.includes("已归档 2 条") && archived.includes("R1") && archived.includes("R2"),
    archived,
  );
  check("批量里不存在的编号单独报出来", archived.includes("R9"), archived);
  check("真的归档了两条", h2.plans.get("s1").goals.filter((each) => each.archived === true).length === 2);
  check(
    "不存在的编号不会顺手把别的也归档",
    h2.plans.get("s1").goals.find((each) => each.id === "R3").archived !== true,
  );

  const unarchived = await call(h2, "s1", "tree_task_requirement", { action: "unarchive", ids: ["R1", "R2"] });
  check("批量取消归档", unarchived.includes("已取消归档 2 条"), unarchived);
  check("取消之后一条归档都没有了", h2.plans.get("s1").goals.every((each) => each.archived !== true));
}

// ---------------------------------------------------------------- 场景 9

console.log("\n场景 9 · 查询");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "第一条的详情" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "改菜单", intro: "太亮" });
  await call(h, "s1", "tree_task_create", { detail: "第二条的详情" });
  await call(h, "s1", "tree_task_requirement", { id: "R2", action: "confirm", title: "加导出", intro: "要 CSV" });
  await call(h, "s1", "tree_task_requirement", { id: "R2", action: "update", detail: "更长更长的详情", change: "补了细节" });
  // update 把需求放回草稿，要再确认一次才有第二版。
  await call(h, "s1", "tree_task_requirement", { id: "R2", action: "confirm", change: "确认补充的细节" });

  const list = await call(h, "s1", "tree_task_status", {});
  check("列表带两条需求", list.includes("requirements:") && list.includes("改菜单") && list.includes("加导出"), list);
  check("列表只给标题与简介，不给详情", !list.includes("更长更长的详情"));

  const one = await call(h, "s1", "tree_task_status", { ids: ["R2"] });
  check("按编号查详情会给出详情全文", one.includes("更长更长的详情"), one);
  check("默认节包含任务列表", one.includes("requirement:") && one.includes("tasks: []"), one);

  const withVersions = await call(h, "s1", "tree_task_status", { ids: ["R2"], include: ["detail", "versions"] });
  check("要历史就给版本历史，两次改动都在",
    withVersions.includes("versions:") && withVersions.includes("- n: 1") && withVersions.includes("- n: 2"),
    withVersions);

  const many = await call(h, "s1", "tree_task_status", { ids: ["R1", "R2"] });
  check("一次查多条，两条都在", many.includes("R1") && many.includes("R2") && many.includes("---"));

  const missing = await call(h, "s1", "tree_task_status", { ids: ["R9"] });
  check("查不存在的需求说清楚", missing.includes("找不到需求 R9"));

  const matched = await call(h, "s1", "tree_task_status", { match: "CSV" });
  check("按关键词找得到（在简介里）", matched.includes("加导出") && !matched.includes("改菜单"));

  const empty = await call(h, "s9", "tree_task_status", {});
  check("空会话给出下一步提示", empty.includes("还没有需求"), empty);
}

// ---------------------------------------------------------------- 场景 10

console.log("\n场景 10 · 笔记");
{
  const h = makeHarness();

  const wrote = await call(h, "s1", "tree_task_note", { key: "构建入口", text: "用 build.ps1" });
  check("写笔记当场返回", wrote.includes("已记下") && wrote.includes("r1"), wrote);

  const again = await call(h, "s1", "tree_task_note", { key: "构建入口", text: "用 build.ps1 -Release" });
  check("同名覆盖，修订号 +1", again.includes("已更新") && again.includes("r2"), again);

  await call(h, "s1", "tree_task_note", { key: "偏好", text: "回答简短" });

  const all = await call(h, "s1", "tree_task_note", {});
  check("不给参数就是查全部，输出是 YAML",
    all.includes("notes: # 全部 2 条") &&
      all.includes("  - key: 构建入口") &&
      all.includes("    rev: 2") &&
      all.includes("    text: 用 build.ps1 -Release") &&
      all.includes("  - key: 偏好"),
    all);
  check("查询结果里没有 Markdown 的列表符号", !all.includes("- **"), all);

  const found = await call(h, "s1", "tree_task_note", { query: "Release" });
  check("按关键词查，抬头写明条件",
    found.includes("notes: # 匹配「Release」1 条") && found.includes("构建入口") && !found.includes("偏好"),
    found);

  const empty = await call(h, "s2", "tree_task_note", {});
  check("没有笔记时给写法的提示", empty.includes("还没有笔记"), empty);

  const bad = await call(h, "s3", "tree_task_note", { key: "名字" });
  check("只给 key 不给 text 时被拒（不会写空笔记）", bad.includes("没有记下"), bad);

  check(
    "笔记真的写进 store 了",
    h.notes.get("s1").items.length === 2 && h.notes.get("s1").items[0].rev === 2,
  );
}

// ---------------------------------------------------------------- 场景 11

console.log("\n场景 11 · 不截断");
{
  const h = makeHarness();
  await call(h, "s1", "tree_task_create", { detail: "x" });
  await call(h, "s1", "tree_task_requirement", { id: "R1", action: "confirm", title: "甲" });
  await call(h, "s1", "tree_task_plan", { parentId: "R1", children: [{ title: "任务一" }] });
  const taskId = h.plans.get("s1").goals[0].tasks[0].id;

  const long = `${"很长的交付说明。".repeat(60)}结尾标记`;
  await call(h, "s1", "tree_task_done", { id: taskId, result: long });

  const detail = await call(h, "s1", "tree_task_status", { ids: ["R1"] });
  check("任务结果原样出现在详情里，一个字都没截", detail.includes("结尾标记"), "");
  check("详情里带着完整长度", detail.includes("很长的交付说明。".repeat(60)));
}

// ---------------------------------------------------------------- 结尾

console.log("");
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项`);
} else {
  console.log(`${pass} 项通过，${failures.length} 项失败：`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exitCode = 1;
}
