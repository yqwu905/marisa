# WeLink IM 插件

把 Marisa 会话接到 WeLink AI 网关（WeLink 个人助手 / 群聊 @ 助手），在手机上收发消息。
适配器只依赖 Node.js 21+ 内置的 `WebSocket`，没有第三方依赖。

协议移植自 [agent-welink](https://codehub-dg-y.huawei.com/c00519331/agent-welink.git) 的
`src/services/welink-gateway`，帧格式与真机点验过的实现保持一致。

## 配置凭据

在 WeLink 平台申请 AI 网关的 AK/SK，写入用户主目录（不要写进 `plugin.json`）：

`~/.marisa/welink.json`

```json
{
  "ak": "你的 AK",
  "sk": "你的 SK",
  "url": "ws://api.inner.welink.huawei.com/appstore-gateway/ws/agent",
  "deviceName": "marisa",
  "heartbeatMs": 20000
}
```

`ak`、`sk` 必填；其余字段可省略。`env` 里声明 `WELINK_AK`、`WELINK_SK`、
`WELINK_GATEWAY_URL`、`MARISA_WELINK_CONFIG` 时优先于文件。

## 安装

```text
~/.marisa/plugins/welink/
├── plugin.json
├── adapter.mjs
└── welink-protocol.mjs
```

启用插件后打开「全局设置 → IM 通道」，选择通道范围、填写联系人，再点「连接」。

选择「跨项目切换」即可在 WeLink 中发送 `/projects` 和 `/project 1` 选择项目。用 `/servers` 和 `/server 2` 选择服务器上的文件夹，再发送 `/new 排查构建` 新建 Marisa 会话。已有会话可用 `/sessions` 和 `/session 1` 切换。发送 `/help` 查看命令。选择「项目内切换」时，项目由桌面指定。选择「固定会话」时，所有消息都进入绑定的主会话。

WeLink 网关的 `create_session` 分配回复所需的 `toolSessionId`。Marisa 主机按联系人 ID 记录当前选择，私聊和各群独立。群聊中先 @ 助手再输入命令，命令回复对群内成员可见。详见[通道范围和命令](../../../docs/agent/plugins.md#在-im-里选择会话)。

## 联系人写法

| 场景 | 联系人 | 说明 |
| --- | --- | --- |
| 私聊 | `w00000000` | WeLink 账号，即消息里的 `sendUserAccount` |
| 群聊 | `w00000000#995918` | 账号 + `#` + 群号，群号取 `imGroupId` 中 `#` 之前的部分 |

允许的联系人是白名单：未列出的发送者消息会被主机判为 `rejected`。群聊里每个发言人
都需要单独授权，`w00000000#995918` 只放行该群内该账号。

## 收发行为

- 入站：`chat` 指令转成 Marisa 入站消息，`messageId` 作为外部消息 ID 交给主机去重；
  群聊正文会自动去掉开头的 `@助手名`。
- 私聊回复：按 agent-welink 的流式帧序列（`message.updated` → `message.part.*` →
  `session.status` → `session.idle`），依赖对方最近一次发消息带入的 `toolSessionId`。
- 群聊回复：单帧 `active_push` + cloud `text.done`，`businessId` 为纯群号，`atList` 带提问人。
- 文本按 UTF-8 截断到 16000 字节，超长部分以 `…` 结尾。

## 排查

日志写到 `~/.marisa/welink.log`（可用 `MARISA_WELINK_LOG` 覆盖），主机不会显示适配器的
标准错误。

| 现象 | 原因 |
| --- | --- |
| 通道异常，日志报「缺少 WeLink AK/SK」 | 配置文件缺失或未填 `ak`/`sk` |
| 日志报 `duplicate_connection` | 同一 AK 已有连接注册（另一台机器/进程），平台回收需 60–90 秒；适配器会按 15/30/60 秒退避重试 |
| 私聊回复被跳过 | 对方还没有在本连接上发过消息，`toolSessionId` 未知；等对方先发一条 |
| 连接频繁断开 | 内网到 `api.inner.welink.huawei.com` 的链路问题，适配器会自动重连（3 秒起指数退避，上限 60 秒） |

## 自测

```bash
node --test "examples/plugins/welink/*.test.mjs"
```

`welink-protocol.test.mjs` 覆盖帧构造与映射，`adapter.test.mjs` 用最小 WebSocket 网关
模拟 WeLink 侧，真实拉起适配器进程验证双向链路。
