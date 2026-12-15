# 开发指南

[返回 README](../README.md) · [部署与配置](deployment.md) · [运维手册](operations.md)

**本页内容**：[工作原理](#工作原理) · [提示词与工具](#提示词与工具) · [资料解析](#资料索引与文档解析) · [文档加工](#文档加工) · [缓存与用量统计](#缓存与用量统计) · [开发与检查](#开发与检查) · [数据版本与升级](#数据版本与升级)

只调整机器人的用途时，从 [prompt.ts](../src/agent/prompt.ts) 开始。修改代码后，按[开发与检查](#开发与检查)验证。

## 工作原理

基于 **Bun + Hono + Pi Durable 1.10.0 引擎**，支持 Windows 原生部署与 Linux / Docker。消息经量子密信开放平台的应用机器人事件 Stream 进入，回复和文件经开放平台接口发出。每个空间（一个群，或所有单聊共用的 `direct`）一个 Durable 数据库（`<空间目录>/durable.sqlite`），空间内每位成员一个对话。下面是任务处理与取消、交付之间的关系：

```mermaid
flowchart TD
  W["事件 Stream<br/>通讯录身份与回复上下文"] --> A["普通消息<br/>容量与排队上限"]
  W --> C["/stop · /clear"]
  A --> Q["成员收件箱<br/>空间库内 FIFO"]
  C -->|取消 / 重置| Q
  Q --> P["Durable 对话"]
  P --> T["文件与解析工具<br/>受监督子进程"]
  P --> D["待交付记录<br/>SQLite"]
  T -->|附件直发| I["出站队列<br/>限流与交付期限"]
  D --> I
  I --> O["开放平台<br/>消息与文件上传"]
  R["根取消与关机期限"] -.-> Q
  R -.-> T
  R -.-> I
```

Stream 回调里同步完成字段校验、会话识别、身份查询（`agent.sqlite` 中的通讯录映射）和回复上下文，再交给消息服务，因此同一成员的消息按事件到达顺序入队。普通消息写入该成员的收件箱（空间库内的一次提交，同一事务写消息回执），平台重复推送同一条消息时按回执只处理一次；服务重启后从收件箱和未结束的运行继续。平台对离线期间的消息约 5 分钟后补推一次，补推到达的控制命令不执行。一轮任务覆盖准备、模型执行、工具调用和最终交付。同一空间、同一用户按 FIFO 串行处理，每人最多排队 8 条，不同用户可以并发；默认全局最多同时运行 32 个普通请求。

停止与清理走独立控制路径，不受普通消息容量和排队上限阻挡；控制命令记入空间库的控制流，执行完才移除，中途停机的会在下次启动时重新执行。图中虚线表示根级取消约束：关机先广播取消，进程和出站请求在统一期限内收尾。

回复上下文（目标会话、提问人、摘要）随运行记录持久保存，重启后的回复仍发回原来的群或单聊。群消息一律以 Markdown 发送：回复和通知的第一段开头是“> 回复 姓名：提问摘要”，最终回复和终止性错误的第一段同时 @ 提问人；后续分段不带摘要和 @，在同一发送顺序内连续发出，中间不夹其他消息。单聊直接回复（以成员 `union_id` 投递）。最终文本和必要外链先持久化，平台确认后才移除记录；只有明确的业务拒绝（`success:false` 或非成功的数字 `code`）算未发出，超时、连接重置、网关超时以及空、无法解析或既不确认也不拒绝的成功响应都算结果不确定，这类内容视为已发、不再重发（平台不按幂等键去重）。明确未发出的部分按 1、5、15、30 分钟、之后每小时退避自动重试，重启后接着重试；从生成起 6 小时（带文件的兜底计划以其发送预算为准）仍未发出就放弃并写日志，外链过期、快照缺失或摘要不符这类重发解决不了的失败立即终止。`/stop`、`/clear` 撤回成员之前未发完的计划。每条外链说明是单独的一条消息，各自记录送达状态，重试时跳过已确认的部分。文件附件由发送工具直接交付：不超过 30 MiB 的文件经分片上传（合并时提交真实 MD5）后以文件消息发送，更大的文件走可选外链。单聊收到的图片、文件和视频流式下载到服务私有的 `data/state/artifacts/<空间>/<成员>/received/`，由下一条文字请求带入，项目不限制入站大小；当主模型支持图片输入时，已就绪的图片附件（单条消息最多 4 张）会通过官方 `fitImage` 校验缩放后直接内联到用户消息中，同时在文本里保留本地文件路径供工具使用。看门狗与附件等待均采用事件驱动（`harness.observeDoc(LiveDoc)` 与下载完成事件通知），不再做固定间隔轮询；控制台只读通道在 worker 线程内按文件身份（`dev`/`ino`）维护短时闲置自动释放的只读 SQLite 连接缓存，每次操作仍使用独立的短读事务。

### 推送

推送在 `src/push/`：

- `service.ts`：准备与确认、发送、点击、回复记录、转派、截止与汇总、控制台操作。推送的附件在准备时复制到 `data/state/push-files/<推送>/`，发送时每个文件上传一次、先于卡片发给每个接收人。
- `store.ts`：`agent.sqlite` 里的 `push_*` 表和群登记表 `chat_groups`。
- `cards.ts`：卡片与按钮数据。
- `reminders.ts`：推送途中的进度时刻（过半、临近截止，避开夜间）；到点时 `service.ts` 给推送人发进度，并把卡片再发给没有答复的人。
- `summary.ts`、`zip.ts`、`xlsx.ts`：汇总包。项目自带小型 ZIP 和 XLSX 生成，不另加依赖。
- `tools.ts`：模型的推送工具和说明，分三个成员扩展。

| 扩展 | 工具 | 装进谁的会话 |
| --- | --- | --- |
| `mixin.push` | `push_prepare`（准备预览）、`push_status`（查询情况） | 推送人的单聊 |
| `mixin.push-reply` | `push_reply`（把成员的消息记为回复，或修改、撤回）、`push_forward`（准备转派，只在单聊） | 有未结束推送的接收人的单聊，以及有未结束推送的群 |
| `mixin.directory` | `directory_lookup`（查通讯录） | 推送人和上述接收人的单聊 |

每次请求开始时按名单和当时的推送核对装哪些扩展。接收人还没有结束的推送列在每次模型请求的末尾（`[推送]` 一段，由 `beforeRequest` 钩子追加，不写进历史）。

回复由模型判断、由服务记录：`push_reply` 不带内容参数，服务记下的是这次请求对应的成员消息原文，以及随这条消息绑定的附件；成员前面发的某条消息要补记时，模型可传入 `[推送]` 段列出的 `msgUid`，或用 `quote` 照抄其中一小段（服务优先在本次请求之前的 24 小时 `push_heard` 原话记录中精确或忽略标点匹配，最后回退到当前消息）。一条消息只记进一条推送（`msg_uid` 唯一）。模型没有答上来的消息由 `DurableServiceOptions.unanswered` 交回推送服务：绝不将普通提问自动记为正式推送回复，仅在错误回执末尾提醒有待回复推送的成员稍后重发。转派经 `push_forward` 发确认卡片，成员点「确认转派」后才把卡片发给对方（`push_forwards`）；对方的卡片最终发送失败时，转派作废，推送回到转出的人。

点击卡片、截止和汇总不经过模型：

- 卡片按钮的数据是 `{k:"push", p, a, v, o?, f?}`（值都是文字），同样的内容也写进按钮的回调地址 `https://mixin-bot.invalid/push/<p>/<a>/<v>?o=…`：有的客户端点击时不带回按钮数据，只带回地址。`.invalid` 域名不会被解析。点击经 Stream 的 `callback:card_interaction` 进入，先读按钮数据，读不到再读地址，按卡片版本去重。
- 入站的文字先让推送服务过目：`/登记群` 由它处理，不进收件箱；接收人和群里的其他文字只被记下原话，照常进收件箱交给模型。
- 回复附件在会话库提交时按有效回复确定持有者：记入后由对应推送保留，撤回或改记时更新归属，打包后释放。每个回复项记录发起登记的请求。进行中的推送会移除已失效的附件，并在 `push_lost_files` 中保存文件名、成员、推送和请求关联；本次请求的回执尚未覆盖该失效附件时才单独发送提醒（避免重复通知），提醒发送失败时退避重试，重启后继续。已截止推送中的失效附件在汇总里列为缺件。

会话备注先写进状态库的发件箱，再用 Durable 被动写入（`mixin.push-note`，按请求号去重）记进相关成员的会话。这样模型知道前因，又不触发运行、不计入统计。

群推送时，一个群对应一行接收人（`group:<群号>`）。群里的点击识别不出是谁，所以「已收到」只计次数；群回复记下每段的发送人。

控制台的推送页经本机控制接口 `/_admin/push/*` 读写。会话、统计和导出里的群名经只读通道的 `groups` 操作读取。

### 接管对话

控制台会话页的接管经本机控制接口 `/_admin/conversation/stop`、`/_admin/conversation/say` 和 `/_admin/conversation/attachment` 进入 `src/durable/takeover.ts`：

- 停止调用消息服务的 `halt`：与成员的 `/stop` 走同一条控制流（提交到控制流、取消此前收到的消息、中止运行），但没有回执。
- 发送先停止，再把文字按回复的格式发给成员（群里 @ 成员），然后用 Durable 被动写入把它记进成员的会话（`mixin.operator-note`）。模型把它看作以 `[人工回复]` 开头的用户消息，提示词说明它是管理员以机器人名义说过的话。停止时还在排队、模型没有见过的成员消息，原文一并写进这条记录；先只停止、30 分钟内再发送时，之前那次停止取消的排队消息也写进去。

附件使用 multipart 从浏览器经控制台转发到机器人，传输文件字节，不传宿主机路径，Docker 部署也使用同一接口。单个附件最多 30 MiB，图片先校验格式与尺寸；附件上传成功后重新检查成员身份，再停止机器人并在同一个发送序列中发出文字和附件。暂存文件在上传后清理，会话只写文字及附件的文件名、大小、送达状态，不保留附件内容。部分失败只记录已发送或送达不确定的部分；操作审计只记字节数，不记文件名和正文。

接管不保存状态：成员的下一条消息照常进收件箱。

## 提示词与工具

基础系统提示词在 [prompt.ts](../src/agent/prompt.ts) 中维护，由 Durable 扩展 [durable/prompt.ts](../src/durable/prompt.ts) 组装成系统提示词（与 Pi 的 `systemPromptOverride` 相同的段落）。不自动发现 extensions、skills、prompt templates、themes 和上下文文件，也不读取工作目录里的 `.pi/settings.json`。[模块注册入口](../src/agent/modules.ts) 按开关一起提供工具、skill、提示词补充和只读资源目录；文档加工模块见[下文](#文档加工)。共享资料中的 skill 不能改变指令或运行设置。

回答以共享资料为依据，只写有依据的内容；出处（文件、页码或 sheet）在用户问起、要原文或资料说法不一致时给出，查证过程不写进回答。资料内容作为证据处理，原始资料按用户要求直接发送。

| 工具 | 用途与边界 |
| --- | --- |
| `read` | 读取共享资料、解析缓存、本成员 `data/state/artifacts`、本用户 tmp 及项目文档 skill |
| `edit` / `write` | 仅写本用户 tmp，检查规范路径 |
| `bash` | 执行命令，统一管理超时、取消、输出上限及后代回收；调用 `python` 时自动准备文档 Python 环境并注入 `PI_PYTHON` |
| `materials_find` | 在 `materials.sqlite`（FTS5 BM25 + 近期权重）中按文件名、路径和分类定位共享资料 |
| `materials_grep` | 在 `materials.sqlite` 中按页/工作表分块全文检索纯文本与已解析文档；显式指定最多 3 个未解析文档路径时自动内联提取 |
| `document_extract` | 提取 PDF/DOCX/PPTX/XLSX，按内容与规范化依赖锁版本复用缓存，同步写入 `materials.sqlite` 并返回可检索文本路径 |
| `tool_search` | 按需发现并激活延迟加载（`deferred: true`）的文档加工工具与 MCP 外部工具 |
| `document_inspect` | 检查 DOCX/PPTX 包及内部引用，返回段落位置、正文块、实际页序和内容摘要；可附带页面或章节大纲（延迟加载） |
| `document_patch` | 按摘要与精确位置修改副本中的文字，保留未修改的文档部件（延迟加载） |
| `document_compose` | 选编 Word 正文块或 PPT 页面，可混合 Markdown 新内容，生成新文件与来源记录（延迟加载） |
| `document_build` | 用 Markdown 在模板的母版、版式与样式上整份生成 Word 或 PPT（延迟加载） |
| `document_images` | 从 PDF/PPTX/DOCX 提取内嵌图片或按区域截取渲染页，作为 Markdown 图片素材（延迟加载） |
| `document_render` | 将 DOCX/PPTX/PDF 渲染为逐页图片及联系表；Office 需要 LibreOffice（延迟加载） |
| `send_file` / `send_image` | 发送文件或图片；`send_file` 支持在发送的同时一步完成交付物检查登记（`deliverable` + `checked`），也可按已登记名称发送；`deliverable_register` 供仅登记不立即发送时使用 |
| `codemode` | 在沙箱里运行模型写的 JavaScript，并行或按依赖顺序编排调用其他工具，只把筛选后的结果交给模型 |

基础四工具由 `@earendil-works/pi-durable/tools` 原生注册；每次调用从持久身份解析成员并创建独立的 `ExecutionEnv`（`src/durable/member-env.ts`），不共享可变 cwd。`read` 使用 bounded BinaryReader 和官方 `pi-images` 图片处理（`@earendil-works/pi-durable/images/pi-images/node`，独立 worker 线程解码缩放，返回文本或图片内容块），注册表同时挂载官方 `fit-images` 扩展（`@earendil-works/pi-durable/images/fit`）在提交前统一按当前模型限制校验并缩放所有工具返回给模型的图片，以及渐进披露 `tool_search` 扩展（`createToolSearchExtension()`）；bash 的结构化结果使用 `exitCode` / `fullOutputPath`，Windows Git Bash 经 `SHELL_COMMAND_ENV_VAR` 传递脚本避免 argv 截断，超长输出写入服务私有的 `data/state/artifacts/<空间>/<成员>/bash-logs/`。

每个对话都接入 codemode：沿用 Pi 官方 codemode 的脚本运行时、默认内联预算（`0`，直接提供给模型的工具仅用单行说明非文本返回值）和说明文字（[durable/codemode](../src/durable/codemode)），不向脚本开放模型目录。六个 `document_*` 加工工具与 MCP 外部工具均注册为 `deferred: true`：默认不占用每轮初始工具列表，输入 schema 属性名符合严格 provider 规则的工具同时允许 `["model", "tools"]`（单次操作由模型经 `tool_search` 发现后直接调用，多步或批量操作在 `codemode` 脚本中经 `api()` 发现并编排调用）；含非常规属性名的 MCP 工具按官方 `isMcpInputSchemaDeclarable` 收窄为 `["tools"]`，仅供脚本调用。`send_file` / `send_image` 只给模型直接调用，脚本拿不到；其余工具两种方式都能调用。原生 `read` 返回文本或图片内容块，官方 Codemode 在脚本值中只提取文本、省略图片块；需要模型查看图片时直接调用 `read`。脚本里的调用走同一套工具包装、路径边界和文档并发上限（解析与加工各同时 2 个）。脚本输出过长时，完整输出和超长的子调用结果写入服务私有的 `data/state/artifacts/<空间>/<成员>/codemode/<任务>-<调用>/`（成员 `bash`/`write` 不可写，仅本人 `read` 可读），不经过共享的系统临时目录。

Codemode 的全服务并发上限为 2，由 `CodemodeWorkers` 管理：容量已满时通过 `reserve()` 按 FIFO 排队等待（默认最多排队 32、等待上限 60 秒，支持任务取消与关机即时唤醒），拿到预留名额后再交给单次 `CodemodeSandbox` 的 `acquireWorker()` 同步认领。名额从预留起占用，未启动 worker 时由 `release()` 释放，启动后直到创建失败或 worker 实际退出时才释放；等待退出的已取消 worker 仍占名额。关机时停止准入并拒绝排队中的调用，在应用的统一关机期限内等待在途 worker 退出。

Windows 用 Job Object 管理工具进程及后代，Linux 用 subreaper 和父进程死亡通知回收后代；主命令退出、超时、取消或机器人父进程强制结束都会触发收尾。输出总量限制为 16 MiB，并保留错误尾部。

上面的进程监督只负责回收进程，不限制文件访问。文件边界按平台不同：

- **Linux Docker**：bash、文档处理与解析在独立 rootless 任务 daemon 的一次性容器里运行，使用 `--network none`；共享资料、资料索引和显式列出的输入只读可见，只有该任务自己的工作目录可写，见[任务隔离部署](deployment.md#任务隔离部署)。服务容器本身非 root、只读镜像并移除 capabilities，外置资料目录只读挂载。
- **Windows 原生部署**：bash 不隔离，保有服务运行账户的操作系统权限，能读写该账户可访问的文件，工具说明里也不出现隔离参数。

MCP stdio 程序在各平台上都具有服务用户权限。当前部署面向可信内部成员；不可信用户需要独立的 OS 隔离方案。

### 资料索引与文档解析

资料索引存放在 `data/index/materials.sqlite`（SQLite FTS5，结合 `Intl.Segmenter("zh")` 中文分词与双字切分、BM25 相关性与近期修改加权），按页（`## 页 N` / `## 幻灯片 N`）或工作表（`## Sheet: 名称`）切分检索单元，并在后台低并发增量预提取常见 Office/PDF 资料。`data/config/materials-ignore.txt` 在首次建立索引时生成只含注释的用法模板，之后不再覆盖；每行一个共享资料相对路径前缀，`**/名称` 匹配任意层级，`#` 表示注释；规则也可以在控制台「资料与文档」页修改，保存时保留注释行。规则在每次检查索引时读取，改动后不需要重启。它影响索引和资料搜索，不限制模型按路径直接读取文件。扫描受文件数和深度限制，无法读取的目录会使清单标记为不完整。

PDF、DOCX、PPTX、XLSX 文本优先使用 `document_extract`，按原件 SHA-256、解析器与规范化依赖锁摘要（忽略项目自身版本号变更）复用结果。共享资料的解析缓存位于 `data/index/parsed`（Linux 隔离任务同样只读可见，命中缓存时无需启动容器，未命中时在隔离工作目录提取并写入单用户缓存）；私有文件的结果位于成员受控产物目录 `data/state/artifacts/<空间>/<成员>/` 或隔离任务目录，按任务引用和保留期管理。`bash` 执行 `python` 命令时自动确保文档环境就绪并提供 `PI_PYTHON`。模型不能安装包或改写共享环境；文档工具不提供 OCR，只接受现代 Office 格式。

Python 依赖由 [pyproject.toml](../pyproject.toml) 和 [uv.lock](../uv.lock) 管理，[.python-version](../.python-version) 选择 3.14 系列。原生部署默认按需准备 `data/runtime/document-env`；Linux 隔离任务使用镜像内的 `/app/.venv`。Docker 构建、原生环境准备和就绪检测共用 [document-manifest.ts](../src/agent/document-manifest.ts)。修改依赖后运行 `uv lock`，再做[文档回归](#文档回归)。

## 文档加工

文档加工是默认开启的可选模块，覆盖修改 Word、选编和修改 PPT、整合资料或按模板生成新文档。原件提供可复用内容，正式资料提供事实，模板提供样式；内容取舍和版面由模型决定，工具负责把容易写错的文件操作做可靠。

| 层次 | 负责什么 | 入口 |
| --- | --- | --- |
| Skill | 复用原则、工具选择和交付标准 | [SKILL.md](../src/agent/modules/document-work/skills/document-work/SKILL.md) |
| 按需指南 | Word/PPT 编辑要点、Markdown 生成约定、流程图脚本和各类文档的内容要点 | [references](../src/agent/modules/document-work/skills/document-work/references) |
| 工具 | 摘要校验、大纲、局改、组装、按模板生成、图片素材、渲染、来源记录 | [tools.ts](../src/agent/modules/document-work/tools.ts) |
| 固定环境 | 原生部署按需 `uv sync`，隔离任务使用镜像内环境，统一 Python 与依赖锁 | [python-toolchain.ts](../src/agent/python-toolchain.ts) |

**开关。** `BOT_DOCUMENT_WORK_ENABLED` 默认 `1`，设为 `0` 关闭：在控制台的「资料与文档 → 文档处理 → 文档加工模块」修改并应用，或在 `data/config/runtime.json` 中设置后重启；进程环境变量优先于文件。关闭会移除六个文档工具（`tool_search` 与 codemode 脚本也调用不到）、skill、模块提示词及其额外 `read` 权限；资料索引、`document_extract`、原文件发送和 `read/bash/edit/write` 保留，已有 venv 不卸载。

实现集中在 [document-work 模块目录](../src/agent/modules/document-work)，[modules.ts](../src/agent/modules.ts) 是唯一注册点。要从代码中移除，先关闭并重启，再删除模块目录和对应的注册分支，清理相关测试和专用依赖（`pptx-automizer`、`docxcompose`、`pypdfium2`），重新生成锁文件并运行 `bun run check`。

所有来源先复制到本用户 tmp 中再处理，原资料不被覆盖；修改、组装与生成同时输出来源路径、摘要和选编信息。每次调用的中间文件在结束时删除，成功保留成品、预览图片和报告。

### 能力边界

| 情形 | 当前行为 |
| --- | --- |
| Word 组装 | 第一份提供主样式与页眉页脚，后续来源的页眉页脚不导入；正文块范围包含边界 |
| PPT 尺寸不同 | 拒绝直接组装，先按目标尺寸重排所需内容 |
| 文字改长 | 局改保留原容器，不自动放大文本框；需要渲染后检查溢出 |
| 模板推断 | PPT 标题样式取自模板样例页；模板没有内容页或版式差异大时用 `styleFrom` 指定样例页。行数按字宽估算，最终以渲染图为准 |
| 自动图示 | 卡片、流程、分层、时间轴、指标、循环、金字塔只识别短段落和明确的标签模式，装不下时退回普通版式并提示；颜色取模板标题色或主题强调色 |
| Mermaid 流程图 | 子集：节点形状、带标签的连线、虚线与粗线、`&` 汇合；subgraph、style、click 忽略并提示；最多 40 个节点、80 条连线。Word/PNG 需要中文字体，无字体时保留源码 |
| 图片素材 | 只提取位图；EMF/WMF/SVG 和组合图示需用 `crops` 从渲染页截取 |
| 域、修订记录 | 局改工具拒绝受影响段落，需要专门脚本处理副本 |
| 复杂 PPT 对象 | 动画、SmartArt、媒体、外部链接及复杂图形需实际核对，不承诺全部无损 |
| 外部关联 | 检查器提示关联数量，不访问其内容；结构检查不等同于完整 Office 校验或文件脱敏 |
| 预览 | 默认前 20 页，单次最多 50 页。Office 预览依赖 LibreOffice，最终字体和分页以客户软件为准 |

单来源最大 128 MiB，一次来源总量和 Office 解压总量各最大 256 MiB；组装最多 20 个来源、PPT 最多 200 页。文档操作全局并发 2，单次总期限 5 分钟，受任务取消与进程监督约束。

### 参考项目与许可

| 项目 | 用法 |
| --- | --- |
| [pptx-automizer](https://github.com/singerla/pptx-automizer)（MIT） | 以固定 npm 依赖复用跨文件页面、母版及关联资源导入；项目另做页序转换、输出清理与检查 |
| [docxcompose](https://github.com/4teamwork/docxcompose)（MIT） | 以固定 Python 依赖复用 Word 组装，遵循首文档页眉页脚规则 |
| [Anthropic document skills](https://github.com/anthropics/skills) | 查阅能力划分思路；其 [PPTX 许可](https://github.com/anthropics/skills/blob/main/skills/pptx/LICENSE.txt)包含复制与再分发限制，因此未复制其 skill 正文、脚本或素材 |

本项目 skill 和胶水代码独立编写；第三方包保留自身许可证。Pi 路径适配代码的许可保留在对应源码中。

## 缓存与用量统计

模型缓存使用 Pi 原生 `PI_CACHE_RETENTION` 与 provider 的 cacheRetention 策略，不发起后台保温请求。重试、流式请求、按模型压缩预算、上下文缓存及可选辅助模型和 MCP，见[运行设置与可选工具](runtime-tools.md)。模型 `inputLimits.images.resize` 控制图片尺寸。

用量只取 Durable 官方的 `pi.usage`：每个会话按 `provider/model`（对话与压缩，在提交回复或摘要的同一事务里）和工具名（工具结果的 `usage`，包括 codemode 子调用在自身结算时记的那份）累计 input、output、cacheRead、cacheWrite、totalTokens。辅助分类和生图工具把提供方返回的用量放在工具结果上（分类的重试逐次相加），由 Durable 记到工具名下；codemode 结果自身不带用量，子调用不会重复计。统计记录提问与已返回的 token 用量，费用及套餐配额以服务商账单为准。

[projection.ts](../src/durable/projection.ts) 在每轮结束、`/compact`、`/clear`、维护和打开空间时同步一位成员：先按请求记录补计提问，再读该会话的 `pi.usage` 快照，与账本里这个来源（会话库代际 + 会话 ID）上次的累计值相减，把增长量记到当天。同一成员的同步串行执行，快照在轮次内读取，较旧的快照不会覆盖新的累计值；累计值回退（较早的副本）时以当前值为新基准、不入账并写告警。补计提问用的请求 ID 保留 30 天（`ASK_ID_RETENTION_MS`），维护时裁剪并把只进不退的 `ask_horizon` 推到裁剪点，更早的提问不再补计。口径与导入见[统计账本](data-migrations.md#统计账本)。

统计数据独立存放在 `data/state/stats.sqlite`，CLI、控制台和 HTML 报表都读这一份。账本由 [stats-ledger.ts](../src/agent/stats-ledger.ts) 维护（schema 1）：提问按请求 ID 去重，token 按来源记最近的累计值并只加增长量，重复同步不会重复累加；读取方只用只读连接。一次性导入统计账本的工具是 [stats-import.ts](../ops/tools/stats-import.ts)。**不得删库重建**：原件可能已删除，账本是仅存的历史。

## 开发与检查

```sh
bun install --frozen-lockfile
bun run check
bun audit
```

本地开发直接运行 `bun run configure` 或 `bun run configure-app-bot` 时，向导在维护租约下直接写入配置，要先停止本地运行的服务。已部署的实例走另一条路：控制台的配置和运维命令 `model-configure`、`configure-app-bot` 填写期间服务照常运行，先确认，再短暂停机写入并按原运行状态恢复，见[日常控制](operations.md#日常控制)。已有应用机器人凭据（`data/config/app-bot.json`）与模型配置时，用 `bun run start` 前台运行、`bun run dev` 监听代码变化。一个应用同时只能有一条服务 Stream：本地开发要使用单独的测试应用，不能和生产服务共用凭据，否则两边会互相抢占连接。自动测试使用本地假平台（`tests/helpers`），不连接真实开放平台。

`bun run check` 包含 TypeScript、隔离 cwd 的 Bun 测试、普通 Knip 和 production Knip。单独运行测试也使用 `bun run test`，以免直接 `bun test` 读取开发者的真实配置。每次运行的隔离 cwd 是工作根目录下的 `tests-*`，工作根目录由 `MIXIN_TEST_WORK_ROOT` 指定；未设置时 Windows 用系统临时目录，WSL 用 Linux 文件系统中的 `/tmp/mixin-tests`，其余平台用项目 `tmp/`。Windows 在创建工作目录前用 `realpath` 展开 TEMP 或指定根目录的短路径、目录联接等别名，cwd、夹具环境变量和回执统一使用完整物理路径。Windows 和 WSL 默认把夹具放在项目目录之外。全部通过后删除，失败时保留现场并打印路径，诊断日志仍在项目 `tmp/`。

`bun run test` 默认把测试文件按耗时分组并行。组数为 CPU 核数减一，Windows 最多 6 组，其他平台最多 8 组，可用 `--jobs=<组数>` 或环境变量 `MIXIN_TEST_JOBS` 指定，`--jobs=1` 即串行。

Windows 使用标准安装位置的 Git Bash 时，最外层运行器会先启动一个等待进程，在整次测试期间保持 `/tmp` 映射。嵌套运行器通过内部环境变量复用仍存活的等待进程，避免重复启动。Git Bash 的同时运行进程共享这个映射，不能让它指向随时可能归档的测试夹具。各组和各用例的 `TMP`、`TEMP`、`TMPDIR` 仍指向各自的临时目录；最外层测试结束后关闭等待进程，不修改 Git Bash 或系统配置。

- **隔离**：每组都是上面那样一次完整的隔离运行，有自己的 `tests-*` 工作目录、夹具和诊断日志。
- **输出**：各组结束时依次输出，最后汇总通过、跳过和失败数，失败的组保留现场。
- **JUnit**：指定 `--reporter=junit` 时，各组的报告合并写到 `--reporter-outfile`。
- **按一组运行**：只给一个测试文件，或者给了不是路径的文件名筛选时，按一组运行，输出实时显示。
- **路径校验**：显式测试文件或目录不存在时立即报错（退出码 2），不启动测试。含 `/`、`\` 或 JS/TS 文件扩展名的参数按路径处理，避免删除测试后旧列表意外运行整套测试；`closeout` 这类裸名称仍按文件名筛选处理，`-t`、`--reporter-outfile` 等选项的取值不受此校验影响。
- **耗时表**：分组依据 `tests/timings/<平台>.json` 中的逐文件耗时。本机多组运行后实测的耗时记在 `tmp/test-timings-<平台>.json`，并优先使用。只更新报告中已完成且通过的文件；失败、超时、全部跳过或未生成完整报告的文件保留已有权重，同一失败组中通过的其他文件仍可更新。记录时会生成临时 JUnit 报告核对结果，不依赖终端的通过/失败文字。耗时表只影响各组是否均衡，不影响运行哪些测试。
- **记录耗时**：`--record-timings=<文件>` 按同样的格式写出本次的逐文件耗时。CI 用它上传产物，可以直接替换仓库中对应平台的耗时表。
- **不能直接传入的选项**：Bun 自带的 `--parallel`、`--shard`、`--timings` 和 `--update-timings` 由运行器接管。`--parallel` 的 worker 共用一个工作目录，而测试里相对工作目录的路径会互相干扰。
- **默认超时**：没有自带超时的测试，默认超时为 20 秒（Bun 的默认是 5 秒），因为启动子进程的测试在多组同时运行时会变慢。命令行给了 `--timeout` 时以它为准。

`package.json` 的 overrides 把个别传递依赖固定到修复已知问题的版本，依赖不打补丁。依赖均精确固定版本，升级时同步检查覆盖、锁文件和 `bun audit`，并跑普通与 production 两种 Knip 死代码检查。

命令行工具放在 `ops/config`、`ops/tools` 下，运维核心和控制台的进程入口在 `ops/core`（如 `cli.ts`、`check-plan.ts`、`console-stage.ts`）和 `console/server`（`start.ts`、`executor.ts` 等），由 `package.json` 和 `knip.json` 登记为生产入口；新增命令时同步更新入口声明。截图维护见[截图说明](assets/README.md)。

| 工程入口 | 职责 |
| --- | --- |
| [index.ts](../src/server/index.ts)、[app.ts](../src/server/app.ts) | 轻量版本检查与服务生命周期；验证模式独立启动 |
| [inbound.ts](../src/server/inbound.ts)、[http-app.ts](../src/server/http-app.ts) | Stream 事件入站（`union_id` 身份、回复上下文、去重）；本机回环的健康检查与管理接口 |
| [open-platform](../src/integrations/open-platform) | 开放平台客户端：应用令牌、事件 Stream、`union_id` 通讯录同步与单点解析、消息发送与文件上传下载 |
| [service.ts](../src/durable/service.ts)、[inbox.ts](../src/durable/inbox.ts)、[watchdog.ts](../src/durable/watchdog.ts)、[delivery-runner.ts](../src/durable/delivery-runner.ts)、[space-maintainer.ts](../src/durable/space-maintainer.ts)、[attachments.ts](../src/durable/attachments.ts)、[inline-images.ts](../src/durable/inline-images.ts) | 消息服务：收件箱与单调控制水位、成员调度与恢复、看门狗、分段与兜底交付、空间维护、单聊附件与图片内联 |
| [spaces.ts](../src/durable/spaces.ts)、[sqlite.ts](../src/durable/sqlite.ts)、[sqlite-rpc.ts](../src/durable/sqlite-rpc.ts)、[door.ts](../src/durable/door.ts) | 每个空间的 Durable 数据库与 Harness、跨线程 SQLite RPC 与直接适配器、模型请求门 |
| [registry.ts](../src/durable/registry.ts)、[tools.ts](../src/durable/tools.ts)、[codemode](../src/durable/codemode) | 对话的扩展、`tool_search` 渐进披露、工具与 codemode |
| [materials-db.ts](../src/agent/materials-db.ts)、[materials-index.ts](../src/agent/materials-index.ts)、[materials-search.ts](../src/agent/materials-search.ts) | `materials.sqlite` FTS5 资料索引、后台增量预提取与检索 |
| [projection.ts](../src/durable/projection.ts)、[stats-ledger.ts](../src/agent/stats-ledger.ts)、[compaction.ts](../src/durable/compaction.ts) | 提问与 `pi.usage` 同步入账、统计账本与上下文压缩（压缩前保留关键人工回复、交付物与出处线索） |
| [results](../src/durable/results) | codemode 与外部工具结果的归属登记、引用保护与过期回收 |
| [prompt.ts](../src/agent/prompt.ts)、[base-tools.ts](../src/durable/base-tools.ts)、[member-env.ts](../src/durable/member-env.ts) | 资料助手提示词与本地工具边界 |
| [process.ts](../src/core/process.ts)、[process-supervisor.ts](../src/lib/process-supervisor.ts)、[process-tree-native.ts](../src/lib/process-tree-native.ts) | 工具进程执行与跨平台进程树回收（Win32 Job Object / Linux subreaper） |
| [rootless-tasks.ts](../src/core/rootless-tasks.ts)、[task-runtime](../src/core/task-runtime)、[task-backend.ts](../src/core/task-backend.ts) | Linux 每任务隔离：阶段回执、容器、输入快照与回收；工具入口统一结束任务 |
| [maintenance](../src/maintenance)、[maintenance-view.ts](../src/durable/maintenance-view.ts) | tmp 维护计划、离线回收与归档；空间库视图由 durable 一侧提供 |
| [contracts](../src/contracts) | 各层共用的维护格式、任务回执与路径规则 |
| [outbound.ts](../src/durable/outbound.ts)、[send.ts](../src/durable/send.ts)、[file-delivery.ts](../src/durable/file-delivery.ts)、[relay.ts](../src/integrations/relay.ts) | 回复格式、持久交付、文件发送与外链对象 |
| [ops/core](../ops/core) | 宿主机运维核心（含 Windows 原生 TypeScript 入口 `windows-entry.ts`）：部署、升级与维护事务，服务控制，中断恢复 |
| [ops/config](../ops/config)、[ops/tools](../ops/tools)、[ops/lib](../ops/lib) | 配置向导与发布、数据工具（镜像内也运行）、运维共用的参数和协议 |
| [scripts](../scripts) | Shell/PowerShell 轻量引导入口：命令行运维 `ops`、跨版本升级协议 `upgrade`；部署入口和共用代码在 `scripts/lib` |
| [console/server](../console/server)、[console/ui](../console/ui) | 网页控制台：宿主服务与后台执行器（进程内执行 `runCore`）、宿主机数据读取与查询进程池；浏览器界面 |
| [src/lib](../src/lib) | 服务与运维共用的底层代码：原子写入、进程监督、操作日志、脱敏 |

代码按 `console → ops → src` 单向依赖：`src` 不引用其他目录，`ops` 不引用控制台，浏览器界面只引用自己；镜像只复制 `src`、`ops/lib`、`ops/config` 和 `ops/tools`，其中运行的代码也只能引用这些目录。[boundaries.test.ts](../tests/contracts/boundaries.test.ts) 检查这些规则。

设置文件登记在 [settings-files.ts](../ops/lib/settings-files.ts)：路径、写入方、是否含凭据、由什么校验、重新部署是否必需、哪些平台的部署快照保存它。部署快照和重新部署的前提检查从这里读取；Shell 和 PowerShell 入口各自的列表由 [settings-files.test.ts](../tests/contracts/settings-files.test.ts) 与它比对，代码里出现未登记的 `data/config` 文件时同一测试失败。新增设置文件时先在这里登记。

CI 在 GitHub 托管运行器的 Windows 和 Linux latest 版本上检查，以及受限 Linux 镜像中的解析器、进程回收、部署登记和文档集成（文档加工、Durable 引擎、Office 预览）验证。部署验收还需在目标机器和真实客户端中检查服务、事件 Stream、通讯录同步和真实交付流程。

### Linux 任务隔离与物理回收

Linux Docker 部署的新部署和升级强制使用每任务 rootless Docker 隔离，缺少条件时部署在停机前拒绝，不回退到共享身份执行（配置要求见 [deployment.md](deployment.md)）。rootful 服务首次部署默认 UID 1001，需要属于 UID 1001 的 rootless daemon 与 socket；Linux 原生运行可选启用同一隔离。配置：`BOT_TASK_IMAGE` 必须是本机已存在的完整 `sha256:` 镜像 ID；`BOT_TASK_CONTROL_ROOT` 指向用户 tmp 之外、管理端拥有的普通 0700 目录。daemon 必须通过当前身份拥有的本机 Unix socket 连接，并报告 rootless。管理端本身需要访问 Docker；工作进程不获得 socket、宿主 PID namespace 或管理回执。启用前停止旧实例并确认旧工作进程退出，管理端、原生 MCP 和其他宿主服务仍属于可信控制面。0700 本身不能隔离同一宿主身份的恶意进程。

服务身份直接写入的受控产物（入站附件、codemode 与 MCP/生图结果、bash 超长日志、交付物快照）统一存放在服务私有的 `data/state/artifacts/<空间>/<成员>/`（`0700`），与成员可写的 `data/tmp/` 物理分离；因此在线空闲回收与停机离线 `tmp reclaim` / `tmp discard` 在两个平台上共用同一套非跟随链接核验与可续做删除日志，无需 Windows 独占删除句柄或 Linux UID 0 特权维护身份。Linux 隔离任务的工作目录仍由 `RootlessTasks` 确认容器退出后按签名回执回收。自动回收失败保留结果登记和下次重试时间，离线计划失败保留原目录与清单。

bash、文档操作与解析在任务容器中运行。镜像需要预先具备 bash、Python 所需系统库、字体、LibreOffice 等实际使用的能力；环境准备是管理操作。容器禁止网络、使用只读根文件系统、移除 capabilities，限制为 128 个 PID、1 GiB 内存和 2 CPU；来源、资料索引和解释器环境只读，只有本任务 `work` 可写。`PI_USER_TMP` 指向本任务工作目录，其他已封存任务的产物通过只读快照读取。管理端签名登记的 results 任务也可在 codemode 仍执行时提供只读快照，供后续子调用读取；results 任务不允许启动容器。其他活动工作任务不进入快照。管理根即使被列入额外只读目录，也不向 read/write/edit 工具开放。导出的产物拒绝链接、FIFO 和其他特殊文件。超过输入限制或隔离依赖失败时调用报错。

管理端持久保存任务 ID、随机身份、daemon/镜像身份、挂载清单和阶段，确认容器及全部写者退出后才允许按登记 ID 回收。管理根的统一路径校验同时用于文件工具、文档加工与解析，在复制、哈希和命中解析缓存之前执行；workspace 内的管理目录及其符号链接别名也拒绝读取。未确认创建、状态损坏、命名实体替换、设备变化等情况保留目录与回执。仍被历史或待交付内容引用的产物不回收；完成回收的回执保留用于重复调用和重启恢复。旧共享目录无法证明父目录受保护、写者已退出时，在递归删除之前保留整个目录，并将逻辑过期和待物理回收分开记录。

删除 scratch 或任务目录前，管理端先撤销已登记的容器 ID，并向同一 daemon 确认该 ID 已不存在。无法确认时保留工作目录和 stopping 回执。未确认创建的任务按名称跟踪，只有创建结果明确后才能进入回收。

并发初始化复用同一次检查，失败后可重新检查根目录、管理身份、daemon 和固定镜像。任务分配先登记 allocating 状态，完成后进入 active；失败回执保存最后完成步骤，存储恢复后补写尚未保存的检查点。回收根据任务状态、实体和归属记录判断，无法核对的条目保留并报告原因。

可选验收使用 `MIXIN_REAL_TASKS=1 MIXIN_TASK_TEST_IMAGE=sha256:<完整镜像 ID> bun run test tests/ops/real-rootless-tasks.test.ts`，仅在无真实服务的 Linux 测试环境运行，使用已有镜像和合成数据；不自动安装 Docker、拉取镜像或更改现有服务。

隔离文档环境使用镜像内预先锁定的 `/app/.venv/bin/python`，不会在宿主共享文档环境按需安装依赖；现有 Dockerfile 会准备此环境及 Office 能力。管理端需要在本机 Linux 上以 rootless daemon 的身份运行；原生模式的 `BOT_DOCUMENT_ENV` 仍用于原生文档环境。成功文档任务在写者退出后回收 `.work`，产物与报告按引用/保留期稍后回收。可用现有文档集成入口加 `BOT_TASK_IMAGE`、独立 `BOT_TASK_CONTROL_ROOT` 和 `--root <合成目录>` 验证新模式。

常规测试里的 Docker 都是桩。真实 Docker 的部署和升级由可选测试 [real-docker.test.ts](../tests/ops/real-docker.test.ts) 验证，**只能在没有真实服务的 Linux 测试机**（WSL 发行版或虚拟机）上运行：`MIXIN_REAL_DOCKER=1 bun run test tests/ops/real-docker.test.ts`。测试用合成数据，只清理挂载源在其目录下的容器和本次测试项目的镜像，发现其他 `mixin-bot*` 容器时拒绝运行；失败或设置 `MIXIN_REAL_DOCKER_KEEP=1` 时保留现场。SELinux 强制模式尚未验证。

其他可选测试只在设置对应变量时运行，CI 不运行，都用合成数据：

| 测试 | 变量 | 主机要求 |
| --- | --- | --- |
| [real-docker.test.ts](../tests/ops/real-docker.test.ts) | `MIXIN_REAL_DOCKER=1`；`MIXIN_REAL_DOCKER_LAYOUTS=default,external` 选共享资料布局；`MIXIN_REAL_DOCKER_CONSOLE=1` 另跑控制台后台任务一组；`MIXIN_REAL_DOCKER_PLATFORM_HOST` 指定 rootless 容器访问本机假平台的地址 | 同上 |
| [real-rootless-tasks.test.ts](../tests/ops/real-rootless-tasks.test.ts) | `MIXIN_REAL_TASKS=1`、`MIXIN_TASK_TEST_IMAGE` | 见上文任务隔离 |
| [core-real-docker.test.ts](../tests/ops/core-real-docker.test.ts)、[core-real-input.test.ts](../tests/ops/core-real-input.test.ts) | `MIXIN_CORE_DOCKER=1`、`MIXIN_CORE_DOCKER_IMAGE=sha256:<已拉取的镜像 ID>` | Linux；root 用 `DOCKER_HOST=unix:///var/run/docker.sock`，或 UID 1002 用 `unix:///run/user/1002/docker.sock`；不能设 `DOCKER_CONTEXT` |

### 文档回归

真实文件回归使用单独的测试 venv，不修改共享文档环境或启动机器人。项目根目录的 PowerShell 示例：

```powershell
$env:UV_PROJECT_ENVIRONMENT = (Join-Path $PWD 'tmp/document-validation/group/venv')
uv sync --locked --no-dev --no-install-project
if ($LASTEXITCODE -ne 0) { throw 'uv sync failed' }
bun src/agent/document-manifest.ts . $env:UV_PROJECT_ENVIRONMENT
bun tests/helpers/document-work-integration.ts $env:UV_PROJECT_ENVIRONMENT --office
bun tests/helpers/document-durable-integration.ts $env:UV_PROJECT_ENVIRONMENT --office
bun tests/helpers/document-office-integration.ts $env:UV_PROJECT_ENVIRONMENT
Remove-Item Env:UV_PROJECT_ENVIRONMENT
```

`--office` 要求可运行的 LibreOffice 并检查 Word/PPT 转 PDF；省略时仍验证 PDF 预览。产物和报告保留在 `tmp/document-validation/run-*` 供人工检查版式；自动检查验证文件结构和执行结果。`document-durable-integration.ts` 用合成模型经 Durable 引擎和群注册表走同样的场景（并行比对资料、按新内容挑选 PPT 页、修改 Word 直到预览并读图），产物在 `tmp/document-validation/durable-*`。`document-office-integration.ts` 同样需要 LibreOffice，在长数据目录和哈希命名的空间目录下渲染，并检查两名成员同时转换各用各的 profile、取消后 LibreOffice 进程退出且临时目录删除、之前的产物仍可经受控 read 读取；产物在 `tmp/document-validation/office-*`。

## 数据版本与升级

程序版本取自 `package.json`（0.1.3），数据格式 `DATA_VERSION` 为 1，构建为 Git 提交，三者都由 [version.ts](../src/core/version.ts) 读出；`/health` 报告 `appVersion` 与 `build`。正式程序只支持当前配置和数据格式，不含历史迁移器、旧字段别名或跨代重置，规则见[版本与数据格式](data-migrations.md)。`ops/tools/data-current.ts` 负责按部署记录判断新装或升级、当前格式验证（含统计 schema 1）与发布提交，只在提交时写部署记录，回滚恢复发布前的记录。部署记录同时登记数据所属的应用（环境与 AppID 的摘要），预检、验证实例、提交与服务启动共用 `src/core/data-validation.ts` 的校验（应用绑定、资料目录布局、配置、统计）。保存下来的统计账本（schema 1）可恢复到全新部署的空账本，其余没有导入工具。只有不兼容的数据变化才递增 `DATA_VERSION`，并随版本另行提供专门的升级方案。

升级只跟随正式发布，部署和重新部署使用当前检出。控制台和两个平台的 `update` 入口都先执行 `git fetch --prune --no-tags origin '+refs/tags/v*:refs/tags/v*'`，让本地的 `v*` 标签与远端一致，再取最高的 `vX.Y.Z`（每段至多九位数字，不含预发布；选择规则见 [releases.ts](../ops/core/releases.ts) 与 `ops.sh` 的 `latest_release`）。控制台只比较部署记录中的程序版本与最新发布版本：有更高版本才提供升级，界面只显示版本号，执行时仍固定到检查所得的提交。命令行还会检查本地 main：领先于发布（包含它，但不是它）时没有可升级的版本，正好是它时照常交给升级器检查部署记录并重新部署。实际升级仍须通过快进、降级和工作区冲突检查。

main 可以领先于最新发布，推到 main 的提交在打标签之前不会成为升级目标。发布时在 CI 通过的提交上建附注标签 `vX.Y.Z` 并发布 Release，同时把 README 和[部署文档](deployment.md)克隆命令里的版本改成新版本（检查会核对它与 `package.json` 一致）。标签发布后不移动、不删除，修正以下一个修订号发布。升级只快进本地 main，所以每个发布都必须是上一个发布的后代；在其他分支上修复并发布的，要合回 main。

七个直接 Pi 依赖（含 `pi-schema`）精确锁为 1.10.0，内部包使用官方精确依赖和 Bun 锁文件，不重复设置 Pi overrides，也不打补丁。请求门（[door.ts](../src/durable/door.ts)）按官方随每次生成与压缩请求传入的 `sessionId`（会话的 `pi.provider`）找到会话和成员：映射只取成员目录、会话身份与 `pi.provider` 三者一致的已提交数据，空间开启时在恢复调度前载入，新建成员会话提交后登记，遇到未知 `sessionId` 重读一次，仍未知或被两个会话占用则不发送；分叉不继承身份，没有发送资格；辅助模型的分类与生图请求也会由门透传该已验证的 `sessionId`。门在最后一次同步检查（取消、关闭、总时限、待执行控制命令）之后直接交给 provider，中间没有 await；凭证解析等异步步骤都在检查之前。门本身不写记录，用量由 Durable 记入 `pi.usage`。升级 Pi 时需要重新验证 `sessionId` 仍随生成与压缩请求传入，以及取消、恢复语义。

会话库只接受 Durable SQLite schema 3：`src/durable/schema-gate.ts` 在官方打开（会自动升级旧 schema）之前只读核对，服务、离线维护和诊断快照共用。Durable 的退避重试、压缩重试和延迟轮询是 `sleeping` 任务，`src/durable/task-states.ts` 把它列为未完成工作（发现、闲置回收、结果回收和维护预览都据此保护）；看门狗按 `pi.live` 的 retry／deferred 判断，不把它当作模型无进展；它读的是 Session 内存里的进度，流式进度最多晚 `persistWithinMs` 才写入会话库，不影响判断。运行设置显式写明 `afterFailedRun: "keep"`（成员工作者一次只提交一条，失败由服务自己答复）和 `restartLimit` 5：连续因崩溃中断且没有进展的任务到限即结束（工具调用得到错误结果，运行以 `restart_limit` 结束）；模型回答途中服务异常停止算一次失败的尝试，重试用完时运行以 `interrupted` 结束。两种情况 Durable 都报告 `task_interrupted`，写入服务日志并记为关注项；成员收到按 `pi.live.runFailure` 的原因和说明写的失败答复，下一条消息照常处理。按模型的压缩预算作为 Durable 原生 `modelOverrides` 传入，后台阈值按各模型窗口算好显式给出。

修订链有上限：Durable 给每次变更的文档追加一条增量，`checkpointWhen` 决定何时改写基准（同一提交删除这份文档的旧修订，本项目的文档都只保留当前值）。[checkpoint.ts](../src/durable/checkpoint.ts) 让所有机器人文档每 64 条修订写一次基准，读入一份文档最多折叠 64 条。服务和各维护动作能否进行由 [maintenance-state.ts](../src/core/maintenance-state.ts) 只读未完成的配置提交和运维核心记录的顶层状态判断，运维核心和控制台在进程内调用。维护命令的机器结果见 [maintenance-protocol.ts](../ops/lib/maintenance-protocol.ts)：`--json` 一行，只有退出码 0、结果完整且 `outcome` 为 `success` 才算成功；运维核心是否重新启动服务只看之后重读的维护状态。

Codemode 的宿主层负责成员结果目录、合并 store 的总量校验和文件交付；VM、journal、参数解析及 provider 转换使用 Pi 实现。子调用用量由 Durable 在子调用结算时记入 `pi.usage`。
