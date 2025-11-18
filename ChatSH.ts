#!/usr/bin/env bun

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { Command } from 'commander';
import { GenAI, tokenCount, resolveModelSpec } from './GenAI';
import { RepoManager } from './RepoManager';
import { exec, spawn } from 'child_process';
import { promisify } from 'util';
import { parseHeavyCommand, resolveHeavyRepoPath } from './HeavyCommand';
import { MCPManager } from './MCPManager';

const execAsync = promisify(exec);
const quietStartup = process.env.CHATSH_VERBOSE_STARTUP !== '1';

const verboseLog = (...args: Parameters<typeof console.log>) => {
  if (!quietStartup) {
    console.log(...args);
  }
};

/**
 * Escapes special characters in a string for use in a regular expression.
 * @param string The string to escape.
 * @returns The escaped string.
 */
function escapeRegex(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Executes a shell command and returns its output or an error message.
 * @param script The shell script to execute.
 * @returns The command output or error message.
 */
async function executeCommand(script: string): Promise<string> {
  try {
    const { stdout, stderr } = await execAsync(script);
    return stdout + stderr;
  } catch (error) {
    return (error as Error).message;
  }
}

async function commandExists(cmd: string): Promise<boolean> {
  try {
    await execAsync(`command -v ${cmd}`);
    return true;
  } catch {
    return false;
  }
}

async function isMicrosandboxServerRunning(): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`ps -A -o comm | grep -w msbserver || true`);
    return stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .some(line => line === 'msbserver');
  } catch {
    return false;
  }
}

async function ensureMicrosandboxServerLifecycle(): Promise<(() => Promise<void>) | null> {
  const hasMsb = await commandExists('msb');
  if (!hasMsb) {
    console.warn('Microsandbox CLI "msb" not found on PATH; skipping automatic server startup.');
    return null;
  }

  const alreadyRunning = await isMicrosandboxServerRunning();
  if (alreadyRunning) {
    return null;
  }

  verboseLog('\x1b[2m%s\x1b[0m', 'Starting microsandbox server (msb server start --dev --detach)...');
  try {
    await execAsync('msb server start --dev --detach');
  } catch (err) {
    console.warn('Failed to start microsandbox server automatically:', (err as Error).message);
    return null;
  }

  let cleanedUp = false;
  return async () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    verboseLog('\x1b[2m%s\x1b[0m', 'Stopping microsandbox server (msb server stop)...');
    try {
      await execAsync('msb server stop');
    } catch (err) {
      console.warn('Failed to stop microsandbox server automatically:', (err as Error).message);
    }
  };
}

async function isHeavyGatewayResponsive(port: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1000);
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: controller.signal
    });
    clearTimeout(timeout);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForHeavyGateway(port: number, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      if (await isHeavyGatewayResponsive(port)) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Heavy gateway did not become ready in time'));
        return;
      }
      setTimeout(check, 200);
    };
    void check();
  });
}

async function ensureHeavyGatewayLifecycle(): Promise<(() => Promise<void>) | null> {
  const port = Number(process.env.HEAVY_GATEWAY_PORT ?? '4050');
  const alreadyRunning = await isHeavyGatewayResponsive(port);
  if (alreadyRunning) {
    return null;
  }

  const gatewayPath = resolveHeavyGatewayEntry();
  verboseLog('\x1b[2m%s\x1b[0m', `Starting heavy gateway (bun ${gatewayPath})...`);
  const child = spawn('bun', [gatewayPath], {
    stdio: 'inherit',
    env: { ...process.env, HEAVY_GATEWAY_PORT: String(port) },
  });

  try {
    await waitForHeavyGateway(port);
  } catch (err) {
    console.warn('Heavy gateway failed to start:', (err as Error).message);
  }

  let cleaned = false;
  return async () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    child.kill();
  };
}

function resolveHeavyGatewayEntry(): string {
  const jsPath = path.join(__dirname, 'HeavyGateway.js');
  if (fs.existsSync(jsPath)) {
    return jsPath;
  }
  const tsPath = path.join(__dirname, 'HeavyGateway.ts');
  return tsPath;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/:\.\-\+=,@]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function convertChannelCommand(header: string, content: string): string | null {
  if (!content.trim()) {
    return null;
  }
  if (/to=container\.exec/.test(header)) {
    try {
      const parsed = JSON.parse(content);
      if (parsed && Array.isArray(parsed.cmd) && parsed.cmd.length > 0 && parsed.cmd.every((c: unknown) => typeof c === 'string')) {
        return parsed.cmd.map((c: string) => shellQuote(c)).join(' ');
      }
    } catch (err) {
      console.warn('Failed to parse container.exec payload as JSON. Running raw payload instead.');
    }
  }
  return content.trim();
}

interface AutomationCommand {
  script: string;
  label: string;
}

function extractAutomationBlocks(response: string): { cleaned: string; commands: AutomationCommand[] } {
  const commands: AutomationCommand[] = [];
  let cleaned = response ?? '';

  cleaned = cleaned.replace(/<RUN>([\s\S]*?)<\/RUN>/g, (_, script) => {
    const trimmed = script.trim();
    if (trimmed) {
      commands.push({ script: trimmed, label: 'RUN block' });
    }
    return '';
  });

  const channelRegex = /<\|channel\|>commentary([^<]*?)(?:<\|constrain\|>[^<]*?)?<\|message\|>([\s\S]*?)(?=(?:<\|channel\|>|$))/g;
  cleaned = cleaned.replace(channelRegex, (_, headerRaw = '', body = '') => {
    const script = convertChannelCommand(headerRaw.trim(), body.trim());
    if (script) {
      const label = headerRaw.trim() || 'commentary';
      commands.push({ script, label });
    }
    return '';
  });

  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleaned, commands };
}

function summarizeCommand(script: string): string {
  const lines = script
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return '(empty command)';
  }
  const first = lines[0];
  return first.length <= 120 ? first : `${first.slice(0, 117)}...`;
}

async function streamTextOutput(text: string): Promise<void> {
  const chunks = text.match(/.{1,200}(\s|$)/g) ?? [text];
  for (const chunk of chunks) {
    process.stdout.write(chunk);
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
  if (!text.endsWith('\n')) {
    process.stdout.write('\n');
  }
}

async function fetchLocalModelId(preferredModel?: string): Promise<string | null> {
  const baseURL = (process.env.CHATSH_LOCAL_BASE_URL ?? 'http://127.0.0.1:1234/v1').replace(/\/$/, '');
  const token = process.env.CHATSH_LOCAL_TOKEN ?? 'local-mode';
  const url = `${baseURL}/models`;

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      console.warn(`Failed to query local models (${response.status} ${response.statusText}). Falling back to configured model.`);
      return null;
    }
    const payload = await response.json();
    if (!payload || !Array.isArray(payload.data)) {
      console.warn('Local model discovery returned an unexpected response shape.');
      return null;
    }
    const models = payload.data
      .map((entry: any) => (entry && typeof entry.id === 'string' ? entry.id : null))
      .filter((id: string | null): id is string => Boolean(id));
    if (models.length === 0) {
      console.warn('Local model discovery completed but no models were reported.');
      return null;
    }
    if (preferredModel && models.includes(preferredModel)) {
      return preferredModel;
    }
    return models[0];
  } catch (err) {
    console.warn('Unable to fetch local model list:', (err as Error).message);
    return null;
  }
}

/**
 * Generates the system prompt for the AI, including context management instructions only if files are loaded.
 * @param repo The repository manager instance.
 * @param shownChunks Record of chunks to show or hide.
 * @returns The formatted system prompt.
 */
function getSystemPrompt(
  repo: RepoManager,
  shownChunks: Record<string, boolean>,
  options: { enableMicrosandbox?: boolean } = {}
): string {
  const basePrompt = `
This conversation is running inside a terminal session, on ${os.platform()} ${os.release()}.

To better assist the user, you can run bash commands on this computer.

To run a bash command, include a script in your answer, inside <RUN/> tags:

<RUN>
shell_script_here
</RUN>

For example, to create a file, you can write:

<RUN>
cat > hello.ts << EOL
console.log("Hello, world!")
EOL
</RUN>

And to run it, you can write:

<RUN>
bun hello.ts
</RUN>

I will show you the outputs of every command you run.

Note: only include bash commands when explicitly asked. Example:
- "save a demo JS file": use a RUN command to save it to disk
- "show a demo JS function": use normal code blocks, no RUN
- "what colors apples have?": just answer conversationally

IMPORTANT: Be CONCISE and DIRECT in your answers.
Do not add any information beyond what has been explicitly asked.
`.trim();

  const microsandboxPrompt = `
Microsandbox tool access is available because you're using the local model.
- ChatSH auto-manages the sandbox daemon; don't run \`msb server start/stop\` unless the user explicitly asks.
- The CLI lives at ~/tools/microsandbox and is on the PATH as \`msb\`. Only use it when you truly need an isolated sandbox.
- Whenever the user needs sandbox work, include every required step (create files, pull images, run commands, clean up, etc.) inside the same response so they don't have to re-prompt between phases.
- Always wrap sandbox commands inside <RUN> blocks so they execute sequentially.

Typical workflow for Python tasks:
<RUN>
msb pull microsandbox/python
cat > test.py <<'EOF'
# user-requested code
print(3 + 2, 2 + 3)
EOF
msb exe microsandbox/python --volume "$(pwd):/workspace" --workdir /workspace --exec python -- test.py
</RUN>

For ad-hoc interactive work, swap the final line with:
<RUN>
msb exe microsandbox/python --volume "$(pwd):/workspace" --workdir /workspace --exec bash
</RUN>

Keep sandboxes short-lived, capture the stdout/stderr they produce, and summarize the results back to the user in the same answer.
  `.trim();

  const workContext = repo.view(
    Object.fromEntries(
      Object.entries(shownChunks).filter(([_, value]) => value === true)
    ) as Record<string, true>
  );

  const contextInstructions = `
Below is a context of the files I'm working on.

You can issue the following context management commands:

- <SHOW id=XYZ/>: Expands a chunk.
- <HIDE id=XYZ/>: Shortens a chunk.
- <EDIT id=XYZ/>: Removes a chunk.
- <EDIT id=XYZ>new_content</EDIT>: Replaces a chunk's contents.

Include these commands anywhere in your answer to manage your context.

For example, to show chunk id 000005000000, write:

<SHOW id=000005000000/>

The work context is:

${workContext}

Notes:
- Chunks are labelled with a 12-number id.
- Some chunks were shortened with a '...'.
- Expand relevant chunks before refactors.

Important:

When issuing SHOW commands, DON'T issue any other command.
Instead, wait for the next message, for it to take effect.
  `.trim();

  const sections = [basePrompt];

  if (options.enableMicrosandbox) {
    sections.push(microsandboxPrompt);
  }

  if (workContext.trim() !== '') {
    sections.push(contextInstructions);
  }

  return sections.join('\n\n').trim();
}

/**
 * Parses a block ID from a '?' command input.
 * - Empty input after '?' returns null (show full context).
 * - 12-digit input returns as-is (full ID).
 * - Numeric input is multiplied by 1,000,000 and padded to 12 digits (partial ID).
 * - Invalid input returns undefined (error).
 * @param input The user's input string (e.g., '?', '?123', '?123456789012').
 * @returns Parsed block ID, null, or undefined.
 */
function parseBlockId(input: string): string | null | undefined {
  const trimmed = input.replace('?', '').trim();
  if (trimmed === '') {
    return null; // Show full context
  }
  if (/^\d{12}$/.test(trimmed)) {
    return trimmed; // Full ID
  }
  const num = parseFloat(trimmed);
  if (!isNaN(num)) {
    const idNum = Math.floor(num * 1000000);
    return idNum.toString().padStart(12, '0');
  }
  return undefined; // Invalid input
}

/**
 * Extracts the content of a specific block from the full context.
 * @param fullContext The complete context string.
 * @param blockId The 12-digit block ID to extract.
 * @returns The block content or an error message if not found.
 */
function extractBlockContent(fullContext: string, blockId: string): string {
  const blockPattern = new RegExp(`^${blockId}:\\s*\\n[\\s\\S]*?(?=^\\d{12}:|\\z)`, 'm');
  const match = fullContext.match(blockPattern);
  return match ? match[0].trim() : `Block ID ${blockId} not found.`;
}

/**
 * Main application logic, handling user input and AI interactions.
 */
async function main() {
  const startupStart = Date.now();
  const logStartup = (step: string) => {
    if (!quietStartup) {
      const delta = ((Date.now() - startupStart) / 1000).toFixed(2);
      console.log(`\x1b[90m[chatsh] ${step} (+${delta}s)\x1b[0m`);
    }
  };

  const program = new Command();
  program
    .argument('<model>', 'Model shortcode')
    .argument('[path]', 'Repository path', '.')
    .option('-i, --include <patterns>', 'Include patterns', '')
    .option('-e, --exclude <patterns>', 'Exclude patterns', '')
    .parse(process.argv);

  const [model, repoPath = '.'] = program.args;

  // Initialize with no files loaded
  let includePatterns: RegExp[] = [];
  const excludePatterns = program.opts().exclude
    ? program.opts().exclude.split(',').map((p: string) => new RegExp(p))
    : undefined;

  const repo = await RepoManager.load(repoPath, { include: includePatterns, exclude: excludePatterns });
  logStartup('RepoManager loaded');
  const resolvedSpec = resolveModelSpec(model);
  let resolvedModelName = `${resolvedSpec.vendor}:${resolvedSpec.model}:${resolvedSpec.thinking}`;
  let activeLocalModel: string | null = null;
  if (resolvedSpec.vendor === 'local') {
    const discoveredModel = await fetchLocalModelId(resolvedSpec.model);
    if (discoveredModel) {
      resolvedModelName = `local:${discoveredModel}`;
      process.env.CHATSH_LOCAL_MODEL = discoveredModel;
    }
    activeLocalModel = (discoveredModel ?? resolvedSpec.model) || null;
    logStartup('Local model discovery complete');
  }
  const ai = await GenAI(model);
  logStartup('Model client initialized');
  const enableMicrosandbox = resolvedSpec.vendor === 'local';
  let microsandboxCleanup: (() => Promise<void>) | null = null;
  let heavyGatewayCleanup: (() => Promise<void>) | null = null;
  let mcpManager: MCPManager | null = null;
  if (enableMicrosandbox) {
    microsandboxCleanup = await ensureMicrosandboxServerLifecycle();
    logStartup('Microsandbox lifecycle ready');
    heavyGatewayCleanup = await ensureHeavyGatewayLifecycle();
    if (heavyGatewayCleanup) {
      logStartup('Heavy gateway ready');
    }
  }

  mcpManager = await MCPManager.create();
  if (mcpManager && typeof (ai as any).configureTools === 'function') {
    (ai as any).configureTools(mcpManager.getToolDefinitions(), mcpManager.createExecutor());
    logStartup('MCP tools ready');
  }

  let shownChunks: Record<string, boolean> = {};
  let aiCommandOutputs: string[] = [];
  let userCommandOutputs: string[] = [];
  const history: string[] = [];

  const homeDir = process.env.HOME || process.env.USERPROFILE || '';
  const logDir = path.join(homeDir, '.ai', 'chatsh3_history');
  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }
  const timestamp = new Date().toISOString().replace(/:/g, '-');
  const logFile = path.join(logDir, `conversation_${timestamp}.txt`);

  function log(message: string) {
    fs.appendFileSync(logFile, message + '\n', 'utf8');
  }

  const welcomeMessage = 'Welcome to Chat Sohail!';
  console.log(welcomeMessage);
  log(welcomeMessage);
  const modelLine = `Model: ${resolvedModelName}`;
  console.log(modelLine);
  log(modelLine);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '\x1b[1mλ ' // Bold prompt
  });
  let shouldExit = false;
  const GRAY = '\x1b[90m';
  const RESET = '\x1b[0m';
  let lastPrintedResponse: string | null = null;

  const processInput = async (rawLine: string, fromUser: boolean): Promise<void> => {
    let line = fromUser ? rawLine.trim() : rawLine;
    if (fromUser) {
      if (line.startsWith('.')) {
        const ext = line.slice(1).trim();
        if (ext) {
          const includePattern = new RegExp(`.*\\.${escapeRegex(ext)}$`);
          includePatterns = [includePattern];
          shownChunks = {};
          await repo.refresh({ include: includePatterns, exclude: excludePatterns });
          console.log(`Work context updated to include *.${ext} files.`);
          log(`Work context updated to include *.${ext} files.`);
        } else {
          console.log('Invalid extension. Please specify an extension, e.g., ".hs".');
          log('Invalid extension. Please specify an extension, e.g., ".hs".');
        }
        return;
      }

      const heavy = parseHeavyCommand(line);
      if (heavy) {
        console.log('\x1b[2m%s\x1b[0m', `[chatsh] Running Make-It-Heavy prompt: ${heavy.prompt}`);
        const heavyRepo = resolveHeavyRepoPath();
        const heavyCmd = process.env.CHATSH_HEAVY_COMMAND ?? 'uv run heavy_once.py';
        const envParts: string[] = [];
        if (resolvedSpec.vendor === 'local') {
          envParts.push(`MIH_MODE=local`);
          if (process.env.CHATSH_LOCAL_BASE_URL) {
            envParts.push(`MIH_BASE_URL=${shellQuote(process.env.CHATSH_LOCAL_BASE_URL)}`);
          }
          if (process.env.CHATSH_LOCAL_TOKEN) {
            envParts.push(`MIH_API_KEY=${shellQuote(process.env.CHATSH_LOCAL_TOKEN)}`);
          }
          if (activeLocalModel) {
            envParts.push(`MIH_MODEL=${shellQuote(activeLocalModel)}`);
          }
        }
        const envPrefix = envParts.length > 0 ? envParts.join(' ') + ' ' : '';
        const script = `cd ${shellQuote(heavyRepo)} && ${envPrefix}${heavyCmd} --prompt ${shellQuote(heavy.prompt)}`;
        const output = await executeCommand(script);
        console.log(output);
        log(`λ ${line}`);
        log(output);
        return;
      }

      if (line.startsWith('?')) {
        const blockId = parseBlockId(line);
        if (blockId === undefined) {
          console.log('Invalid block ID. Please enter a valid number or exactly 12 digits.');
          log(`λ ${line}\nInvalid block ID. Please enter a valid number or exactly 12 digits.`);
        } else {
          const fullContext = repo.view(
            Object.fromEntries(
              Object.entries(shownChunks).filter(([_, value]) => value === true)
            ) as Record<string, true>
          );
          let displayContext: string;
          if (blockId === null) {
            displayContext = fullContext;
          } else {
            displayContext = extractBlockContent(fullContext, blockId);
          }
          console.log(displayContext);

          const systemPromptTokenCount = tokenCount(
            getSystemPrompt(repo, shownChunks, { enableMicrosandbox })
          );
          const totalChatTokenCount = history.reduce((sum, msg) => sum + tokenCount(msg), 0);
          const totalMessages = history.length;

          console.log('\x1b[33m%s\x1b[0m', `msg_number: ${totalMessages}`);
          console.log('\x1b[33m%s\x1b[0m', `msg_tokens: ${totalChatTokenCount}`);
          console.log('\x1b[33m%s\x1b[0m', `sys_tokens: ${systemPromptTokenCount}`);
          console.log('\x1b[33m%s\x1b[0m', `tot_tokens: ${systemPromptTokenCount + totalChatTokenCount}`);

          log(`λ ${line}`);
          log(displayContext);
          log(`\x1b[33mmsg_number: ${totalMessages}\x1b[0m`);
          log(`\x1b[33mmsg_tokens: ${totalChatTokenCount}\x1b[0m`);
          log(`\x1b[33msys_tokens: ${systemPromptTokenCount}\x1b[0m`);
          log(`\x1b[33mtot_tokens: ${systemPromptTokenCount + totalChatTokenCount}\x1b[0m`);
        }
        return;
      }

      if (line.startsWith('!')) {
        const cmd = line.slice(1).trim();
        const output = await executeCommand(cmd);
        console.log(output);
        log(`λ !${cmd}`);
        log(output);
        userCommandOutputs.push(`!${cmd}\n\\sh\n${output}\n\\\``);
        return;
      }
    }

    const messageParts = [
      ...aiCommandOutputs.map(output => `\\sh\n${output}\n\\\``),
      ...userCommandOutputs,
    ];
    if (line !== '') {
      messageParts.push(line);
    }

    if (messageParts.length === 0) {
      return;
    }

    const fullMessage = messageParts.join('\n');
    log(`${fromUser ? 'λ' : 'λ(auto)'} ${fullMessage}`);
    history.push(fullMessage);

    let response: string;
    const wantStream = !enableMicrosandbox;
    try {
      response = await ai.ask(fullMessage, {
        system: getSystemPrompt(repo, shownChunks, { enableMicrosandbox }),
        stream: wantStream,
        suppressOutput: !wantStream
      }) as string;
    } catch (e) {
      response = "<error>";
    }

    const automation = extractAutomationBlocks(response);
    response = automation.cleaned;

    const trimmedResponse = response.trim();
    if (!wantStream && automation.commands.length === 0 && trimmedResponse !== '') {
      if (trimmedResponse !== lastPrintedResponse) {
        await streamTextOutput(trimmedResponse);
        lastPrintedResponse = trimmedResponse;
      }
    } else if (wantStream && automation.commands.length === 0) {
      lastPrintedResponse = trimmedResponse || null;
    }

    log(response);
    history.push(response);

    const showMatches = [...response.matchAll(/<SHOW id=([0-9]{12})\/>/g)];
    for (const match of showMatches) {
      const id = match[1];
      shownChunks[id] = true;
    }

    const hideMatches = [...response.matchAll(/<HIDE id=([0-9]{12})\/>/g)];
    for (const match of hideMatches) {
      const id = match[1];
      delete shownChunks[id];
    }

    const editMatches = [...response.matchAll(/<EDIT id=([0-9]{12})>(.*?)<\/EDIT>|<EDIT id=([0-9]{12})\/>/gs)];
    const edits: Record<string, string> = {};
    for (const match of editMatches) {
      if (match[1] && match[2] !== undefined) {
        edits[match[1]] = match[2];
      } else if (match[3]) {
        edits[match[3]] = '';
      }
    }
    if (Object.keys(edits).length > 0) {
      await repo.edit(edits);
    }

    aiCommandOutputs = [];
    for (const command of automation.commands) {
      const summary = `${command.label}: ${summarizeCommand(command.script)}`;
      console.log(`${GRAY}▶ Running:${RESET} ${GRAY}${summary}${RESET}`);
      const output = await executeCommand(command.script);
      console.log(`${GRAY}${output.trim()}${RESET}`);
      aiCommandOutputs.push(output);
      log(`Executed command:\n${command.script}\nOutput:\n${output}`);
    }
    userCommandOutputs = [];

    if (automation.commands.length > 0) {
      await processInput('', false);
      aiCommandOutputs = [];
      lastPrintedResponse = null;
      if (fromUser) {
        await repo.refresh({ include: includePatterns, exclude: excludePatterns });
      }
    }

    aiCommandOutputs = [];
  };

  rl.prompt();

  let shuttingDown = false;
  const gracefulShutdown = async (code = 0) => {
    if (shuttingDown) {
      process.exit(code);
      return;
    }
    shuttingDown = true;
    if (mcpManager) {
      try {
        await mcpManager.shutdown();
      } catch (err) {
        console.warn('MCP cleanup failed:', (err as Error).message);
      }
      mcpManager = null;
    }
    if (heavyGatewayCleanup) {
      try {
        await heavyGatewayCleanup();
      } catch (err) {
        console.warn('Heavy gateway cleanup failed:', (err as Error).message);
      }
      heavyGatewayCleanup = null;
    }
    if (microsandboxCleanup) {
      try {
        await microsandboxCleanup();
      } catch (err) {
        console.warn('Microsandbox cleanup failed:', (err as Error).message);
      }
      microsandboxCleanup = null;
    }
    process.exit(code);
  };

  const requestShutdown = () => {
    if (shouldExit) {
      return;
    }
    shouldExit = true;
    rl.close();
  };

  rl.on('SIGINT', requestShutdown);
  process.on('SIGINT', requestShutdown);
  process.on('SIGTERM', requestShutdown);

  rl.on('close', () => {
    void gracefulShutdown(0);
  });

  rl.on('line', async (line) => {
    process.stdout.write("\x1b[0m");
    await processInput(line, true);
    if (!shouldExit) {
      rl.prompt();
    }
  });
}

main();
