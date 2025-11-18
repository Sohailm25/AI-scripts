Taelin AI Scripts
=================

Some AI scripts I use daily.

- `chatsh`: like ChatGPT but in the terminal ([example chat](https://x.com/VictorTaelin/status/1655304645953089538)) ([example coding](https://x.com/VictorTaelin/status/1809290888356729002)) ([example refactor](https://x.com/VictorTaelin/status/1828893898594300220))

- `holefill`: I use it on VIM to fill code snippets

For VIM integration, this is my messy [vimrc](https://github.com/VictorTaelin/OSX/blob/master/vimrc).

This repo in general is kinda gambiarra. Note: currently updating to ts!

## Usage

Just `npm install -g` and run the given command the terminal.

You'll need to add Anthropic/OpenAI/etc. keys to `~/.config`.

### ChatSH local models

- `chatsh l` now targets a local OpenAI-compatible endpoint at `http://127.0.0.1:1234/v1` and uses the default model `glm-4.5-air`. Start your server on that port and just run `chatsh l` (or `bun ChatSH.ts l` within the repo) to talk to it.
- Override the endpoint or token without editing code by exporting `CHATSH_LOCAL_BASE_URL` and/or `CHATSH_LOCAL_TOKEN` before launching ChatSH.
- When the local backend emits `<think>...</think>` blocks, ChatSH renders the inner text dimmed—matching the Anthropic experience—so visible assistant text always starts on a new line after the reasoning trace.
- Streaming output still depends on your server honoring `stream: true`; if it buffers responses, ChatSH will naturally print them once they arrive.

### Heavy Gateway for Make-It-Heavy

- Run `bun HeavyGateway.ts` to expose a lightweight `/v1/chat/completions` proxy on `HEAVY_GATEWAY_PORT` (default `4050`). It forwards requests to `CHATSH_LOCAL_BASE_URL`, injects the correct bearer token, and synthesizes `tool_calls` when the upstream model only emits inline JSON instructions.
- Point Make-It-Heavy's `local.base_url` (or export `MIH_BASE_URL`) to `http://127.0.0.1:4050/v1` so the orchestrator hits the same local LLM while still unlocking microsandbox tool execution.

### MCP tools for ChatSH

- ChatSH now boots a set of Model Context Protocol servers automatically so the main agent can call rich tools even outside the heavy orchestrator.
- Default servers (defined in `chatsh.mcp.json` or `~/.config/chatsh/mcp.json`):
  - `wikipedia-mcp`
  - `npx -y @just-every/mcp-read-website-fast`
- `uv tool run arxiv-mcp-server`
- Edit the JSON config or set `CHATSH_MCP_CONFIG=/path/to/custom.json` to override commands/env vars; ChatSH will start each server via stdio and expose their tools as OpenAI functions.

## Note

Most of this scripts will save a log to `~/.ai`. If you don't want this
behavior, edit the scripts to suit your needs. (TODO: add a proper option.)

## LICENSE

Everything here is MIT-licensed.
