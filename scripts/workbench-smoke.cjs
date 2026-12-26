const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const {
  MARISA_TEST_URL: url,
  MARISA_TEST_DIR: dir,
  MARISA_TEST_PORT: port,
  MARISA_SCREENSHOTS: shots,
} = process.env;
const repo = path.join(dir, "repo");
const git = (...args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const requests = [],
  scripted = new Map();
const vikingKey = "fixture-$OPENVIKING";
const vikingCalls = [];
function vikingMemory(req, res, body) {
  if (req.headers.authorization !== "Bearer " + vikingKey) return res.writeHead(401).end();
  const input = body ? JSON.parse(body) : {};
  vikingCalls.push({ path: req.url, input });
  const result = req.url === "/api/v1/search/search"
    ? { rendered: "<openviking-context>Viking recall fixture</openviking-context>" }
    : req.url.startsWith("/api/v1/fs/ls") ? [] : {};
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok", result }));
}
function openViking(req, res, body) {
  if (req.method !== "POST") return res.writeHead(405).end();
  if (req.headers.authorization !== "Bearer " + vikingKey) return res.writeHead(401).end();
  const { id, method, params } = JSON.parse(body);
  if (id == null) return res.writeHead(202).end();
  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "openviking", version: "fixture" },
    };
  } else if (method === "tools/list") {
    result = { tools: [{
      name: "read", description: "Read a Viking URI",
      inputSchema: { type: "object", properties: { uri: { type: "string" } }, required: ["uri"] },
    }] };
  } else if (method === "tools/call" && params.name === "read") {
    result = { content: [{ type: "text", text: "Fixture content from " + params.arguments.uri }] };
  } else {
    return res.writeHead(400).end();
  }
  res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
const model = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "http://1.1.1.1/fixture") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<title>Offline page</title><script>private</script><p>Marisa sample</p>");
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url === "/mcp") return openViking(req, res, body);
  if (req.url.startsWith("/api/v1/")) return vikingMemory(req, res, body);
  const input = JSON.parse(body);
  requests.push(input);
  const last = input.messages.at(-1);
  const key =
    last?.role === "user"
      ? [...scripted.keys()].find((k) => JSON.stringify(last.content).includes(k))
      : undefined;
  const planned = scripted.get(key);
  scripted.delete(key);
  if (planned?.error) {
    return res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify(planned));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const choices = Array.isArray(planned)
    ? [
        {
          delta: {
            role: "assistant",
            tool_calls: planned.map(({ name, args }, index) => ({
              id: "call_" + requests.length + "_" + index,
              index,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          },
          finish_reason: null,
        },
        { delta: {}, finish_reason: "tool_calls" },
      ]
    : [
        { delta: { role: "assistant", content: planned ?? "Offline reply" }, finish_reason: null },
        { delta: {}, finish_reason: "stop" },
      ];
  res.end(
    choices
      .map(
        (choice) =>
          "data: " +
          JSON.stringify({
            id: "reply" + requests.length,
            object: "chat.completion.chunk",
            created: 1,
            model: "test",
            choices: [{ index: 0, ...choice }],
          }) +
          "\n\n"
      )
      .join("") + "data: [DONE]\n\n"
  );
});
async function test() {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url), "run from the Rust test harness");
  assert.deepEqual(fs.readdirSync(repo), [], "requires a fresh fixture directory");
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(repo, "demo.ts"), "export const value=1;\n");
  fs.writeFileSync(
    path.join(repo, "demo.html"),
    "<button onclick=\"this.textContent='ok'\">Click</button>"
  );
  git("add", ".");
  git("commit", "-m", "seed");
  git("init", "--bare", path.join(dir, "remote.git"));
  git("remote", "add", "origin", path.join(dir, "remote.git"));
  git("push", "-u", "origin", "main");
  fs.writeFileSync(path.join(repo, "demo.ts"), "export const value=2;\n");
  await new Promise((r) => model.listen(Number(port), "127.0.0.1", r));
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  const page = await browser.newPage({ viewport: { width: 1336, height: 850 } });
  const shot = async (name) => {
    if (shots) await page.screenshot({ path: path.join(shots, name + ".png") });
  };
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/favicon.ico", (route) => route.fulfill({ status: 204 }));
  page.setDefaultTimeout(6000);
  try {
    await page.goto(url);
    await page.getByText("Smoke main", { exact: true }).first().click();
    await page.waitForTimeout(600);
    await shot("start");
    assert.equal(await page.getByText("工作台", { exact: true }).count(), 0);
    const right = page.locator('aside[aria-label="右面板"]');
    const left = page.locator('aside[aria-label="项目与会话"]');
    const toolbar = page.getByRole("toolbar", { name: "右面板工具" });
    const settings = page.getByRole("navigation", { name: "设置分类" });
    const searchBox = left.getByLabel("搜索项目与会话");
    let panel = right;
    const button = (label, base = panel) => base.getByRole("button", { name: label, exact: true });
    const field = (label, base = panel) => base.getByLabel(label, { exact: true });
    const click = async (label, base = panel) => button(label, base).click();
    const verify = async (test, message = "condition failed", ms = 8000) => {
      const start = Date.now();
      while (!(await test())) {
        assert.ok(Date.now() - start < ms, message);
        await page.waitForTimeout(75);
      }
    };
    const close = async () => {
      if (panel === left) await click("清除搜索", left);
      else if (await settings.isVisible()) await click("关闭设置标签页", page);
      else if (await right.isVisible()) await click("收起", right);
      panel = right;
    };
    const enter = async (tab) => {
      if (panel === left || (await settings.isVisible())) await close();
      if (tab === "会话搜索") {
        await page.keyboard.press("Control+Shift+F");
        await left.getByRole("region", { name: "会话搜索" }).waitFor();
        assert.equal(await searchBox.evaluate((el) => document.activeElement === el), true);
        panel = left;
      } else if (tab === "IM 通道" || tab === "Agent 角色" || tab === "插件") {
        await left.getByTitle("设置", { exact: true }).click();
        await click(tab, settings);
        panel = page.getByRole("region", { name: tab, exact: true });
      } else {
        panel = right;
        const [label, mode] = {
          协作拓扑: ["子 Agent", "拓扑"],
          记忆检索: ["记忆"],
          文件写入: ["文件目录", "文件写入"],
          后台任务: ["终端", "后台任务"],
        }[tab] ?? [tab];
        const trigger = button(label, toolbar);
        if ((await trigger.getAttribute("aria-pressed")) !== "true") await trigger.click();
        if (mode) await click(mode, right);
      }
      await panel.waitFor();
      await page.waitForTimeout(100);
    };
    const code = async (value, base = panel) => {
      const editor = base.locator(".cm-content");
      await editor.click();
      await page.keyboard.press("Control+a");
      await page.keyboard.insertText(value);
    };
    const input = page.getByPlaceholder("输入消息", { exact: true }).first();

    const grip = page.getByRole("separator", { name: "调整输入框高度" }).first();
    const inputHeight = () => input.evaluate((el) => el.offsetHeight);
    const dragGrip = async (dy) => {
      const { x, y, width, height } = await grip.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x + width / 2, y + height / 2 + dy, { steps: 4 });
      await page.mouse.up();
    };
    await input.fill("Resize draft");
    const initialHeight = await inputHeight();
    await dragGrip(-100);
    await verify(async () => (await inputHeight()) === initialHeight + 100, "grow composer");
    await dragGrip(40);
    await verify(async () => (await inputHeight()) === initialHeight + 60, "shrink composer");
    assert.equal(await input.inputValue(), "Resize draft");
    assert.ok(await input.evaluate((el) => document.activeElement === el));
    await grip.dblclick();
    await verify(async () => (await inputHeight()) === initialHeight, "reset composer");
    await grip.press("ArrowUp");
    await verify(async () => (await inputHeight()) > initialHeight, "resize composer by keyboard");
    await grip.press("Enter");
    await verify(async () => (await inputHeight()) === initialHeight, "reset composer by keyboard");
    assert.equal(await input.inputValue(), "Resize draft");
    await input.fill("");

    const floating = page.getByRole("region", { name: "子 Agent", exact: true });
    await click("切换到拓扑", floating);
    const compactTree = floating.getByRole("region", { name: "协作拓扑" });
    await compactTree.getByText("Smoke child").waitFor();
    await compactTree.getByText("Smoke child").click();
    await right.getByText("Smoke child", { exact: true }).first().waitFor();
    await click("切换到列表", floating);
    await compactTree.waitFor({ state: "hidden" });
    await enter("协作拓扑");
    const tree = panel.locator(".pane-tree");
    await tree.getByText("Smoke child").waitFor();
    await shot("teams");
    await click("列表");
    await tree.waitFor({ state: "hidden" });
    await right.getByText("Smoke child", { exact: true }).first().waitFor();
    await click("拓扑");
    await tree.locator("[aria-expanded=true]").first().click();
    await tree.getByText("Smoke child").waitFor({ state: "hidden" });
    await click("全部展开");
    await tree.getByText("Smoke child").waitFor();
    await click("Agent 角色", right);
    await page.getByRole("region", { name: "Agent 角色" }).waitFor();
    await close();
    await searchBox.fill("Smoke main");
    await left.getByRole("region", { name: "会话搜索" }).locator("mark").first().waitFor();
    await searchBox.press("Escape");
    assert.equal(await searchBox.inputValue(), "");
    await enter("会话搜索");
    await searchBox.fill("nebula");
    await panel.locator("mark").getByText("Nebula").first().waitFor();
    await shot("search");
    await click("项目目录");
    await click("会话全文");
    await panel.locator("mark").first().waitFor();
    await enter("记忆检索");
    await field("搜索记忆").fill("范围");
    await panel.getByText(/Alpha/).waitFor();
    await field("记忆范围").selectOption({ index: 1 });
    await field("搜索记忆").fill("范围");
    await panel.getByText(/Beta/).waitFor();
    assert.equal(await panel.getByText(/Alpha/).count(), 0);
    await panel.getByText(/Beta/).click();
    await field("记忆正文").waitFor();
    assert.match(await field("记忆正文").inputValue(), /Server note/);
    await shot("memory");
    await field("记忆正文").fill("unsaved server note");
    await enter("产物");
    await enter("记忆检索");
    assert.equal(await field("记忆正文").inputValue(), "unsaved server note");
    await click("取消");
    await enter("定时任务");
    const cancelSchedule = async (message) => {
      await click(message);
      await click("取消任务");
      await click("确认取消");
      await button(message).waitFor({ state: "hidden" });
    };
    const editor = page.getByRole("dialog", { name: "新建定时任务" });
    for (const [mode, label] of [["interval", "固定间隔"], ["weekly", "按周"], ["cron", "Cron"]]) {
      await click("新建");
      await click(label, editor);
      if (mode === "weekly") {
        await click("周日", editor);
        await field("主机时间", editor).fill("08:30");
      }
      await field("唤醒消息", editor).fill("smoke-" + mode);
      await click("创建", editor);
      await button("smoke-" + mode).waitFor();
      if (mode === "weekly") await panel.getByText("每周一、二、三、四、五、日 08:30").waitFor();
      await shot(mode);
      const toggle = (checked) => panel.getByRole("switch", { name: "启用任务 smoke-" + mode, checked });
      await toggle(true).click();
      await panel.getByText("已暂停", { exact: true }).waitFor();
      await toggle(false).click();
      await toggle(true).waitFor();
      await cancelSchedule("smoke-" + mode);
    }
    await click("历史");
    await panel.getByText("smoke-cron").waitFor();
    await close();
    console.log("PASS topology, session search, scoped memory, scheduler");

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    for (const kind of ["paste", "drop"]) {
      await input.evaluate(
        (el, { png, kind }) => {
          const transfer = new DataTransfer();
          transfer.items.add(
            new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], kind + ".png", {
              type: "image/png",
            })
          );
          el.dispatchEvent(
            kind === "paste"
              ? new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true })
              : new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true })
          );
        },
        { png, kind }
      );
      await button(kind === "paste" ? "移除图片 1" : "移除图片 2", page).waitFor();
    }
    await shot("images");
    await input.fill("Image check");
    await input.press("Enter");
    await page.getByText("Offline reply", { exact: true }).first().waitFor({ timeout: 20000 });
    assert.ok(
      requests.some((req) =>
        req.messages.some(
          (m) =>
            m.role === "user" &&
            Array.isArray(m.content) &&
            m.content.filter((i) => i.type === "image_url").length === 2
        )
      )
    );
    await button("查看图片 2", page).first().waitFor();
    await input.fill("/comp");
    await page.getByRole("option", { name: "/compact", exact: true }).click();
    await input.press("End");
    await page.keyboard.insertText("保留图片检查结果");
    await input.press("Enter");
    await page.getByText("当前上下文无需压缩", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.locator("[data-chat-message]").filter({ hasText: "/compact" }).count(), 0);
    assert.ok(!requests.some((r) => JSON.stringify(r.messages).includes("保留图片检查结果")));
    console.log("PASS /compact autocomplete and short conversation");
    await page.reload();
    await page.getByText("Smoke main", { exact: true }).first().click();
    await button("查看图片 2", page).first().waitFor();
    await page
      .locator('input[type=file][accept*="image"]')
      .first()
      .setInputFiles({ name: "single.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await button("移除图片 1", page).waitFor();
    const at = requests.length;
    await input.press("Enter");
    await verify(
      () =>
        requests
          .slice(at)
          .some((req) => req.messages.at(-1)?.content?.some?.((p) => p.type === "image_url")),
      "send a single image without text",
      18000
    );
    await verify(async () => (await button("查看图片 1", page).count()) === 2, "two image messages");
    console.log("PASS clipboard, drop, model gateway and image history");

    await enter("Git");
    await click("暂存");
    await button("取消暂存").waitFor();
    assert.equal(git("diff", "--cached", "--name-only"), "demo.ts");
    await click("取消暂存");
    await button("暂存").waitFor();
    assert.equal(git("diff", "--cached", "--name-only"), "");
    await click("暂存");
    await button("取消暂存").waitFor();
    await field("提交信息").fill("from browser");
    await shot("git");
    await click("提交暂存");
    await panel.getByText("无变更", { exact: true }).waitFor();
    assert.equal(git("log", "-1", "--format=%s"), "from browser");
    const confirmed = async (label, root = panel) => {
      await click(label, root);
      await click("确认");
      await panel.locator("fieldset.git-actions:not([disabled])").waitFor();
      assert.equal(await panel.getByRole("alert").count(), 0);
    };
    await confirmed("推送");
    assert.equal(
      git("--git-dir", path.join(dir, "remote.git"), "rev-parse", "main"),
      git("rev-parse", "HEAD")
    );
    await confirmed("拉取");
    await click("分支");
    await field("新分支名").fill("topic");
    await click("创建并切换");
    const row = (text) => panel.locator("div.pane-row.pane-card").filter({ hasText: text });
    await row("topic").getByText("当前").waitFor();
    await field("新分支名").fill("topic-2");
    await confirmed("重命名", row("topic"));
    assert.equal(git("branch", "--show-current"), "topic-2");
    await confirmed("切换", row("main"));
    await confirmed("删除", row("topic-2"));
    assert.equal(git("branch", "--list", "topic-2"), "");
    await click("工作树");
    await field("新分支名").fill("isolated");
    await click("新建工作树");
    await button("锁定").waitFor();
    await click("锁定");
    await button("解锁").waitFor();
    await shot("worktrees");
    await click("解锁");
    await button("锁定").waitFor();
    await confirmed("移除");
    await confirmed("清理失效记录");
    assert.equal(git("worktree", "list").split("\n").length, 1);
    await close();
    console.log("PASS native Git index, commit, push/pull, branches and worktrees");

    await click("文件目录", toolbar);
    await page.getByText("demo.ts", { exact: true }).first().click();
    await click("在编辑器中打开", page);
    await code("export const result = 11;", page);
    await page.keyboard.press("Control+s");
    const source = path.join(repo, "demo.ts");
    await verify(
      () => fs.readFileSync(source, "utf8") === "export const result = 11;",
      "code editor save"
    );
    await shot("editor");
    await code("overwritten", page);
    fs.writeFileSync(source, "external");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("磁盘文件已变更").waitFor();
    assert.ok(await button("保存 *", page).isDisabled());
    assert.equal(fs.readFileSync(source, "utf8"), "external");
    await click("退出编辑", page);
    await click("放弃更改", page);
    await enter("文件写入");
    await panel
      .getByText(/demo\.ts/)
      .first()
      .waitFor();
    await click("开始监听");
    await button("停止监听").waitFor();
    fs.writeFileSync(path.join(repo, "watch.txt"), "from outside");
    await panel
      .getByText(/watch\.txt/)
      .first()
      .waitFor();
    await shot("writes");
    await click("停止监听");
    await button("开始监听").waitFor();
    await panel.getByRole("button", { name: "watch.txt" }).first().click();
    await page.getByText("from outside", { exact: true }).first().waitFor();
    await click("目录", right);
    await right.getByText("demo.ts", { exact: true }).first().waitFor();
    await close();
    await page.getByText("Smoke main", { exact: true }).first().click();
    console.log("PASS editor, external modification protection, write activity");

    await enter("产物");
    await field("产物名称").fill("Demo");
    await enter("定时任务");
    await enter("产物");
    assert.equal(await field("产物名称").inputValue(), "Demo");
    await code(
      "<h1>Demo</h1><button id='b' onclick=\"this.innerText='OK'\">Run</button><script>try{parent.document.title='broken'}catch{document.body.setAttribute('isolated','yes')}fetch('/api/auth/status').catch(()=>document.body.setAttribute('blocked','yes'))</script>"
    );
    await click("保存 *");
    await field("产物版本").waitFor();
    await click("预览");
    const viewer = page.frameLocator('iframe[title="HTML 交互预览"]');
    await viewer.locator("button").click();
    await viewer.getByText("OK", { exact: true }).waitFor();
    await viewer.locator('body[isolated="yes"][blocked="yes"]').waitFor();
    await shot("preview");
    await click("源码");
    await code("<h2>Version two</h2>");
    await click("保存 *");
    await verify(async () => (await field("产物版本").inputValue()) === "2");
    await field("产物版本").selectOption("1");
    await click("恢复此版");
    await verify(async () => (await field("产物版本").inputValue()) === "3");
    assert.match(await panel.locator(".cm-content").innerText(), /Demo/);
    const download = page.waitForEvent("download");
    await click("导出");
    assert.equal((await download).suggestedFilename(), "Demo.html");
    await click("删除");
    await click("确认删除");
    await panel.getByText("暂无记录").waitFor();
    await close();
    console.log("PASS artifacts, revision restore, download, isolated interactive preview");

    await enter("后台任务");
    await field("后台命令").fill("printf 'RUN'; sleep 0.4; printf 'NING 24' >&2; sleep 60");
    await field("唤醒条件").fill("RUNNING [0-9]+");
    await panel.getByLabel("正则").check();
    await panel.getByLabel("退出时唤醒").uncheck();
    await click("后台运行");
    await panel.getByText("已匹配").waitFor();
    await panel.locator("pre:visible").getByText("RUNNING 24", { exact: true }).waitFor();
    await shot("job");
    await click("停止");
    await panel.getByText("已停止").first().waitFor();
    await verify(
      () => requests.some((r) => JSON.stringify(r.messages).includes("output matched")),
      "job mailbox delivery",
      18000
    );
    await enter("IM 通道");
    await field("允许的联系人").fill("alice");
    await click("连接");
    await field("IM 消息").fill("Local loopback");
    await click("发送");
    await panel.getByText("收到 · alice").waitFor();
    await shot("channels");
    await click("断开");
    await panel.getByText("已断开").waitFor();
    await verify(
      () => requests.some((r) => JSON.stringify(r.messages).includes("Local loopback")),
      "IM mailbox delivery",
      18000
    );
    await close();
    console.log("PASS background process and regex wake, IM plugin roundtrip into runtime");

    // The collapsed Side Chat panel can retain a previous conversation's replies.
    const replies = () => page.getByText("Offline reply", { exact: true }).filter({ visible: true }).count();
    const callTools = async (key, planned, prefix = "") => {
      const before = requests.length;
      const toolCount = () => requests.at(-1)?.messages.filter((m) => m.role === "tool").length ?? 0;
      const count = await replies();
      scripted.set(key, planned);
      await input.fill(prefix + key);
      await input.press("Enter");
      await verify(
        async () => requests.length >= before + 2 && (await replies()) > count,
        key + " did not return",
        30000
      );
      const response = requests
        .slice(before)
        .flatMap((r) => r.messages)
        .filter((m) => m.role === "tool");
      assert.ok(toolCount() || response.length, "no tool results");
      return response
        .slice(-planned.length)
        .map((m) => JSON.stringify(m.content))
        .join("\n");
    };
    const systemPrompt = ({ messages }) => {
      const instructions = messages.filter(m => m.role === "system" || m.role === "developer");
      assert.ok(instructions.length, "missing model instructions");
      return JSON.stringify(instructions);
    };
    const checkMemory = (active) => {
      const request = requests.at(-1);
      const prompt = systemPrompt(request);
      assert.equal(prompt.includes("MEMORY.md"), active);
      if (!active) assert.doesNotMatch(prompt, /memory_(list|search|read|write|edit)/);
      assert.equal(request.tools.filter(t => t.function.name.startsWith("memory_")).length, active ? 5 : 0);
    };
    await enter("插件");
    const experiments = field("启用 Experiments");
    assert.equal(await experiments.isChecked(), false);
    await experiments.click();
    await verify(() => experiments.isChecked());
    await button("实验白板", page).waitFor();
    await close();
    const baseline = await callTools("ExperimentCreation", [
      { name: "experiment_create", args: {
        name: "Control", machine: "gpu-01", metrics: { loss: 0.25 }, status: "completed",
      } },
    ]);
    assert.match(baseline, /EXP-1/);
    await click("实验白板", page);
    const board = page.getByRole("region", { name: "实验白板" });
    await click("从 EXP-1 新建子实验", board);
    await field("实验名称", board).fill("Variant");
    await click("添加指标", board);
    await field("指标名称", board).fill("loss");
    await field("指标值", board).fill("0.15");
    await click("创建", board);
    await button("EXP-2 Variant", board).waitFor();
    await click("折叠 EXP-1 的分支", board);
    await button("EXP-2 Variant", board).waitFor({ state: "hidden" });
    await click("展开 EXP-1 的分支", board);
    await click("EXP-2 Variant", board);
    await board.getByText("-0.1", { exact: true }).waitFor();
    await field("结论", board).fill("Improved loss");
    await click("保存", board);
    await board.getByText("Improved loss", { exact: true }).waitFor();
    await shot("experiments");
    await left.getByText("Smoke main", { exact: true }).first().click();
    const beforeExperiment = await replies();
    await input.fill("Compare @EXP-2");
    await page.getByRole("option", { name: /EXP-2/ }).click();
    await input.press("Enter");
    await verify(async () => (await replies()) > beforeExperiment, "experiment prompt", 30000);
    assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /Improved loss/);
    await enter("插件");
    await experiments.click();
    await verify(async () => !(await experiments.isChecked()));
    await button("实验白板", page).waitFor({ state: "hidden" });
    console.log("PASS agent-created experiment, branch edits and live reference expansion");
    const memory = field("启用 Memory");
    const enabled = field("启用 OpenViking");
    assert.equal(await memory.isChecked(), true);
    assert.equal(await enabled.isChecked(), false);
    assert.equal(await field("服务地址").inputValue(), "http://127.0.0.1:1933/mcp");
    await field("服务地址").fill("http://127.0.0.1:" + port);
    await field("API Key").fill(vikingKey);
    await click("测试连接");
    await panel.getByText("已连接 · 1 个工具").waitFor();
    await click("保存");
    await verify(async () => (await field("API Key").inputValue()) === "");
    await enabled.click();
    await verify(() => enabled.isChecked());
    await close();
    const read = await callTools("OpenVikingCase", [
      { name: "mcp__openviking__read", args: { uri: "viking://resources/check.md" } },
    ]);
    assert.ok(read.includes("Fixture content from viking://resources/check.md"));
    assert.ok(JSON.stringify(requests.at(-1).messages).includes("Viking recall fixture"));
    checkMemory(true);
    await enter("插件");
    await memory.click();
    await verify(async () => !(await memory.isChecked()));
    assert.equal(await enabled.isChecked(), true);
    await close();
    await button("记忆", toolbar).waitFor({ state: "hidden" });
    const sideRead = await callTools("SideVikingCase", [
      { name: "mcp__openviking__read", args: { uri: "viking://resources/side.md" } },
    ], "/btw ");
    assert.ok(sideRead.includes("Fixture content from viking://resources/side.md"));
    checkMemory(false);
    for (const prompt of ["OpenVikingCase", "SideVikingCase"]) {
      assert.ok(vikingCalls.some(c => c.path.endsWith("/search/search") && c.input.query.includes(prompt)));
      await verify(() => vikingCalls.some(c => c.path.endsWith("/messages/batch") && JSON.stringify(c.input).includes(prompt)), "capture " + prompt);
    }
    await close();
    assert.ok(!JSON.stringify(requests).includes(vikingKey));
    await enter("插件");
    await enabled.click();
    await verify(async () => !(await enabled.isChecked()));
    await click("清除密钥");
    await click("保存");
    await button("清除密钥").waitFor({ state: "hidden" });
    await close();
    const fetchResult = await callTools("FetchCase", [
      { name: "web_fetch", args: { url: "http://1.1.1.1/fixture" } },
    ]);
    assert.match(fetchResult, /Marisa sample/);
    checkMemory(false);
    assert.ok(!requests.at(-1).tools.some((t) => t.function.name.startsWith("mcp__openviking__")));
    assert.ok(!vikingCalls.some(c => JSON.stringify(c.input).includes("FetchCase")));
    await verify(() => vikingCalls.some(c => c.path.endsWith("/commit")), "OpenViking commit");
    console.log("PASS built-in OpenViking credentials, recall, capture, commit, tool call and deactivation");
    assert.doesNotMatch(fetchResult, /private/);
    await page.locator("summary").filter({ hasText: "Offline page" }).click();
    await page.locator("details[open] pre").getByText("Marisa sample", { exact: true }).waitFor();
    await shot("webfetch");

    await callTools("CreateBoardTask", [
      { name: "task_create", args: { title: "Board review" } },
    ]);
    await enter("任务");
    await right.locator("[data-task-card-id]").filter({ hasText: "Board review" }).click();
    const related = page.getByRole("region", { name: "关联对话" });
    assert.equal(await related.count(), 0);
    const beforeMention = await replies();
    await input.fill("Review @TASK-1");
    await page.getByRole("option", { name: /TASK-1/ }).click();
    await input.press("Enter");
    await related.getByText("提及", { exact: true }).waitFor();
    await verify(async () => (await replies()) > beforeMention);
    await callTools("UpdateBoardTask", [
      { name: "task_update", args: { taskIdOrKey: "TASK-1", status: "in_progress" } },
    ]);
    await related.getByText("更新", { exact: true }).waitFor();
    assert.equal(await related.getByRole("button").count(), 1);
    await click("任务看板", page);
    const conversation = related.getByRole("button", { name: /Smoke main.*提及.*更新/ });
    await conversation.waitFor();
    const bounds = await conversation.boundingBox();
    assert.ok(bounds.x + bounds.width <= page.viewportSize().width);
    await shot("task-conversations");
    await conversation.click();
    await input.waitFor();
    await close();
    console.log("PASS task mentions, agent updates and conversation navigation");

    await callTools("调整任务优先级", [
      { name: "task_update", args: { taskIdOrKey: "TASK-1", priority: "high" } },
    ], "/btw ");
    const taskSideId = await right.locator("[data-chat-session]").first()
      .getAttribute("data-chat-session");
    await enter("任务");
    await related.getByText("关联对话 (2)").waitFor();
    assert.equal(await related.getByText("提及", { exact: true }).count(), 1);
    assert.equal(await related.getByText("更新", { exact: true }).count(), 2);
    await click("任务看板", page);
    const sideConversation = related.getByRole("button", { name: /调整任务优先级.*更新/ });
    await sideConversation.waitFor();
    await shot("task-side-conversations");
    await sideConversation.click();
    await right.locator('[data-chat-session="' + taskSideId + '"]').first().waitFor();
    await close();
    console.log("PASS Side Chat updates without inherited mentions and navigation");

    await enter("插件");
    await memory.click();
    await verify(() => memory.isChecked());
    assert.equal(await enabled.isChecked(), false);
    await close();
    await button("记忆", toolbar).waitFor();
    const artifact = await callTools("ArtifactCase", [
      {
        name: "artifact",
        args: {
          action: "create",
          kind: "markdown",
          title: "Model artifact",
          content: "# Local document",
        },
      },
    ]);
    assert.match(artifact, /Model artifact/);
    checkMemory(true);
    console.log("PASS independent Memory and OpenViking switches, model prompts and tools");
    await page
      .getByRole("button", { name: /Model artifact/ })
      .first()
      .click();
    await panel.getByRole("heading", { name: "Local document" }).waitFor();
    await close();
    const result = await callTools("ShellCase", [
      {
        name: "bash",
        args: {
          command: "printf HELLO; sleep 2; printf WORLD",
          background: true,
          wakePattern: "HELL",
          wakeOnExit: false,
        },
      },
    ]);
    assert.match(result, /jobId/);
    await page
      .getByRole("button", { name: /后台任务 · bash.*printf HELLO/ })
      .first()
      .click();
    await panel.getByText("已匹配").waitFor();
    await verify(
      async () => (await panel.locator("pre:visible").innerText()) === "HELLOWORLD",
      "detached process did not complete"
    );
    await close();
    const serverJob = await callTools("HostJob", [
      {
        name: "server_bash",
        args: {
          folderIdOrAlias: "source",
          command: "printf tick; sleep 1; printf tock",
          background: true,
          wakeOnExit: false,
        },
      },
    ]);
    assert.match(serverJob, /jobId/);
    await page
      .getByRole("button", { name: /后台任务 · server_bash.*printf tick/ })
      .first()
      .click();
    await verify(
      async () => (await panel.locator("pre:visible").innerText()) === "ticktock",
      "host process did not complete after turn"
    );
    await close();
    const search = await callTools("RecallCase", [
      { name: "session_list", args: { query: "子任务证据", includeSubagents: true } },
      { name: "memory_search", args: { query: "Alpha" } },
    ]);
    assert.match(search, /Smoke child/);
    assert.match(search, /Alpha/);
    const recurring = await callTools("PlanCase", [
      {
        name: "schedule_task",
        args: {
          action: "create",
          message: "Scheduled by tool",
          delaySeconds: 3600,
          intervalSeconds: 3600,
        },
      },
    ]);
    assert.match(recurring, /intervalSeconds/);
    await enter("定时任务");
    await panel.getByText("Scheduled by tool", { exact: true }).waitFor();
    await cancelSchedule("Scheduled by tool");
    await close();
    await callTools("WriteCase", [
      { name: "write", args: { path: "created.md", content: "new material" } },
    ]);
    assert.equal(fs.readFileSync(path.join(repo, "created.md"), "utf8"), "new material");
    await enter("文件写入");
    await panel
      .getByText(/created\.md/)
      .first()
      .waitFor();
    await close();
    console.log("PASS agent web_fetch, artifact, background bash and file activity through model RPC");

    const branches = ["AlphaTask", "BetaTask"];
    const locations = () =>
      git("worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice(9));
    const initialTrees = locations().length;
    const parentRequest = requests.length;
    for (const title of branches)
      scripted.set("Run " + title, [{ name: "write", args: { path: "isolated.txt", content: title } }]);
    const results = await callTools(
      "WorktreeCase",
      branches.map((title) => ({
        name: "subagent",
        args: {
          action: "create",
          title,
          folderIdOrAlias: "source",
          prompt: "Run " + title,
          isolation: "worktree",
          wait: true,
        },
      }))
    );
    await verify(
      () => locations().length === initialTrees + 2,
      "worktrees missing " + results.slice(0, 240)
    );
    const copies = locations()
      .filter((loc) => fs.existsSync(path.join(loc, "isolated.txt")))
      .map((loc) => fs.readFileSync(path.join(loc, "isolated.txt"), "utf8"));
    assert.deepEqual(copies.sort(), branches);
    assert.ok(!fs.existsSync(path.join(repo, "isolated.txt")));
    assert.ok(requests.slice(parentRequest).length >= 5);
    await enter("协作拓扑");
    for (const title of branches)
      await panel.locator(".pane-tree").getByText(title, { exact: true }).waitFor();
    await close();
    await click("切换到拓扑", floating);
    await compactTree.getByText("AlphaTask").waitFor();
    await shot("floating");
    await click("切换到列表", floating);
    await enter("协作拓扑");
    await shot("parallel");
    await enter("Git");
    await click("工作树");
    for (const location of locations()) {
      await panel.getByText(location, { exact: true }).waitFor();
    }
    await shot("agent-trees");
    await click("更改");
    await close();
    console.log("PASS concurrent agent tool calls and independent writes to the same relative path");

    await enter("IM 通道");
    await field("允许的联系人").fill("alice");
    await click("连接");
    await field("IM 消息").waitFor();
    await close();
    const sent = await callTools("AdapterCase", [
      {
        name: "im_send",
        args: { channel: "loopback/demo", recipient: "alice", text: "Offline approved reply" },
      },
    ]);
    assert.match(sent, /queued/);
    await enter("IM 通道");
    await panel.getByText("收到 · alice").first().waitFor();
    assert.equal(await panel.getByText("Offline approved reply", { exact: true }).count(), 2);
    await click("断开");
    await panel.getByText("已断开").waitFor();
    await close();
    console.log("PASS agent IM reply through the loopback adapter");

    await enter("Agent 角色");
    const role = field("角色文件");
    await role.fill(
      "---\nname: inspector\ndescription: Offline reviewer\ntools: [read, grep, write]\ndisallowedTools: [write, bash]\n---\nReview only the selected files."
    );
    await click("工具权限");
    await field("允许 write").waitFor();
    assert.ok(await field("禁用 write").isChecked());
    assert.ok(!(await field("允许 write").isChecked()));
    await field("允许 write").check();
    assert.ok(!(await field("禁用 write").isChecked()));
    await field("禁用 write").check();
    await field("允许 grep").uncheck();
    await field("允许 grep").check();
    await click("角色源码");
    assert.match(await role.inputValue(), /Review only the selected files/);
    await click("保存");
    await button("inspector Offline reviewer").waitFor();
    await click("工具权限");
    await field("允许 read").waitFor();
    await shot("permissions");
    await click("角色源码");
    await field("角色工作目录").selectOption({ label: "source" });
    await panel.getByLabel("独立工作树").check();
    await shot("role");
    await click("新建会话");
    await panel.waitFor({ state: "hidden" });
    panel = right;
    await page.getByText("inspector", { exact: true }).first().waitFor();
    assert.ok(git("worktree", "list").includes("marisa/inspector-"));
    assert.ok(
      fs.readFileSync(path.join(dir, "app/agents/inspector.md"), "utf8").includes("disallowedTools")
    );
    const previous = requests.length;
    await input.fill("Review the code");
    await input.press("Enter");
    await verify(() => requests.length > previous, "role prompt", 16000);
    const inspected = requests.at(-1);
    assert.match(JSON.stringify(inspected.messages), /Review only the selected files/);
    const names = inspected.tools.map((t) => t.function.name);
    assert.deepEqual(names.sort(), ["grep", "read"]);
    console.log("PASS custom role, scoped tools, isolated worktree and model prompt");

    await enter("会话搜索");
    await searchBox.fill("子任务证据");
    await panel.locator("mark").getByText("子任务证据").first().click();
    await page
      .locator("[data-chat-session][data-chat-message]")
      .filter({ hasText: "Nebula 子任务证据" })
      .first()
      .waitFor();
    panel = right;
    await shot("jump");
    const light = page.getByTitle("浅色模式");
    if (await light.count()) await light.first().click();
    await enter("协作拓扑");
    await field("团队").selectOption({ index: 0 });
    await shot("light");
    await page.setViewportSize({ width: 570, height: 730 });
    for (const label of [
      "会话搜索",
      "协作拓扑",
      "Agent 角色",
      "Git",
      "文件写入",
      "记忆检索",
      "后台任务",
      "产物",
      "IM 通道",
      "定时任务",
    ]) {
      await enter(label);
      await page.waitForTimeout(170);
      const overflow = await panel.evaluate((el) => {
        const visible = [el, ...el.querySelectorAll(".panel-body,.pane,.pane-row,.panel-switch")].filter(
          (x) => x.clientWidth
        );
        return visible
          .filter((x) => x.scrollWidth > x.clientWidth + 2)
          .map((x) => [x.className, x.scrollWidth - x.clientWidth, x.innerText.slice(0, 35)]);
      });
      assert.deepEqual(overflow, [], label + " has horizontal overflow " + JSON.stringify(overflow));
      await shot("small-" + label);
    }
    await close();
    await page.setViewportSize({ width: 1336, height: 850 });
    console.log(
      "PASS message navigation, light and narrow layout across sidebar, settings and right panels"
    );

    await left.getByText("任务", { exact: true }).click();
    await click("新任务", page);
    await field("任务标题", page).fill("Kanban layout");
    await click("创建", page);
    const taskCard = page.locator("[data-task-card-id]:visible").filter({ hasText: "Kanban layout" });
    await taskCard.click();
    const taskDetail = page.getByRole("region", { name: "任务详情" });
    await taskDetail.getByRole("heading", { name: "Kanban layout" }).waitFor();
    const desktopSize = page.viewportSize();
    for (const size of [desktopSize, { width: 480, height: 730 }]) {
      await page.setViewportSize(size);
      const bounds = await taskDetail.boundingBox();
      assert.ok(
        bounds && bounds.x >= 0 && bounds.x + bounds.width <= size.width,
        `Task detail must fit in the ${size.width}px viewport without scrolling`
      );
    }
    await click("关闭", taskDetail);
    await taskDetail.waitFor({ state: "hidden" });
    await taskCard.waitFor();
    await page.setViewportSize(desktopSize);
    console.log("PASS Kanban task detail opens within the viewport");

    await enter("IM 通道");
    await field("通道范围").selectOption("project");
    await field("通道项目").waitFor();
    assert.equal(await field("绑定会话").count(), 0);
    await field("通道范围").selectOption("global");
    assert.equal(await field("通道项目").count(), 0);
    assert.equal(await field("绑定会话").count(), 0);
    await field("允许的联系人").fill("alice");
    await click("连接");
    const im = async (text, expected) => {
      await field("IM 消息").fill(text);
      await click("发送");
      await panel.getByText(expected).first().waitFor();
    };
    await im("/projects", "1. Atlas");
    await im("/project 1", "已选择项目 Atlas");
    await im("/servers", "本机 · source");
    await im("/server source", "已选择 本机 · source");
    await im("/new IM smoke", "已新建并切换到 IM smoke");
    await button("Atlas · source · IM smoke").waitFor();
    await im("IM smoke delivery", "收到 · alice");
    await verify(
      () => requests.some((r) => JSON.stringify(r.messages).includes("IM smoke delivery")),
      "IM delivery to the newly created folder session",
      18000
    );
    assert.ok(!requests.some((r) => JSON.stringify(r.messages).includes("/new IM smoke")));
    await im("/session Smoke main", "已切换到 Smoke main");
    await button("Atlas · source · Smoke main").waitFor();
    await shot("im-navigation");
    await click("断开");
    await panel.getByText("已断开").waitFor();
    await close();
    console.log("PASS IM navigation, session creation, delivery and switching");

    const errorSession = left.getByText("IM smoke", { exact: true }).first();
    await errorSession.click();
    scripted.set("ModelErrorCase", { error: { message: "Fixture model failure" } });
    await input.fill("ModelErrorCase");
    await input.press("Enter");
    const failure = page.locator("[data-chat-message]").filter({ hasText: "Fixture model failure" });
    const liveError = await failure.innerText({ timeout: 18000 });
    assert.match(liveError, /^错误：/);
    await left.getByText("Smoke main", { exact: true }).first().click();
    await failure.waitFor({ state: "detached" });
    await errorSession.click();
    assert.equal(await failure.innerText(), liveError);
    await page.reload();
    await errorSession.click();
    assert.equal(await failure.innerText(), liveError);
    console.log("PASS model error survives session switching and page reload");

    await left.getByText("Smoke main", { exact: true }).first().click();
    const skills = path.join(dir, "app", "skills");
    fs.mkdirSync(skills, { recursive: true });
    fs.writeFileSync(
      path.join(skills, "side-proof.md"),
      "---\nname: side-proof\ndescription: Side skill\ndisable-model-invocation: true\n---\nUse the side skill fixture."
    );
    await input.fill("Keep main draft");
    await enter("Side Chat");
    await click("新建 Side Chat");
    await right.locator('[tabindex="0"][title="Side Chat"]').waitFor();
    await right.locator("[data-chat-message]").first().waitFor({ state: "hidden" });
    await click("侧聊审批规则: 自动执行");
    await page.getByRole("option", { name: "人工审批" }).click();
    await button("侧聊审批规则: 人工审批").waitFor();
    const sideInput = right.getByPlaceholder("输入消息", { exact: true });
    const sideSkill = async (text) => {
      await sideInput.fill("/side-proof");
      await page.getByRole("option", { name: /side-proof/ }).click();
      await sideInput.press("End");
      await page.keyboard.insertText(text);
      await button("移除 Skill", right).waitFor();
    };
    scripted.set("SideWriteCase", [
      { name: "write", args: { path: "side-proof.txt", content: "approved" } },
    ]);
    await sideSkill("SideWriteCase");
    await sideInput.press("Enter");
    await button("允许").waitFor({ timeout: 18000 });
    assert.equal(await button("转为正式对话").isDisabled(), true);
    assert.equal(fs.existsSync(path.join(repo, "side-proof.txt")), false);
    await shot("side-approval");
    await click("允许");
    await right.getByText("Offline reply", { exact: true }).first().waitFor();
    assert.equal(fs.readFileSync(path.join(repo, "side-proof.txt"), "utf8"), "approved");
    const sideId = await right.locator("[data-chat-session]").first().getAttribute("data-chat-session");
    const sideRequest = requests.find((r) => JSON.stringify(r.messages.at(-1)).includes("SideWriteCase"));
    assert.match(JSON.stringify(sideRequest.messages.at(-1)), /Use the side skill fixture/);
    assert.match(systemPrompt(sideRequest), /This is a separate \/btw conversation/);
    await sideSkill("SideFollowUp");
    const draft = await sideInput.inputValue();
    await click("转为正式对话");
    await right.waitFor({ state: "hidden" });
    await page.locator('[data-chat-session="' + sideId + '"]').first().waitFor();
    assert.equal(await input.inputValue(), draft);
    await button("移除 Skill", page).waitFor();
    await input.press("Enter");
    await verify(
      () => requests.some((r) => JSON.stringify(r.messages.at(-1)).includes("SideFollowUp")),
      "promoted conversation follow-up",
      18000
    );
    const followUp = requests.find((r) => JSON.stringify(r.messages.at(-1)).includes("SideFollowUp"));
    assert.match(JSON.stringify(followUp.messages), /SideWriteCase/);
    assert.match(JSON.stringify(followUp.messages), /End of main conversation history/);
    assert.doesNotMatch(systemPrompt(followUp), /separate \/btw conversation/);
    await left.getByText("Smoke main", { exact: true }).first().click();
    await verify(async () => (await input.inputValue()) === "Keep main draft");
    console.log("PASS Side Chat skill, approval, write, promotion, drafts and continued history");

    scripted.set("SideQuestionCase", [
      {
        name: "ask_user_question",
        args: {
          questions: [{
            header: "Review",
            question: "Choose the review scope",
            options: [
              { label: "One file", description: "Review the change" },
              { label: "All files", description: "Review the project" },
            ],
          }],
        },
      },
    ]);
    await input.fill("/btw /side-proof");
    await page.getByRole("option", { name: /side-proof/ }).click();
    await input.press("End");
    await page.keyboard.insertText("SideQuestionCase");
    await input.press("Enter");
    await right.getByText("Choose the review scope", { exact: true }).waitFor({ timeout: 18000 });
    assert.equal(await button("转为正式对话", right).isDisabled(), true);
    await right.getByRole("button", { name: /One file/ }).click();
    await click("提交", right);
    await right.getByText("Offline reply", { exact: true }).first().waitFor();
    const question = requests.find((r) => JSON.stringify(r.messages.at(-1)).includes("SideQuestionCase"));
    assert.match(JSON.stringify(question.messages.at(-1)), /Use the side skill fixture/);
    assert.ok(requests.some((r) => r.messages.at(-1).role === "tool" &&
      JSON.stringify(r.messages.at(-1)).includes("One file")));
    console.log("PASS /btw user skill picker and Side Chat question");

    // Exceed Pi's 20k-token retained tail with one recent turn.
    scripted.set("LongSideChatCase", "RetainedSideTail\n\n" + "Review the project notes. ".repeat(3200));
    await verify(() => button("转为正式对话", right).isEnabled());
    await sideInput.fill("LongSideChatCase");
    await sideInput.press("Enter");
    await right.getByText("RetainedSideTail", { exact: true }).waitFor({ timeout: 18000 });
    await verify(() => button("转为正式对话", right).isEnabled());
    const compactAt = requests.length;
    const history = right.locator("[data-chat-message]");
    const visibleMessages = await history.count();
    await sideInput.fill("/compact 保留侧聊结论");
    await sideInput.press("Enter");
    await right.getByText("上下文已压缩", { exact: true }).waitFor({ timeout: 18000 });
    assert.ok(requests.slice(compactAt).some((r) => JSON.stringify(r.messages).includes("保留侧聊结论")));
    assert.equal(await history.count(), visibleMessages);
    assert.equal(await history.filter({ hasText: "/compact" }).count(), 0);
    await sideInput.fill("AfterCompactCase");
    await sideInput.press("Enter");
    const resumed = () => requests.find((r) => JSON.stringify(r.messages.at(-1)).includes("AfterCompactCase"));
    await verify(resumed, "post-compaction follow-up", 18000);
    const context = JSON.stringify(resumed().messages);
    assert.ok(context.includes("<summary>"));
    assert.ok(context.includes("RetainedSideTail"));
    assert.ok(!context.includes("SideQuestionCase"));
    console.log("PASS /compact Side Chat summary, retained tail and follow-up");
    assert.deepEqual(errors, []);
  } catch (e) {
    console.error((await page.locator("body").innerText()).slice(-680), errors);
    throw e;
  } finally {
    await shot("last");

    await browser.close();
  }
}
test()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => model.close());
