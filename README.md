# @forever-lwy/dsh-llm-antigravity-acp

**版本 0.10.0 要求 DeepSeek Harness `>=0.4.0-rc.2`。** 使用旧版 DSH 时请保留已安装的插件版本。

本版按上游 0.4.14 的 DSH 接口适配，移植远程服务查找、套餐和配额显示，以及异常 ACP 消息处理。沿用本分支的 Native 审批、登录流程和上下文窗口实现。

把本机已登录的 Google Antigravity CLI（`agy`）作为 DeepSeek Harness 的一级模型 provider 接入。模型出现在输入框右下角的模型选择器里，与 DeepSeek、GLM 等直连 provider 同级使用；默认使用 agy 原生工具，DSH 接管工具审批、会话历史和模型交接。

## 使用前请先看

本分支基于 [dsh-plugin-bundle 的 Antigravity 子目录](https://github.com/forever-lwy/dsh-plugin-bundle/tree/4498c46fb837957683f6169f6720149402279e96/dsh-llm-antigravity-acp) 单独维护。默认 `native` 保留 Antigravity 提示词、工具和会话，使用当前工作目录。DSH 处理审批并接收原生工具的执行记录。切回 `bridge` 可使用 DSH 系统提示词和工具。

使用前请阅读 [Antigravity 附加条款](https://antigravity.google/terms/)。上游曾报告账号受限的情况。两种模式均使用自定义 agent 和 MCP 转接工具，使用风险需自行评估。

## 工作方式

```mermaid
flowchart LR
    DSH[DSH agent loop] -->|stream| A[AntigravityAdapter]
    A -->|ACP v1 stdio| F["agy acp --process-per-session"]
    F -->|每个会话独立 worker| W[模型会话]
    W -->|原生工具申请单次审批| P[DSH 工作区策略与自动审批插件]
    P -->|允许或拒绝| W
    W -->|原生操作的过程与结果| DSH
    W -->|HTTP MCP tools/call| B[127.0.0.1 MCP 桥]
    B -->|挂起，交给 DSH 执行| DSH
```

| 环节 | 做法 |
|---|---|
| 进程 | 由 `ctx.subprocess` 启动本机官方 `agy acp`，凭据留在官方进程与系统凭据库（macOS 钥匙串 / Windows 凭据管理器）；Windows 下显式传入 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`PATH` 等用户目录与系统目录变量 |
| 客户端标识 | `native`（Antigravity 原生提示）下 ACP `clientInfo` 为 `{ name: "deepseek-harness", version: "<插件版本>" }`，不传 `--override_user_agent_name`，由 `agy` 使用自身默认 `User-Agent`；`bridge`（DSH 提示）下 `clientInfo` 使用 `antigravity` 与 `agy --version` 的 `major.minor.patch`（读不到时为 `1.5.5`），并传 `--override_user_agent_name antigravity` |
| 隔离 | 独立 `--gemini-dir`（默认 `$DSH_HOME/storages/antigravity-acp`，启动时自动从旧 `$DSH_HOME/cache/antigravity-acp` 迁出有效账号目录与索引），预置 `settings.json` 默认 `"Gemini 4 Hydrogen (High)"` 与 `"512K"`（使用官方压缩设置或通过旧版解锁校验后，移除 ACP 目录中插件预填的 512K 限制），并从本机 `~/.gemini/config/config.json`（`userSettings.useAiCredits`）与 `~/.gemini/antigravity-cli/settings.json` 同步 Google One AI Credits 开关；预置 `config/projects/default-cli-project.json`（消除每步的 `project_store_get_file_missing`）与 `agy/cache`、`antigravity-cli/cache` 下已完成的 `onboarding.json`。根据模式加载 `dsh-native` 或 `dsh-bridge`，每个账号的登录状态和设置位于独立目录 |
| 智能体模式 | 配置项 `engineMode` 控制系统提示和会话工作目录，见下文[智能体模式](#智能体模式) |
| 工具 | 每个会话有独立的 DSH MCP 端点。常用工具直接声明为 `mcp_dsh_<name>`，其余工具支持按需调用。压缩过的工具描述同步写入 `<mcp_tool_contracts>` 或 `<harness_tool_contracts>`。会话中途通过 `<harness_tool_update>` 通知工具变化，新增工具可通过 `dsh_call_tool` 调用 |
| 长时工具 | agy 对单次 MCP 调用有 180 秒上限且 Gemini 隐式缓存存在空闲 TTL；默认超过 85 秒（`relayAfterMs`）的调用先返回“仍在运行”提示，模型调用 `dsh_await_result` 继续等待同一结果并刷新缓存活跃度，DSH 侧只看到一次工具调用 |
| 历史 | 同一 DSH 会话持续复用同一 ACP 会话，并在 `session-index.json` 持久化绑定，空闲回收或 DSH 重启后经原生 `session/load` 恢复原 SQLite 会话与 `thoughtSignature`；在上下文压缩、切换提供商或历史改写时以 `<dsh_history>` 转录重建（官方 ACP 和未解锁时的文本预算为 140 KB，旧版解锁通过校验后为 2.2 MB） |
| 系统提示 | `native` 保留工作区规则、沙箱说明和团队身份，DSH 系统提示词可以关闭或选择投递位置，见下文。`bridge` 在 ACP 系统层追加 DSH 提示词，后续更新通过 `<system_update>` 投递。`bridge` 默认开启「提示词混淆」（`promptCloak: true`，可在设置页关闭），会改写已知特征英文句并在英文散文词中插入零宽空格。`native` 保持原文，并在设置页隐藏该开关。工具名、`mcp_dsh_` 前缀、参数名、代码片段和路径始终保持原样 |

> 背景：早期 Antigravity ACP 服务按 `clientInfo.name` 白名单下发第三方模型（[antigravity-cli#1318](https://github.com/google-antigravity/antigravity-cli/issues/1318)）；实测 `agy` 1.5.5 对 `antigravity`、`jetbrains.dsh` 与任意名称均下发 Claude 与 GPT-OSS。插件在 `native` 模式下以 `deepseek-harness` 标识握手并保留 `agy` 默认 `User-Agent`，在 `bridge` 模式下使用 `antigravity` 标识。模型与套餐矩阵见 [Choose a model](https://antigravity.google/docs/models/)。

## 智能体模式

| 项目 | `native`（默认） | `bridge` |
|---|---|---|
| 启动参数 | `--agent dsh-native` | `--agent dsh-bridge` |
| 系统提示 | 保留 Antigravity 默认组件、工作区规则和工具指引，可追加 DSH 系统提示 | 关闭默认组件，采用 DSH 的完整系统提示 |
| 会话工作目录 | 绑定 DSH 当前目录 | 绑定账号隔离目录 |
| 提示词混淆 | 始终关闭 | 可配置 |
| 文件、命令及其他工具 | 默认由 agy 执行，DSH 审批，可逐项排除原生工具 | DSH 审批和执行 |

### 编辑上传的文档

聊天里上传的 PPT、表格等文件由 DSH 保存为只读附件。Native 和 Bridge 都会提示模型保留原件，读取源文件后把结果另存到获准写入的工作区。若编辑工具只能原地保存，先新建独立的可写文件，只复制内容。直接使用 `cp`、`shutil.copy` 或 `shutil.copy2` 可能让副本也变成只读。请勿修改原件的权限，也不要用链接充当副本。

这条指引随 ACP 会话新建和恢复时的系统提示发送，也适用于后续上传和历史重放。它不改变文件权限、沙箱或审批策略。

### DSH 工具加载与审批

[agy 1.5.26](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.26) 起，ACP 客户端提供的 MCP 工具默认按需加载。从插件 0.9.4 起，Native 和 Bridge 都在新建和恢复会话时为搜索、网页读取、常用文件和命令工具及两个转接工具标记 `antigravity/alwaysLoad`，其余工具由 agy 按需加载。会话仍只获得 DSH 实际开放的工具。

调用 `call_mcp_tool` 时，插件核对当前会话的 MCP 握手、调用 ID、工具名称和两次上报的参数。只有发往本会话 `dsh` 服务的有效请求才能获得单次转发许可。实际调用继续由 DSH 审批、执行和记录。界面显示实际工具的卡片，例如 `search`，是否弹窗取决于 DSH 的审批策略。若插件校验未通过且 agy 直接结束本轮，界面会提示 MCP 请求被拦截。

### Native 工具和提示词

在「智能体模式」选择 Native，展开「排除原生工具」。**勾选表示排除**。默认不勾选任何一项，主会话优先使用列表中的 7 个原生工具。若要优先使用 DSH 多源搜索，勾选 `search_web`。

| 设置 | 效果 |
|---|---|
| 追加 DSH 系统提示词 | 默认关闭。可选系统提示词、用户提示词或工具描述。主会话始终保留工作区规则和工具指引。 |
| 勾选 `search_web` | 禁用 agy 内置搜索。会话提供多源搜索插件时，提示模型优先调用 `search`，支持识别改名后的工具。 |
| 勾选 `read_file`、`write_file`、`edit_file`、`run_command` | 分别使用 DSH 的 `read`、`write`、`edit`、`bash`。只有 DSH 向当前会话提供的工具才可用。 |
| 勾选没有对应工具的项目 | 直接从 agy 可用工具中移除，例如 `generate_image`。独立的 DSH 插件仍由 DSH 控制。 |

agy 1.5.30 已废弃 `read_url_content`、`list_dir`、`find_by_name` 和 `grep_search`。从 0.9.4 起，Native 保留 DSH 提供的 `glob`、`grep`，读取网页优先使用多源搜索的 `fetch`。这四项的旧排除记录会被忽略，其他排除设置继续生效。更新后若原生工具列表变化，插件会在下一轮用 DSH 历史重建 ACP 会话。

从 0.8.1 起，Native 模式通过 DSH 使用当前会话提供的 MCP 资源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）。插件不再向 agy 的自定义 agent 声明 `list_resources` 和 `read_resource`，避免在创建执行器时报 `unknown component`。旧配置中针对这两项的排除记录会被忽略，无需手动清理。

多源搜索偏好独立于系统提示词开关。插件根据本次实际提供的工具生成指引，优先匹配多源搜索参数，缺少时可使用 DSH 的 `web_search` 和 `web_fetch`。工具停用后不再推荐。请在没有运行中任务时调整设置。修改提示词会重建 Native 会话，修改工具还会重建插件的 ACP 进程，下一轮从 DSH 记录恢复。

### Native 提示词与时间线摘要

从 0.9.6 起，在「设置 → Antigravity → 追加 DSH 系统提示词」选择位置。原有布尔配置继续有效。Native 主对话和复用其历史的时间线基础摘要（`timeline-report`）遵循相同选项。

| 选项 | `nativeAppendSystem` | 行为 |
|---|---|---|
| 关闭 | `false` | 移除主任务的 DSH 系统提示和中途更新。基础摘要的工作区规则留在历史中，系统追加内容为空。 |
| 系统提示词 | `true` | 沿用原开启方式，首段追加到 agy 系统提示，后续更新按原顺序发送。 |
| 用户提示词 | `user` | 新建或重建 ACP 会话时，将标为宿主上下文的文本放在用户输入前。增量请求不重复发送首段。DSH 会话不会多出一条用户授权。 |
| 工具描述 | `tool` | 通过独立的 MCP 说明条目提供原文，标记为常驻加载。条目不可执行。内容变化时重新建立会话以刷新描述。 |

基础摘要使用独立 ACP 会话，保留报告要求和历史。工具描述模式仅提供说明条目，拒绝调用，也不开放 DSH 转发工具。高层汇总和格式修复使用自己的报告规范。审批、标题生成等独立请求仍保留各自的任务指令。辅助请求完成或中止时保留主会话恢复记录。

三个投递位置的指令优先级、上下文占用及 agy 本地缓存方式可能不同。用户提示词进入 ACP 历史，工具描述可能进入 agy 工具缓存。不要把凭据写入提示词。选项不改变服务端配额、并发限制或重试策略。

### 工作区权限和自动审批

Native 使用[自定义 agent 工具列表](https://antigravity.google/docs/subagents/)。插件在账号的隔离目录内安装 [PreToolUse 钩子](https://antigravity.google/docs/hooks/#pretooluse)，对每个启用的原生工具返回 `force_ask`，要求 agy 发出单次审批请求。文件、命令和 URL 操作还会配置 [Ask 规则](https://antigravity.google/docs/permissions/)。这些配置不改变用户日常 CLI 的全局规则或项目文件。

安装 `@forever-lwy/dsh-auto-review` 后，在当前会话选择「工作区内修改」和「模型审批」，或输入 `/access workspace model`。单独更改工作区权限会保留之前的审批方式。用 `/access` 可查看两项设置。转人工规则由自动审批插件控制。

从 0.9.1 起，审批请求说明 Native 的执行方式，并给出工作目录、工作区根路径和原始参数。原生操作由 agy 按进程权限执行。DSH 对它的单次审批不要求先在沙箱里失败。命令中的提权、删除、写入及数据传输仍需按实际影响审查。自动审批插件支持返回审查意见时，转人工的弹窗会额外显示审查理由或错误类别。

从 0.9.2 起，配合支持分流的自动审批插件，Native 可区分「打回」和「直接拒绝」。两者都不执行本次操作。ACP 只返回单次拒绝，若 agy 随即结束请求，插件在同一会话补发固定提示，每轮最多两次。打回时要求改用能避开敏感访问或副作用的更安全方案，禁止换个工具重复原操作。直接拒绝或多项拒绝混合时，要求停止相关操作，可继续无关工作。提示不含审批模型的自由文本。若 agy 已继续回答或调用 DSH 工具，插件不会额外续问。旧版自动审批插件仍按普通拒绝处理。

从 0.9.0 起，插件每次按 DSH 当前会话的实际工作区判断路径。相对路径从 agy 会话的工作目录解析。在「工作区内修改」下，规则如下。

| 原生操作 | 处理方式 |
|---|---|
| 工作区内目标明确的文件读写、编辑 | 直接允许本次操作 |
| 工作区外读取可确认风险较低的普通源码或文档 | 直接允许单文件读取 |
| 当前账号 `agy/mcp/dsh/` 中的 `instructions.md` 及当前会话可用的 `<工具名>.json` | 允许单文件读取，用于按需加载工具 |
| 当前 ACP 会话 `brain/<id>/.system_generated/steps/<数字>/` 下的 `output.txt`、`media_<数字>.png` 等图片 | 允许读取已存在的普通文件，图片支持 PNG、JPEG、WebP、GIF |
| 当前 ACP 会话 `brain/<id>/scratch/` 内的非隐藏普通文件 | 允许读取、写入和编辑，可新建文件。执行脚本仍走命令审批 |
| 其他工作区外写入、敏感读取、所有命令和其他工具 | 交给 DSH 审批。选择「模型审批」时由自动审批插件先审查 |
| 目标不明、链接、特殊文件或不认识的参数 | 交给 DSH 审批 |

0.9.6 起，内部文件按运行时持有的账号应用目录、ACP 会话 ID 和当前工具清单判断，不采信模型声明的身份。其他会话、其他账号、输出目录写入、日志、账号配置、软硬链接和无法确认的目标继续走审批。免审仅限上述原生文件操作，不会把整个 `.dsh` 或系统临时目录加入工作区。

区外文件通过路径、文件类型和权限判断，不预读内容。通常只允许读取非隐藏路径下其他用户也可读的普通源码和文档。0.9.1 对已安装包的说明文件做了例外处理。位于 `$DSH_HOME/profiles/<配置名>/node_modules/<包名>/` 下的 README、LICENSE、CHANGELOG 和 NOTICE（含 `README.zh-CN.md` 等本地化文件）即使权限为 `0600` 也能单独读取。包目录须有常规 `package.json` 文件。链接、凭据、配置、会话和存储数据均不适用该例外。

其他工作区模式继续使用 DSH 审批。「从不审批」的拒绝策略仍生效。插件核对会话、调用 ID、工具名和参数，只授权一次。缺少审批服务、身份或参数冲突、会话过期时拒绝操作。独立审批模型可使用 Antigravity，审查时不开放工具。

原生操作由 agy 执行。路径判断只反映审批时的文件状态，无法防止之后的路径替换。DSH 的工具沙箱只约束由 DSH 执行的操作。需要 DSH 强制限制文件或命令范围时，请在「排除原生工具」中勾选对应项，或切换到 Bridge。例如排除 `run_command` 后，模型通过 `mcp_dsh_bash` 调用 DSH 的 `bash`，使用 DSH 的工作区策略、提权流程和工具卡片。DSH 工具的逐次审查仍遵循自动审批插件的「逐次把关」和免审工具设置。

建议使用本机核验的 agy 1.5.30 或兼容版本。按本机 `agy changelog`，1.5.27 修复了无静态权限资源的工具忽略 `force_ask` 的问题。普通用户钩子自身执行失败或超时时，agy 可能继续执行。DSH 只能裁决实际收到的请求。有关 ACP 加载规则见 [ACP hooks](https://antigravity.google/docs/ide/extensions/acp/#hooks)。

### 模型交接

- 从 0.9.0 起，在「过程 → 已注入上下文」展开 `agy-native-tool` 可查看原生工具的调用 ID、参数、审批结论、状态、输出、文件差异和错误。同一调用的多条更新会合并。ACP 计划也保存在过程里。旧消息中的 `[agy]` 正文保持原样。
- 从 0.9.3 起，新记录在 `source.position` 标记首次收到该组更新时的位置，供支持它的界面按「思考 → 工具 → 后续思考」展示。`block` 是当前 DSH 步骤的助手内容块序号，`offset` 是块内已经收到的 UTF-16 代码单元数，`order` 是本步各条记录首次出现的顺序。三项都从 0 开始。并行工具可能先后完成，界面可据此还原调用顺序。位置仅供显示，正文、思考块和模型交接内容保持原样。
- 工具记录仍在聚合后发布，可能晚于实际调用出现。跨步骤的迟到更新在新步骤中单独定位。旧记录没有位置。中断时若相应文字尚未显示或未保留，界面应按普通过程记录显示。
- 过程记录使用 DSH 的可折叠上下文通知，切换模型后仍随会话历史传递。DSH 按上下文消息统计，避免将已执行的操作再次调度。脱离 DSH 会话直接调用适配器时，记录回退到独立的思考块。
- 通过 `PostToolUse` 补充 agy 提供的执行结果，只接受当前进程、会话和已获批调用匹配的数据。相同的 ACP 和钩子结果会去重。结果仅在本机回环接口上传输，回传通道没有审批或执行权限。
- 插件会遮盖常见凭据、跳过二进制内容，对长记录保留首尾并标明截断。单字段最多约 6,000 字符，每轮原生过程记录的正文最多约 48,000 字符，其中预留 8,000 字符供详细记录截断后的简短状态通知使用。实际可见内容还取决于 agy 上报、DSH 压缩和接手模型的上下文。旧版只保存在 agy 内部的记录无法补录。
- 从 0.9.5 起，原生工具通知还附带结构化摘要。配合自动审查插件 0.1.8 及以上版本，后续审批可参考操作类型、文件名或路径、审批状态、退出码和错误类别。摘要不包含命令全文和原始输出。插件只识别部分常见文件操作，不会执行脚本来推断结果，也不会据此自动放行。
- 原生操作已获批或执行后，遇到上游中断会保留收到的记录并提示中断，避免自动重答重复执行操作。用户主动停止时，能否保留已流出的片段取决于 DSH 的中断处理。接手模型可读取历史，不能直接接管正在运行的 agy 进程。
- DSH 执行的操作仍显示工具卡片。若其他提供商接到 DSH 工具结果，插件释放等待回填的 ACP 会话。切回 Antigravity 后，按 DSH 历史重建会话。

## 解锁上下文

从 0.9.7 起，**agy 1.5.32 及以上**自动使用官方 ACP 压缩设置。设置页显示「官方 ACP」，原来的「解锁上下文」开关只供旧版 CLI 使用。Native 和 Bridge 都生效。无需 Python，也不会复制或改写新版 agy。

在 **设置 → Antigravity → 上下文窗口** 调整全局值。输入框的模型菜单也能修改这项设置，并显示当前模型实际向 DSH 声明的窗口。

- 「自动」通常为 512,000 tokens。可选 256K、512K、750K 或 786K。旧的 900K 选择会保留，界面显示「900K（实际 786K）」。根据[上游报告](https://github.com/google-antigravity/antigravity-cli/issues/2028)，插件采用 786,432 作为保守上限。模型、可用账号、输出预留和 DSH 自身的压缩策略可能进一步限制可用容量。
- 插件在启动 ACP 子进程时传入 `AGY_CLI_AUTO_COMPACT_OVERRIDE`。已有的环境设置支持数字、K、M 或百分比，账号设置只能收窄全局窗口。登录和额度查询不使用插件计算出的阈值。
- 生成和工具回填期间保留现有进程。等该账号空闲后，下一个请求会使用新阈值，并尝试恢复原会话。升级 agy 后可在设置页点「刷新」重新检测。
- 压缩阈值和单条输入的大小分别计算。必须从 DSH 历史重建会话时，插件先给最新输入留出空间，再从最近的历史向前选取。若最近一条历史单独就超出预算，尽量保留开头并标记截断。

实现参考 [上游 0.4.13 中的窗口策略](https://github.com/lili-luo/dsh-plugin-bundle/blob/c5a5031697334bae8edea64f1f7e304387676bd4/dsh-llm-antigravity-acp/src/context-window.ts)、[DSH 0.3 菜单适配](https://github.com/lili-luo/dsh-plugin-bundle/commit/5f6fef4e3dcaa8260e8f968bbed2c95904674723)和 [agy 1.6 的重放处理](https://github.com/lili-luo/dsh-plugin-bundle/blob/c5a5031697334bae8edea64f1f7e304387676bd4/dsh-llm-antigravity-acp/src/history.ts)。

### 旧版 CLI

低于 1.5.32 时，**设置 → Antigravity → 解锁上下文** 控制 `autoPatch`，默认关闭。原有设置继续保留。请等任务和工具回填结束后再切换。插件只对私有临时副本执行脚本，复检通过后所有账号共用该副本，最高声明 1,048,576 tokens。关闭开关后清理副本并根据 DSH 历史重建会话。

旧版解锁需要 Python 3 和可执行的临时目录。Linux x86-64 的 agy 1.5.30 在创建与写入副本时需要约 660 MiB 临时空间。关闭开关、无法识别版本或校验失败时使用原程序，窗口上限为 256,000。排除问题后可点「刷新」重试。

内置的 [agy-patch.py](tools/agy-patch.py) 来自 [原仓库脚本](https://github.com/forever-lwy/dsh-plugin-bundle/blob/4498c46fb837957683f6169f6720149402279e96/agy-context-unlock/agy-patch.py)（MIT，© 2026 lili-luo），增加了对 Linux x86-64 版 agy 1.5.30 的检查点逻辑适配。只处理上下文相关选项，未启用可选的 ARM 环境变量修复。插件没有附带 agy 本体。

## 原生体验对照

| 能力 | 实现 |
|---|---|
| 上下文窗口 | [官方 ACP 压缩设置](#解锁上下文)默认 512,000，最高 786,432。Gemini Helium 最多 512,000，GPT-OSS 120B 最多 131,072。输入、思考和输出共享窗口。 |
| 思考强度 | 按模型能力声明 `Low` / `Medium` / `High` / `XHigh` / `Max`（例如 `Gemini 4 Hydrogen` 与 `Gemini 4 Neon` 支持 `Low` / `Medium` / `High` / `XHigh`，`Claude 5.5` 支持 `Low` / `Medium` / `High` / `Max`），映射 ACP `thought_level`，同会话内切换不重建 |
| 思考流 | `agent_thought_chunk` → reasoning 块 |
| 用量与上下文表盘 | 经 `node:sqlite` 只读读取本机 `$home/agy/conversations/<sessionId>.db`，以每次生成的 `gen_metadata` 账单为用量来源，在每个 `tool-calls` 步与最终 `stop` 步逐步上报真实单步不相交 `TokenUsage`（`inputTokens` 为未命中缓存输入，缓存读/写与输出独立计入总量，首步无命中时显式携带 `cacheReadTokens: 0`），直接点亮 DSH 多步用量面板与底部圆环 `ContextMeter`。每步用量同时带 `decodeMs`（该步内各次模型调用的输出流式时长之和，不含首字延迟和 agy 执行工具的时间），DSH 底部 tok/s 据此计算，native 模式下也反映真实生成速度。每轮结束时插件从 `steps` 表补报本轮尾部没被 `gen_metadata` 覆盖的完成步，并记一条 `antigravity-acp: usage-gap` 日志；老版本 `agy` 没有 `gen_metadata` 表时直接读 `steps`（`step_type = 15` Protobuf `ModelUsageStats`）；无会话库环境自动回退至轮末归一化用量 |
| 子代理 | 每个 `(sessionId, purpose)` 一个 ACP 会话，父会话等待工具期间子代理并发运行；`spawn` / `fork` / `team` / `workflow`、标题生成、压缩摘要互不阻塞 |
| 长输出 | `max_tokens` 停止时在同会话自动续写（默认 3 次），对应设置项「超长续写」仅在设置页卡片内提供，输入框模型菜单只保留「上下文」 |
| 图片 | DSH 附件以 ACP 图片块发送；工具返回的图片以 MCP 图片内容回填 |
| 工具输出上限 | `agy` 对每个 MCP 工具结果有 10,240 字节上限，超出时切掉中段。插件先把每个结果收敛到 9,600 UTF-8 字节：`read` 保留头部和从开头起的完整行，闭合 `</content>`，并在末尾写明已显示的行号范围与下一页的 `offset`（建议 `limit: 160`）；其他工具保留按行对齐的头部（约七成预算）与尾部（约三成），中间写明省略的字节数与行数及缩小查询的办法。`read` 的工具说明与系统提示同时要求超过约 180 行的文件分页读取 |
| 取消与重试 | 取消发送 `session/cancel` 并释放挂起调用；错误映射到 `AUTH` / `QUOTA` / `RATE_LIMIT` / `TIMEOUT` / `TRANSPORT` / `SERVER`，由 `dsh-llm-retry` 退避重试。对话进行中切换智能体模式、提示词混淆或移除账号时，当前步骤以 `TRANSPORT` 立即结束并由 DSH 按新配置自动重试；`agy` 自身重试耗尽后输出的 `⚠ RESOURCE_EXHAUSTED (code 429)` 按 `RATE_LIMIT` 处理（换号或重试），不会当作回答显示 |
| 额度 | 输入框旁药丸默认优先显示当前模型组每周剩余比例；当 5 小时窗口归零（`≤ 0.5%`）或进入低余量瓶颈（`< 15%` 且低于每周）时，药丸自动切换为显示 5 小时瓶颈并变红预警。点击展开可查看每周主卡与 5 小时次行详情及重置倒计时（默认 `quotaSource: cli` 仅调官方 `agy -p /usage --output-format json`，不读取 OAuth 凭据也不消耗模型额度，套餐档位向官方核对一次后本地缓存复用；切到 `cloudcode` 时直连 Cloud Code PA 接口并附加套餐徽标与预拉取模型权限）；药丸每 30 秒同步缓存状态，按**当前选中模型**用调度器同一规则解析服务账号后只读该账号自己的窗口，展开面板标注数字所属账号与套餐；账号未开通该模型时显示「未开通」而不是任何百分比；切换模型时旧读会被清空并按模型丢弃迟到的应答 |
| 降级线路判定与自动重答 | Gemini 4 旗舰（Hydrogen / Neon / Carbon / Argon）的每次生成都会留下 `gen_metadata` 账单，插件据此检查五类信号：128K 截断、缓存断崖、解码过快（按 wall 速度与该模型的上限比较，上限见 `fastDecodeWallTps`；正文常在思考后一次性吐出，不看正文 stream 速度）、2048 块缓存、High 及以上档位零思考。128K 截断单独即判为降级；其余信号在正常线路上也会单独出现，同一步至少命中两类才判为降级。默认上限取官方 Antigravity App 本地 60 天会话中各模型 wall 速度的 p99 再上浮约 20%（Hydrogen 274→330、Neon 146→175、Carbon 106→130、Argon 97→120 tok/s）；按这套规则，官方 App 的 Hydrogen 步骤误判率从 9.1% 降到 0.07%。判定点有两个：回答结束时，以及工具调用执行前。指纹只是对线路的统计推断，并不能证明这次回答质量差，所以是否干预由 `degradeAction` 决定，可在设置页「降智处理」行即时切换，无需重启。默认 `truncation`：只有计费输入被截到 128K 上限（`context_truncated`）时才拒收并重答，因为这说明模型没有看到完整请求。其余判定只记录、在额度胶囊里显示，回答照常交付，工具调用照常交给 DSH，并继续受 DSH 原有权限和审批约束。`observe` 只记录，从不拒收。`legacy` 对任何降级判定都拒收。拒收后本步以 `DEGRADED_ROUTE` 失败，DSH 的模型请求重试层约 1 秒后重跑同一步，插件在原 ACP 会话里发出重答指令。以下两种情况会换新会话重发：首轮刚被拦下、会话还没完成过一轮时，原样重发原问题；同会话重答已失败一次时，换一个带 `[reanswer:…]` 标记的新会话，并全量回放对话历史。预算有两层：同一请求最多 4 次，同一用户轮次的所有工具步骤合计最多 4 次。预算用满后，文字回答和工具调用都照常交付，并标记可能降级，不再以错误中止任务。整个过程不让账号冷却、不换号 |
| 设置行 | 智能体模式、追加 DSH 系统提示词和排除原生工具（仅 native 显示）、提示词混淆（仅 bridge 显示）、上下文窗口、旧版解锁上下文、超长续写、降智处理、额度查询、额度切号在设置页使用统一行式控件：左侧标签、右侧当前值与 `›`，点开在同一张卡片内展开候选值（当前项打勾），选中即通过 `configure` 生效；其中「超长续写」仅在设置页卡片内提供，输入框模型菜单只保留「上下文」。显示别名在同一张卡片里编辑：分组名和各模型显示名只改菜单文案，路由 id 不变；保存失败时保留草稿 |

## 多账号

同一个插件可以挂多个 Antigravity 账号，额度用尽时自动换号继续，对话不中断。模型推理全程只调官方 `agy` 二进制，没有模型转发层；额度查询默认走 `agy -p /usage`（不提取、不重放 OAuth token），仅在手动把「额度查询」切到「Cloud Code 直连」时才用本机 OAuth 凭据直连 Cloud Code PA 接口。

| 环节 | 做法 |
|---|---|
| 为什么不能只换目录 | `agy` 用 `go-keyring` 存登录态，**系统钥匙串优先于目录文件**。只改 `--gemini-dir` 时，子目录里的 token 文件会被钥匙串里的主账号直接盖过 |
| 凭据隔离 | 每个账号一个独立 `$HOME`。macOS 的 security 框架按 `$HOME/Library/Keychains` 解析默认钥匙串，因此插件在账号沙箱里预建**空密码的独立 `login.keychain-db`**（`security create-keychain` + `set-keychain-settings`，不设自动锁）；`agy` 之后的所有 token 读写与刷新都落在该沙箱内，静默完成、不弹窗。**绝不调用 `security default-keychain -s`**，以免污染本机全局选择 |
| 目录布局 | `<插件 home>/accounts/<id>/home`（`$HOME`）、`gemini`（`--gemini-dir`，内含 `agy` 应用数据）、`workspace`（会话 cwd）；ACP 日志写在该账号自己的 `gemini/acp.log` |
| 登录 | 设置页点「登录」后插件以该账号沙箱启动 `agy acp --login`，把授权 URL 显示在面板里；浏览器授权后把授权码粘回面板即可完成，登录态由 `agy` 自己写入该账号钥匙串。面板里的**授权链接**和**终端命令**各自带一个复制按钮（复制成功后按钮转为绿色对勾），终端命令可作为兜底手动执行 |
| 账号来源 | `accounts` 列表就是账号的唯一来源：列表里带 `system: true` 的条目即「本机」账号（默认 id `default`），直接复用这台机器现有的登录与钥匙串，并始终启用；列表里没有这一条，就表示本机账号已被移除。其余账号同样由 `accounts` 声明 |
| 调度 | 额度感知双窗口轮询 + 会话粘性：同时识别每周与 5 小时窗口剩余比例；任一活跃窗口低于 `quotaSwitchThreshold`（默认 `5%`）且池内存在更充裕账号时，主动解绑粘性并轮询切到健康账号（所有账号均低于保留阈值但未归零时仍回退继续服务）；同优先级内按活跃会话数与剩余额度加权轮询，配额耗尽按**模型族**独立冷却并由后台定时轮询各已登录账号额度（低余量账号自动缩短刷新间隔，窗口重置到期后立即复查并解除冷却） |
| 切换 | 尚未吐出内容时直接在同一步换号并按 DSH 历史重建会话续跑；若 `agy` 在流式正文通道下发 `⚠ Individual quota reached… Resets in …` 等额度耗尽提示，插件在零泄漏拦截后按报文里的精确重置时间冷却并切号。即使 XHigh 思考流或工具摘要已先吐出才触发额度/限流失败，插件也会立即冷却原账号、解除会话粘性，并在存在其他健康账号时返回快速可重试错误，由 `dsh-llm-retry` 立刻在健康账号上重跑该步。瞬时限流只冷却上游给出的等待时长或 60 秒，没有其他账号能接时保持账号可用并把原始错误与 retry-after 交给 `dsh-llm-retry` 重试；当启用 `quotaSource: cloudcode` 或对话触发上游要求 Google 账号验证（403 `VALIDATION_REQUIRED` / `Verify your account`）时标记该账号待验证并切换至其他可用账号，全部可用账号均待验证时以 `AUTH` 报错并提示前往设置页验证，完成验证后下次对话或点击「已验证，重新检查」即可恢复；降级线路的自动重答交给请求重试层处理，账号保持可用、不换号。所有账号都不可用时，报错逐个列出原因（未开通该模型、待 Google 验证、剩余冷却时间与触发冷却的原始错误、已停用），并携带最短剩余冷却作为 retry-after，冷却超过 10 秒时 DSH 直接结束重试 |
| 内存 | 只有正在服务的账号持有 `agy acp` 前置进程，其余账号空闲后由回收器停掉（同一 `idleSessionTtlMs` 窗口），因此账号数不线性增加常驻内存 |
| 额度归属 | 药丸不再回答「上一个跑过的是谁」，而是按当前模型走调度器同一套规则（优先级/权重/会话粘性/账号自报目录/冷却）选出服务账号，只读该账号的窗口；账号自报目录里没有该模型时判为未开通，绝不拿同账号另一模型族的百分比顶替 |

在设置页的 Antigravity 卡片里可以：查看每个账号的邮箱、状态、冷却与在用会话数，启用/停用、添加、删除，以及逐个登录。当启用 `quotaSource: cloudcode` 返回 `403 VALIDATION_REQUIRED` 或对话触发 `Verify your account` 时，对应账号卡片会显示「需要验证」徽标、「去验证」按钮（有验证链接时调用系统浏览器打开验证页）、可复制的验证链接及「已验证，重新检查」按钮。

## 安装

前提：已安装官方 `agy` CLI（`>= 1.5.0`，旧版先执行 `agy update`）并在终端运行过一次完成登录。

本分支使用包名 `@forever-lwy/dsh-llm-antigravity-acp`，保留宿主行 ID `llm-antigravity-acp`、模型路由、设置命名空间和存储位置。

从旧包 `dsh-llm-antigravity-acp` 迁移时，请先卸载旧包。若 profile 中保留的同 ID 配置行有 `name` 字段，只把它改为 `name: "@forever-lwy/dsh-llm-antigravity-acp"`，再安装本包。两个版本不能同时启用。

源码在 `master`，版本标签由 GitHub Actions 构建到 `release`。发布完成且默认分支已设为 `release` 后，可在 DSH「添加插件」输入 `github:forever-lwy/dsh-plugin-bundle`。如使用离线版本包，输入容器内对应的 `/plugins/releases/*.tgz` 完整路径。安装后在模型选择器的 **Antigravity** 分组中选择模型，如提示 `restart-required` 再安排重启。

| 模型 | 官方 ACP 声明上限 | 思考档位 |
|---|---|---|
| Gemini Helium | 512,000 | Low / Medium / High / XHigh |
| Gemini 4 Hydrogen | 786,432 | Low / Medium / High / XHigh |
| Gemini 4 Neon | 786,432（Ultra 专属） | Low / Medium / High / XHigh |
| Gemini 4 Carbon | 786,432（Ultra 专属） | Low / Medium / High |
| Claude Opus 5.5 | 786,432（Ultra 专属） | Low / Medium / High / Max |
| Claude Sonnet 5.5 | 786,432（Ultra 专属） | Low / Medium / High / Max |

模型目录完全对齐 ACP `session/new` 与上游 `fetchAvailableModels` 返回的真实模型列表（`Gemini 4 Hydrogen`、`Gemini 4 Neon`、`Gemini 4 Carbon`、`Claude Opus 5.5`、`Claude Sonnet 5.5` 等）；可通过供应商级与账号级的 `visibleModels` 在设置页按需勾选裁剪。

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider` | `antigravity` | 路由 id |
| `displayName` | `Antigravity` | 模型菜单的分组显示别名，空值恢复默认（可即时修改） |
| `modelDisplayNames` | `{}` | 原始模型 ID → 显示别名映射，只影响展示（可即时修改） |
| `command` | 空 | `agy` 绝对路径；空则在 macOS / Linux 查找 `~/.local/bin/agy` 与 `PATH`，在 Windows 查找 `%LOCALAPPDATA%\agy\bin\agy.exe`、`~/.local/bin/agy.exe` 与 `PATH` |
| `home` | 空 | 隔离目录；空则 `$DSH_HOME/storages/antigravity-acp`。账号池也建在它下面 |
| `accounts` | `[]` | 账号列表，本机账号是其中 `system: true` 的条目。每条包含 `id`（限 `A-Z a-z 0-9 . _ -`，空则由插件分配并写回）、`displayName`（备注）、`home`（空则用 `<home>/accounts/<id>`）、`enabled`、`env`（可为该账号绑定独立代理等环境变量）、`visibleModels`（该账号可服务的模型，空则跟随供应商级）、`contextWindow`（该账号的窗口收窄值，`0` 跟随全局）、`priority` 与 `weight`（调度优先级与权重） |
| `contextWindow` | `0` | 全局窗口请求值，`0` 使用[自动策略](#解锁上下文)。模型和账号上限更低时取较小值 |
| `configVersion` | `0` | 配置结构版本，启动迁移后由插件写入当前值 |
| `defaultEffort` | `high` | 请求未带档位时的配置兜底，不在设置页展示 |
| `autoPatch` | `false` | 仅旧版 CLI 使用。开启后为 ACP 创建并验证专用副本 |
| `patchScript` | 空 | 仅旧版 CLI 使用。默认使用内置的 `tools/agy-patch.py`，可填写可信兼容脚本的绝对路径 |
| `maxLiveSessions` | `16` | 同时保留的 ACP 会话上限 |
| `idleSessionTtlMs` | `1800000` | 空闲会话回收时间 |
| `parkSettleMs` | `250` | 并行工具调用归并窗口 |
| `coldSwitchSettleMs` | `80` | 新建冷会话首次切换其他模型/档位（`session/set_config_option`）后发送首条 `session/prompt` 前的稳定等待毫秒数 |
| `relayAfterMs` | `85000` | 长耗时工具返回“仍在运行”中继提示前的等待时间（毫秒，`5000..165000`），用于在 Gemini 缓存 TTL 过期与 `agy` 180 秒上限前续期保活 |
| `degradeAction` | `truncation` | Gemini 4 旗舰（Hydrogen / Neon / Carbon / Argon）路由指纹的干预等级：`truncation` 只在 128K 截断时拒收重答，`observe` 只记录不干预，`legacy` 对任何降级判定都拒收（可即时修改） |
| `fastDecodeWallTps` | `{ hydrogen: 330, neon: 175, carbon: 130, argon: 120 }` | 「解码过快」信号的 wall 速度上限（tok/s），按模型族设置，填 `0` 关闭该族的这一信号（可即时修改） |
| `engineMode` | `native` | `native` 优先使用 agy 原生工具，`bridge` 使用 DSH 工具。 |
| `nativeAppendSystem` | `false` | Native 是否追加 DSH 完整系统提示。 |
| `nativeExcludedTools` | `[]` | 仅 Native 生效。工具名数组，勾选即排除。空数组会允许列表中的所有原生工具。 |
| `promptCloak` | `true` | 提示词混淆：仅在 `engineMode: bridge`（DSH 提示）下生效并默认开启（替换 5 句已知特征英文并在 5 字母以上英文散文词中插入零宽空格），可在设置页关闭；`engineMode: native`（Antigravity 原生提示）下强制关闭且隐藏该设置项（可即时修改） |
| `quotaSource` | `cli` | 额度查询方式：默认 `cli` 仅调用本机 `agy -p /usage`（不提取 OAuth 凭据）；设为 `cloudcode` 则读取本机 OAuth 凭据直连 Cloud Code 接口获取套餐档位与预拉取模型权限（可即时修改） |
| `quotaSwitchThreshold` | `5` | 额度切号阈值（`0..50` 整数百分比，默认 `5`）：每周或 5 小时任一活跃窗口剩余不高于该百分比且池内存在更充裕账号时，提前轮询切到其他账号；设为 `0` 时仅在归零或上游报额度耗尽时切号（可在设置页「额度切号」即时修改） |
| `longDecodeContinuations` | `3` | 自动续写次数（仅在设置页「超长续写」即时修改） |
| `warmup` | `true` | 加载时启动进程并读取模型目录 |

启动时插件会把旧配置迁移到当前结构：账号级的 `families` 折算成该账号的 `visibleModels`；旧的 `systemProfile` 与 `useSystemAccount` 合并成 `accounts` 里带 `system: true` 的条目。迁移完成后，插件把归一化的 `accounts` 与 `configVersion` 在同一次设置写入中写回本插件；两者的值与当前一致时跳过写入，写入失败只记一条警告，本次启动照常使用内存里的迁移结果。配置文件里残留的 `useSystemAccount`、`systemProfile`、`families` 不再参与任何判断，可以手工删除。

## 限制

- Gemini 4 Carbon 目前仅 Google AI Ultra 套餐可用；Pro/Free 账号上报 `gemini-4-carbon-disabled`，会归入该账号的 `disabledModels` 并显示「未开通」。
- Claude 的额度、速率限制和可用性随 Antigravity 套餐变化，插件不额外做路由或降级。
- Claude Sonnet 5.5 与 GPT-OSS 120B 仍可被已保存的会话选中并正常运行，但不会出现在模型选择器里。
- ACP 无采样参数通道，`temperature`、`stop`、`maxTokens` 不生效。
- 逐步精确用量依赖 Node 内置 `node:sqlite` 与 `agy` 本地会话库（`gen_metadata` 表，老版本为 `steps` 表）；若运行环境缺少二者，自动回退为轮末按调用次数归一化的 `TokenUsage`。
- 多账号的凭据隔离依赖「每个账号一个 `$HOME`」：macOS 已内置空密码钥匙串步骤；Linux 通过断开 D-Bus 会话总线强制走该账号自己的 token 文件；Windows 凭据管理器绑定登录会话，不属于本插件的支持范围。
- 每个账号首次都需要一次浏览器授权；插件不会、也不能代替用户完成 Google 登录。

## 测试

```sh
npm ci
npm run check
npm test
```

上下文测试覆盖官方 ACP 压缩阈值、旧版副本校验与清理、CLI 升级、账号和模型上限、等待工具回填时切换窗口、长历史重放和两种 DSH 菜单。有 Python 3 时会额外运行旧版脚本兼容性测试。

测试使用 `tests/fake-agy.mjs` 模拟 `agy acp` 与 MCP 客户端，覆盖流式思考与正文、精确用量、工具挂起与回填、并行工具、会话复用与重建、子代理并发、长时工具续等、追加输入、取消、长输出续写、辅助会话与图片输入。

`tests/native-engine.test.mjs`、`tests/native-approval.test.mjs`、`tests/native-policy.test.mjs` 与 `tests/native-trace.test.mjs` 覆盖默认工具、工作区路径判断、逐次审批、结果回传、审查模型隔离、历史重放和模型交接。

多账号另有独立覆盖：`tests/accounts.test.mjs` 校验账号沙箱布局、环境隔离、空密码钥匙串创建与调度器（会话粘性、按族冷却、LRU 轮转）；`tests/multi-account.test.mjs` 端到端验证「某账号配额耗尽后同一步换号续跑」「冷却按模型族隔离」「池内全部耗尽时明确报错」「额度药丸读取服务该模型的账号」「Pro 账号对 Argon 显示未开通」；`tests/quota-focus.test.mjs` 逐条覆盖模型族与账号权限窗口的解析（Pro/Ultra、独立 Argon 桶、共享池、缺权限、旧版无权限信息）；`tests/failover-classification.test.mjs` 覆盖瞬时限流短冷却后换号、唯一账号限流时交还原始错误与 retry-after、降级线路失败时账号保持可用、不换号；`tests/pool-exhausted.test.mjs` 覆盖全部不可用时的逐账号原因与 retry-after；`tests/verification.test.mjs` 覆盖 Google `403 VALIDATION_REQUIRED` 验证链接校验、不回退 `agy /usage`、`AUTH` 错误归类、多账号换号与单账号验证后自动恢复；`tests/quota-rotation.test.mjs` 覆盖双窗口（每周 + 5 小时）额度识别、低余量主动切号与全低回退、流式 `Individual quota reached` 零泄漏拦截与重置时间解析、思考流吐出后快速可重试切号及 `quotaForModel` 跟随切号；`tests/degrade-fingerprint.test.mjs` 用真实会话回放校验 2048 分块缓存单独出现时不判降级，并校验 Carbon 与 Argon 走同一指纹；`tests/degrade-policy.test.mjs` 覆盖三档 `degradeAction`、Carbon 拦截与设置页即时切换；`tests/bridge-output-bound.test.mjs` 覆盖 `read` 分页与其他工具头尾截取后结果始终不超过 9,600 字节；`tests/native-engine.test.mjs` 覆盖 `engineMode: 'native'` 的参数切换、工作区 `cwd` 绑定、非重叠 MCP 工具过滤、多轮增量续写、`read-only` / `workspace-write` / `danger-full-access` 权限与软链边界校验、内置工具思考流摘要及 `useAiCredits` 同步；`tests/config-boot.test.mjs` 覆盖启动写回（首次写入、已是最新配置时跳过、写入失败只告警）、账号列表改动即时生效，以及账号列表为空时启动、报 `AUTH` 与重新加入账号后恢复服务。
