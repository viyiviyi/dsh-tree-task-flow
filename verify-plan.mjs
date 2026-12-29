/**
 * plan.js 的纯逻辑自测。
 *
 * 计划树不碰 DSH、不碰磁盘，所以这一层可以在插件目录直接跑，不需要任何宿主包。
 * 层级固定为 需求 → 任务 两级。覆盖：建树、activePath 推导、完成与结果、检查点判定、
 * 丢弃级联、修改、渲染，以及旧数据里遗留的 steps 不再被读取或改写。
 *
 * 跑法：`node verify-plan.mjs`。
 */

import { addChildren, addGoal, activePath, checkpointOf, complete, createPlan, deleteNode, doneNotice, doneReply, dropNode, findNode, goalsOf, levelLabel, renderContinue, renderGoal, renderTree, updateNode } from "./lib/plan.js";

let pass = 0;
const failures = [];

/**
 * 断言。`cond` 可以直接是布尔，也可以是个返回布尔的函数——这个文件里的断言
 * 都写成函数，好在里面建 fixture、调一串 API；早先这里只判断 `if (cond)`，
 * 函数对象本身永远为真，于是 53 条断言全在空转。现在函数会被调用，抛异常算失败。
 */
function check(name, cond, detail) {
  let value = cond;
  let note = detail;
  if (typeof cond === "function") {
    try {
      value = cond();
    } catch (error) {
      value = false;
      note = `断言抛异常：${String(error?.message ?? error)}`;
    }
  }
  if (value) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(note ? `${name} — ${note}` : name);
    console.log(`  FAIL  ${name}${note ? ` — ${note}` : ""}`);
  }
}

/**
 * 一棵固定的两级树：需求 + 两个任务，都还没有结果。
 * 用固定的时间戳，断言时间字段时不必容忍抖动。
 */
function fixture(now = 1_700_000_000_000) {
  const plan = createPlan(
    { title: "需求", tasks: [{ title: "任务A" }, { title: "任务B" }] },
    now,
  );
  const [goal] = plan.goals;
  const [taskA, taskB] = goal.tasks;
  return { plan, goal, taskA, taskB, now };
}

console.log("场景 1 · 建树");

check("一个需求 + 若干任务，状态都是 pending，任务下面没有 steps 字段", () => {
  const { goal, taskA, taskB } = fixture();
  return (
    goal.tasks.length === 2 &&
    goal.status === "pending" &&
    taskA.status === "pending" &&
    taskB.status === "pending" &&
    !Object.hasOwn(taskA, "steps") &&
    !Object.hasOwn(taskB, "steps")
  );
});

check("tasks 为空时拒绝建树", () => {
  let threw = false;
  try {
    createPlan({ title: "需求", tasks: [] });
  } catch {
    threw = true;
  }
  return threw;
});

check("标题留空时给占位而不是空字符串", () => {
  const plan = createPlan({ title: "   ", tasks: [{ title: "" }] });
  return plan.goals[0].title === "(未命名需求)" && plan.goals[0].tasks[0].title === "(未命名任务)";
});

check("任务都带 createdAt，result 为空", () => {
  const { taskA } = fixture();
  return (
    taskA.createdAt === 1_700_000_000_000 &&
    taskA.completedAt === null &&
    taskA.result === null
  );
});

console.log("\n场景 2 · activePath 推导");

check("推导出第一个待办任务", () => {
  const { plan, goal, taskA } = fixture();
  const active = activePath(plan);
  return active.goal.id === goal.id && active.task.id === taskA.id && !("step" in active);
});

check("需求下没有任务时，task 为 null", () => {
  const plan = createPlan({ title: "需求", tasks: [{ title: "占位" }] });
  plan.goals[0].tasks = [];
  const active = activePath(plan);
  return active !== null && active.goal.id === plan.goals[0].id && active.task === null;
});

check("需求下没有未结束的任务时，task 为 null", () => {
  const { plan, taskA, taskB, goal } = fixture();
  dropNode(plan, taskA.id);
  dropNode(plan, taskB.id);
  const active = activePath(plan);
  return active !== null && active.goal.id === goal.id && active.task === null;
});

check("一个任务完成后，activePath 移到下一个", () => {
  const { plan, taskA, taskB } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const active = activePath(plan);
  return active.task !== null && active.task.id === taskB.id;
});

check("整棵树结束后 activePath 为 null", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  complete(plan, taskB.id, "任务B 的结果");
  complete(plan, goal.id, "需求的结果");
  return activePath(plan) === null;
});

console.log("\n场景 3 · 查找与称呼");

check("findNode 给出层级与沿途节点", () => {
  const { plan, goal, taskA } = fixture();
  const g = findNode(plan, goal.id);
  const t = findNode(plan, taskA.id);
  return (
    g.level === "goal" &&
    g.task === null &&
    g.node === goal &&
    t.level === "task" &&
    t.goal === goal &&
    t.task === taskA &&
    t.node === taskA &&
    !("step" in g) &&
    !("step" in t)
  );
});

check("找不到时返回 null", () => {
  const { plan } = fixture();
  return findNode(plan, "x-nope") === null && findNode(null, "x") === null;
});

check("层级称呼只有 需求 / 任务", () => {
  return levelLabel("goal") === "需求" && levelLabel("task") === "任务";
});

console.log("\n场景 4 · 完成必须交出结果");

check("完成后记下 status / result / completedAt", () => {
  const { plan, taskA, now } = fixture();
  const r = complete(plan, taskA.id, "写完了", now + 5);
  return (
    r.ok === true &&
    taskA.status === "done" &&
    taskA.result.text === "写完了" &&
    taskA.result.at === now + 5 &&
    taskA.completedAt === now + 5
  );
});

check("result 前后空白被裁掉", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "  正文  ");
  return taskA.result.text === "正文";
});

check("空白 result 被拒，且节点状态不变", () => {
  const { plan, taskA } = fixture();
  const r = complete(plan, taskA.id, "   \n  ");
  return r.ok === false && taskA.status === "pending" && taskA.result === null;
});

check("非字符串 result 被拒", () => {
  const { plan, taskA } = fixture();
  return complete(plan, taskA.id, { text: "x" }).ok === false && taskA.status === "pending";
});

check("重复完成被拒，而不是静默改状态", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "第一次");
  const r = complete(plan, taskA.id, "第二次");
  return r.ok === false && taskA.result.text === "第一次";
});

check("完成一个已被丢弃的节点被拒", () => {
  const { plan, taskA } = fixture();
  dropNode(plan, taskA.id);
  return complete(plan, taskA.id, "试试").ok === false && taskA.status === "dropped";
});

check("找不到节点时给出理由", () => {
  const { plan } = fixture();
  const r = complete(plan, "s-does-not-exist", "x");
  return r.ok === false && r.reason.includes("s-does-not-exist");
});

check("完成事件里带上层级的称呼", () => {
  const { plan, taskA, goal } = fixture();
  complete(plan, taskA.id, "x");
  const r2 = complete(plan, goal.id, "y");
  return r2.events[0] === "需求「需求」已完成" && !r2.events.some((line) => line.includes("步骤"));
});

check("任务完成事件写「任务」", () => {
  const { plan, taskA } = fixture();
  const r = complete(plan, taskA.id, "x");
  return r.events[0] === "任务「任务A」已完成";
});

check("完成最后一个任务时事件带需求级检查点提示：提醒确认需求", () => {
  const { plan, taskA, taskB, goal } = fixture();
  complete(plan, taskA.id, "A");
  const r = complete(plan, taskB.id, "B");
  return (
    r.ok === true &&
    r.checkpoint !== null &&
    r.checkpoint.level === "goal" &&
    r.events.some((line) => line.includes(`检查点：需求 ${goal.id} 的任务已全部结束`))
  );
});

console.log("\n场景 5 · 检查点只在需求上");

check("第一个任务还开着时不是检查点", () => {
  const { plan } = fixture();
  return checkpointOf(plan) === null;
});

check("完成一个任务、还剩另一个时不是检查点", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "A1");
  return checkpointOf(plan) === null;
});

check("任务全部结束、需求还开着时，转入需求级检查点", () => {
  const { plan, taskA, taskB, goal } = fixture();
  complete(plan, taskA.id, "任务A");
  dropNode(plan, taskB.id);
  const cp = checkpointOf(plan);
  return cp !== null && cp.level === "goal" && cp.node.id === goal.id && cp.task === null;
});

check("任务完成并被丢弃也算都结束了，需求进入检查点", () => {
  const { plan, taskA, taskB, goal } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  const cp = checkpointOf(plan);
  return cp !== null && cp.level === "goal" && cp.node.id === goal.id;
});

check("需求下没有任何任务时不是检查点", () => {
  const plan = createPlan({ title: "需求", tasks: [{ title: "占位" }] });
  plan.goals[0].tasks = [];
  return checkpointOf(plan) === null;
});

check("整棵树都结束后没有检查点", () => {
  const { plan, taskA, taskB, goal } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "需求");
  return checkpointOf(plan) === null;
});

console.log("\n场景 6 · 丢弃");

check("丢弃任务只影响它自己，不级联", () => {
  const { plan, taskA, taskB } = fixture();
  const r = dropNode(plan, taskA.id);
  return r.ok === true && taskA.status === "dropped" && taskB.status === "pending" && r.dropped.length === 1;
});

check("需求可以丢弃，未结束的任务一起走，已经完成的任务保持原样", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const r = dropNode(plan, goal.id);
  return (
    r.ok === true &&
    goal.status === "dropped" &&
    taskA.status === "done" &&
    taskA.result?.text === "任务A 的结果" &&
    taskB.status === "dropped" &&
    r.dropped.some((line) => line.includes("需求")) &&
    r.dropped.some((line) => line.includes("任务B")) &&
    !r.dropped.some((line) => line.includes("任务A"))
  );
});

check("丢光所有需求后 activePath 为 null", () => {
  const { plan, goal } = fixture();
  dropNode(plan, goal.id);
  return activePath(plan) === null;
});

check("已经完成的任务不能被丢弃", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const r = dropNode(plan, taskA.id);
  return r.ok === false && taskA.status === "done" && taskA.result?.text === "任务A 的结果";
});

check("重复丢弃被拒", () => {
  const { plan, taskA } = fixture();
  dropNode(plan, taskA.id);
  const again = dropNode(plan, taskA.id);
  return again.ok === false && taskA.status === "dropped";
});

check("已完成的需求也不能丢", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "需求的结果");
  const r = dropNode(plan, goal.id);
  return r.ok === false && goal.status === "done";
});

check("丢弃后 activePath 跳过它", () => {
  const { plan, taskA, taskB } = fixture();
  dropNode(plan, taskA.id);
  return activePath(plan).task.id === taskB.id;
});

console.log("\n场景 7 · 删除（与丢弃划清界限）");

check("删除任务只摘掉它自己", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const r = deleteNode(plan, taskA.id);
  return (
    r.ok === true &&
    goal.tasks.length === 1 &&
    goal.tasks[0].id === taskB.id &&
    findNode(plan, taskA.id) === null
  );
});

check("删除需求是整支一起摘，别的需求不动", () => {
  const { plan, goal, taskA } = fixture();
  const other = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  const r = deleteNode(plan, goal.id);
  return (
    r.ok === true &&
    goalsOf(plan).length === 1 &&
    goalsOf(plan)[0].id === other.id &&
    findNode(plan, taskA.id) === null
  );
});

check("删掉的东西按需求 → 任务列出来，一共三条", () => {
  const { plan, goal } = fixture();
  const r = deleteNode(plan, goal.id);
  return (
    r.removed.length === 3 &&
    r.removed[0] === "需求「需求」" &&
    r.removed.includes("任务「任务A」") &&
    r.removed.includes("任务「任务B」") &&
    !r.removed.some((line) => line.includes("步骤"))
  );
});

check("已经完成的任务删得掉——这正是与丢弃的区别", () => {
  const { plan, goal, taskA } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const r = deleteNode(plan, taskA.id);
  return r.ok === true && findNode(plan, taskA.id) === null && goal.tasks.length === 1;
});

check("已经丢弃的任务也删得掉", () => {
  const { plan, goal, taskA } = fixture();
  dropNode(plan, taskA.id);
  const r = deleteNode(plan, taskA.id);
  return r.ok === true && findNode(plan, taskA.id) === null && goal.tasks.length === 1;
});

check("删光所有需求后 goals 是空数组，而不是没有计划", () => {
  const { plan, goal } = fixture();
  const r = deleteNode(plan, goal.id);
  return (
    r.ok === true &&
    Array.isArray(plan.goals) &&
    plan.goals.length === 0 &&
    activePath(plan) === null &&
    r.active === null
  );
});

check("删除后活动路径重新算，不指向已删节点", () => {
  const { plan, taskA, taskB } = fixture();
  deleteNode(plan, taskA.id);
  const active = activePath(plan);
  return active !== null && active.task !== null && active.task.id === taskB.id;
});

check("删掉检查点需求下最后一个任务，检查点跟着清掉", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  dropNode(plan, taskB.id);
  const before = checkpointOf(plan);
  const r = deleteNode(plan, taskA.id);
  const after = deleteNode(plan, taskB.id);
  return (
    before !== null &&
    before.node.id === goal.id &&
    r.ok === true &&
    r.checkpoint !== null &&
    after.ok === true &&
    after.checkpoint === null &&
    checkpointOf(plan) === null &&
    goal.tasks.length === 0
  );
});

check("删除不存在的节点被拒", () => {
  const { plan } = fixture();
  const r = deleteNode(plan, "t-nope");
  return r.ok === false && r.reason.includes("找不到节点");
});

check("删过的节点再删一次被拒", () => {
  const { plan, taskA } = fixture();
  deleteNode(plan, taskA.id);
  return deleteNode(plan, taskA.id).ok === false;
});

console.log("\n场景 8 · 给需求追加任务");

check("给需求追加的是任务，新任务没有 steps", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const added = addChildren(plan, goal.id, [{ title: "任务C" }]);
  return (
    added.ok === true &&
    added.level === undefined &&
    added.added.length === 1 &&
    added.added[0].id.startsWith("t-") &&
    !Object.hasOwn(added.added[0], "steps") &&
    goal.tasks.length === 3 &&
    taskA.steps === undefined &&
    taskB.steps === undefined &&
    findNode(plan, added.added[0].id).level === "task"
  );
});

check("任务是最低一级，不能再往下加", () => {
  const { plan, taskA, goal } = fixture();
  const before = goal.tasks.length;
  const r = addChildren(plan, taskA.id, [{ title: "不该存在" }]);
  return r.ok === false && r.reason.includes("最低一级") && goal.tasks.length === before;
});

check("不给任务时被拒", () => {
  const { plan, goal } = fixture();
  return addChildren(plan, goal.id, []).ok === false;
});

check("找不到父节点时被拒", () => {
  const { plan } = fixture();
  return addChildren(plan, "R9", [{ title: "x" }]).ok === false;
});

check("追加任务的 detail 保留", () => {
  const { plan, goal } = fixture();
  const added = addChildren(plan, goal.id, [{ title: "任务C", detail: "补充说明" }]);
  return added.ok === true && added.added[0].detail === "补充说明";
});

console.log("\n场景 9 · 修改任务");

check("改任务标题与说明", () => {
  const { plan, taskA } = fixture();
  const r = updateNode(plan, taskA.id, { title: "新标题", detail: "新说明" });
  return r.ok === true && taskA.title === "新标题" && taskA.detail === "新说明" && r.changed.length === 2;
});

check("标题被裁掉前后空白", () => {
  const { plan, taskA } = fixture();
  updateNode(plan, taskA.id, { title: "  收窄  " });
  return taskA.title === "收窄";
});

check("只给空白标题被拒", () => {
  const { plan, taskA } = fixture();
  const r = updateNode(plan, taskA.id, { title: "   " });
  return r.ok === false && taskA.title === "任务A";
});

check("什么都不给被拒", () => {
  const { plan, taskA } = fixture();
  return updateNode(plan, taskA.id, {}).ok === false;
});

check("说明可以改成空字符串", () => {
  const { plan, taskA } = fixture();
  const r = updateNode(plan, taskA.id, { detail: "" });
  return r.ok === true && taskA.detail === "";
});

console.log("\n场景 10 · 渲染");

check("没有计划时给出引导而不是抛错", () => {
  const text = renderTree(null);
  return typeof text === "string" && text.includes("tree_task_create");
});

check("树里只带需求与任务两级的 id 与标题，没有步骤", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const text = renderTree(plan);
  return (
    text.includes(goal.id) &&
    text.includes(taskA.id) &&
    text.includes(taskB.id) &&
    text.includes("任务A") &&
    text.includes("[ ]") &&
    !text.includes("**步骤**") &&
    !text.includes("步骤")
  );
});

check("已完成与已丢弃用不同标记", () => {
  const { plan, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  dropNode(plan, taskB.id);
  const text = renderTree(plan);
  return text.includes("[x]") && text.includes("[-]");
});

check("当前节点带「← 当前」标记", () => {
  const { plan, taskA } = fixture();
  const text = renderTree(plan);
  return text.includes(taskA.id) && text.includes(taskA.title) && text.includes("← 当前");
});

check("结果多行时逐行原样给出", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "第一行\n第二行");
  const text = renderTree(plan);
  return text.includes("第一行") && text.includes("第二行");
});

check("结果超长时**不**截断", () => {
  const { plan, taskA } = fixture();
  const long = "x".repeat(300);
  complete(plan, taskA.id, long);
  const text = renderTree(plan);
  return text.includes(long) && !text.includes("…");
});

check("树是规范的 Markdown 嵌套任务清单：需求 → 任务 → 结果", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const lines = renderTree(plan).split("\n");
  return (
    lines[0].startsWith("- [ ] **需求** `") &&
    lines.some((line) => line.startsWith("  - [x] **任务** `")) &&
    lines.some((line) => line.startsWith("    - **结果**：任务A 的结果")) &&
    !lines.some((line) => line.includes("**步骤**"))
  );
});

check("多行结果续行缩进到条目内容列", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "第一行\n第二行");
  const lines = renderTree(plan).split("\n");
  const first = lines.findIndex((line) => line.includes("**结果**：第一行"));
  return first !== -1 && lines[first + 1] === "      第二行";
});

check("默认把已结束的需求收成需求一级", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "需求完成了");
  const text = renderTree(plan);
  return (
    text.includes(`**需求** \`${goal.id}\``) &&
    text.includes("需求完成了") &&
    !text.includes("**任务**") &&
    !text.includes(taskA.title)
  );
});

check("指名需求 id 时把它的任务展开", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "需求完成了");
  const text = renderTree(plan, goal.id);
  return (
    text.includes(`**需求** \`${goal.id}\``) &&
    text.includes(`**任务** \`${taskA.id}\``) &&
    text.includes("A") &&
    text.includes("B")
  );
});

check("指名时给任务 id 也按它所在的需求展开", () => {
  const { plan, goal, taskA } = fixture();
  complete(plan, taskA.id, "A");
  const text = renderTree(plan, taskA.id);
  return text.includes(`**需求** \`${goal.id}\``) && text.includes(`**任务** \`${taskA.id}\``) && text.includes("A");
});

check("指名一个不存在的 id 时给出明确说明", () => {
  const { plan } = fixture();
  const text = renderTree(plan, "g-不存在");
  return text.includes("找不到节点") && !text.includes("**需求**");
});

check("renderGoal(expand=false) 只给需求那一级", () => {
  const { plan, goal } = fixture();
  const text = renderGoal(goal, plan, false);
  return text.startsWith("- [ ] **需求**") && !text.includes("**任务**");
});

check("任务下不再出现「还没有子节点，用 tree_task_plan 补上」之类的提示", () => {
  const { plan } = fixture();
  const text = renderTree(plan);
  return !text.includes("还没有子节点") && !text.includes("tree_task_plan");
});

check("验收完成句：任务完成只说结果已记录", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "任务A 的结果");
  const notice = doneNotice("task", taskA);
  return (
    notice === `任务「${taskA.title}」${taskA.id} 已经完成，结果已记录` &&
    !notice.includes("任务A 的结果") &&
    !notice.includes("归档")
  );
});

check("丢弃通告不带提交内容", () => {
  const { plan, taskB } = fixture();
  dropNode(plan, taskB.id);
  return doneNotice("task", taskB) === `任务「${taskB.title}」${taskB.id} 已被丢弃`;
});

check("需求完成通告说清归档，且自称不带标题", () => {
  const { plan, goal } = fixture();
  complete(plan, goal.id, "需求的结果");
  return doneNotice("goal", goal) === `需求 ${goal.id} 已经完成，执行过程已归档`;
});

check("done 的返回只给下一步，不重复通告", () => {
  const { plan, taskA } = fixture();
  complete(plan, taskA.id, "A");
  const reply = doneReply(plan);
  return (
    reply.startsWith("tree_task消息：") &&
    reply.includes("接下来需要进行任务：") &&
    reply.includes(plan.goals[0].tasks[1].id) &&
    !reply.includes("已经完成") &&
    !reply.includes("步骤")
  );
});

check("renderContinue 在整棵树结束后让汇报", () => {
  const { plan, taskA, taskB, goal } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "需求");
  return renderContinue(plan).includes("请汇报最终结果");
});

check("renderContinue 报出下一个任务", () => {
  const { plan, taskA } = fixture();
  const text = renderContinue(plan);
  return text.includes("接下来需要进行任务：") && text.includes(`「${taskA.title}」(${taskA.id})`) && !text.includes("步骤");
});

check("renderContinue 在最后一个任务完成后给需求级检查点", () => {
  const { plan, goal, taskA, taskB } = fixture();
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  const text = renderContinue(plan);
  return (
    text.includes(`检查点：需求 ${goal.id} 的任务已全部结束`) &&
    text.includes(`请确认需求 ${goal.id} 是否完成`) &&
    text.includes("如果完成请调用 tree_task_done") &&
    text.includes("可使用 tree_task_plan 新增任务继续") &&
    !text.includes("步骤")
  );
});

check("renderContinue 在需求下还没任务时只说该做这个需求", () => {
  const plan = createPlan({ title: "需求", tasks: [{ title: "占位" }] });
  plan.goals[0].tasks = [];
  const text = renderContinue(plan);
  return text.includes("接下来需要进行需求：「需求」") && !text.includes("tree_task_plan") && !text.includes("步骤");
});

console.log("\n场景 11 · 一个会话多个需求");

check("addGoal 追加需求，不动已有的那个", () => {
  const { plan, goal } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] }, 1_700_000_001_000);
  return (
    plan.goals.length === 2 &&
    plan.goals[0] === goal &&
    plan.goals[1] === second &&
    second.tasks.length === 1 &&
    second.tasks[0].steps === undefined &&
    goalsOf(plan).length === 2
  );
});

check("新需求接在最后，初始状态是 pending", () => {
  const { plan } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  return second.status === "pending" && second.completedAt === null && second.result === null;
});

check("前一个需求没结束时，activePath 还停在它上面", () => {
  const { plan, goal } = fixture();
  addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  return activePath(plan).goal.id === goal.id;
});

check("前一个需求收尾后，activePath 落到下一个需求", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "第一个需求的结果");
  const active = activePath(plan);
  return active.goal.id === second.id && active.task.id === second.tasks[0].id;
});

check("轮到新需求时，提示报的是它的第一个任务", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "第一个需求的结果");
  const text = renderContinue(plan);
  return text.includes("接下来需要进行任务：") && text.includes(second.tasks[0].id);
});

check("两个需求都结束后，activePath 才是 null", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  const [taskC] = second.tasks;
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "第一个需求的结果");
  complete(plan, taskC.id, "任务C");
  const midway = activePath(plan) !== null;
  complete(plan, second.id, "第二个需求的结果");
  return midway && activePath(plan) === null;
});

check("树渲染把两个需求都列出来", () => {
  const { plan, goal } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  const text = renderTree(plan);
  return (
    text.includes(`**需求** \`${goal.id}\` ${goal.title}`) &&
    text.includes(`**需求** \`${second.id}\` ${second.title}`) &&
    text.split("\n").filter((line) => line.includes("**需求**")).length === 2
  );
});

check("第二个需求也能成为检查点", () => {
  const { plan, goal, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, taskA.id, "A");
  complete(plan, taskB.id, "B");
  complete(plan, goal.id, "第一个需求的结果");
  complete(plan, second.tasks[0].id, "任务C");
  const checkpoint = checkpointOf(plan);
  return checkpoint !== null && checkpoint.level === "goal" && checkpoint.node.id === second.id;
});

console.log("\n场景 12 · 旧数据里的 steps 不再读取、显示或操作");

check("旧步骤 id 不再能被 findNode 找到，任务也不会自动多出 steps", () => {
  const { plan, taskA } = fixture();
  taskA.steps = [{ id: "s-old", title: "旧步骤", status: "pending", result: null }];
  const found = findNode(plan, "s-old");
  return found === null && findNode(plan, taskA.id).task === taskA && activePath(plan).task.id === taskA.id;
});

check("旧任务带 steps 时，完成该任务仍按没有下级处理并进入需求检查点", () => {
  const { plan, taskA, taskB, goal } = fixture();
  taskA.steps = [{ id: "s-old", title: "旧步骤", status: "pending", result: null }];
  complete(plan, taskA.id, "A");
  dropNode(plan, taskB.id);
  const cp = checkpointOf(plan);
  return cp !== null && cp.level === "goal" && cp.node.id === goal.id && activePath(plan).task === null;
});

check("旧步骤的调用被拒（找不到节点），状态原样保留", () => {
  const { plan, taskA } = fixture();
  taskA.steps = [{ id: "s-old", title: "旧步骤", status: "pending", result: null }];
  const r = complete(plan, "s-old", "x");
  return r.ok === false && r.reason.includes("找不到节点") && taskA.steps[0].status === "pending" && taskA.steps[0].result === null;
});

check("渲染树与工具层看不到旧步骤，旧数据仍原样留在任务对象上", () => {
  const { plan, taskA } = fixture();
  taskA.steps = [{ id: "s-old", title: "旧步骤", status: "done", result: { text: "旧结果", at: 1 } }];
  const text = renderTree(plan);
  complete(plan, taskA.id, "新结果");
  return (
    !text.includes("旧步骤") &&
    !text.includes("s-old") &&
    !text.includes("步骤") &&
    taskA.steps.length === 1 &&
    taskA.steps[0].id === "s-old" &&
    taskA.steps[0].status === "done" &&
    taskA.steps[0].result.text === "旧结果"
  );
});

check("旧任务带 steps 时不能往它下面追加任何东西", () => {
  const { plan, taskA } = fixture();
  taskA.steps = [];
  const r = addChildren(plan, taskA.id, [{ title: "更深" }]);
  return r.ok === false && taskA.steps.length === 0;
});

check("删除带旧 steps 的任务只摘任务本身，不把旧步骤列进 removed", () => {
  const { plan, taskA } = fixture();
  taskA.steps = [{ id: "s-old", title: "旧步骤", status: "pending" }];
  const r = deleteNode(plan, taskA.id);
  return r.ok === true && r.removed.length === 1 && r.removed[0].includes("任务A") && !r.removed.some((line) => line.includes("步骤"));
});

console.log("\n" + "─".repeat(60));
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项`);
} else {
  console.log(`通过 ${pass} 项，失败 ${failures.length} 项：`);
  for (const name of failures) console.log(`  - ${name}`);
  process.exitCode = 1;
}
