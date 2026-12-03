<p align="center">
  <img src="docs/assets/xcompiler-icon.png" alt="XCompiler logo" width="128" height="128" />
</p>

<h1 align="center">XCompiler</h1>

<p align="center">
  <strong>AI Software Factory Runtime</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@xcompiler/cli"><img src="https://img.shields.io/npm/v/@xcompiler/cli.svg" alt="npm package" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0 license" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg" alt="Node.js >= 24" /></a>
</p>

**EN** · [简体中文](README.CN.md)

## What XCompiler does

XCompiler is an AI tool for delivering Python and TypeScript projects from natural-language
requirements. It uses an iterative V-model to pair requirements, design, and implementation with
their corresponding tests. Each phase passes automated tests and real-user scenarios before
delivering runnable code, repeatable tests, and traceable acceptance records.

## Install

Requires Node.js 24 or later and Git. Python projects using the local sandbox also require
Python 3.11 or later.

```bash
npm install -g @xcompiler/cli
mkdir xcompiler-quickstart && cd xcompiler-quickstart
cp "$(npm root -g)/@xcompiler/cli/config.example.yaml" config.yaml
cp "$(npm root -g)/@xcompiler/cli/.env.example" .env
```

Set `OPENROUTER_API_KEY` in `.env`, then run `xcompiler doctor`. The starter configuration uses
OpenRouter Free. See the [provider setup guide](docs/openrouter.md) for model selection and
other OpenAI-compatible providers.

## Quick start

Run these commands in the directory you just configured.

```bash
cat > req.md <<'EOF'
Build a Python CLI that reads a CSV file with an amount column and prints the sum of that column.
Include an example CSV file and an automated test.
EOF

xcompiler build -i req.md -o ./csv-summary --yes
xcompiler run ./csv-summary/phasePlan.json
```

The generated project is under `csv-summary/worktrees/master/`. If execution stops, resume it
from the same directory with `xcompiler load ./csv-summary/csv-summary.xc`. Start with
`csv-summary/.xcompiler/audit/summary.md` when investigating a failed run.

## Demo

https://github.com/user-attachments/assets/5c3656f6-051d-43cd-94b0-21e4fe39c305

Try the [DBC-to-Excel example](examples/dbc2excel/topic.md) from the repository with
`xcompiler build -t <topic.md> --yes`.

## Common commands

| Command | When to use it |
| --- | --- |
| `xcompiler build -i <file> --yes` | Build a plan from a requirements file |
| `xcompiler build -t <topic.md> --yes` | Reuse an already clarified topic |
| `xcompiler run <phasePlan.json>` | Execute the current phase |
| `xcompiler load <name.xc>` | Resume the saved project |
| `xcompiler append <name.xc> -i <file> --yes` | Add a requirement to an existing project |
| `xcompiler doctor` | Check the configuration, providers and sandbox |

Run `xcompiler --help` or `xcompiler <command> --help` for options.

## Documentation

- [Deployment](docs/deploy.md) · Source builds, Docker, standalone binaries and troubleshooting
- [Recovery and advanced commands](docs/deploy.md#5-项目恢复与高级命令) · CR workflows and Phase gate corrections
- [V-model workflow and architecture](docs/XCompiler_project_constraints.md) · Execution, ownership and quality gates
- [ACP editor integration](docs/acp.md) · Connect an editor to XCompiler
- [Agent Skills](docs/agent_skills.md), [Plugin API](docs/plugin_api.md) and [versioning](docs/versioning.md)

## License

[Apache License 2.0](LICENSE) © 2026 The XCompiler Authors. See [NOTICE](NOTICE).
