# dsh-skydive

DeepSeek Harness 的实时桌面助手插件。用文字或录音提出操作，核对预览后，让 DSH 操作真实 macOS 应用。项目独立开发，与 OpenAI、DeepSeek 无官方关联。

**要控制自己的 Mac，请运行 `npm run mac`。** 打开终端显示的地址，看到「控制我的 Mac」和「已连接 macOS · 辅助功能已启用」才表示已经连到真实应用。「桌面实验室」对应独立的演练入口。

[真机实测](docs/results.md) · [技术方案](docs/design.md) · [验收计划](docs/validation.md)

## 控制我的 Mac

首次使用需在项目根目录安装依赖。推荐 Node.js 24.24。下例面向 Apple Silicon Mac，单独安装 DSH 0.3.0-rc.2，不会覆盖系统命令或原有 DSH 配置。已有兼容 CLI 可指定绝对路径 `DSH_BIN` 并跳过第二步。

```sh
npm ci --ignore-scripts
npm run setup:mac
npm run probe:cua
```

在「系统设置 → 隐私与安全性 → 辅助功能」为安装脚本所列的官方 DSH Computer Use.app 授权。辅助功能是持续的系统权限，完成后也可在此撤销。检查结果中 `accessibility` 应为 `true`，`sessionLocked` 应为 `false`。无需开启屏幕录制。

```sh
npm run mac
```

使用[千问 AI 平台](https://platform.qianwenai.com/home/api-keys)按量付费密钥。可在终端静默输入，或设置 `DASHSCOPE_API_KEY` 环境变量。每次指令独立建连，可能产生推理费用。只用本地规则和文字时，改用 `npm run mac:local`。

1. 打开终端的新地址，每个实例只支持一个活动标签页。输入指令，或点击「语音」，等出现「录音中」后说话，点击「结束并识别」。
2. 核对目标和动作后，点「确认在 Mac 上执行」。第一次访问某应用时还会询问是否仅在本次会话允许。点击和滚动需要先读取界面定位目标，可能在预览前出现权限询问。
3. 在控制页按 Esc 可取消尚未完成的请求，已经派发的输入无法撤回。修改指令会废弃旧预览。关闭服务用 Ctrl+C。

| 试说或输入 | 行为 |
| --- | --- |
| `打开日历` | 切换应用并确认进程已运行 |
| `用计算器算 123 × 789` | 使用系统计算器基本模式，清除当前算式，按键运算后核对算式和显示值 |
| `新建文稿：周四交付` | 在文本编辑中新建一个空白文稿，核对窗口和原值后输入，读回验证，不触发保存 |
| `在日历点击今天` | 按完整标题匹配唯一可操作的按钮，再次确认窗口和界面没有变化 |
| `在 Safari 向下滚动` | 对唯一可见目标窗口做一次有限滚动 |

目前每轮支持一种操作。计算器支持两个最多六位的非负整数和四则运算。点击、滚动会区分已派发和已核验。窗口不唯一、涉及密码控件或对话框、目标界面变化时会拒绝操作。应用范围见页面和[本地目录](src/mac-actions.ts)。有些应用只支持打开。权限、运行时或设备不满足条件时会停止，不会自动降级为模拟执行。

真实 Mac 模式仅将主动提交的指令或录音发送到千问，不上传屏幕、无障碍树或已有文稿。DSH 在本机读取应用控件，运行期间可能将操作记录保存在临时配置中。不要将本机端口转发给其他人。当前尚无连续桌面视频输入、物理键鼠全局抢占或任意应用的全自动操作。

## 可选的离线演练

在仓库根目录运行。开发工具需要 Node.js 22.19+，推荐 24.24。下列命令不会调用外部模型。

```sh
npm ci --ignore-scripts
npm run demo
npm run lab
```

打开终端打印的本机地址。依次点 **123 × 456**、**改成 123 × 789**，最后点 **确认写入**。结果应为 `97047`。切换到草稿框，点“周三”后按 Esc，原来的确认按钮应失效。停止服务用 Ctrl+C。

## 其他启动方式

在 Apple Silicon Mac 上执行下面的命令。首次安装需要约 1 GB 的本地运行时空间，另有下载缓存。

```sh
npm run setup:mac
npm run dsh
```

启动器在 `.local/` 内使用 Node 24.24.0 和 DSH 0.3.0-rc.2。它创建临时的 `skydive` 配置，挂载 Cordis 插件，退出时清理。已有兼容的 DSH 时也可以设置 `DSH_BIN` 为 CLI 的绝对路径，跳过 `setup:mac`。不会覆盖原来的 `dsh` 或修改用户的默认配置。

| 启动方式 | 操作目标 | 适用情况 |
| --- | --- | --- |
| `npm run mac` / `npm run mac:local` | 真实 macOS 应用 | 千问语音或本地文本规则 |
| `npm run lab` | 当前 Node 进程的模拟窗口 | 不安装 DSH，快速检查页面和调度 |
| `npm run dsh` | 经 MCP 访问独立 DSH 运行时的模拟窗口 | 验证真实插件加载和跨进程执行 |
| `npm run voice` | 同上，并在终端静默读取密钥 | 用千问的文字、声音和合成图片测试工具调用 |
| `SKYDIVE_NATIVE=1 npm run dsh` | 专用 macOS 测试应用的 A 窗口 | 可选实验，先完成原生模式准备 |

## 沙箱语音与合成画面

使用[千问 AI 平台](https://platform.qianwenai.com/home/api-keys)的按量付费密钥。接口固定为[官方实时 WebSocket](https://platform.qianwenai.com/docs/api-reference/real-time-multimodal/websocket-access)，模型为 `qwen3.8-omni-flash-realtime`。本版没有配置其他渠道或代转服务。

1. 执行 `npm run voice`，在终端提示处输入密钥。也可由本机密钥管理工具提供 `DASHSCOPE_API_KEY` 环境变量。不要把密钥写进源码、浏览器、命令行参数或问题报告。
2. 打开终端打印的本机页面。`npm run voice` 会预选“千问实时”，只在提交指令或点击语音后连接千问。普通演示默认选“本地解析”。每次提交都会按供应商规则消耗额度。
3. 点击“语音”，待显示“录音中”后说“计算一百二十三乘以七百八十九”，再点“结束并识别”。单轮录音最长 30 秒。取消录音按 Esc。
4. 试用看图时，输入框填入 `123 × 789`，勾选“语音中附上算式卡片”，说“请计算图里的算式”。浏览器只根据数字和乘号绘制合成卡片，录音期间约每秒发送一帧。不会捕获真实桌面。
5. 检查预览再确认。改口时重新提交完整指令，每一轮拥有独立连接。先前的模型回复和确认不会自动沿用。预览有效期 30 秒。

页面只监听 `127.0.0.1`，限单个连接。不要将端口转发给其他人。停止并退出服务可清除本次进程中的密钥。上游服务有自己的数据处理规则，请只用测试内容。

## 专用测试窗口（与真实应用入口分开）

仅限 macOS。在原生模式中，DSH 会向系统申请与应用交互的能力。只有用户能决定是否给予官方助手辅助功能权限。查看 `npm run setup:mac` 打印的助手路径，用 `npm run probe:cua` 检查状态。当前操作不需要屏幕录制。

```sh
npm run lab:build
open ".local/Skydive Lab.app"
SKYDIVE_NATIVE=1 npm run dsh
```

保持测试窗口 A、B 可见。操作前还会出现 DSH 的应用授权询问，仅在目标是 Skydive Lab 时同意。程序按窗口名称、控件标识和原值校验，只允许对 A 的测试字段执行 `setValue`。B 用作对照。无权限、目标不唯一、窗口不可用或读回不一致时停止，结果未知时需人工核对。没有通用任意应用控制、全局键鼠监听或系统级撤销能力。原生读写的实测状态见[记录](docs/results.md)。

## 开发与验证

| 命令 | 范围 |
| --- | --- |
| `npm run check` | 类型检查、本地 WebSocket 与交互测试、构建，不需要密钥 |
| `npm run test:dsh` | 启动真实 DSH 配置，经过网页协议测试两类操作，禁用云端和物理桌面 |
| `npm run probe:cua` | 检查 MCP、固定程序、重置、系统授权标志和计算器发现 |
| `npm run demo -- --sandbox` | CLI 以 DSH 沙箱演示改口和迟到确认 |
| `npm run prepare:samples` | 用 macOS Tingting、FFmpeg 和 Swift 生成测试语音及算式卡片 |
| `npm run test:live` | 使用环境密钥发送两段合成语音到千问，验证旧确认被拒和 DSH 只写一次 |
| `npm run probe:qwen -- --pcm .local/frame.pcm --jpeg .local/calc.jpg` | 用环境密钥发送一段语音和图片，检查工具参数 |
| `npm run probe:qwen -- --pcm .local/calc.pcm --vad` | 用环境密钥测试服务器语音活动检测 |
| `python3 experiments/cua-bridge/verify.py` | 可选旧版 Desktop 0.2.2-rc.3 桥接实验，独立于新版 MCP |

CLI 的 PCM 文件应为 16 kHz 单声道、16 位小端裸音频，最长 28 秒。CLI 默认只在模拟目标自动确认。真实窗口每次写入都要求人工确认。测试音视频、密钥和临时配置不随仓库分发。
