# Evolith 插件统一测试

安装、升级和打包均不会自动执行测试。没有 preinstall/install/postinstall/prepare 等测试钩子，仅手动调用入口时运行。

## 一条命令

仓库根目录执行：

```sh
npm ci --ignore-scripts
npm test
```

默认依次执行：

| 阶段 | 源码 | 内容 |
|---|---|---|
| 语法 | `scripts/run-tests.mjs` | 主入口、前后端JS、统一运行器和测试代码的语法检查 |
| 插件单元 | `test/*.test.js` | 会话授权、隐私开关、连接设置、后台队列、重试、工具公共轨迹、控件、管理页面及测试报告失败判定 |
| 当前内核 | `test/evolith-runtime.test.js`、`test/evolith-window.test.js`、`test/verified-memory.test.js` | 运行时、窗口裁剪、记忆标记与 ID 解析在已安装 Desktop 内核上再验证 |
| BizAgent集成 | `tests/integration/bizagent/run.mjs` | 第22题固定轨迹，真实 AgentLoop / Session / ToolRuntime / TokenMeter / 插件，记忆开关、窗口、状态、接口错误、后台阻塞、前端隐藏 |

每个阶段均保留日志；某阶段失败后继续收集独立阶段的结果，最后整体返回非零退出码。子进程有超时上限，超时会终止并按失败记录。测试结果缺失、空测试或不一致的统计不会作为通过。

## 结果

终端会显示通过/失败数量与完整报告路径。

- `test-results/index.html`：最新一次报告入口。
- `test-results/latest.json`：最新一次结果指针。
- `test-results/<时间戳>/report.json`：机器可读的分阶段结果、计数、版本、耗时。
- 同目录的 `*.log`：各阶段标准输出和报错。
- 同目录的 `bizagent/`：独立集成检查、两种模式的逐轮状态、完整事件及独立HTML。

生成报告由 `.gitignore` 排除。测试代码和合成fixture属于源码；npm发布白名单不包含测试、脚本、fixture、报告或node_modules。

## 环境

- 开发依赖由仓库 `package-lock.json` 固定；建议 Node 24。
- macOS优先使用 `/Applications/DSH Desktop.app` 的运行时及内核，不启动/重启用户应用。
- 无 Desktop 环境时设置 `DSH_TEST_NODE` 为 Node 可执行文件，`DSH_KERNEL_ROOT` 为完整 DSH 内核的 `node_modules`。普通 Node 无法直接加载 Electron ASAR，不能只指定 ASAR 路径而不使用相应运行时。
- 原生测试使用 DSH 自带的版本检查器验证最低版本和后续预发布版。回放同时支持旧版会话接口和 0.3.0-rc.2 的独立会话存储、数据服务及工具注册表。请使用同一内核版本的组件。
- `DSH_TEST_RESULTS` 可指定统一报告根目录。
- `DSH_JSDOM_ENTRY` 可显式指定DOM检查依赖；默认使用本仓库的jsdom。
- `npm run test:unit` 和 `npm run test:bizagent` 是显式部分运行，HTML/JSON/终端会标明哪些阶段未执行，不能视为完整检查通过。

## 测试范围

[BizAgent样例说明](integration/bizagent/README.md)。它包含46轮用户请求、121次固定Actor响应、209次工具调用。末尾无Actor响应的模拟器终止致谢不计入回放轮数。

模型和Memory接口使用本地替身，业务工具返回固定历史结果：无真实模型token开销、无生产Memory请求、无金融系统写入。原轨迹通过不代表重新执行了正式评分。前端覆盖DOM/CSS隐藏，不覆盖完整Electron窗口状态同步、全部Desktop插件组合、远端弱监督/BM25/writer或原生自动压缩。本脚本仅覆盖插件仓库；服务端Python/SDK测试仍由各自工程管理。

新增真实内核验证：Actor 调用记忆标记工具，保存实际注入内容及来源，并在关闭 Evolith 后检查工具撤下。

记忆 ID 回归覆盖原始 ID、误带 `Memory ` 标签、完整 `[Memory ID]` 标题、首尾空格、精确 ID 优先、未知及跨会话 ID 拒绝、继承记忆和最新已注入版本。v2 第一轮测试连接注入、原生 Session 事件、工具调用与记录保存；原生 AgentLoop 回放分别执行原始 ID、带标签和带括号的工具参数。这些参数来自确定性测试替身，不代表已跑真实模型端到端验收。

0.19.8 同时检查模型实际收到 `[Memory id:ID]` 标题，工具接受纯 ID，并容错处理完整新标题、`Memory id:ID`、`id:ID`。旧标题保持可读；新旧标题混合时仍解析到同一 ID 的最新实际注入版本。

不存在的 ID 还会经过真实 AgentLoop / ToolRuntime 验证：返回 `recorded:false`、工具结果 `isError:false`、本地日志留存、没有虚假记忆记录、最终回答和轮次正常完成。保存失败、授权关闭、跨会话调用和日志组件失败也验证为跳过标记，不抛出工具异常；跳过记录不会自动打开侧栏。

本地诊断界面将两种已知 ResizeObserver 布局通知单独标注，仍完整保留通知与其他错误。测试验证事件采集和显示分类，没有复现用户完整 Electron 页面中的布局循环，也不宣称修复了客户端布局循环。

跨轮摘要回归使用真实 DSH Session，覆盖跨界保留、全部轮次过期后的裁剪、嵌套摘要、重开会话、分支继承、来源区间与非消息元数据、旧裁剪标记、未知来源、系统指令保护及原生压缩回退。v1/v2 运行时同时验证保留摘要后仍能注入新记忆。
