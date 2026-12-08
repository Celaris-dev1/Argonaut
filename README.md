# Argonaut

The uncensored coding agent for your terminal, by [Argo](https://argoai.top).

Argonaut reads your code, edits files, runs commands and checks its own work, using open models that don't refuse. It's free to use with an Argo account.

## Install

macOS and Linux:

```sh
curl -fsSL https://argoai.top/argonaut/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://argoai.top/argonaut/install.ps1 | iex
```

## Use

```sh
cd your-project
argonaut
```

The first time, type `/login` and approve the sign-in in your browser. Then ask for what you want built, fixed or explained.

- `/model` picks a model
- `/help` lists every command
- `argonaut run -p "fix the failing test"` runs once without the interface

## Skills

A skill is a folder with a `SKILL.md` (name + description frontmatter, then
instructions). Drop one into `.argonaut/skills/` in your project or the user
skills folder and Argonaut picks it up. Manage them from the terminal:

```sh
argonaut skills list
argonaut skills add ./my-skill
argonaut skills add github:owner/repo
argonaut skills add https://example.com/skills.zip
argonaut skills new my-skill
argonaut skills remove my-skill
argonaut skills path
```

`add` accepts a single skill or a pack of many, installs into the user
skills folder, and never runs install scripts. Argonaut ships with a bundled
security skills pack.

## Models

The free plan includes 16 hosted models, among them Nemotron 3 Ultra Uncensored (the default), Qwen4 35B Abliterated, DeepSeek V4.1 Flash, GLM 5.3 Flash, Mistral Large 4 and MiniMax M3.1 Flash, with 5M tokens a day. Paid Argo plans add Kimi K3.1 Pro, Kimi K3, GLM 5.3 and Qwen 3.8.

You can also bring your own keys for Anthropic, OpenAI, Google, OpenRouter or a local Ollama.

Uncensored models powered by Uncensored Labs.

## Build from source

```sh
bun install
bun run src/cli.ts
bun test
```
