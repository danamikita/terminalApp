#!/usr/bin/env node
// MCP server that lets an MCP client (most commonly a `claude` CLI session
// running inside one of this app's own terminal panes) drive Folderminal
// itself: list folders/sessions, type into a terminal session, and
// drive/see an embedded browser session.
//
// This talks to the always-on, localhost-only bridge started by
// electron/mcp-bridge.ts (NOT the opt-in "Web Driver" feature, which is a
// different thing for phone/remote access). The bridge's port + per-launch
// token are discovered from `<configDir>/mcp-bridge.json`, written fresh
// every time the app starts -- so this script has nothing to configure
// itself, as long as Folderminal is running.
//
// Install once, for every `claude` CLI session regardless of which project
// folder it's running in:
//   claude mcp add --scope user folderminal -- node C:\git\terminalApp\scripts\mcp-server.mjs
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const CONFIG_DIR =
  process.env.TERMINALAPP_CONFIG_DIR || path.join(os.homedir(), '.terminalapp');
const BRIDGE_FILE = path.join(CONFIG_DIR, 'mcp-bridge.json');

function readBridgeInfo() {
  try {
    return JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function bridgeFetch(method, urlPath, body) {
  const info = readBridgeInfo();
  if (!info) {
    throw new Error(
      "Folderminal doesn't appear to be running (no mcp-bridge.json found). Start the app first."
    );
  }
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${info.port}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': info.token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(
      `Could not reach Folderminal (${e.message}). It may have been closed and restarted -- try again.`
    );
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Request failed with status ${res.status}`);
  }
  return json;
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function jsonResult(value) {
  return textResult(JSON.stringify(value, null, 2));
}

const server = new McpServer({ name: 'folderminal', version: '1.0.0' });

server.registerTool(
  'list_folders',
  {
    title: 'List folders',
    description:
      'List every folder Folderminal is managing, with their ids, paths, and a summary of their terminal and browser sessions.',
  },
  async () => {
    const { state } = await bridgeFetch('GET', '/state');
    const folders = state.folders.map((f) => ({
      id: f.id,
      name: f.name,
      path: f.path,
      archived: f.archived,
      sessions: f.sessions.map((s) => ({ id: s.id, name: s.name, status: s.status, lastCommand: s.lastCommand })),
      browserSessions: f.browserSessions.map((b) => ({ id: b.id, name: b.name, url: b.url })),
    }));
    return jsonResult(folders);
  }
);

server.registerTool(
  'create_session',
  {
    title: 'Create terminal session',
    description:
      'Starts a new terminal session in the given folder, running `command` in it (an empty command just opens the shell). Returns the new sessionId.',
    inputSchema: {
      folderId: z.string().describe('Folder id, from list_folders'),
      command: z.string().default('').describe('Command line to run, or empty for just a shell'),
      shell: z.enum(['cmd', 'powershell', 'bash']).optional(),
    },
  },
  async ({ folderId, command, shell }) => {
    const res = await bridgeFetch('POST', `/folder/${folderId}/session`, { command, shell });
    return textResult(`Created session ${res.sessionId}`);
  }
);

server.registerTool(
  'send_input',
  {
    title: 'Type into a terminal session',
    description:
      "Types `text` into a terminal session's stdin, as if typed at the keyboard. Appends a carriage return by default so a typed command actually runs -- set pressEnter to false to send raw keystrokes (e.g. Ctrl+C as \\u0003) without one.",
    inputSchema: {
      sessionId: z.string(),
      text: z.string(),
      pressEnter: z.boolean().default(true),
    },
  },
  async ({ sessionId, text, pressEnter }) => {
    await bridgeFetch('POST', `/session/${sessionId}/input`, { data: text + (pressEnter ? '\r' : '') });
    return textResult('Sent.');
  }
);

server.registerTool(
  'read_session_output',
  {
    title: 'Read terminal session output',
    description:
      "Returns a terminal session's scrollback buffer (raw text, including ANSI escape codes) -- what you'd see if you looked at that session's window right now.",
    inputSchema: { sessionId: z.string() },
  },
  async ({ sessionId }) => {
    const res = await bridgeFetch('GET', `/session/${sessionId}/buffer`);
    return textResult(res.buffer || '(empty)');
  }
);

server.registerTool(
  'kill_session',
  {
    title: 'Close a terminal session',
    description: 'Ends a terminal session (kills its shell process).',
    inputSchema: { sessionId: z.string() },
  },
  async ({ sessionId }) => {
    await bridgeFetch('DELETE', `/session/${sessionId}`);
    return textResult('Closed.');
  }
);

server.registerTool(
  'create_browser_session',
  {
    title: 'Open a new Chrome session',
    description:
      'Opens a new embedded Chrome session (a real, navigable browser pane) in the given folder, optionally starting at `url`. Returns the new browserId -- use it with navigate_browser, screenshot_browser, and read_browser_text.',
    inputSchema: {
      folderId: z.string().describe('Folder id, from list_folders'),
      url: z.string().optional().describe('Starting URL; defaults to a blank search page'),
    },
  },
  async ({ folderId, url }) => {
    const res = await bridgeFetch('POST', `/folder/${folderId}/browser`, { url });
    return textResult(`Created browser session ${res.browserId}`);
  }
);

server.registerTool(
  'navigate_browser',
  {
    title: 'Navigate a Chrome session',
    description:
      "Navigates a Chrome session to `url`. Accepts a full URL, a bare host (treated as https://), or plain search text (sent to a web search) -- same as typing into a real address bar.",
    inputSchema: { browserId: z.string(), url: z.string() },
  },
  async ({ browserId, url }) => {
    await bridgeFetch('POST', `/browser/${browserId}/navigate`, { url });
    return textResult('Navigating.');
  }
);

server.registerTool(
  'browser_action',
  {
    title: 'Back/forward/reload/stop a Chrome session',
    description: 'Sends a back, forward, reload, or stop navigation action to a Chrome session.',
    inputSchema: { browserId: z.string(), action: z.enum(['back', 'forward', 'reload', 'stop']) },
  },
  async ({ browserId, action }) => {
    await bridgeFetch('POST', `/browser/${browserId}/nav`, { action });
    return textResult(`Sent ${action}.`);
  }
);

server.registerTool(
  'click_browser',
  {
    title: 'Click in a Chrome session',
    description:
      "Clicks at (x, y) on a Chrome session's page -- the same coordinate space as screenshot_browser's image, so take a screenshot first to find where to click. Use this to focus a field before type_browser, press a button, open a dropdown, check a checkbox, etc.",
    inputSchema: { browserId: z.string(), x: z.number(), y: z.number() },
  },
  async ({ browserId, x, y }) => {
    await bridgeFetch('POST', `/browser/${browserId}/click`, { x, y });
    return textResult(`Clicked (${x}, ${y}).`);
  }
);

server.registerTool(
  'type_browser',
  {
    title: 'Type into a Chrome session',
    description:
      "Types `text` into whatever element is currently focused on a Chrome session's page -- click_browser a field first to focus it. Inserts the text directly rather than simulating keystrokes, so it works reliably against JS-controlled form fields.",
    inputSchema: { browserId: z.string(), text: z.string() },
  },
  async ({ browserId, text }) => {
    await bridgeFetch('POST', `/browser/${browserId}/type`, { text });
    return textResult('Typed.');
  }
);

server.registerTool(
  'key_browser',
  {
    title: 'Press a key in a Chrome session',
    description:
      "Sends a single named key press (e.g. 'Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown') to a Chrome session's page -- for submitting a form, moving to the next field, or dismissing a menu.",
    inputSchema: { browserId: z.string(), key: z.string() },
  },
  async ({ browserId, key }) => {
    await bridgeFetch('POST', `/browser/${browserId}/key`, { key });
    return textResult(`Pressed ${key}.`);
  }
);

server.registerTool(
  'screenshot_browser',
  {
    title: 'See a Chrome session',
    description:
      "Takes a screenshot of what a Chrome session's page currently looks like. Use this to actually see the page -- e.g. to check an OAuth consent screen, read an error message, or confirm a form filled in correctly.",
    inputSchema: { browserId: z.string() },
  },
  async ({ browserId }) => {
    const res = await bridgeFetch('GET', `/browser/${browserId}/screenshot`);
    return { content: [{ type: 'image', data: res.dataBase64, mimeType: 'image/png' }] };
  }
);

server.registerTool(
  'read_browser_text',
  {
    title: 'Read a Chrome session page as text',
    description:
      "Returns a Chrome session's current page as plain text (the page's innerText) -- cheaper than a screenshot when you just need the wording of something (an error message, a confirmation code, a status line).",
    inputSchema: { browserId: z.string() },
  },
  async ({ browserId }) => {
    const res = await bridgeFetch('GET', `/browser/${browserId}/text`);
    return textResult(res.text || '(empty)');
  }
);

server.registerTool(
  'kill_browser_session',
  {
    title: 'Close a Chrome session',
    description: 'Closes an embedded Chrome session.',
    inputSchema: { browserId: z.string() },
  },
  async ({ browserId }) => {
    await bridgeFetch('DELETE', `/browser/${browserId}`);
    return textResult('Closed.');
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
