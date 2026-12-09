# CoNest (共栖) 文档导航

仓库根目录仅保留 [README.md](../README.md)（项目总览）与 [AGENTS.md](../AGENTS.md)（工程规约与 AI 开发宪法）；其余文档按用途归类如下：

## 1. 当前架构与重构推进（维护者优先看）
- [现状诊断与目标架构蓝图](architecture-diagnosis.md) — 后端耦合实测、重复实现盘点与 4 层微内核/切片目标架构
- [分阶段重构与问题追踪清单](refactor-backlog.md) — Stage 1–4 逐条可勾选的问题台账与验收标准
- [Vue 3 前端接管边界与接口约定](vue-frontend-boundary.md) — `app/web/` 隔离、Vite HMR/CSP、类型化 IPC 与流式协议约定

## 2. 使用与接入指南（`docs/guides/`）
- [使用说明](guides/使用说明.md) — 启动方式、日常试跑、评审与交付说明
- [模型接入说明](guides/模型接入说明.md) — OpenAI 兼容模型配置与注意事项
- [安全模式](guides/安全模式.md) — 触发条件、只读保护与恢复流程
- [版本与打包约定](guides/版本与打包约定.md) — 版本规范与当前打包预检说明
- [插件接口契约（PLUGIN-API）](guides/PLUGIN-API.md) — 插件清单、能力声明与运行接口
- [插件防护](guides/插件防护.md) — 插件权限边界与安全约束

## 3. 核心机制与演练规格（`docs/specs/`）
- [家庭核心状态](specs/家庭核心状态.md) — 客厅与同住状态模型
- [离家与回家](specs/离家与回家.md) — 离线日常演进与时间推进规格
- [核心回合接口](specs/核心回合接口.md) — 桌面与 CLI 统一回合提交、幂等与回读接口
- [本机共享演练](specs/本机共享演练.md) — 单写者条件下桌面 + CLI 本机共享配对协议
- [记忆召回演练](specs/记忆召回演练.md) — 经典分词与本机语义向量混合召回对照
- [记忆核心修复](specs/记忆核心修复.md) — 历史记忆与顺序修复机制

## 4. 历史版本与阶段归档（`docs/archive/`）
- [变更清单 0.27.0](archive/变更清单-0.27.0.md)
- [冻结声明（FREEZE）](archive/FREEZE.md)
- [共栖评审验收表](archive/共栖评审验收表.md)
- [自用核心验收（2026-11-27）](archive/自用核心验收-20261127.md)
- [核心迭代与框架评估](archive/核心迭代与框架评估.md)
- [早期长期路线图](archive/长期路线图.md)
