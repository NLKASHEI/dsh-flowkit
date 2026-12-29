# DSH FlowKit

DeepSeek Harness 的智能体工作流增强插件。在 TypeScript PTC 会话里，FlowKit 精简工具说明、按需加载扩展接口，让 Bash 在多次调用之间保留工作目录、变量和函数。执行期间可以查看进度，长任务会收到汇报与验证提醒。

### DSH 兼容性

自 3.0.6 起，根据宿主提供的工具接口选择实现。保留旧版执行器，适配新版 PTC 注册表、工具说明和 `inspect` 输出。在 Windows 上验证了以下组合。

| DSH 内核 | 验证范围 |
| --- | --- |
| 0.2.2-rc.1 | DSH NEXT 2.0.22-next 桌面端、工具执行、文件读写、持久 Bash |
| 0.3.0-rc.5、0.4.0-rc.1 | CLI 安装包、PTC 提示词组装、按需加载、权限限制、原生搜索和长文本预览。自动化测试模拟会话、TypeScript 程序和暂存服务，检查默认工具集、显式加载、字段检索和分页 |

新版通过宿主内部的 `selectBaseRoot` 查询当前会话的工具。若宿主改动注册表，FlowKit 会停止提供无法确认权限的接口。未识别的工具说明保留原文。后续内核可用文末的兼容性测试复核。

**从 DSH Prompt Lean 升级**

3.0.5 起包名改为 `dsh-flowkit`。使用插件管理器时，请先卸载旧包 `dsh-prompt-lean`，再按下方说明安装。手工安装的旧版可用原版或新版的 `node scripts/setup.mjs --remove` 移除。请勿同时启用两版。`/lean` 及其全部子命令仍可用，原有 20 个 `ops_*` 接口保持原名。

## 安装

在 DSH NEXT 的 **设置 → 插件 → 安装** 中选择从 GitHub 或包地址安装。复制下面一行即可，版本固定到 [v3.1.2](https://github.com/NLKASHEI/dsh-flowkit/releases/tag/v3.1.2)。

~~~text
github:NLKASHEI/dsh-flowkit#v3.1.2
~~~

也可粘贴 Git 仓库地址 `https://github.com/NLKASHEI/dsh-flowkit.git#v3.1.2`。如果 GitHub 拉取失败，下载 [可安装的 .tgz 包](https://github.com/NLKASHEI/dsh-flowkit/releases/download/v3.1.2/dsh-flowkit-3.1.2.tgz)，在安装框输入本地文件的绝对路径。不要选择 GitHub 自动生成的源码 ZIP。包内为可直接运行的 JavaScript，没有安装或编译钩子。

- **安装前**，先停用提供同名 `ops_*` 工具的旧插件。若以前用本项目的 setup 脚本安装，请先在原目录运行 `node scripts/setup.mjs --remove`，再改用插件管理器，避免重复注册。
- **安装后**，确认插件已启用，新建 PTC 对话，输入 `/flowkit bash`。正常会显示按需接口数量及 Bash 状态。找不到命令时完全退出并重开桌面端。Windows 需要可用的 Git Bash，其他工具不要求 Bash 常驻。
- **更新或卸载**，在同一插件管理器中操作。使用版本标签安装时，升级请换用新标签。未锁定版本的 `github:NLKASHEI/dsh-flowkit` 跟随默认分支重新安装时的内容。

使用独立 CLI 时，在目标 profile 运行以下命令。示例的 `flowkit-demo` 是独立配置，不会安装进桌面端。详见 [DSH 官方插件打包与安装说明](https://github.com/deepseek-ai/DeepSeek-Harness/blob/master/docs/user/develop/basic/publish.md)。

~~~sh
dsh plugin --profile flowkit-demo add github:NLKASHEI/dsh-flowkit#v3.1.2
~~~

## 日常使用

### 对话操作（3.1.1）

在 DSH 桌面版将鼠标移到已结束的回复下方。复制按钮旁的四个图标依次为重抽、编辑、回退和删除，悬停或用键盘聚焦即可查看说明。没有正文的轮次在底部单独显示操作。确认后会打开新分支，原对话留在侧栏。首轮从原工作区新建会话。分支使用宿主的模型设置，可能与原回复使用的模型不同。

| 操作 | 确认后的变化 |
| --- | --- |
| 重抽 | 从这轮之前重新发送原文。用 ‹ 和 › 切换候选，切换本身不发请求 |
| 编辑 | 预填本人这轮的消息，修改后从同一位置重发 |
| 删除 | 新分支只保留选中轮次之前的对话，磁盘文件保持现状 |
| 回退 | 先预览选中轮次至今的文件清单、操作及字节数。确认后恢复清单中的文件，再切换到该轮之前 |

重抽和编辑仅支持单条纯文字输入。含附件、多人或追加输入的轮次不会自动重发。重发会产生模型调用，也可能重新执行工具。切换对话或候选不会切换磁盘状态。尚有排队消息或正在执行任务时，请等任务结束。

**文件恢复范围**

- 从启用后开始，记录本地工作区中通过 DSH 文件工具写入、修改和删除的普通文件。只处理清单所列路径。Shell、子代理、远程操作、数据库和其他外部副作用不保证可追踪，也不会被逆向执行。
- 预览只显示相对路径、操作及大小，2 分钟内单次确认。发现文件被另行修改、跨轮内容不连续、无写入权限、宿主报告了缺少快照的路径，或快照不完整时会阻止回退。多文件写入中途失败时会尝试逆序恢复已处理的文件。
- 单文件最多 4 MiB，每轮最多 256 个文件。跨会话共保留最近 200 轮、最多 64 MiB 的内存快照。释放会话、重启或超出保留上限后，旧轮次不能回退文件。跳过链接和工作区外路径。已删除文件的父目录需存在，恢复的是文件内容，不含原权限和时间戳。
- 浏览器本地只保存候选的会话标识和轮次，最多 100 组、每组 50 条。快照和确认凭据不写入聊天记录，不暴露给模型工具。

### 工具的默认行为

- 恢复 3.0.6 的按需加载方式。提到日志、文档或多文件任务时，默认工具集保持不变。模型可直接使用宿主工具，也可通过 `ops_load_sdk` 选择扩展。选择在下一步生效，跨轮保留，使用 `/flowkit reset` 清空。
- 旧脚本如果依赖 3.0.7–3.0.9 的自动选择，请在调用前显式加载所需接口。比如先调用 `ops_load_sdk({tools:['logs']})`，下一步再调用 `ops_logs`。字段诊断留在结果中，插件不再为日志筛选和预览重读追加专门的提示。
- 宿主已有开工和阶段进度指引时保留原文，只补充汇报间隔和用户偏好。`/flowkit status` 统计实际专属工具调用，排除加载和状态查询。

### 会话命令

以下命令均可把 `/flowkit` 换成 `/lean`。两个名称共享同一会话的开关、计数和 Bash 环境。

正常对话即可。可以对助手说「用同一个持久 Bash 进入项目目录，激活环境后连续执行测试，最后告诉我失败的项目」。无需手工填写函数参数。

| 命令 | 功能 |
| --- | --- |
| `/flowkit` 或 `/flowkit status` | 看提示词组装前后的字符数、程序执行次数、子调用数、专属工具调用次数、读文件次数和错误结果 |
| `/flowkit bash` | 查看本会话的 Bash 状态和按需接口数量 |
| `/flowkit reset` | 停掉本会话持久 Bash，清空统计、按需接口、结果引用及计划。DSH 管理的暂存文件遵循宿主清理策略。独立的宿主后台作业仍交给 job_kill 管理 |
| `/flowkit examples` | 仅展示适用于当前工具集的 TypeScript 示例 |
| `/flowkit off` 和 `/flowkit on` | 停用或恢复当前代理后续步骤的优化和扩展工具。停用同时清除临时状态 |

首次请求前可能没有统计。计数取自宿主工具结果事件，子调用数量与同时并行的数量含义不同。计数器不保存调用参数或结果。每轮仅在工具步骤之间发送必要提醒，尊重静默与结构化输出。进度栏随会话回放开关，工具开关、临时引用和进程随当前代理结束释放。

## 工作方式

- **看进度**。运行工具时，输入框附近会显示当前活动、脚本组数、已返回的工具数和宿主报错。并行子调用分别计数，脚本外层单列。结束或取消后自动收起。不请求额外模型，不展示命令、文件路径或工具输出。
- **控制范围**。咨询和执行分开处理。对明确的可行性提问，提示模型先只读核查。对同范围重复搜索、大量回传或其他工具失败，每类每轮最多追加一次针对性指引。提示不替代权限控制，需要强制限制写入时请使用宿主的只读模式。
- **核实结果**。提示模型按实际覆盖范围区分语法、行为测试与实际运行。输入 `/flowkit` 可分别查看提醒次数、带可见正文的工具步骤、回传字符数和异常。宿主报错、扩展失败、命令异常分别计数。已返回不代表验证成功。

日常挂载 4 个接口，需要时从 17 个扩展接口中加载。保留宿主的工具注册、文件版本检查、后台作业和审批策略。

原有 20 个 `ops_*` 接口的名称和常用参数沿用 [T-Auto 与贡献者的 DSH OPS](https://github.com/T-Auto/dsh-ops) 0.5.7 版接口约定，便于迁移已有脚本。FlowKit 是独立项目，自行实现工具，无需安装 OPS。随包附上 [OPS 0.5.7 的 MIT 许可](vendor/dsh-ops-LICENSE)。

## 21 个接口

保留 `ops_` 前缀供旧工作流调用。工具的实际可见性取决于当前步骤的工具范围及权限。

| 何时可用 | 名称 | 说明 |
| --- | --- | --- |
| 常驻 | ops_bash | 一次性 Bash、脚本文件、后台任务、会话内持久 Bash |
| 常驻 | ops_inspect_local_file | UTF-8 文本和 16 字节十六进制行，首行 1，兼容 0 |
| 常驻 | ops_status、ops_load_sdk | 查询可用目录，下一步加载 1 至 5 个接口 |
| 按需 | ops_logs | 单个结构化日志的键名预览、等值筛选、字段提取和物理行号 |
| 按需 | ops_glob、ops_grep | 路径筛选、上下文、计数、分页、多行匹配与日志字段筛选 |
| 按需 | ops_read_files、ops_stat、ops_diff | 批量读取、文件版本及文本差异 |
| 按需 | ops_write_file、ops_edit_file、ops_replace | 带版本条件的写入和局部修改、跨文件字面量替换 |
| 按需 | ops_copy、ops_move、ops_remove | 单文件操作，要求匹配源版本，不覆盖目标 |
| 按需 | ops_read_table、ops_read_docx、ops_read_pdf | CSV/TSV、Word 正文与表格、PDF 文字层 |
| 按需 | ops_batch、ops_result | 清单预演和续跑、会话内结果引用与筛选分页 |

### 调用示例

下方片段采用 0.2 的 `return` 写法。0.3 和 0.4 用 `inspect` 展示结果，例如 `inspect(await tools.ops_load_sdk({tools:['grep']}))`。含中途 `return` 的片段可整体放入 `inspect(await (async()=>{ /* 片段 */ })())`。输入 `/flowkit examples` 可查看适合当前会话的示例。

以下片段分属不同的 `run_code` 步骤。每次选择会替换上一批扩展接口。ops_status 的 active 表示本步可用扩展，nextActive 表示下步选择。

~~~ts
return await tools.ops_load_sdk({tools:['stat','read_files','edit_file']})
~~~

下一步可以在一次程序调用里衔接原生和扩展工具。

~~~ts
const path='README.md'
const info=await tools.ops_stat({path})
if (!info.data?.exists) return info
return await tools.ops_edit_file({
  path, expectedRevision:info.data.revision,
  edits:[{oldText:'旧标题',newText:'新标题'}], dryRun:true
})
~~~

持久模式需要在要复用环境的每次调用上显式选择。下面两次调用可以分处多轮。

~~~ts
await tools.ops_bash({description:'初始化项目环境',persistent:true,command:'export DEMO=ready'})
return await tools.ops_bash({description:'核验之前的环境',persistent:true,command:'printf "%s" "$DEMO"'})
~~~

### 筛选日志

已声明 `ops_logs` 时可直接使用，否则用 `ops_load_sdk({tools:['logs']})` 选择，下一步调用。未知字段时先用 `ops_logs({path:'events.ndjson'})` 查看 `data.keys`。已知字段只需一次查询。

~~~ts
inspect(await tools.ops_logs({
  path:'events.ndjson', where:['env=prod','ok=false'], fields:['id','time']
}))
~~~

上例用于 0.3 和 0.4，0.2 可改用 `return await tools.ops_logs(...)`。每次限一个文件。`.jsonl`、`.ndjson` 按 JSON 对象解析，其他文件逐行识别 JSON 对象和空白分隔的键值对。省略 `fields` 时只返回键名和统计。筛选、行号、遗漏与续页规则同下。受限会话中需要原生 `read` 和 `grep` 可用，并遵守扩展工具的限制。

需要正则、目录搜索或手动指定日志格式时使用原有 `ops_grep`，可通过 `ops_load_sdk({tools:['grep']})` 选择。

~~~ts
return await tools.ops_grep({
  path:'events.ndjson', pattern:'.', logFormat:'jsonl',
  where:['env=prod','ok=false'], fields:['id','time','error']
})
~~~

`pattern` 先匹配原行，`where` 按顶层标量的字符串值精确匹配，所有条件须同时满足。选填最多 16 条条件。常规日志查询用 `fields` 选择 1–24 个顶层键。物理行号自动返回，`fields:['line']` 只会选择日志里名为 `line` 的业务字段。键值模式 `logFormat:'kv'` 按空白拆分 `key=value`，不识别带空格的引号值。结果见 `data.items[].line` 和 `fields`。超长项仅显示所选字段的文本预览，带 `truncatedInLine`。匹配正则后无法解析的行计入 `data.invalidRows`，此时 `scanComplete` 为 false。日志模式按物理行扫描，不与跨行、上下文或声明检索混用。

**查看键名**时保留 `path`、`pattern`、`logFormat` 和需要的 `where`，用 `outputMode:'keys'` 替换 `fields`。`data.keys` 列出命中记录中最多 24 个不同顶层键，不返回值。键名超出数量或长度限制时结果为 `partial`，`keysTruncated` 为真。

**核对结果**时查看 `data.nextAction`。只有已扫描的全部命中记录都缺少所选键，才会给出 `empty-fields`。完整扫描后，空字段首屏至多 3 行，无 `where` 且命中超过 100 条的内容首屏至多 12 行（`wide-query`）。更小的 `limit` 仍然生效。需要其余记录时沿用原参数和 `continuation`，修改条件时重新查询。扫描不完整时不会生成游标，须先核对解析失败及遗漏。

### 边界与失败处理

- 默认每次新开 Bash。Windows 调用宿主 PowerShell 工具启动 Git Bash，非交互，不读取登录脚本。用 command 或 script_path 二选一，工作目录基于会话工作区。run_in_background 交给宿主 job_output、job_kill 管理。任务转后台时返回的 jobId 仅表示已启动。默认超时 120 秒，上限 600 秒。graceMs 接受旧参数，实际终止宽限期由宿主或持久进程管理器决定。
- 持久模式使用宿主管理的标准输入输出管道，串行执行，保留 cd、变量和函数。只有显式提供 workdir 才重设目录。每个输出流最多保留 65,536 个字符。超时、中止、权限或工作区发生变化时会清理或重建进程。交互式终端、临时提权、script_path 和宿主后台任务不在持久通道内执行。权限不足时不会自动换通道。
- 新建文件的 expectedRevision 为 absent，已有文件使用最近一次读取的 SHA-256。宿主写入时还核验版本。复制和移动仅支持宿主可无损处理的 UTF-8 文本，检查二进制文件可用 hex。单文件快照上限 16 MiB。PDF 读取前 32 页的文字层，无 OCR。DOCX 仅取正文段落及表格。普通 grep 遵守宿主的忽略规则。多行、日志字段和显式隐藏文件匹配用限时 JavaScript 正则。声明位置识别使用启发式规则。
- 跨文件操作逐个提交。先用 dryRun 或 batch 的 plan 查看范围，再以 resume 和返回的 id 执行计划。run 会立即执行。批处理限工作区内独立路径，禁止穿过链接或覆盖现有目标。中途遇到冲突会停止，已完成项保留。结果不确定时请先核验现场，避免重复执行。
- ops_result 的 put、page、release 只处理当前会话内存对象。每会话最多 64 个引用，总计最多 10 MiB。计划最多保留 16 个。未继承其他插件历史引用、计划或进程。
- 兼容以工具名、主要参数和常用结果字段为目标。返回声明保留常用字段，其余字段按实际结果访问。旧脚本若依赖内部状态、特定错误文本或未公开字段，应先在副本中验证。

## 提示词与开销

保留 DSH 身份、权限、用户自定义段和原生工具。对已知版本的内置说明按完整指纹匹配，合并重复类型，保留原始参数约束和运行时校验。版本或自定义说明不匹配时保留对应原文。审批切换通知只改写已识别的自动通知。主对话中的运行提醒使用带来源标记的上下文，随会话记录保存，不伪造助手回复。工具统计不保存参数、正文或路径。

以下是 DSH NEXT 2.0.22-next 原版 `app.asar` 的离线 PTC 样本。TypeScript 6.0.3 双向检查了工具名、参数和返回类型。

| 工具组合 | 原始 SDK 字符数 | 3.1.0 字符数 |
| --- | ---: | ---: |
| 31 个原生工具 | 50,729 | 23,258 |
| 加 4 个常驻接口 | 53,057 | 25,440 |
| 再加载 5 个扩展 | 56,092 | 27,550 |

同一套 35 个工具在 2.0.1 的声明为 33,077 字符，3.1.0 减少约 23.0%。以上统计仅含 SDK 声明，按 UTF-16 码元计。完整提示词还包含身份、其他插件、任务指引等内容。实际耗时和模型行为随任务、模型与缓存变化。

`scripts/verify-host.mjs` 复测上述三组声明。`scripts/verify-runtime.mjs` 检查审批通知、任务范围、步骤提醒、开关及子代理隔离。通过桌面 Electron 的 Node 模式运行 `test/client.test.mjs` 并将 DSH_TEST_APP 指向应用归档，可验证会话事件、客户端模块与 React 渲染，界面插槽使用模拟环境。

## 任务执行与结果核对

- Windows 上优先使用已声明的原生 `pwsh`。显式 Bash 语法、持久环境仍可用 `ops_bash`。选择由模型决定，插件不会自动改写或重试命令。
- 相关操作可放进同一轮，先验证前置结果。建清单、更新进度尽量与实际工作合并。一份清单至少 60 秒且经过 4 步未更新才提醒一次，约 45 秒的用户可见汇报节奏不变。
- 连续两次同类程序语法错误时，一轮任务内最多提醒一次，检查共有语句、保留字与解构别名。回归测试优先寻找旧版确实失败的反例和相邻边界。
- 超过 8,000 字符的 Node.js 常规 spec 失败报告可显示摘要。只匹配原生 `pwsh` 或 `bash` 运行单条 `node --test` 的完整标准输出，逐项核对失败名称、数量和位置。保留退出码、统计、失败项、原因与断言差异，折叠重复项和堆栈。即使同一步先写文件，也只替换匹配的报告，原始回传存入 DSH 本地暂存区，可按提示分段读取。输入 `/flowkit` 查看摘要次数和节省字符数。
- 其他命令、已有截断、额外错误输出、格式不符、工具报错、权限不足或无法暂存时保留宿主输出。只读预览和测试摘要可一起关闭。

### 源码与日志

- 多份完整源码或项目文档一起读取时，符合条件的回传可保留到 13,000 字符。更长的文本会先核对文件内容和边界，能按整份文件省略时列出编号和恢复行号。普通只读预览仍按 8,000 字符处理。无工具子调用的直接脚本由宿主处理。
- 同一轮重复读取相同内容时最多提醒一次，能续读时给出下一行。仅在内存保留有上限的摘要，写入、命令、失败和预览会清空读取记录。读文件时提醒区分会话目录与单条命令的工作目录。
- 已识别的原生 `read` 声明会标明 2,000 行上限。字节上限可能让读取提前结束，每个文件都从实际返回的末行加一续读。自定义声明保留原文。
- 按需加载的 `ops_grep` 支持按字段筛选 JSONL 和空白分隔的键值日志，保留原文件名和行号。常驻工具仍为 4 个。

### 长任务

- **合并汇报**。长任务先说计划，普通进展约 45 秒合并一次。首次持续 30 秒没有正文，此后间隔 45 秒，在下一次工具步骤前提醒。短时间连发则每分钟最多提醒一次合并。关键阻碍、用户指定的节奏和静默要求优先。模型决定是否写正文，插件不删除消息。
- **核对路径**。文件缺失时提醒核对父目录，若本轮成功结果里有同名项，再给针对性提示。只在本轮内存中比较路径摘要，不自动改路径、拦截或重试。
- **只读预览**。主对话的 `run_code` 只调用支持的只读工具时，超过 8,000 字符的多行纯文本可在工具卡和模型上下文中显示首尾、遗漏行范围与取回方法。全文额外写入 DSH 的本地暂存区，按提示用 `read` 分段读取，沿用宿主权限、行长限制和清理策略。含写入、命令、工具报错、图片、结构化返回或缺少暂存服务时不使用只读预览。测试报告按上文规则处理。
- **核对清单**。已有未完成项且长时间未更新时提醒同步。不自动勾选，不唤醒已结束的任务。输入 `/flowkit` 查看各类提醒、预览次数及节省的字符数。

### 命令执行

- `ops_bash` 只接受 Bash。发现明显混入的 PowerShell 条件块、赋值或常见命令时，在执行前提示改用 `pwsh` 或改写语法。命令前半段也不会运行。不会自动改用其他工具重试。该检查仅针对 command，不解析脚本文件或任意嵌套语法。
- 某些启动程序会传入临时 Git 配置，宿主可能过滤掉键名，只剩计数和配置值。一次性 Bash、脚本及持久 Bash 启动时，若计数为正且第一个键缺失，清除子进程内残缺的配置组。保留完整配置、会话后续导出和磁盘上的 Git 设置。
- 插件不拦截宿主原生 `pwsh`。若它报告 `missing config key GIT_CONFIG_KEY_0`，从系统开始菜单重新启动 DSH，避免继承外部启动器临时传入的配置。

## 版本与发布

版本号固定三段，每段一位数字，逢 9 进位。例如 `3.0.9 → 3.1.0`、`3.9.9 → 4.0.0`。在源码目录运行 `npm run bump` 更新包版本和安装示例。此命令不提交、不打标签、不上传。

## 本地开发和旧版手工安装

手工方式只用于本地开发和已有的手工安装。不要和插件管理器重复注册。需要 Node.js 24 或更新版本。当前桌面版自带所需宿主服务和 XML 库。在项目目录运行以下命令。

~~~powershell
node scripts/setup.mjs --install
node scripts/setup.mjs --status
~~~

默认使用当前用户的 `.dsh/profiles/desktop`，也识别 DSH_HOME。可追加 `--profile="已有配置目录"`。安装器只在 cordis.patch.yml 写入受管配置块，将版本和备份放在 `local-plugins/dsh-flowkit`。备份可能含个人配置，不应随项目分发。安装不修改主程序。

currentSource 表示已安装源码和路径匹配。lastLiveHost 表示仍在运行的进程曾加载该版本。确认扩展功能还可查看 `/flowkit bash`。宿主可能缓存旧模块，升级时可先完全退出 DSH，再运行安装命令并重开。

可追加 `--no-compat` 关闭 21 个扩展接口，用 `--no-budget` 关闭只读预览与测试摘要，或用 `--no-flow`、`--no-compact`、`--no-approval`、`--no-progress` 分别关闭操作指引、类型复用、审批文案和进度指引。重复安装以本次所选参数为准。运行 `node scripts/setup.mjs --remove` 撤销注册，保留备份和版本目录。

## 验证和维护

- 新版内核测试使用 `DSH_TEST_APP` 指向装有 `@deepseek-ai/dsh` 的项目根目录，运行 `node --expose-internals scripts/verify-modern.mjs`。追加 `.tgz` 路径会先用 DSH 在临时配置下安装并加载该包。仓库的 [兼容性检查](https://github.com/NLKASHEI/dsh-flowkit/actions/workflows/compatibility.yml) 在主分支推送时分别检查 npm 的 `latest` 和 `next`，也可手动运行。
- `node scripts/benchmark.mjs <@deepseek-ai目录>` 对同一套宿主声明分别预热，测 1,000 次空缓存与 10,000 次重复组装，输出中位数和 p95。只计组装回调，排除宿主启动、SDK 生成和模型响应。
- `scripts/verify-bundle.mjs` 从临时 profile 通过宿主解析安装包。参数为应用根目录和测试 profile 目录。
- `node --test` 运行独立回归测试。设置 DSH_TEST_HOST 为宿主应用根目录后可验证 DOCX 对接。读取 app.asar 时请使用对应的 Electron Node 环境。
- `scripts/verify-tools.mjs` 通过 DSH_TEST_APP 指定应用根目录。使用真实 Cordis、工具执行器、文件系统和临时工作区，模拟会话和模型发出的程序，检查接口按需加载、文件条件写入、审批拒绝、Bash 和重置。
- `scripts/verify-host.mjs` 接受 @deepseek-ai 目录和 typescript.js 路径。verify-io.mjs 与 verify-pipeline.mjs 接受 @deepseek-ai 目录。verify-persistent.mjs 还需要 Bash 的绝对路径。verify-runtime.mjs 使用 DSH_TEST_APP，设置 DSH_TEST_PATCH 可验证本插件的已安装项。
- src 按提示词、宿主适配、Shell、文件、搜索、文档和批处理分开。PDF.js 只在读取 PDF 时由工作线程加载，来源和许可见 [vendor/unpdf](vendor/unpdf/README.md)。
