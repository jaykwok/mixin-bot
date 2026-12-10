# 运行设置与可选工具

[返回开发指南](development.md) · [部署与配置](deployment.md) · [运维手册](operations.md)

机器人使用 Pi Durable 1.9.0。手工修改本页配置前先停止服务，保存后重新启动，启动时会校验配置。模型选择也可通过控制台「模型」页修改；辅助模型和 MCP 在该页显示配置状态，具体字段按下文填写。未配置的辅助模型和 MCP 工具不注册。

## 主模型与全局设置

所有成员会话共用一个主模型。控制台「模型 → 全局模型设置」使用 Pi 原生字段；手工配置的定义见 [Pi Settings](https://docs.pi.dev/latest/settings) 和 [Models Configuration](https://docs.pi.dev/latest/models-configuration)。本项目锁定 Pi 1.9.0，升级 Pi 时以安装版本的 schema 校验为准。

| 设置 | 保存位置 | 生效规则 |
| --- | --- | --- |
| 内置服务商凭据 | `data/runtime/pi/auth.json`（权限 `0600`） | 保存内置服务商 API 密钥（支持直接 Key、`$ENV_VAR`、`${ENV_VAR}` 或 `!command`）与官方 OAuth 令牌；建议通过控制台「模型」页或 `bun run configure` 管理，保存、登录或移除后立即写入（只读离线校验与内置目录读取不执行 `!command`） |
| 自定义服务商与凭据 | `data/config/models.json` 的 `providers.<provider>` | 声明自定义网关的协议、端点、`apiKey` 和模型列表 |
| 主模型 | `data/runtime/pi/settings.json` 的 `defaultProvider`、`defaultModel` | 所有成员共用 |
| 思考强度 | 同文件的 `defaultThinkingLevel` | `off / minimal / low / medium / high / xhigh / max`；默认 `medium`，运行时按模型能力调整 |
| 模型单独的思考强度 | 同文件的 `modelThinkingLevels["provider/modelId"]` | 优先于默认值；控制台保存当前模型时移除此模型的覆盖，使用所选默认强度 |
| 上下文上限 | `data/config/models.json` 中的 `contextWindow` | 按模型保存，决定上下文容量和自动压缩预算 |
| 最大输出 | 同一模型的 `maxTokens` | 单次生成的输出上限，Pi 可按剩余上下文进一步缩小；不是回答的目标长度 |

内置服务商的 API 密钥和 OAuth 令牌统一存放在 `data/runtime/pi/auth.json`（通过控制台或 `bun run configure` 管理，不要再把内置服务商的 `apiKey` 手工写入 `data/config/models.json`）。`data/config/models.json` 用于手工配置自定义服务商网关及可选的内置模型覆盖（`modelOverrides`）。自定义网关示例：

```json
{
  "providers": {
    "my-gateway": {
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MY_GATEWAY_API_KEY",
      "models": [
        { "id": "your-model-id", "contextWindow": 64000, "maxTokens": 4096 }
      ]
    }
  }
}
```

Pi 没有统一的全局上下文长度字段。内置模型如需覆盖上限，在 `providers.<provider>.modelOverrides.<modelId>` 中仅填写 `contextWindow`、`maxTokens`（无需写 `apiKey`）；自定义模型写在 `providers.<provider>.models[]` 的对应模型里。控制台留空会删除对应数值，内置模型恢复目录值，自定义模型使用 Pi 默认的 128000 上下文、16384 最大输出。数值是正整数 token，最大输出不得大于上下文；应按服务商实际能力填写，改大配置不会提高模型本身的容量。切换主模型时读取新模型的配置；辅助模型保留自己的定义。

自动压缩仍由下面的 `settings.json.durable.compaction` 管理；Pi CLI 的顶层 `compaction` 不是机器人的运行策略入口。

## 原生运行设置

`data/runtime/pi/settings.json` 使用 `format: 1`；模型选择字段 `defaultProvider / defaultModel / defaultThinkingLevel / modelThinkingLevels` 由 Pi 管理。以下是默认运行策略，可省略使用默认值：

```json
{
  "format": 1,
  "durable": {
    "retry": { "enabled": true, "maxRetries": 3, "baseDelayMs": 1000, "maxAgentDelayMs": 5000 },
    "stream": { "timeoutMs": 120000, "maxRetries": 0, "maxRetryDelayMs": 5000 },
    "compaction": { "enabled": true, "reserveTokens": 16384, "keepRecentTokens": 20000 },
    "progress": { "partialIntervalMs": 100, "outputIntervalMs": 20, "persistWithinMs": 1000 },
    "contextRetentionMs": 600000
  }
}
```

`retry.maxRetries` 是第一次之外的重试次数，最多 10；`stream.maxRetries` 必须为 0，使每次重试都由 Durable 重新发起并再次经过请求门。`timeoutMs` 是每次请求的期限，范围 1–600,000 毫秒；它不是用户消息的总处理期限。取消与未处理的控制命令继续阻止后续请求。

`compaction.modelOverrides` 的键为 `provider/modelId`，值只能含 `reserveTokens / keepRecentTokens`。`backgroundTokens` 可选，语义由 Durable 管理。`stream.cacheRetention` 可设 `none / short / long`；未设时沿用 Pi 的 provider 默认和 `PI_CACHE_RETENTION`，环境变量具体优先级由相应 provider 实现。

`progress` 管运行中的进度：`partialIntervalMs` 是模型正在生成的回答两次提交之间的最短间隔，`outputIntervalMs` 是工具运行输出两次提交之间的最短间隔，范围都是 0–10,000 毫秒；服务内的看门狗和 `/status` 立即看到这些进度。`persistWithinMs`（0–60,000 毫秒）是这些进度最迟写入会话库的时间，阶段结束时（模型答完、工具返回）立即写入；服务异常退出时最多丢失这段时间的流式进度，已完成的回答和工具结果不受影响。控制台从会话库读取，运行中的进度最多晚这么久显示。

`contextRetentionMs` 范围 0–600,000 毫秒，是官方任务上下文缓存的闲置保留时间；0 在任务闲置后释放。它减少历史条目读取，但增加内存占用，且不限制活跃成员数量。多成员大历史部署可设 0。运维端通过 `Conversation.context()` 查询历史时仍需读取会话库，不使用任务上下文缓存。

`maxTurns` 为可选字段（整数 1–200，未配置则不限），对应 Pi Durable 的 `AgentState.maxTurns`，限制单次运行最多执行的工具调用轮次；达到上限后运行以 `turn_limit` 结束并提示成员。

## 文档分流与图片生成

可选 `data/config/auxiliary.json`：

```json
{
  "format": 1,
  "classifier": { "provider": "your-provider", "modelId": "your-classifier" },
  "image": { "provider": "your-provider", "modelId": "your-image-model" },
  "maxConcurrent": 2,
  "classifierRetries": 1
}
```

引用必须来自已经配置的官方模型目录，类型分别为 `classifier`、`image`；可只启用其中一种。带图分类还要求模型声明支持图片输入。服务启动时不联网刷新目录（`allowModelNetwork: false`）：依赖动态目录的服务商（如 Radius 的分类与图片模型，Pi 1.9.0 随包目录暂未内嵌其辅助模型条目）须先经配置向导或控制台联网刷新并保存本地目录缓存 `data/runtime/models-store.json`，再在 `auxiliary.json` 中引用。凭证使用该 provider 的官方解析方式，例如 OpenAI classifier 要求 API key；ChatGPT 登录不自动提供这种权限。

`document_route` 返回 `text / ocr / layout` 与置信度，帮助选择文档处理路线；它不执行 OCR，也不替代现有文档工具。`generate_image` 调用官方图片模型（支持可选的 `aspectRatio` 与 `size`，如 `16:9`、`2K`），把生成图片保存在服务私有的 `data/state/artifacts/<空间>/<成员>/codemode/`，返回受控路径、图片块与结构化结果（`savedPaths`、`texts`）。发送图片仍由现有 `send_image` 工具完成。两个辅助工具可直接调用，也可经 codemode 调用；原始 `models` 全局保持关闭。

这些操作会调用外部模型，按 `unsafe` 工具处理：服务恢复时不自动重放，费用以提供方计费为准。分类仅对官方判定的瞬时错误重试，范围 0–3 次；图片生成不自动重试。全服务共享并发上限 1–4，等待队列最多 32，每次模型请求期限两分钟。提供方返回的用量放在工具结果上（分类的多次尝试相加），由 Durable 记到该工具名下，统计按工具分列；经 codemode 调用时只记在子调用上，不重复计入。取消、超时或强杀后没有返回结果的请求不入账，统计里的 token 因此可能少于提供方实际计费。文本输入最多 32,768 字符，参考图片最多四张。

## MCP 外部工具

可选 `data/config/mcp.json`，采用各 MCP 客户端通用的 `mcpServers` 写法：按名称列出服务器，本机程序写 `command`、`args`、`env`，HTTP 服务写 `url`、`headers`、`oauth`。在这之上只接受管理员明确允许的工具：每个服务器必须用 `tools` 列出允许成员调用的工具名，没有列出的不提供给模型。最多启用八个服务器，每个最多 64 个工具。例如：

```json
{
  "mcpServers": {
    "documents": {
      "url": "https://your-server.example/mcp",
      "headers": { "Authorization": "Bearer ${DOCUMENTS_TOKEN}" },
      "description": "产品文档库",
      "tools": ["search_documents"]
    },
    "localdocs": {
      "command": "C:\\Tools\\mcp-server.exe",
      "args": [],
      "env": { "APP_MODE": "readonly" },
      "tools": ["search_documents"]
    }
  }
}
```

两种服务器都可以写的字段：

| 字段 | 说明 |
| --- | --- |
| `tools` | 必填，允许成员调用的工具名 |
| `description` | 一句话说明这个服务器提供什么，模型查找工具时看得到 |
| `timeout` | 一次工具调用的时限，秒，1 到 600；默认 120 |
| `protocol` | 可选，`"auto"`（默认，先握手 `initialize`，服务端拒绝时自动回退到无状态 `2026-07-28`）或 `"2026-07-28"`（直接走 `server/discover` 无状态协议） |
| `enabled` | 写 `false` 保留这一项但不启用 |

服务器名称以小写字母开头，只用小写字母、数字、`_` 和 `-`，最多 32 个字符；两个名称不能只差 `-` 和 `_`。模型看到的工具名是 `mcp__<服务器>__<工具>`，同一服务器的工具归在 `mcp__<服务器>` 下。

**HTTP 服务**：`url` 必须是 HTTPS，本机回环地址可以用 HTTP，不能带账号、口令。`headers` 的每个值都要用 `${变量名}` 引用运行服务时已有的环境变量（可以和固定文字拼在一起，如 `"Bearer ${DOCUMENTS_TOKEN}"`），凭证不写进配置文件；变量没有设置时服务启动失败并指出变量名。调用传递 `X-Mixin-Chat`（`direct` 或 `group`）和 URL 编码的 `X-Mixin-Member`，群聊另带 URL 编码的 `X-Mixin-Group`，单聊不带这个头；管理员配置的同名头会被覆盖。每次使用独立成员会话。外部服务需要自行验证身份和实施数据权限；这些头不能替代外部服务的鉴权。

**本机程序**：`command` 必须是该主机上的绝对路径，参数不经 shell 展开，不接受 `cwd`。子进程只继承必要的 PATH/系统/临时目录变量和显式配置的 `env`（值里可以用 `${变量名}` 引用服务的环境变量），另带 `MIXIN_CHAT_KIND / MIXIN_GROUP_ID / MIXIN_MEMBER_PHONE`（单聊时 `MIXIN_CHAT_KIND` 为 `direct`）；工作目录是成员 tmp。进程监督负责取消、stdin 关闭和父进程死亡后的后代回收。MCP roots 表达共享资料只读与成员 tmp 的使用约定，**不构成 OS 文件系统隔离**；stdio 程序仍具有服务用户权限，只配置可信程序。

**HTTP OAuth**：在服务器上加 `"oauth": { "callbackPort": 43127, "clientId": "registered-client" }`。`callbackPort` 必填，登录时在本机这个端口接收回调，回调地址是 `http://127.0.0.1:<端口>/callback`；省略 `clientId` 时采用官方动态注册流程；保密客户端用 `"clientSecret": "${变量名}"` 引用环境变量；还可以写 `scope`（要申请的权限，空格分隔）和 `clientName`（动态注册时的客户端名称）。日常可用 `bun run mcp status [服务器名]` 查看 HTTP OAuth 授权状态；停机后执行 `bun run mcp login documents` 登录（需要强制重新走浏览器授权或追加权限时可加 `--reauth`、`--scope "<权限列表>"` 或交互输入 `--prompt-scope`），通过 `@earendil-works/pi-mcp/oauth` 官方登录流程按输出链接在浏览器授权；停机后执行 `bun run mcp logout <服务器名>` 可清除已保存的 OAuth 凭据。回调仅监听 `127.0.0.1`；在远程 SSH 或 Docker 等无法自动回调的交互终端（TTY）中，可将浏览器跳转后的完整回调 URL 粘贴回终端完成授权（留空取消）。登录期限两分钟，可取消。凭证按服务器名称和精确 URL 保存在 `data/runtime/mcp/`，运行时通过 `createMcpAuthProvider` 复用单飞刷新并加跨进程文件锁保护刷新令牌轮换；遇到服务端返回 `insufficient_scope` 时会持久化该次权限挑战，供下次 `mcp login` 自动跳过旧令牌刷新并申请增补权限，关机前等待在途刷新落盘；备份应按秘密配置保护。服务启动不自动打开登录流程。

发现只读取工具目录；每次调用重查参数与结果 schema，目录变化会拒绝执行并要求管理员复核重启。MCP 工具默认延迟加载（`deferred: true`），模型既可通过 `tool_search` 按需发现后直接调用，也可在 codemode 脚本中通过 `api()` 发现并编排调用（输入 schema 含非常规属性名的工具仅对 `codemode` 脚本开放，避免直接声明时被严格模型接口整请求拒绝）；运行时使用官方 `toMcpModelContent` 与 `createMcpResultSchema` 处理文本/图片/二进制资源块与结构化结果（声明了 `outputSchema` 的成功响应缺少 `structuredContent` 时报错；二进制资源或全文落盘不完整时结果标记 `isError: true` 并附带 `saveErrors`），保持 unsafe、不自动重试、成员身份和取消边界，不能调用 model-only 的 `send_*`。结果文字超过 20 KB 时模型看到开头和结尾，完整文字、图片与二进制资源按成员归属落盘到 `data/state/artifacts/<空间>/<成员>/codemode/`，纳入现有 `/clear` 和保留清理。单条传输最多 8 MiB，活跃会话最多八个。

## 只读历史诊断

```sh
bun run history context <群号>|--direct <成员号码> [条目编号] [--group-id|--storage-segment]
bun run history timings <群号>|--direct <成员号码> [--group-id|--storage-segment]
```

诊断使用数据库的一致只读快照，在快照上打开只读且暂停的 Harness（`readOnly: true`），不创建分叉或模型请求。允许源库正在写 WAL，不写入源会话、配置或费用；SQLite 自身的读锁与共享内存由 SQLite 管理。空间库不超过 256 MiB 时快照放在内存中；更大的空间库用 `VACUUM INTO` 复制到 `data/state/reclamation/snapshots/` 私有目录（与数据在同一卷，不占服务容器的 64 MiB `/tmp`），诊断结束即删除，数据备份不包含该目录。复制需要与空间库相当的空闲磁盘空间。

响应和普通工具使用官方 `durationMs`，任务用 `startedAt / endedAt`；任务跨度包含等待、重试和恢复，单次响应耗时以对应的 `durationMs` 为准。记录缺少耗时字段时返回未知值和缺失数量，不补零。原始历史顺序保持不变；官方请求上下文仅在 system 之前都是 user 消息时把它前移，压缩后的历史仍需按实际上下文判断。
