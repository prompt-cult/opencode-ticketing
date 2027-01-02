# opencode-ticketing

[English](index.md) | 中文

**给 opencode 代理用的 Jira。一个 SQLite 文件。所有会话,所有仓库。**

opencode 的 skill + 配套插件：ticket 是关注中心。

## 理念：ticket 不可变

Ticket 的正文（`md_content`）是**规格,只在创建时写一次**。它从不被重写 ——
没有重写动作。

- **创建之后的一切都是评论 —— 评论是简短的 go/no-go 便签**：
  done / not done / blocked,最多 1000 字符,一次一条。长报告**绝不**上
  ticket:细节放在 agent 的最终回复里（或 gist）,在 ticket 世界之外。
  delegatee 开始工作不需要任何写入:读 ticket、读规则,然后干活。
- **只有状态会变** —— todo 镜像自动写它：关闭 todo 项 `N: …` 即关闭
  ticket N。`ticket_status` 覆盖其余情况（仅限所有者），包括 `superseded`：
  重定范围 = 一次状态变更 + 一条指明继任者的评论 —— 并将旧 ticket 标记为
  软删除（默认从列表隐藏；`include_deleted=true` 可查看）。
- **从不删除。** 没有删除动作。

就像一个 Jira issue：描述是规格,评论流是历史。

## 谁做什么（委派）

- **delegator**（提出 ticket 的主 agent）创建它：
  `ticket_add todo="..."`（+ 计划作为 `md_content`,只写一次）。所有者是
  YOUR session id,由 harness 在每次工具调用时提供。它拥有 session id。
  它**不**调用 `ticket_rules` —— 规则不是给它的。返回后它审查 diff、
  跑测试、提交。
- **delegatee**（被启动的 subagent）只拿到 ticket 编号。它的前两个调用
  都是读取：`ticket_get id=N`（完整指令）,然后 `ticket_rules`。它
  **从不编辑 ticket** —— 它以评论报告（`ticket_comment`）,完成时用
  **所有者的** session id 调 `ticket_status`。
- 标记完成 vs. 移除：subagent **标记**其项 / ticket 完成；只有
  **orchestrator** 移除 todo 项。从不删除任何东西。

## 工具面

```
ticket_add todo="…" [type=…] [md_content=spec]             在 YOUR session id 下创建不可变 ticket（type: unknown|task|bug|feature|chore|milestone，默认 unknown）
ticket_session_id                                             YOUR 当前 session id
ticket_comment id=N content="…"                              追加一条简短便签（最多 1000）
ticket_status id=N session_id=<所有者 session id> status=…   唯一的变更
ticket_get id=N                                               读 ticket + 评论
ticket_list session_id=<session id> [status=] [type=|types=] [include_deleted=true] 一个 session 的 tickets（all=true:所有 session 的；删除的默认隐藏，除非 include_deleted）
ticket_rules / ticket_help                                   delegatee 横幅 / 完整契约
```

评论是简短的 go/no-go 便签 —— done / not done / blocked。长报告绝不
上 ticket:放在最终回复里（或 gist）。

一个动作一个工具 —— 没有会被拼错的 action 字符串。每个工具的合法参数
由 [RFC 8927](https://github.com/prompt-cult/json-type-definition-RFC-8927)
(JSON Type Definition)schema 定义,并在调用前校验:未知参数、错误类型、
非法值一律拒绝。每次失败都返回结构化信封
`{code, message, corrected_call}` —— 原样重发 corrected_call 即可成功。

`session_id` 就是 opencode session id —— 只有一个 id。harness 在每次工具
调用时提供它；`ticket_session_id` 返回它。`add` 自动用它 —— 没有所有者
参数。委派者把工作交给 delegatee 时**指明 delegatee 必须使用的
session id**。要认领另一个 session 的 tickets,用那个 session id 查询。
其余操作按 ticket 编号进行。`list` 必须带目标 session id —— agent 必须
知道自己在查哪个 session（`all=true` 列出所有 session 的）。

状态：`pending | in_progress | completed | cancelled | superseded`。
关闭 todo 项 `N: …` 会自动设置 ticket N 的状态（插件镜像每次
`todowrite` flush,范围限定为刷新会话自身的 tickets）。

Ticket 数据库位于
`~/.config/opencode/opencode_ticketing/ticket.db`（`TICKET_DB_HOME`
覆盖）：config 树中的一个数据库,所有仓库都指向它。

## 仓库内容

- [`skills/opencode-ticketing/SKILL.md`](https://github.com/prompt-cult/opencode-ticketing/blob/main/skills/opencode-ticketing/SKILL.md) —
  ticketing 工作流：ticket → 编号 todo → 按 ticket 编号委派 →
  todos 自动关闭 ticket。它还承载委派指引：委派语气规则、四段式
  委派提示及其发送端前后对照示例、在途思考评审，以及设计转向时的
  删除与指示性占位测试规则。
- `v2.2.1/` — **opencode 2.2** 的当前发布版（自包含：`ticket.ts`
  内联 TicketStore,无 `lib/` 导入；`todo-protocol.ts` 将
  `todowrite` 描述重写为 flush/deque 协议）。

集中安装（`~/.config/opencode/plugin/`）,opencode 在每个会话中自动发现
插件。不要同时在仓库的 `.opencode/plugin/` 中保留副本：opencode 会同时
加载两者,supervisor 会禁用同 id 的重复项。

## Install

Skill — 让 opencode 的 skill 加载器可发现：

```sh
git clone git@github.com:prompt-cult/opencode-ticketing.git
mkdir -p ~/.config/opencode/skills
ln -s "$(pwd)/opencode-ticketing/skills/opencode-ticketing" ~/.config/opencode/skills/
```

（或在 `opencode.json(c)` 中把仓库加入 `skills.paths`）。

Plugin (opencode 2.2) — 集中安装。opencode 自动发现
`~/.config/opencode/plugin/` 下的所有 `.ts`。当前发布版自包含,只需两个
文件：

```sh
mkdir -p ~/.config/opencode/plugin
cp v2.2.1/ticket.ts v2.2.1/todo-protocol.ts ~/.config/opencode/plugin/
```

`opencode.jsonc` 中不需要 `plugin` 条目（而文件条目只会记录一条
"configured plugin path must be a directory" 警告）。

重启 opencode —— 插件和 skill 仅在启动时加载一次。

验证：agent 可调用 `ticket` 工具,并且 `todowrite` 描述的第一句是
"Maintain the session todo list."。

## Tests

```sh
bun test v2.2.1/
```

契约套件：不可变正文、追加式评论、状态是唯一变更（仅限所有者）、
委派横幅、以及已删除动词的守卫。测试跑在 scratch `TICKET_DB_HOME`
上,绝不碰真实数据库。
