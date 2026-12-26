# 接入 Muse（个人助手）：实现方案

状态：**方案，未实现**。Muse 端的前提没有用真实账号验证过（见「风险与验证」）。

## 目标

在 Antumi 里把 Meta 的个人助手 Muse 当一个智能体用：新建会话和它聊天、`@` 它，之后能把上网查询、订事项、跨应用办事这类活派给它。

不做：让它改代码或读本机文件（它跑在 Meta 的云端虚拟机里，碰不到）；替用户点任何审批；接 Muse Code（终端编程 CLI，它说 ACP，是另一件事，id 留给它单独用）。

## 依据与未知

| 事项 | 依据 |
|---|---|
| 没有公开接口可以从外部给某人的 Muse 发消息 | 第三方文章；官方页面没有提到任何这类接口 |
| Muse 能在云端虚拟机里装脚本、定时运行、有新消息再唤醒模型（hook） | 只见于开源项目 [wechat-ilink-muse-kit](https://github.com/firstdreamlh/wechat-ilink-muse-kit)（MIT）及其上游 |
| 虚拟机能访问我们指定的服务器 | 未知。官方说对外访问都要经它的安全网关（Sentinel）放行 |
| 定时间隔、用量消耗、账号在哪些地区可开 | 未知或只有第三方说法 |

## 结构

两边都只往外连，中间放一个单用户的「信箱」。core 仍然只监听 127.0.0.1。

```
┌─ 用户电脑 ───────────────────┐        ┌─ 信箱（公网 HTTPS）─┐        ┌─ Muse 云端虚拟机 ──┐
│ core ── daemon ── muse-bridge ├──────> │ 收件队列 / 回复队列 │ <──────┤ hook 脚本 ─> Muse  │
│        ACP（stdio）           │  长轮询 │                     │  定时拉 │                    │
└──────────────────────────────┘        └─────────────────────┘        └────────────────────┘
```

和那个开源项目结构相同：它用腾讯的 iLink 服务器当现成信箱，我们没有现成的，要自己放。

代码分两处：

- **Antumi 仓库**：智能体适配器、`muse-bridge`、设置页。
- **新仓库 `antumi-muse-kit`**：信箱服务和 Muse 端脚本。它们单独部署和更新，不随应用发版。

## 信箱

### 接口

| 方法 | 谁调 | 作用 |
|---|---|---|
| `POST /v1/messages` | Antumi | 发一条消息 `{ id, thread, text }`，同一 `id` 只收一次 |
| `GET /v1/replies?thread=&after=&wait=25` | Antumi | 长轮询取回复和状态 |
| `POST /v1/replies/ack` | Antumi | 确认已落地，信箱删除 |
| `POST /v1/messages/{id}/cancel` | Antumi | 撤回或标记取消 |
| `GET /v1/inbox?wait=25` | Muse | 长轮询取待处理消息 |
| `POST /v1/inbox/{id}/claim` | Muse | 认领并带租约，过期未续可重新认领 |
| `POST /v1/inbox/{id}/replies` | Muse | `{ seq, text, final }`，按 `(id, seq)` 去重 |
| `GET /v1/status` | Antumi | Muse 端上次来拉取的时间 |

### 规则

- **两个令牌，权限分开**：Antumi 令牌只能发和收回复，Muse 令牌只能认领和回复。放在 Meta 云端的令牌泄露后，不能冒充用户下指令。
- 交付语义是至少一次，靠 `id` 和 `seq` 去重。
- 确认后即删，未确认的最多留 7 天。单条与总量设上限。
- 实现用 Cloudflare Worker + Durable Object（免费档能否覆盖，开工时核对）。仓库里另放一份单文件 Node 实现，供本地测试和自托管。

## Muse 端

照开源项目已验证过的做法写，并在仓库里注明来源：

- `watch.sh`：hook 每轮做一次长轮询。没消息安静退出，不唤醒模型；有消息先原子落盘，再唤醒。
- worker：认领后立刻回一个「已收到」状态；长任务中途发简短进展；最后发 `final`。
- 同一时间只处理一条，其余排队。
- `AGENTS.md` 和一段安装提示词：用户发给 Muse，它自己安装、自检、跑一次端到端测试。
- **不做自动更新**。更新由用户重新把新版发给 Muse。

## Antumi 端

### 智能体注册

id 用 `muse`（Muse Code 以后用 `musecode`）。按 [接入新的 Agent](ADDING-AN-AGENT.md) 的三处注册表：

| 处 | 内容 |
|---|---|
| `protocol/src/agents/muse.ts` | `modes`、`startModes` 只有 `ask`（敏感操作在 Muse App 里确认）；`bypass`、`autoMode`、`unattended`、`skills`、`userMcp`、`antumiMcp`、`accounts`、`pathMentions` 全部为 `false`，`modelProviders` 为空；`clientRead` 让旧客户端看不到它 |
| `core/src/agents/muse/` | `muse-adapter.ts`、`muse-dialect.ts`；`createDriver` 用现成的 `AcpDriver`；`session.folderBound: false`，不支持分叉 |
| `desktop`、`mobile` | 图标 |

### `muse-bridge`

和 CodeArts 的桥同一种写法：daemon 启动的子进程，stdio 上说 ACP，另一侧调信箱。入口加进 `desktop/scripts/backend-entries.mjs`。

| ACP | 桥的行为 |
|---|---|
| `initialize` | 声明能恢复会话，不收图片 |
| `session/new` / 恢复 | 会话 id 即信箱的 `thread` |
| `session/prompt` | 发消息，长轮询到 `final`；每段回复作为一个消息块流出 |
| `session/cancel` | 调 cancel，丢弃之后到的回复 |

- **只在一轮进行中轮询**，空闲时不发任何请求。
- **没人认领**：2 分钟内没有「已收到」，这一轮失败，提示「Muse 端没有在线」。
- **认领后**：不设固定超时，用户可随时停止。
- **迟到的回复**（应用关了、电脑睡了）：下一次发消息时先把它补出来。

### 哪些内容不能发出去

发给 Muse 的东西会到 Meta 云端，只发用户自己写的消息：

- dialect 设 `noteAtLaunch: true`，且启动时不附加任何说明，于是编码规则、智能体说明、知识库和待办提示不会随首条消息带出去。
- 第一版不支持把已有对话移交给 Muse（移交会带上历史），也不支持附件。
- 智能体记忆、派出工作的状态提示不对它生效。实现时用测试断言发出的文本与用户输入逐字相同。

### 配置与凭据

- 设置 → 外部智能体 → Muse：信箱地址、令牌、「测试连接」、Muse 端最后在线时间，以及一键复制给 Muse 的安装提示词。
- 新 RPC `muse.status` / `muse.save` / `muse.test` / `muse.remove`，功能标记 `muse`。不进 `MOBILE_METHODS`；浏览器端能否改这项配置（`webMayCall`），实现时按其他凭据设置的现有规则定。
- 令牌存 `CredentialStore`（provider `muse`），启动时经环境变量交给桥。
- 信箱地址只接受 `https`（测试时允许回环地址）。
- 「已安装」即「已配置」：没配置时 `detect` 返回 `missing`，界面提示去配置。没配置的用户没有任何开销。

这类少数人用的功能原则上做成插件，但插件不能注册智能体，也不能持有长时间运行的进程，所以进核心、默认不配置。

### 回复按外部内容对待

Muse 会浏览网页，回复里可能夹带别人写的指令。第一版只让用户直接和它对话；派活放到第 4 阶段，需要新增一个 descriptor 字段，在列出可调用智能体的地方过滤。

## 分阶段

| 阶段 | 内容 | 验收 | 需要 Muse 账号 |
|---|---|---|---|
| 0 可行性 | 一个最小信箱和一段提示词 | 定时脚本能跑且空转基本不耗用量；访问信箱不用逐次批准；一问一答约 30 秒内 | 是 |
| 1 信箱和 Muse 端 | `antumi-muse-kit`，加一个假 Muse 客户端 | 假客户端跑通收发、去重、租约过期、取消 | 否 |
| 2 Antumi 接入 | 适配器、桥、设置页 | 对本地信箱和假 Muse 完整对话；`pnpm typecheck && pnpm test && pnpm build`；隔离的 `ANTUMI_HOME` 里手动走一遍 | 否 |
| 3 真机联调 | 装到真实 Muse 上，改脚本和超时 | 连续用几天，记录延迟、用量、掉线情况 | 是 |
| 4 派活 | 允许委派，结果标明来自外部 | 从一个会话派给 Muse 并收回结果 | 是 |

发版以阶段 3 通过为前提；之前不写进 README 和发布说明。

发版时还要补：`docs/MUSE.md`、`ARCHITECTURE.md`「新增 Agent」一段、两份 README 和入门文档、界面文案（`locales/`）、`CHANGELOG.md`。

## 风险与验证

| 风险 | 后果 | 应对 |
|---|---|---|
| hook 不存在或被收回 | 方案不成立 | 阶段 0 先验；退路是在 Muse 里手动说「处理 Antumi 的消息」，或改接 Muse Code |
| 访问信箱需要逐次批准 | 无法无人值守 | 同上；也可试 Muse 的自定义连接器 |
| 定时拉取耗用量过快 | 不实用 | 拉取不唤醒模型；拉长间隔，代价是变慢 |
| Meta 改规则 | 突然失效 | 界面标注实验功能；失败时给出明确原因 |
| 信箱经手明文 | 隐私 | 用户自己部署；确认即删；不记正文日志 |

最大的问题是阶段 1、2 不需要账号，但阶段 0 没过的话它们就白做。建议先找一个有账号的人做阶段 0，再动手写代码。
