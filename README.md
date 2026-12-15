# dsh-skydive

为 DeepSeek Harness（DSH）设计的实时桌面助手插件。用户选中一个窗口，用语音或文字描述操作，随时可以改口、暂停或接管。

**项目阶段为方案评审和离线验证。** 目前有可复跑的接口测试，尚无可安装的插件。项目独立开发，与 OpenAI 和 DeepSeek 无官方关联。

[技术方案](docs/design.md) · [验证计划与验收标准](docs/validation.md) · [离线测试](experiments/cua-bridge/bridge.test.mjs)

## 第一个场景

在两个打开的草稿窗口中，用户只授权窗口 A。用户先说“填周三”，随后改口“改成周四”。即使旧的模型回复或审批更晚到达，也只能将新内容填进 A。窗口 B 保持原样。操作结束后助手读回并核对字段值。

优先解决三个问题。

- 在 DSH 内持续接收语音和目标窗口信息，控制台显示共享范围。
- 用 DSH 自带的 Computer Use 操作控件，保留应用授权。
- 在本机拦截迟到、重复和已经失效的动作。

## 复跑离线实验

需要 macOS、Python 3、Node.js 22+，以及安装在默认路径的 DeepSeek Harness Desktop。已验证的 Desktop 版本为 `0.2.2-rc.3`。

```sh
python3 experiments/cua-bridge/verify.py
```

脚本从本机应用包读取 CUA 桥接模块及 Zod，在临时目录运行 6 项测试。它使用模拟桌面，不打开麦克风、不操作真实窗口，也不需要模型密钥。其他版本的包结构可能不同。仓库不分发 DSH 应用代码与二进制文件。

下一步按[实机验证计划](docs/validation.md#p0)检查独立 CUA 服务、授权链路和实时模型的工具调用时机。
