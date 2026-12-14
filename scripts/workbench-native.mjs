// Linux native WebKitGTK smoke test. Run after building with custom-protocol.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const binary = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("../apps/desktop/src-tauri/target/debug/marisa-desktop", import.meta.url));
const home = await mkdtemp(join(tmpdir(), "marisa-wry-"));
await mkdir(join(home, "Downloads"));
await mkdir(join(home, "config"));
await writeFile(join(home, "config/user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
const shots = process.env.MARISA_SCREENSHOTS;
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
probe.close();
await once(probe, "close");
const driver = spawn("WebKitWebDriver", ["--port=" + port, "--host=127.0.0.1"], {
  stdio: ["ignore", "inherit", "inherit"],
  env: {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    TAURI_WEBVIEW_AUTOMATION: "true",
  },
});
let session = "";
async function api(method, path, data) {
  const response = await fetch("http://127.0.0.1:" + port + session + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(25000),
  });
  const { value } = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
}
const js = (script, ...args) => api("POST", "/execute/sync", { script, args });
async function until(check, message) {
  const start = Date.now();
  while (!(await check())) {
    assert.ok(Date.now() - start < 10000, message);
    await delay(80);
  }
}
const wait = (condition) => until(() => js("return " + condition), condition);
async function click(label, scope = "body") {
  const query =
    "Array.from(document.querySelectorAll(" +
    JSON.stringify(scope + " button") +
    ")).find(el=>!el.disabled&&el.textContent.trim()===" +
    JSON.stringify(label) +
    ")";
  await wait("!!" + query);
  await js(query + ".click()");
}
async function fill(selector, value) {
  await wait("!!document.querySelector(" + JSON.stringify(selector) + ")");
  await js(
    "const el=document.querySelector(arguments[0]);const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set;setter.call(el,arguments[1]);el.dispatchEvent(new Event('input',{bubbles:true}));",
    selector,
    value
  );
}
async function capture(label) {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await writeFile(
    join(shots, "native-" + label + ".png"),
    Buffer.from(await api("GET", "/screenshot"), "base64")
  );
}
try {
  await until(
    () =>
      api("GET", "/status").then(
        (s) => s.ready,
        () => false
      ),
    "WebKitWebDriver did not start"
  );
  const data = await api("POST", "/session", {
    capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary, args: [] } } },
  });
  session = "/session/" + data.sessionId;
  assert.equal(data.capabilities.browserName, "wry");
  // Create while the first model discovery can still be pending.
  await click("新建项目");
  await fill('[placeholder="项目名称"]', "Native");
  await click("创建");
  await wait("document.body.innerText.includes('Native')");
  await js(`document.querySelector('aside button[title="设置"]').click()`);
  await click("Agent 角色", "nav[aria-label='设置分类']");
  const source =
    "---\nname: inspector\ndescription: Native tests\ntools: [read, grep]\n---\nReview files.";
  await fill('[aria-label="角色文件"]', source);
  await click("保存", ".settings-module");
  await wait("document.body.innerText.includes('Native tests')");
  assert.equal(await readFile(join(home, ".marisa/agents/inspector.md"), "utf8"), source);
  await capture("role");
  await js(`document.querySelector('[aria-label="关闭设置标签页"]').click()`);
  await wait(`!!document.querySelector('button[aria-label="产物"]:not([disabled])')`);
  await js(`document.querySelector('button[aria-label="产物"]').click()`);
  await fill('[aria-label="产物名称"]', "并行测试报告");
  await wait("!!document.querySelector('.cm-content')");
  const html = [
    "<!doctype html><meta charset='utf-8'><title>工作树检查</title>",
    "<style>body{background:#f5f6fa;color:#262936;padding:clamp(6px,4vw,32px);font:14px system-ui}main{background:white;border:1px solid #e0e4eb;border-radius:12px;padding:clamp(10px,5vw,24px)}p{display:flex;align-items:center;gap:10px;margin:14px 0}i{background:#137754;width:9px;height:9px;border-radius:50%}small{letter-spacing:.12em;color:#506070}button{background:#0a65b2;color:white;border:0;padding:9px 18px;border-radius:6px;margin-top:12px}span{color:#146c4f;margin-left:16px}</style>",
    "<main><small>ATLAS / BUILD 42</small><h2>并行任务检查</h2>",
    "<p><i></i>界面回归测试</p><p><i></i>工具权限测试</p><hr style='border:1px solid #eff2f5'>",
    "<button id='demo' onclick=\"this.textContent='已验证'\">验证</button><span id='safe'></span></main>",
    "<script>try{parent.document.title='forbidden'}catch(e){document.getElementById('safe').textContent='沙箱隔离生效'}</script>",
  ].join("\n");
  await js(
    "document.querySelector('.cm-content').focus();document.execCommand('insertText',false,arguments[0]);",
    html
  );
  await click("保存 *", "aside[aria-label=右面板]");
  await wait("document.querySelector('.pane-list').innerText.includes('并行测试报告')");
  await click("预览", "aside[aria-label=右面板]");
  await wait("document.querySelector('iframe')?.src.startsWith('marisa-preview:')");
  const frame = await api("POST", "/element", { using: "css selector", value: "iframe" });
  await api("POST", "/frame", { id: frame });
  await wait("!!document.getElementById('demo')");
  assert.equal(await js("return document.getElementById('safe').textContent"), "沙箱隔离生效");
  await click("验证");
  assert.equal(await js("return document.getElementById('demo').innerText"), "已验证");
  await api("POST", "/frame", { id: null });
  await delay(600);
  assert.ok(
    await js("return document.querySelector('aside[aria-label=右面板]')?.innerText.includes('产物')")
  );
  await capture("interactive");
  await click("导出", "aside[aria-label=右面板]");
  const exported = join(home, "Downloads", "并行测试报告.html");
  await until(
    () =>
      readFile(exported, "utf8").then(
        (text) => text === html,
        () => false
      ),
    "downloaded HTML differs from the saved source"
  );
  console.log(
    "PASS Tauri project startup, role file, artifact save, HTML interaction, parent isolation and native download"
  );
} finally {
  if (session) await api("DELETE", "").catch(() => {});
  driver.kill();
  await rm(home, { recursive: true, force: true });
}
