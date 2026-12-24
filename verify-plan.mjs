/**
 * plan.js 的纯逻辑自测。
 *
 * 计划树不碰 DSH、不碰磁盘，所以这一层可以在插件目录直接跑，不需要任何宿主包。
 * 覆盖：建树、activePath 推导、完成与结果、检查点判定、丢弃级联、修改、渲染。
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
 * 一棵固定的树：需求 + 两个任务，任务 A 下两个步骤，任务 B 下还没拆。
 * 用固定的时间戳，断言时间字段时不必容忍抖动。
 */
function fixture(now = 1_700_000_000_000) {
  const plan = createPlan(
    { title: "需求", tasks: [{ title: "任务A" }, { title: "任务B" }] },
    now,
  );
  const [goal] = plan.goals;
  const [taskA, taskB] = goal.tasks;
  addChildren(plan, taskA.id, [{ title: "A1" }, { title: "A2" }], now);
  const [a1, a2] = taskA.steps;
  return { plan, goal, taskA, taskB, a1, a2, now };
}

console.log("场景 1 · 建树");

check("一个需求 + 若干任务，状态都是 pending", () => {
  const { plan, goal, taskA, taskB } = fixture();
  return (
    plan.version === 2 &&
    goal.tasks.length === 2 &&
    goal.status === "pending" &&
    taskA.status === "pending" &&
    taskB.status === "pending" &&
    taskA.steps.length === 2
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

check("新节点都带 createdAt，result 为空", () => {
  const { taskA } = fixture();
  return (
    taskA.createdAt === 1_700_000_000_000 &&
    taskA.completedAt === null &&
    taskA.result === null
  );
});

console.log("\n场景 2 · activePath 推导");

check("推导出第一个待办的步骤", () => {
  const { plan, goal, taskA, a1 } = fixture();
  const active = activePath(plan);
  return active.goal.id === goal.id && active.task.id === taskA.id && active.step.id === a1.id;
});

check("当前任务还没拆步骤时，step 为 null", () => {
  const fresh = createPlan({ title: "需求", tasks: [{ title: "光杆任务" }] });
  const active = activePath(fresh);
  return active.goal !== null && active.task !== null && active.step === null;
});

check("需求下没有未结束的任务时，task 为 null", () => {
  const { plan, taskA, taskB, goal } = fixture();
  dropNode(plan, taskA.id);
  dropNode(plan, taskB.id);
  const active = activePath(plan);
  return active !== null && active.goal.id === goal.id && active.task === null;
});

check("一个步骤完成后，activePath 移到下一个", () => {
  const { plan, a1, a2 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const active = activePath(plan);
  return active.step !== null && active.step.id === a2.id;
});

check("步骤都做完但任务还没收尾时，activePath 停在任务上（step 为 null）", () => {
  const { plan, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  complete(plan, a2.id, "A2 的结果");
  const active = activePath(plan);
  return active.task.id === taskA.id && active.step === null;
});

check("任务收尾后，activePath 落到下一个任务", () => {
  const { plan, taskA, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  complete(plan, a2.id, "A2 的结果");
  complete(plan, taskA.id, "任务A 的结果");
  const active = activePath(plan);
  return active.task.id === taskB.id && active.step === null;
});

check("整棵树结束后 activePath 为 null", () => {
  const { plan, taskA, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A 的结果");
  const b1 = addChildren(plan, taskB.id, [{ title: "B1" }]).added[0];
  complete(plan, b1.id, "B1");
  complete(plan, taskB.id, "任务B 的结果");
  complete(plan, plan.goals[0].id, "需求的结果");
  return activePath(plan) === null;
});

console.log("\n场景 3 · 完成必须交出结果");

check("完成后记下 status / result / completedAt", () => {
  const { plan, a1, now } = fixture();
  const r = complete(plan, a1.id, "写完了", now + 5);
  return (
    r.ok === true &&
    a1.status === "done" &&
    a1.result.text === "写完了" &&
    a1.result.at === now + 5 &&
    a1.completedAt === now + 5
  );
});

check("result 前后空白被裁掉", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "  正文  ");
  return a1.result.text === "正文";
});

check("空白 result 被拒，且节点状态不变", () => {
  const { plan, a1 } = fixture();
  const r = complete(plan, a1.id, "   \n  ");
  return r.ok === false && a1.status === "pending" && a1.result === null;
});

check("非字符串 result 被拒", () => {
  const { plan, a1 } = fixture();
  return complete(plan, a1.id, { text: "x" }).ok === false && a1.status === "pending";
});

check("重复完成被拒，而不是静默改状态", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "第一次");
  const r = complete(plan, a1.id, "第二次");
  return r.ok === false && a1.result.text === "第一次";
});

check("完成一个已被丢弃的节点被拒", () => {
  const { plan, a1 } = fixture();
  dropNode(plan, a1.id);
  return complete(plan, a1.id, "试试").ok === false && a1.status === "dropped";
});

check("找不到节点时给出理由", () => {
  const { plan } = fixture();
  const r = complete(plan, "s-does-not-exist", "x");
  return r.ok === false && r.reason.includes("s-does-not-exist");
});

check("完成事件里带上层级的称呼", () => {
  const { plan, a1, taskA } = fixture();
  const r1 = complete(plan, a1.id, "x");
  const r2 = complete(plan, taskA.id, "y");
  return r1.events[0].includes("步骤") && r2.events[0].includes("任务");
});

console.log("\n场景 4 · 检查点");

check("从没拆过子节点的任务不是检查点", () => {
  const { plan } = fixture();
  // 活动路径在任务 A 的 A1 上，任务 B 没拆过子节点——但 A 还有待办，不是检查点。
  return checkpointOf(plan) === null;
});

check("步骤还有待办时不是检查点", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1");
  return checkpointOf(plan) === null;
});

check("步骤全部结束后转入任务级检查点", () => {
  const { plan, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  const cp = checkpointOf(plan);
  return cp !== null && cp.level === "task" && cp.node.id === taskA.id;
});

check("检查点只沿活动路径判断，不看后面还没轮到的分支", () => {
  const { plan, taskA } = fixture();
  const { a1, a2 } = { a1: taskA.steps[0], a2: taskA.steps[1] };
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  // 任务 B 还完全没开始，但它不是活动路径，不该影响判定。
  const cp = checkpointOf(plan);
  return cp !== null && cp.node.id === taskA.id;
});

check("需求下任务全结束、需求还开着时，转入需求级检查点", () => {
  const { plan, taskA, taskB, goal, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  dropNode(plan, taskB.id);
  const cp = checkpointOf(plan);
  return cp !== null && cp.level === "goal" && cp.node.id === goal.id;
});

check("整棵树都结束后没有检查点", () => {
  const { plan, taskA, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, plan.goals[0].id, "需求");
  return checkpointOf(plan) === null;
});

check("完成事件的末尾带上检查点提示", () => {
  const { plan, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  const r = complete(plan, a2.id, "A2");
  return r.ok === true && r.checkpoint !== null && r.events.some((e) => e.includes("检查点"));
});

console.log("\n场景 5 · 丢弃");

check("丢弃任务会连同它的步骤一起丢弃", () => {
  const { plan, taskA, a1, a2 } = fixture();
  const r = dropNode(plan, taskA.id);
  return (
    r.ok === true &&
    taskA.status === "dropped" &&
    a1.status === "dropped" &&
    a2.status === "dropped" &&
    r.dropped.length === 3
  );
});

check("已经完成的步骤不会被改成丢弃", () => {
  const { plan, taskA, a1 } = fixture();
  complete(plan, a1.id, "A1");
  dropNode(plan, taskA.id);
  return a1.status === "done";
});

check("需求可以丢弃，整支一起走", () => {
  const { plan, goal, taskA, taskB, a1, a2 } = fixture();
  const r = dropNode(plan, goal.id);
  return (
    r.ok === true &&
    goal.status === "dropped" &&
    taskA.status === "dropped" &&
    taskB.status === "dropped" &&
    a1.status === "dropped" &&
    a2.status === "dropped" &&
    r.dropped.some((line) => line.includes("需求")) &&
    r.dropped.some((line) => line.includes("任务A"))
  );
});

check("丢弃需求不会改写已经结束的节点", () => {
  const { plan, goal, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  complete(plan, a2.id, "A2 的结果");
  complete(plan, taskA.id, "任务A 的结果");
  dropNode(plan, goal.id);
  return (
    a1.status === "done" &&
    taskA.status === "done" &&
    goal.status === "dropped" &&
    a1.result?.text === "A1 的结果"
  );
});

check("丢光所有需求后 activePath 为 null", () => {
  const { plan, goal } = fixture();
  dropNode(plan, goal.id);
  return activePath(plan) === null;
});

check("丢弃单个步骤只影响它自己", () => {
  const { plan, a1, a2 } = fixture();
  const r = dropNode(plan, a1.id);
  return r.ok === true && a1.status === "dropped" && a2.status === "pending";
});

check("已经完成的节点不能被丢弃", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const r = dropNode(plan, a1.id);
  return r.ok === false && a1.status === "done" && a1.result?.text === "A1 的结果";
});

check("重复丢弃被拒", () => {
  const { plan, a1 } = fixture();
  dropNode(plan, a1.id);
  const again = dropNode(plan, a1.id);
  return again.ok === false && a1.status === "dropped";
});

check("已完成的需求也不能丢", () => {
  const { plan, goal, a1, a2, taskA, taskB } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, goal.id, "需求的结果");
  const r = dropNode(plan, goal.id);
  return r.ok === false && goal.status === "done";
});

check("丢弃后 activePath 跳过它", () => {
  const { plan, a1, a2 } = fixture();
  dropNode(plan, a1.id);
  return activePath(plan).step.id === a2.id;
});

console.log("\n场景 6 · 删除（与丢弃划清界限）");

check("删除步骤只摘掉它自己", () => {
  const { plan, taskA, a1, a2 } = fixture();
  const r = deleteNode(plan, a1.id);
  return (
    r.ok === true &&
    taskA.steps.length === 1 &&
    taskA.steps[0].id === a2.id &&
    findNode(plan, a1.id) === null
  );
});

check("删除任务会带走它的步骤", () => {
  const { plan, goal, taskA, a1, a2 } = fixture();
  const r = deleteNode(plan, taskA.id);
  return (
    r.ok === true &&
    goal.tasks.length === 1 &&
    findNode(plan, taskA.id) === null &&
    findNode(plan, a1.id) === null &&
    findNode(plan, a2.id) === null
  );
});

check("删除需求是整支一起摘，别的需求不动", () => {
  const { plan, goal, a1 } = fixture();
  const other = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  const r = deleteNode(plan, goal.id);
  return (
    r.ok === true &&
    goalsOf(plan).length === 1 &&
    goalsOf(plan)[0].id === other.id &&
    findNode(plan, a1.id) === null
  );
});

check("删掉的东西按需求 → 任务 → 步骤列出来", () => {
  const { plan, goal } = fixture();
  const r = deleteNode(plan, goal.id);
  return (
    r.removed.length === 5 &&
    r.removed[0].startsWith("需求") &&
    r.removed.some((line) => line.includes("任务A")) &&
    r.removed.some((line) => line.includes("步骤"))
  );
});

check("已经完成的节点删得掉——这正是与丢弃的区别", () => {
  const { plan, taskA, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const r = deleteNode(plan, a1.id);
  return r.ok === true && findNode(plan, a1.id) === null && taskA.steps.length === 1;
});

check("已经丢弃的节点也删得掉", () => {
  const { plan, taskA, a1 } = fixture();
  dropNode(plan, a1.id);
  const r = deleteNode(plan, a1.id);
  return r.ok === true && findNode(plan, a1.id) === null && taskA.steps.length === 1;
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
  const { plan, a1, a2 } = fixture();
  deleteNode(plan, a1.id);
  const active = activePath(plan);
  return active !== null && active.step !== null && active.step.id === a2.id;
});

check("删掉检查点所在的那个任务，检查点跟着重算", () => {
  const { plan, taskA, a1, a2 } = fixture();
  dropNode(plan, a1.id);
  dropNode(plan, a2.id);
  const before = checkpointOf(plan);
  const r = deleteNode(plan, taskA.id);
  return (
    before !== null &&
    before.node.id === taskA.id &&
    r.ok === true &&
    r.checkpoint === null &&
    checkpointOf(plan) === null
  );
});

check("删除不存在的节点被拒", () => {
  const { plan } = fixture();
  const r = deleteNode(plan, "t-nope");
  return r.ok === false && r.reason.includes("找不到节点");
});

check("删过的节点再删一次被拒", () => {
  const { plan, a1 } = fixture();
  deleteNode(plan, a1.id);
  return deleteNode(plan, a1.id).ok === false;
});

console.log("\n场景 7 · 追加子节点");

check("给需求追加的是任务，给任务追加的是步骤", () => {
  const { plan, goal, taskB } = fixture();
  const added = addChildren(plan, taskB.id, [{ title: "B1" }]);
  const addedTask = addChildren(plan, goal.id, [{ title: "任务C" }]);
  return (
    added.ok === true &&
    added.level === "task" &&
    added.added[0].steps === undefined &&
    addedTask.ok === true &&
    addedTask.level === "goal" &&
    addedTask.added[0].steps !== undefined
  );
});

check("步骤是最低一级，不能再拆", () => {
  const { plan, a1 } = fixture();
  const r = addChildren(plan, a1.id, [{ title: "不该存在" }]);
  return r.ok === false && r.reason.includes("最低一级");
});

check("不给子节点时被拒", () => {
  const { plan, taskB } = fixture();
  return addChildren(plan, taskB.id, []).ok === false;
});

check("找不到父节点时被拒", () => {
  const { plan } = fixture();
  return addChildren(plan, "t-nope", [{ title: "x" }]).ok === false;
});

console.log("\n场景 8 · 修改节点");

check("改标题与说明", () => {
  const { plan, a1 } = fixture();
  const r = updateNode(plan, a1.id, { title: "新标题", detail: "新说明" });
  return r.ok === true && a1.title === "新标题" && a1.detail === "新说明" && r.changed.length === 2;
});

check("标题被裁掉前后空白", () => {
  const { plan, a1 } = fixture();
  updateNode(plan, a1.id, { title: "  收窄  " });
  return a1.title === "收窄";
});

check("只给空白标题被拒", () => {
  const { plan, a1 } = fixture();
  const r = updateNode(plan, a1.id, { title: "   " });
  return r.ok === false && a1.title === "A1";
});

check("什么都不给被拒", () => {
  const { plan, a1 } = fixture();
  return updateNode(plan, a1.id, {}).ok === false;
});

check("说明可以改成空字符串", () => {
  const { plan, a1 } = fixture();
  const r = updateNode(plan, a1.id, { detail: "" });
  return r.ok === true && a1.detail === "";
});

console.log("\n场景 9 · 查找与称呼");

check("findNode 给出层级与沿途节点", () => {
  const { plan, goal, taskA, a1 } = fixture();
  const g = findNode(plan, goal.id);
  const s = findNode(plan, a1.id);
  return (
    g.level === "goal" &&
    g.task === null &&
    s.level === "step" &&
    s.task.id === taskA.id &&
    s.step.id === a1.id
  );
});

check("找不到时返回 null", () => {
  const { plan } = fixture();
  return findNode(plan, "x-nope") === null && findNode(null, "x") === null;
});

check("层级称呼固定为 需求 / 任务 / 步骤", () => {
  return levelLabel("goal") === "需求" && levelLabel("task") === "任务" && levelLabel("step") === "步骤";
});

console.log("\n场景 10 · 渲染");

check("没有计划时给出引导而不是抛错", () => {
  const text = renderTree(null);
  return typeof text === "string" && text.includes("tree_task_create");
});

check("树里带上关键节点的 id 与标题", () => {
  const { plan, goal, taskA, a1 } = fixture();
  const text = renderTree(plan);
  return (
    text.includes(goal.id) &&
    text.includes(taskA.id) &&
    text.includes(a1.id) &&
    text.includes("A1") &&
    text.includes("[ ]")
  );
});

check("已完成与已丢弃用不同标记", () => {
  const { plan, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  dropNode(plan, a2.id);
  const text = renderTree(plan);
  return text.includes("[x]") && text.includes("[-]");
});

check("当前节点带「← 当前」标记", () => {
  const { plan, a1 } = fixture();
  const text = renderTree(plan);
  return text.includes(a1.id) && text.includes("← 当前");
});

check("结果多行时逐行原样给出", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "第一行\n第二行");
  const text = renderTree(plan);
  return text.includes("第一行") && text.includes("第二行");
});

check("结果超长时**不**截断", () => {
  const { plan, a1 } = fixture();
  const long = "x".repeat(300);
  complete(plan, a1.id, long);
  const text = renderTree(plan);
  return text.includes(long) && !text.includes("…");
});

check("树是规范的 Markdown 嵌套任务清单", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const text = renderTree(plan);
  const lines = text.split("\n");
  return (
    lines[0].startsWith("- [ ] **需求** `") &&
    lines.some((line) => line.startsWith("  - [ ] **任务** `")) &&
    lines.some((line) => line.startsWith("    - [ ] **步骤** `")) &&
    lines.some((line) => line.startsWith("      - **结果**：A1 的结果"))
  );
});

check("多行结果续行缩进到条目内容列", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "第一行\n第二行");
  const lines = renderTree(plan).split("\n");
  const first = lines.findIndex((line) => line.includes("**结果**：第一行"));
  return first !== -1 && lines[first + 1] === "        第二行";
});

check("默认把已结束的需求收成需求一级", () => {
  const { plan, goal, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, goal.id, "需求完成了");
  const text = renderTree(plan);
  return (
    text.includes(`**需求** \`${goal.id}\``) &&
    text.includes("需求完成了") &&
    !text.includes("**任务**") &&
    !text.includes(taskA.title)
  );
});

check("指名需求 id 时把它的完整树展开", () => {
  const { plan, goal, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, goal.id, "需求完成了");
  const text = renderTree(plan, goal.id);
  return (
    text.includes(`**需求** \`${goal.id}\``) &&
    text.includes(`**任务** \`${taskA.id}\``) &&
    text.includes("A1") &&
    text.includes("A2")
  );
});

check("指名时给任务 id 也按它所在的需求展开", () => {
  const { plan, goal, taskA, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  const text = renderTree(plan, a1.id);
  return text.includes(`**需求** \`${goal.id}\``) && text.includes(`**步骤** \`${a1.id}\``);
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

check("层级缩进恰好每层两个空格", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const lines = renderTree(plan).split("\n");
  const goalLine = lines.find((line) => line.includes("**需求**"));
  const taskLine = lines.find((line) => line.includes("**任务**"));
  const stepLine = lines.find((line) => line.includes("**步骤**"));
  const stepResult = lines.find((line) => line.includes("**结果**") && line.includes("A1 的结果"));
  return (
    goalLine.startsWith("- ") &&
    taskLine.startsWith("  - ") &&
    stepLine.startsWith("    - ") &&
    stepResult.startsWith("      - ")
  );
});

check("还没拆子节点的任务给出提示", () => {
  const { plan, taskB } = fixture();
  // 让活动路径走到任务 B：把它前面的任务 A 整个收口。
  const { a1, a2, taskA } = { a1: plan.goals[0].tasks[0].steps[0], a2: plan.goals[0].tasks[0].steps[1], taskA: plan.goals[0].tasks[0] };
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  const text = renderTree(plan);
  return text.includes(taskB.id) && text.includes("tree_task_plan");
});

check("renderContinue 在检查点上给出收尾确认句", () => {
  const { plan, a1, a2, taskA } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  const text = renderContinue(plan);
  return (
    text.includes(`检查点：任务「${taskA.title}」${taskA.id} 的步骤已全部结束`) &&
    text.includes(`请确认任务「${taskA.title}」${taskA.id} 是否完成`) &&
    text.includes("请调用 tree_task_done") &&
    text.includes("可使用 tree_task_plan 新增步骤继续")
  );
});

check("检查点落在需求上时，下一级的称呼换成任务", () => {
  const { plan, taskA, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  const text = renderContinue(plan);
  return (
    text.includes(`检查点：需求 ${plan.goals[0].id} 的任务已全部结束`) &&
    text.includes(`请确认需求 ${plan.goals[0].id} 是否完成`) &&
    text.includes("tree_task_plan 新增任务继续")
  );
});

check("完成通告说清归档，且不重复提交内容", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const notice = doneNotice("step", a1);
  return (
    notice === `步骤「${a1.title}」${a1.id} 已经完成，执行过程已归档` &&
    !notice.includes("A1 的结果")
  );
});

check("丢弃通告不带提交内容", () => {
  const { plan, a2 } = fixture();
  dropNode(plan, a2.id);
  return doneNotice("step", a2) === `步骤「${a2.title}」${a2.id} 已被丢弃`;
});

check("需求层的自称不带标题", () => {
  const { plan } = fixture();
  complete(plan, plan.goals[0].id, "需求的结果");
  return doneNotice("goal", plan.goals[0]) === `需求 ${plan.goals[0].id} 已经完成，执行过程已归档`;
});

check("done 的返回只给下一步，不重复通告", () => {
  const { plan, a1 } = fixture();
  complete(plan, a1.id, "A1 的结果");
  const reply = doneReply(plan);
  return (
    reply.startsWith("tree_task消息：") &&
    reply.includes("接下来需要进行步骤：") &&
    !reply.includes("已经完成")
  );
});

check("renderContinue 在整棵树结束后让汇报", () => {
  const { plan, taskA, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, plan.goals[0].id, "需求");
  const text = renderContinue(plan);
  return text.includes("请汇报最终结果");
});

check("renderContinue 报出下一个步骤", () => {
  const { plan, a1 } = fixture();
  const text = renderContinue(plan);
  return text.includes("接下来需要进行步骤：") && text.includes(`「${a1.title}」(${a1.id})`);
});

check("renderContinue 在没有下一个步骤时报同级任务", () => {
  const { plan, taskB, a1, a2 } = fixture();
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, plan.goals[0].tasks[0].id, "任务A");
  const text = renderContinue(plan);
  return text.includes("接下来需要进行任务：") && text.includes(`「${taskB.title}」(${taskB.id})`);
});

check("renderContinue 在没拆子节点的任务上只说该做这个任务", () => {
  const fresh = createPlan({ title: "需求", tasks: [{ title: "光杆任务" }] });
  const text = renderContinue(fresh);
  return text.includes("接下来需要进行任务：「光杆任务」") && !text.includes("tree_task_plan");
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
  const { plan, goal, a1, a2, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, goal.id, "第一个需求的结果");
  const active = activePath(plan);
  return active.goal.id === second.id && active.task.id === second.tasks[0].id;
});

check("轮到新需求时，提示报的是它的第一个任务", () => {
  const { plan, goal, a1, a2, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, goal.id, "第一个需求的结果");
  const text = renderContinue(plan);
  return text.includes("接下来需要进行任务：") && text.includes(second.tasks[0].id);
});

check("两个需求都结束后，activePath 才是 null", () => {
  const { plan, goal, a1, a2, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  const [taskC] = second.tasks;
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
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
  const { plan, goal, a1, a2, taskA, taskB } = fixture();
  const second = addGoal(plan, { title: "第二个需求", tasks: [{ title: "任务C" }] });
  complete(plan, a1.id, "A1");
  complete(plan, a2.id, "A2");
  complete(plan, taskA.id, "任务A");
  complete(plan, taskB.id, "任务B");
  complete(plan, goal.id, "第一个需求的结果");
  complete(plan, second.tasks[0].id, "任务C");
  const checkpoint = checkpointOf(plan);
  return checkpoint !== null && checkpoint.level === "goal" && checkpoint.node.id === second.id;
});

console.log("\n" + "─".repeat(60));
if (failures.length === 0) {
  console.log(`全部通过：${pass} 项`);
} else {
  console.log(`通过 ${pass} 项，失败 ${failures.length} 项：`);
  for (const name of failures) console.log(`  - ${name}`);
  process.exitCode = 1;
}
