#!/usr/bin/env bun
// ABOUTME: Bridges Make-It-Heavy to the local LLM endpoint with OpenAI-compatible responses.
// ABOUTME: Provides fallback tool-call extraction when the upstream model omits tool metadata.

import { randomUUID } from 'crypto';

interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: ToolCallFunction;
}

export interface ChatCompletionChoice {
  message: {
    role: string;
    content?: string | null;
    tool_calls?: ToolCall[];
  };
  finish_reason?: string;
  index?: number;
  [key: string]: unknown;
}

export interface ChatCompletionResponse {
  id?: string;
  choices: ChatCompletionChoice[];
  [key: string]: unknown;
}

export function tryExtractToolCall(content: string | null | undefined): ToolCall | null {
  if (!content) {
    return null;
  }
  const trimmed = content.trim();
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    const candidate = JSON.parse(trimmed);
    const toolName = candidate?.tool;
    const args = candidate?.arguments;
    if (typeof toolName !== 'string' || typeof args !== 'object' || args === null) {
      return null;
    }
    return {
      id: `shim_${randomUUID()}`,
      type: 'function',
      function: {
        name: toolName,
        arguments: JSON.stringify(args),
      },
    };
  } catch {
    return null;
  }
}

export function normalizeToolCalls(response: ChatCompletionResponse): ChatCompletionResponse {
  const clone: ChatCompletionResponse =
    typeof structuredClone === 'function'
      ? structuredClone(response)
      : JSON.parse(JSON.stringify(response));
  for (const choice of clone.choices ?? []) {
    const message = choice.message;
    if (!message) {
      continue;
    }
    if (message.tool_calls && message.tool_calls.length > 0) {
      continue;
    }
    const fallback = tryExtractToolCall(typeof message.content === 'string' ? message.content : null);
    if (fallback) {
      message.tool_calls = [fallback];
    }
  }
  return clone;
}

async function proxyChatCompletion(req: Request, upstreamUrl: string, token: string): Promise<Response> {
  const body = await req.json();
  const started = Date.now();
  if (process.env.CHATSH_VERBOSE) {
    console.log(`[heavy-gateway] -> ${body?.model ?? 'unknown model'}`);
  }
  const upstreamResponse = await fetch(upstreamUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  const payload = await upstreamResponse.json();
  const normalized = normalizeToolCalls(payload);
  if (process.env.CHATSH_VERBOSE) {
    if (normalized?.choices?.[0]?.message?.tool_calls?.length) {
      console.log(
        `[heavy-gateway] <- tool_calls=${normalized.choices[0].message.tool_calls.length} (${Date.now() - started}ms)`
      );
    } else {
      console.log(`[heavy-gateway] <- text (${Date.now() - started}ms)`);
    }
  }
  return new Response(JSON.stringify(normalized), {
    status: upstreamResponse.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function startServer() {
  const defaultBase = process.env.CHATSH_LOCAL_BASE_URL ?? 'http://127.0.0.1:1234/v1';
  const base = (process.env.HEAVY_GATEWAY_TARGET ?? defaultBase).replace(/\/$/, '');
  const upstream = `${base}/chat/completions`;
  const token = process.env.HEAVY_GATEWAY_TOKEN ?? process.env.CHATSH_LOCAL_TOKEN ?? 'local-mode';
  const port = Number(process.env.HEAVY_GATEWAY_PORT ?? '4050');

  const bunRuntime: any = (globalThis as any).Bun;
  if (!bunRuntime || typeof bunRuntime.serve !== 'function') {
    throw new Error('HeavyGateway must be executed with Bun');
  }

  const server = bunRuntime.serve({
    port,
    fetch(req: Request) {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/health') {
        return new Response(JSON.stringify({ status: 'ok' }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        return proxyChatCompletion(req, upstream, token);
      }
      return new Response('Not found', { status: 404 });
    },
  });

  if (process.env.CHATSH_VERBOSE) {
    console.log(`heavy-gateway listening on http://localhost:${server.port}`);
  }
}

const shouldAutoStart = Boolean(
  (globalThis as any).Bun &&
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('HeavyGateway'),
);

if (shouldAutoStart) {
  startServer();
}
