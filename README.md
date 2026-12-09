# LuckySealDice

将新一代 TRPG 骰点机器人核心 **[SealDice (`sealdice-core`)](https://github.com/sealdice/sealdice-core)** 以插件形式接入 **[LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)** 机器人框架，实现账号、消息链路、生命周期、数据目录与 WebUI 的统一管理与调用。

## 项目目标

- **完整兼容海豹生态**：保留 `sealdice-core` 的骰点脚本引擎（`dicescript`）、规则扩展（COC/DND 等）、Goja JS 插件生态、牌堆、帮助文档、人物卡与跑团日志能力。
- **原生融入 LuckyLilliaBot 插件体系**：遵循 `@luckylillia-dev/plugin-sdk` 与 Cordis 生命周期规范，支持 LLBot 多账号（NTQQ / 官方 QQ / Telegram 等）、多实例隔离、插件生效范围控制与 WebUI 一体化管理。
- **低成本跟进上游演进**：尽量降低对 `sealdice-core` 与 `LuckyLilliaBot` 上游的侵入耦合，便于持续升级。

## 技术方案分析

详细的可行性调研、双框架架构剖析与多套可选技术路线对比见：

- [docs/architecture-options.md](./docs/architecture-options.md)

## 当前状态

- [x] 初始化仓库与双框架核心架构调研
- [x] 输出可选技术实现途径与对比分析文档
- [ ] 选定目标技术路线并搭建插件脚手架
- [ ] 完成核心桥接、WebUI 集成与测试验证
