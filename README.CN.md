<p align="center">
  <img src="docs/assets/xcompiler-icon.png" alt="XCompiler logo" width="128" height="128" />
</p>

<h1 align="center">XCompiler</h1>

<p align="center">
  <strong>AI 软件工厂运行时</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@xcompiler/cli"><img src="https://img.shields.io/npm/v/@xcompiler/cli.svg" alt="npm package" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 license" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg" alt="Node.js >= 24" /></a>
</p>

[EN](README.md) · **简体中文**

## XCompiler 能做什么

XCompiler 是一款 AI 工程交付工具，支持从自然语言需求构建 Python 和 TypeScript 工程。它采用迭代式 V 模型，将需求、设计和实现与对应的测试配对。验证发现问题时，流程回到相关环节修正并复测。每个阶段通过自动化测试和真实用户场景验收后，交付可运行的代码、可复跑的测试和可追溯的验收记录。

![XCompiler 迭代式 V 模型流程](docs/assets/iterative-v-model-pipeline.svg)

## 演示视频

https://github.com/user-attachments/assets/5c3656f6-051d-43cd-94b0-21e4fe39c305

想复现演示中的 DBC 转 Excel，可以下载 [已澄清的需求样例](examples/dbc2excel/topic.md)，然后用
`xcompiler build -t <topic.md> --yes` 构建计划。

## 安装

需要 Node.js 24 或更高版本和 Git。使用本地沙盒运行 Python 工程时，还需要 Python 3.11 或更高版本。

```bash
npm install -g @xcompiler/cli
mkdir xcompiler-quickstart && cd xcompiler-quickstart
xcompiler config init
xcompiler doctor
```

向导会配置第一个 Provider 并将它分配给默认模型池。API Key 可以在终端隐藏输入并保存到本地 `.env`，也可以引用已有环境变量。
之后用 `xcompiler config edit` 修改配置。更多模型和服务选项见 [模型配置指南](docs/openrouter.md)。

## 快速开始

在刚才配置好的目录执行以下命令。

```bash
cat > req.md <<'EOF'
实现一个 Python 命令行工具，读取含 amount 列的 CSV 文件并输出该列的总和。
提供一个 CSV 样例和一个自动化测试。
EOF

xcompiler build -i req.md -o ./csv-summary --yes
xcompiler run ./csv-summary/phasePlan.json
```

生成的工程位于 `csv-summary/worktrees/master/`。运行中断后，在同一目录执行
`xcompiler load ./csv-summary/csv-summary.xc` 即可续跑。排查失败时先看
`csv-summary/.xcompiler/audit/summary.md`。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `xcompiler build -i <file> --yes` | 从需求文件生成计划 |
| `xcompiler build -t <topic.md> --yes` | 复用已澄清的需求 |
| `xcompiler run <phasePlan.json>` | 执行当前阶段 |
| `xcompiler load <name.xc>` | 恢复已保存的工程 |
| `xcompiler append <name.xc> -i <file> --yes` | 给已有工程追加需求 |
| `xcompiler config init` / `config edit` | 交互式创建或编辑本地配置 |
| `xcompiler doctor` | 检查配置、模型服务和沙盒 |

用 `xcompiler --help` 查看所有命令，用 `xcompiler <命令> --help` 查看参数。

## 文档

- [部署指南](docs/deploy.md) · 源码安装、Docker、单文件程序和常见问题
- [项目恢复与高级命令](docs/deploy.md#5-项目恢复与高级命令) · CR 操作与 Phase 门禁修订
- [V 模型与系统架构](docs/XCompiler_project_constraints.md) · 执行流程、职责归属和质量门禁
- [ACP 编辑器集成](docs/acp.md) · 在编辑器内使用 XCompiler
- [Agent Skills](docs/agent_skills.md)、[Plugin API](docs/plugin_api.md)和[版本管理](docs/versioning.md)

## 许可证

[Apache License 2.0](LICENSE) © 2026 The XCompiler Authors。详见 [NOTICE](NOTICE)。
