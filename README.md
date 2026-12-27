# DSH Prompt Lean

DeepSeek Harness 的工具提示词精简与工作流插件。适用于 **DSH NEXT 桌面版的 TypeScript PTC 预设**。已在 Windows、DSH NEXT 2.0.22-next（内核 0.2.2-rc.1）和 Git for Windows 上验证。

日常只挂载 4 个接口。需要查文档、处理多个文件或执行批量计划时，助手再从 16 个扩展接口中选择。使用宿主的工具注册、文件版本检查、后台作业和审批策略。按 OPS 0.5.7 公开的接口约定独立实现，无需安装 OPS。

## 安装

在 DSH NEXT 的 **设置 → 插件 → 安装** 中选择从 GitHub 或包地址安装。复制下面一行即可，版本固定到 [v2.0.1](https://github.com/NLKASHEI/dsh-prompt-lean/releases/tag/v2.0.1)。

~~~text
github:NLKASHEI/dsh-prompt-lean#v2.0.1
~~~

也可粘贴 Git 仓库地址 `https://github.com/NLKASHEI/dsh-prompt-lean.git#v2.0.1`。如果 GitHub 拉取失败，下载 [可安装的 .tgz 包](https://github.com/NLKASHEI/dsh-prompt-lean/releases/download/v2.0.1/dsh-prompt-lean-2.0.1.tgz)，在安装框输入本地文件的绝对路径。不要选择 GitHub 自动生成的源码 ZIP。包内为可直接运行的 JavaScript，没有安装或编译钩子。

- **安装前**，先停用提供同名 `ops_*` 工具的旧插件。若以前用本项目的 setup 脚本安装，请先在原目录运行 `node scripts/setup.mjs --remove`，再改用插件管理器，避免重复注册。
- **安装后**，确认插件已启用，新建 PTC 对话，输入 `/lean bash`。正常会显示按需接口数量及 Bash 状态。找不到命令时完全退出并重开桌面端。Windows 需要可用的 Git Bash，其他工具不要求 Bash 常驻。
- **更新或卸载**，在同一插件管理器中操作。使用版本标签安装时，升级请换用新标签。未锁定版本的 `github:NLKASHEI/dsh-prompt-lean` 跟随默认分支重新安装时的内容。

使用独立 CLI 时，在目标 profile 运行以下命令。示例的 `lean-demo` 是独立配置，不会安装进桌面端。详见 [DSH 官方插件打包与安装说明](https://github.com/deepseek-ai/DeepSeek-Harness/blob/master/docs/user/develop/basic/publish.md)。

~~~sh
dsh plugin --profile lean-demo add github:NLKASHEI/dsh-prompt-lean#v2.0.1
~~~

## 日常使用

正常对话即可。可以对助手说「用同一个持久 Bash 进入项目目录，激活环境后连续执行测试，最后告诉我失败的项目」。无需手工填写函数参数。

| 命令 | 功能 |
| --- | --- |
| `/lean` | 看提示词组装前后的字符数、程序执行次数、子调用数、读文件次数和错误结果 |
| `/lean bash` | 查看本会话的 Bash 状态和按需接口数量 |
| `/lean reset` | 停掉本会话持久 Bash，清空按需接口、结果引用及计划。独立的宿主后台作业仍交给 job_kill 管理 |
| `/lean examples` | 仅展示适用于当前工具集的 TypeScript 示例 |
| `/lean off` 和 `/lean on` | 停用或恢复当前代理后续步骤的优化和扩展工具。停用同时清除临时状态 |

首次请求前可能没有统计。计数取自宿主工具结果事件，子调用数量与同时并行的数量含义不同。计数器不保存调用参数或结果。所有开关、临时引用和进程只在当前代理存活期间有效。

## 20 个接口

保留 `ops_` 前缀供旧工作流调用。工具的实际可见性取决于当前步骤的工具范围及权限。

| 何时可用 | 名称 | 说明 |
| --- | --- | --- |
| 常驻 | ops_bash | 一次性 Bash、脚本文件、后台任务、会话内持久 Bash |
| 常驻 | ops_inspect_local_file | UTF-8 文本和 16 字节十六进制行，首行 1，兼容 0 |
| 常驻 | ops_status、ops_load_sdk | 查询可用目录，下一步加载 1 至 5 个接口 |
| 按需 | ops_glob、ops_grep | 路径筛选、上下文、计数、分页和多行匹配 |
| 按需 | ops_read_files、ops_stat、ops_diff | 批量读取、文件版本及文本差异 |
| 按需 | ops_write_file、ops_edit_file、ops_replace | 带版本条件的写入和局部修改、跨文件字面量替换 |
| 按需 | ops_copy、ops_move、ops_remove | 单文件操作，要求匹配源版本，不覆盖目标 |
| 按需 | ops_read_table、ops_read_docx、ops_read_pdf | CSV/TSV、Word 正文与表格、PDF 文字层 |
| 按需 | ops_batch、ops_result | 清单预演和续跑、会话内结果引用与筛选分页 |

### 调用示例

以下是放入不同 `run_code` 步骤的程序片段。每次选择会替换上一批扩展接口，已经开始的步骤继续使用之前的工具快照。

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

### 边界与失败处理

- 默认每次新开 Bash。Windows 调用宿主 PowerShell 工具启动 Git Bash，非交互，不读取登录脚本。用 command 或 script_path 二选一，工作目录基于会话工作区。run_in_background 交给宿主 job_output、job_kill 管理。任务转后台时返回的 jobId 仅表示已启动。默认超时 120 秒，上限 600 秒。graceMs 接受旧参数，实际终止宽限期由宿主或持久进程管理器决定。
- 持久模式使用宿主管理的标准输入输出管道，串行执行，保留 cd、变量和函数。只有显式提供 workdir 才重设目录。每个输出流最多保留 65,536 个字符。超时、中止、权限或工作区发生变化时会清理或重建进程。交互式终端、临时提权、script_path 和宿主后台任务不在持久通道内执行。权限不足时不会自动换通道。
- 新建文件的 expectedRevision 为 absent，已有文件使用最近一次读取的 SHA-256。宿主写入时还核验版本。复制和移动仅支持宿主可无损处理的 UTF-8 文本，检查二进制文件可用 hex。单文件快照上限 16 MiB。PDF 读取前 32 页的文字层，无 OCR。DOCX 仅取正文段落及表格。普通 grep 遵守宿主的忽略规则。多行和显式隐藏文件匹配用限时 JavaScript 正则。声明位置识别使用启发式规则。
- 跨文件操作逐个提交。先用 dryRun 或 batch 的 plan 查看范围，再以 resume 和返回的 id 执行计划。run 会立即执行。批处理限工作区内独立路径，禁止穿过链接或覆盖现有目标。中途遇到冲突会停止，已完成项保留。结果不确定时请先核验现场，避免重复执行。
- ops_result 的 put、page、release 只处理当前会话内存对象。每会话最多 64 个引用，总计最多 10 MiB。计划最多保留 16 个。未继承其他插件历史引用、计划或进程。
- 兼容以工具名、主要参数和常用结果字段为目标。返回声明保留常用字段，其余字段按实际结果访问。旧脚本若依赖内部状态、特定错误文本或未公开字段，应先在副本中验证。

## 提示词与开销

只在发送给模型的文本中合并定时任务、目标和作业的重复返回类型。只有与已知原文匹配的原生工具说明才会重写。用户自定义文字保持原样。已知的审批策略切换通知会说明它仅涉及工具审批。普通主对话另有进度指引，实际发言由模型决定。

原版 DSH NEXT 2.0.22-next 的 19 个工具离线样本，TypeScript 6.0.3 双向检查了重构前后的参数、工具名、调用及返回类型。

| SDK 样本 | 声明字符数 |
| --- | ---: |
| 原生 19 项 | 40,822 |
| 仅精简原生声明 | 21,075 |
| 精简后加 4 个常驻接口 | 23,170 |

常驻增加 2,095 字符，合计比原生样本减少 43.2%。计入样本工具说明、进度和工具流程时，总计从 42,659 降至 25,122 字符，减少约 41.1%。按需加载的工具另计。字符统计不代表完整对话的 token、延迟、费用或成功率。没有调用付费模型。

## 本地开发和旧版手工安装

手工方式只用于本地开发和已有的手工安装。不要和插件管理器重复注册。需要 Node.js 24 或更新版本。当前桌面版自带所需宿主服务和 XML 库。在项目目录运行以下命令。

~~~powershell
node scripts/setup.mjs --install
node scripts/setup.mjs --status
~~~

默认使用当前用户的 `.dsh/profiles/desktop`，也识别 DSH_HOME。可追加 `--profile="已有配置目录"`。安装器只在 cordis.patch.yml 写入受管配置块，将版本和备份放在 `local-plugins/dsh-prompt-lean`。备份可能含个人配置，不应随项目分发。安装不修改主程序。

currentSource 表示已安装源码和路径匹配。lastLiveHost 表示仍在运行的进程曾加载该版本。确认扩展功能还可查看 `/lean bash`。宿主可能缓存旧模块，升级时可先完全退出 DSH，再运行安装命令并重开。

可追加 `--no-compat` 关闭 20 个扩展接口，或用 `--no-flow`、`--no-compact`、`--no-approval`、`--no-progress` 分别关闭操作指引、类型复用、审批文案和进度指引。重复安装以本次所选参数为准。运行 `node scripts/setup.mjs --remove` 撤销注册，保留备份和版本目录。

## 验证和维护

- `node scripts/benchmark.mjs <@deepseek-ai目录>` 对同一套宿主声明分别预热，测 1,000 次空缓存与 10,000 次重复组装，输出中位数和 p95。只计组装回调，排除宿主启动、SDK 生成和模型响应。
- `scripts/verify-bundle.mjs` 从临时 profile 通过宿主解析安装包。参数为应用根目录和测试 profile 目录。
- `node --test` 运行独立回归测试。设置 DSH_TEST_HOST 为宿主应用根目录后可验证 DOCX 对接。读取 app.asar 时请使用对应的 Electron Node 环境。
- `scripts/verify-tools.mjs` 通过 DSH_TEST_APP 指定应用根目录。使用真实 Cordis、工具执行器、文件系统和临时工作区，模拟会话和模型发出的程序，检查接口按需加载、文件条件写入、审批拒绝、Bash 和重置。
- `scripts/verify-host.mjs` 接受 @deepseek-ai 目录和 typescript.js 路径。verify-io.mjs 与 verify-pipeline.mjs 接受 @deepseek-ai 目录。verify-persistent.mjs 还需要 Bash 的绝对路径。verify-runtime.mjs 使用 DSH_TEST_APP，设置 DSH_TEST_PATCH 可验证本插件的已安装项。
- src 按提示词、宿主适配、Shell、文件、搜索、文档和批处理分开。PDF.js 只在读取 PDF 时由工作线程加载，来源和许可见 [vendor/unpdf](vendor/unpdf/README.md)。
