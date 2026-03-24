#!/usr/bin/env bun
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import * as lark from '@larksuiteoapi/node-sdk';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import http from 'http';

// ============================================================================
// Types
// ============================================================================

interface AccessConfig {
  dmPolicy: 'pairing' | 'allowlist' | 'disabled';
  allowFrom: string[];
  groups: Record<string, {
    requireMention: boolean;
    allowFrom: string[];
  }>;
  pending: Record<string, {
    userId: string;
    userName: string;
    chatId: string;
    ts: number;
  }>;
  mentionPatterns: string[];
  ackReaction: string;
  // Persist active chat for permission prompts
  activeChatId?: string;
}

interface FeishuMessageMeta {
  chat_id: string;
  message_id: string;
  user_id: string;
  user_name: string;
  chat_type: 'p2p' | 'group' | undefined;
  ts: string;  // MCP SDK expects string for claude/channel protocol
}

// Permission request tracking
interface PendingPermissionRequest {
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
  chat_id: string;
  message_id?: string;
  ts: number;
}

// Store pending permission requests (request_id -> request info)
const pendingPermissionRequests: Map<string, PendingPermissionRequest> = new Map();

// ============================================================================
// Configuration
// ============================================================================

const STATE_DIR = process.env.FEISHU_STATE_DIR ?? path.join(os.homedir(), '.claude', 'channels', 'feishu');
const ENV_FILE = path.join(STATE_DIR, '.env');

// Load ~/.claude/channels/feishu/.env into process.env. Real env wins.
// Plugin-spawned servers don't get an env block — this is where credentials live.
try {
  // Credentials — lock to owner. No-op on Windows (would need ACLs).
  fs.chmodSync(ENV_FILE, 0o600);
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch {}

const FEISHU_APP_ID = process.env.FEISHU_APP_ID || '';
const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || '';
const FEISHU_ENCRYPT_KEY = process.env.FEISHU_ENCRYPT_KEY || '';
const FEISHU_DOMAIN = process.env.FEISHU_DOMAIN === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu;
const ACCESS_MODE = process.env.FEISHU_ACCESS_MODE || 'dynamic'; // 'dynamic' or 'static'

const ACCESS_FILE = path.join(STATE_DIR, 'access.json');

// ============================================================================
// Access Control
// ============================================================================

function getDefaultAccessConfig(): AccessConfig {
  return {
    dmPolicy: 'pairing',
    allowFrom: [],
    groups: {},
    pending: {},
    mentionPatterns: [],
    ackReaction: '',
    activeChatId: undefined,
  };
}

function loadAccessConfig(): AccessConfig {
  try {
    if (fs.existsSync(ACCESS_FILE)) {
      const content = fs.readFileSync(ACCESS_FILE, 'utf-8');
      return { ...getDefaultAccessConfig(), ...JSON.parse(content) };
    }
  } catch (err) {
    console.error('[Access] Failed to load config:', err);
  }
  return getDefaultAccessConfig();
}

function saveAccessConfig(config: AccessConfig): void {
  const dir = path.dirname(ACCESS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(ACCESS_FILE, JSON.stringify(config, null, 2));
}

function generatePairingCode(): string {
  return crypto.randomBytes(3).toString('hex');
}

function isUserAllowed(config: AccessConfig, userId: string, chatId?: string): boolean {
  // Check DM allowlist
  if (config.allowFrom.includes(userId)) {
    return true;
  }

  // Check group-specific allowlist
  if (chatId && config.groups[chatId]) {
    const groupConfig = config.groups[chatId];
    if (groupConfig.allowFrom.length === 0 || groupConfig.allowFrom.includes(userId)) {
      return true;
    }
  }

  return false;
}

function matchesMentionPattern(text: string, patterns: string[]): boolean {
  const lowerText = text.toLowerCase();
  for (const pattern of patterns) {
    try {
      const regex = new RegExp(pattern, 'i');
      if (regex.test(lowerText)) {
        return true;
      }
    } catch {
      // Invalid regex, skip
    }
  }
  return false;
}

// ============================================================================
// MCP Server Setup
// ============================================================================

const REPLY_TO_FEISHU_TOOL: Tool = {
  name: 'reply_to_feishu',
  description: 'Send a reply message to a Feishu chat. Use this to respond to messages received from Feishu users.',
  inputSchema: {
    type: 'object',
    properties: {
      chat_id: {
        type: 'string',
        description: 'The chat_id from the original message meta.',
      },
      message_id: {
        type: 'string',
        description: 'Optional message_id to reply to (creates a threaded reply).',
      },
      text: {
        type: 'string',
        description: 'The text content to send.',
      },
    },
    required: ['chat_id', 'text'],
  },
};

const REPLY_WITH_REACTION_TOOL: Tool = {
  name: 'reply_with_reaction_feishu',
  description: 'Add a reaction to a Feishu message. Use this to acknowledge receipt of a message.',
  inputSchema: {
    type: 'object',
    properties: {
      chat_id: {
        type: 'string',
        description: 'The chat_id of the message.',
      },
      message_id: {
        type: 'string',
        description: 'The message_id to react to.',
      },
      emoji_type: {
        type: 'string',
        description: 'The emoji type (e.g., "THUMBSUP", "HEART", "OK").',
      },
    },
    required: ['chat_id', 'message_id', 'emoji_type'],
  },
};

const MANAGE_ACCESS_TOOL: Tool = {
  name: 'manage_feishu_access',
  description: 'Manage the Feishu access control list. Use this to approve pairings, add/remove users, or update policies.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'pair', 'deny', 'allow', 'remove', 'policy', 'group_add', 'group_remove', 'set'],
        description: 'The action to perform.',
      },
      code: {
        type: 'string',
        description: 'Pairing code (for pair/deny actions).',
      },
      user_id: {
        type: 'string',
        description: 'User ID (for allow/remove actions).',
      },
      user_name: {
        type: 'string',
        description: 'User name (optional, for allow action).',
      },
      policy: {
        type: 'string',
        enum: ['pairing', 'allowlist', 'disabled'],
        description: 'DM policy (for policy action).',
      },
      chat_id: {
        type: 'string',
        description: 'Group chat ID (for group actions).',
      },
      key: {
        type: 'string',
        description: 'Config key (for set action).',
      },
      value: {
        type: 'string',
        description: 'Config value (for set action).',
      },
    },
    required: ['action'],
  },
};

const mcp = new Server(
  { name: 'feishu', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
        'claude/channel/permission': {},
      },
    },
    instructions: `This is a Feishu (飞书) channel that bridges messages between Claude Code and Feishu.

When you receive a message from Feishu:
1. The message will appear as a notification with meta containing chat_id, message_id, user_id, user_name, and ts.
2. Use the reply_to_feishu tool to respond to the user.
3. You can optionally use reply_with_reaction_feishu to acknowledge receipt.

Access control:
- By default, unknown users trigger a pairing flow.
- Use manage_feishu_access with action "list" to see current state.
- Use action "pair" with a code to approve pending users.
- Use action "allow" with user_id to directly add users.

Important:
- Always include chat_id when replying (from the original message meta).
- For group messages, only respond when mentioned or replied to.`,
  }
);

// ============================================================================
// Permission Relay
// ============================================================================

// Regex to match permission verdict: "yes/no" + 5-letter request_id
// Request ID characters: [a-km-z] (excludes 'l' to avoid confusion with '1')
const PERMISSION_VERDICT_REGEX = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i;

// Schema for permission request notification
// NOTE: Using z.object() directly instead of NotificationSchema.extend()
// This is required for the SDK's getMethodLiteral() to correctly extract the method string
const PermissionRequestNotificationSchema = z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
});

// Handler for permission requests from Claude Code
async function handlePermissionRequest(params: {
  request_id: string;
  tool_name: string;
  description: string;
  input_preview: string;
}): Promise<void> {
  console.error('[Permission] Received permission request:', params.request_id, params.tool_name);

  // Use active chat if available
  const targetChatId = activeChatId;
  console.error('[Permission] Current activeChatId:', targetChatId || '(null)');
  if (!targetChatId) {
    console.error('[Permission] No active chat to send permission request to');
    console.error('[Permission] Please send a message from Feishu first to establish an active chat');
    return;
  }

  const requestId = params.request_id;

  // Format the permission prompt message
  const message = `🔐 权限请求\n\n` +
    `工具: ${params.tool_name}\n` +
    `描述: ${params.description}\n\n` +
    `预览:\n${params.input_preview.substring(0, 500)}${params.input_preview.length > 500 ? '...' : ''}\n\n` +
    `回复 "yes ${requestId}" 允许 或 "no ${requestId}" 拒绝`;

  // Store the pending request
  const pendingRequest: PendingPermissionRequest = {
    request_id: requestId,
    tool_name: params.tool_name,
    description: params.description,
    input_preview: params.input_preview,
    chat_id: targetChatId,
    ts: Date.now(),
  };

  pendingPermissionRequests.set(requestId, pendingRequest);

  // Send permission prompt to Feishu
  try {
    await sendFeishuMessage(targetChatId, message);
    console.error('[Permission] Permission prompt sent to chat:', targetChatId);
  } catch (err) {
    console.error('[Permission] Failed to send permission prompt:', err);
    pendingPermissionRequests.delete(requestId);
  }
}

// Track active chat for permission responses
let activeChatId: string | null = null;

// ============================================================================
// HTTP Server for Permission Hook
// ============================================================================

const PERMISSION_HOOK_PORT = parseInt(process.env.FEISHU_PERMISSION_HOOK_PORT || '34567');

function startPermissionHookServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/permission-request') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
          try {
            const data = JSON.parse(body);
            console.error('[HTTP] Received permission request:', data.request_id, data.tool_name);
            await handlePermissionRequest(data);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            console.error('[HTTP] Failed to handle permission request:', err);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });

    server.listen(PERMISSION_HOOK_PORT, '127.0.0.1', () => {
      console.error(`[HTTP] Permission hook server listening on http://127.0.0.1:${PERMISSION_HOOK_PORT}`);
      resolve();
    });

    server.on('error', (err) => {
      console.error('[HTTP] Server error:', err);
      reject(err);
    });
  });
}

// Process permission verdict from user message
function parsePermissionVerdict(text: string): { behavior: 'allow' | 'deny'; request_id: string } | null {
  const match = text.match(PERMISSION_VERDICT_REGEX);
  if (!match) {
    return null;
  }

  const [, verdict, requestId] = match;
  const behavior = (verdict.toLowerCase() === 'y' || verdict.toLowerCase() === 'yes') ? 'allow' : 'deny';

  return { behavior, request_id: requestId };
}

// ============================================================================
// Feishu Client
// ============================================================================

let feishuClient: lark.Client | null = null;

function getFeishuClient(): lark.Client {
  if (!feishuClient) {
    feishuClient = new lark.Client({
      appId: FEISHU_APP_ID,
      appSecret: FEISHU_APP_SECRET,
      appType: lark.AppType.SelfBuild,
      domain: FEISHU_DOMAIN,
    });
  }
  return feishuClient;
}

async function sendFeishuMessage(chatId: string, text: string, replyToMessageId?: string): Promise<void> {
  const client = getFeishuClient();

  const messageContent: Record<string, unknown> = {
    text: text,
  };

  // For rich text, we could use post content type
  // For now, keeping it simple with text

  try {
    await client.im.message.create({
      params: {
        receive_id_type: 'chat_id',
      },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify(messageContent),
        reply_in_thread: replyToMessageId ? true : undefined,
      },
    });
    console.error('[Feishu] Message sent to chat:', chatId);
  } catch (err) {
    console.error('[Feishu] Failed to send message:', err);
    throw err;
  }
}

async function sendFeishuReaction(chatId: string, messageId: string, emojiType: string): Promise<void> {
  const client = getFeishuClient();

  try {
    await client.im.messageReaction.create({
      path: {
        message_id: messageId,
      },
      data: {
        reaction_type: {
          emoji_type: emojiType,
        },
      },
    });
    console.error('[Feishu] Reaction added:', emojiType);
  } catch (err) {
    console.error('[Feishu] Failed to add reaction:', err);
    throw err;
  }
}

// ============================================================================
// Message Handling
// ============================================================================

async function handleIncomingMessage(data: lark.im.message.receive_v1.Data): Promise<void> {
  console.error('[Feishu] ====== RECEIVED MESSAGE ======');
  console.error('[Feishu] Raw data:', JSON.stringify(data, null, 2).substring(0, 500));

  const message = data.message;
  if (!message) {
    console.error('[Feishu] No message in data');
    return;
  }

  const chatId = message.chat_id || '';
  const messageId = message.message_id || '';
  // sender is at root level of data, not in message
  // sender_id contains open_id, union_id, user_id
  const userId = data.sender?.sender_id?.open_id || '';
  const chatType = message.chat_type;
  const messageType = message.message_type;
  const content = message.content;

  console.error('[Feishu] Parsed: chatId=' + chatId + ', userId=' + userId + ', type=' + messageType);

  // Only handle text messages
  if (messageType !== 'text') {
    console.error('[Feishu] Ignoring non-text message:', messageType);
    return;
  }

  // Parse message content
  let text = '';
  try {
    const contentObj = JSON.parse(content || '{}');
    text = contentObj.text || '';
  } catch {
    console.error('[Feishu] Failed to parse message content');
    return;
  }

  console.error('[Feishu] Message text:', text.substring(0, 100));

  // Skip empty messages
  if (!text.trim()) {
    console.error('[Feishu] Empty message, skipping');
    return;
  }

  // Track active chat for permission prompts (persist to config)
  console.error('[Feishu] Setting activeChatId. Current:', activeChatId, '-> New:', chatId);
  if (activeChatId !== chatId) {
    activeChatId = chatId;
    console.error('[Feishu] Active chat updated to:', chatId);
    // Persist activeChatId to config
    const config = loadAccessConfig();
    console.error('[Feishu] Config activeChatId:', config.activeChatId);
    if (config.activeChatId !== chatId) {
      config.activeChatId = chatId;
      saveAccessConfig(config);
      console.error('[Feishu] Active chat SAVED to config file:', ACCESS_FILE);
    }
  } else {
    console.error('[Feishu] activeChatId unchanged, skipping save');
  }

  // Check if this is a permission verdict response
  const verdict = parsePermissionVerdict(text);
  if (verdict) {
    console.error('[Permission] Parsed verdict:', verdict);

    const pendingRequest = pendingPermissionRequests.get(verdict.request_id);
    if (pendingRequest) {
      // Send verdict to Claude Code
      await mcp.notification({
        method: 'notifications/claude/channel/permission',
        params: {
          request_id: verdict.request_id,
          behavior: verdict.behavior,
        },
      });

      // Remove from pending
      pendingPermissionRequests.delete(verdict.request_id);

      // Confirm to user
      const confirmMsg = verdict.behavior === 'allow'
        ? `✅ 已允许: ${pendingRequest.tool_name}`
        : `❌ 已拒绝: ${pendingRequest.tool_name}`;
      await sendFeishuMessage(chatId, confirmMsg);

      console.error('[Permission] Verdict sent:', verdict.behavior, verdict.request_id);
      return;
    } else {
      // Unknown request ID
      await sendFeishuMessage(chatId, `⚠️ 未知的权限请求ID: ${verdict.request_id}`);
      return;
    }
  }

  // Get sender info
  let userName = userId;
  try {
    const client = getFeishuClient();
    const userRes = await client.contact.v3.user.get({
      path: {
        user_id: userId,
      },
      params: {
        user_id_type: 'open_id',
      },
    });
    if (userRes.data?.user) {
      userName = userRes.data.user.name || userId;
    }
  } catch {
    // Use userId as fallback
  }

  const config = ACCESS_MODE === 'static' ? loadAccessConfig() : loadAccessConfig();

  // Handle group messages
  if (chatType === 'group') {
    const groupConfig = config.groups[chatId];

    // Group not enabled
    if (!groupConfig) {
      console.error('[Feishu] Message from unconfigured group:', chatId);
      return;
    }

    // Check if user is allowed in group
    if (groupConfig.allowFrom.length > 0 && !groupConfig.allowFrom.includes(userId)) {
      console.error('[Feishu] User not allowed in group:', userId);
      return;
    }

    // Check mention requirement
    if (groupConfig.requireMention) {
      const isMentioned = message.mentions && message.mentions.length > 0;
      const matchesPattern = matchesMentionPattern(text, config.mentionPatterns);

      if (!isMentioned && !matchesPattern) {
        console.error('[Feishu] Group message ignored (no mention)');
        return;
      }
    }
  } else {
    // DM handling
    if (config.dmPolicy === 'disabled') {
      return;
    }

    if (!isUserAllowed(config, userId, chatId)) {
      if (config.dmPolicy === 'allowlist') {
        // Silent drop
        return;
      }

      // Pairing mode
      const code = generatePairingCode();
      config.pending[code] = {
        userId,
        userName,
        chatId,
        ts: Date.now(),
      };

      if (ACCESS_MODE === 'dynamic') {
        saveAccessConfig(config);
      }

      // Send pairing message
      await sendFeishuMessage(
        chatId,
        `🔐 请在 Claude Code 中运行以下命令以完成配对：\n\n/feishu:access pair ${code}\n\n配对后即可与 Claude 进行对话。`
      );
      return;
    }
  }

  // Add ack reaction if configured
  if (config.ackReaction) {
    try {
      await sendFeishuReaction(chatId, messageId, config.ackReaction);
    } catch {
      // Ignore reaction errors
    }
  }

  // Push to Claude Code
  const meta: FeishuMessageMeta = {
    chat_id: chatId,
    message_id: messageId,
    user_id: userId,
    user_name: userName,
    chat_type: chatType as 'p2p' | 'group',
    ts: new Date().toISOString(),
  };

  await mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: text,
      meta: meta as unknown as Record<string, unknown>,
    },
  });

  console.error('[Feishu] Message forwarded to Claude Code:', text.substring(0, 50));
}

// ============================================================================
// MCP Tool Handlers
// ============================================================================

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [REPLY_TO_FEISHU_TOOL, REPLY_WITH_REACTION_TOOL, MANAGE_ACCESS_TOOL],
  };
});

mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  switch (name) {
    case 'reply_to_feishu': {
      const { chat_id, message_id, text } = args as {
        chat_id: string;
        message_id?: string;
        text: string;
      };

      try {
        await sendFeishuMessage(chat_id, text, message_id);
        return {
          content: [{ type: 'text', text: 'Message sent successfully' }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Failed to send message: ${err}` }],
          isError: true,
        };
      }
    }

    case 'reply_with_reaction_feishu': {
      const { chat_id, message_id, emoji_type } = args as {
        chat_id: string;
        message_id: string;
        emoji_type: string;
      };

      try {
        await sendFeishuReaction(chat_id, message_id, emoji_type);
        return {
          content: [{ type: 'text', text: 'Reaction added successfully' }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Failed to add reaction: ${err}` }],
          isError: true,
        };
      }
    }

    case 'manage_feishu_access': {
      const actionArgs = args as {
        action: string;
        code?: string;
        user_id?: string;
        user_name?: string;
        policy?: 'pairing' | 'allowlist' | 'disabled';
        chat_id?: string;
        key?: string;
        value?: string;
      };

      const config = loadAccessConfig();

      switch (actionArgs.action) {
        case 'list': {
          let output = '📋 Feishu Access Control Status\n\n';
          output += `DM Policy: ${config.dmPolicy}\n`;
          output += `Allowed Users (${config.allowFrom.length}): ${config.allowFrom.join(', ') || 'none'}\n`;
          output += `Groups (${Object.keys(config.groups).length}): ${Object.keys(config.groups).join(', ') || 'none'}\n`;

          const pendingCodes = Object.entries(config.pending);
          if (pendingCodes.length > 0) {
            output += `\nPending Pairings:\n`;
            for (const [code, info] of pendingCodes) {
              output += `  ${code}: ${info.userName} (${info.userId})\n`;
            }
          }

          return {
            content: [{ type: 'text', text: output }],
          };
        }

        case 'pair': {
          const code = actionArgs.code;
          if (!code || !config.pending[code]) {
            return {
              content: [{ type: 'text', text: 'Invalid or expired pairing code' }],
              isError: true,
            };
          }

          const pending = config.pending[code];
          config.allowFrom.push(pending.userId);
          delete config.pending[code];
          saveAccessConfig(config);

          // Notify the user
          await sendFeishuMessage(pending.chatId, '✅ 配对成功！现在您可以与 Claude 进行对话了。');

          return {
            content: [{ type: 'text', text: `Paired with ${pending.userName} (${pending.userId})` }],
          };
        }

        case 'deny': {
          const code = actionArgs.code;
          if (!code || !config.pending[code]) {
            return {
              content: [{ type: 'text', text: 'Invalid pairing code' }],
              isError: true,
            };
          }

          delete config.pending[code];
          saveAccessConfig(config);

          return {
            content: [{ type: 'text', text: 'Pairing request denied' }],
          };
        }

        case 'allow': {
          const userId = actionArgs.user_id;
          if (!userId) {
            return {
              content: [{ type: 'text', text: 'user_id is required' }],
              isError: true,
            };
          }

          if (!config.allowFrom.includes(userId)) {
            config.allowFrom.push(userId);
            saveAccessConfig(config);
          }

          return {
            content: [{ type: 'text', text: `User ${userId} added to allowlist` }],
          };
        }

        case 'remove': {
          const userId = actionArgs.user_id;
          if (!userId) {
            return {
              content: [{ type: 'text', text: 'user_id is required' }],
              isError: true,
            };
          }

          config.allowFrom = config.allowFrom.filter((id) => id !== userId);
          saveAccessConfig(config);

          return {
            content: [{ type: 'text', text: `User ${userId} removed from allowlist` }],
          };
        }

        case 'policy': {
          const policy = actionArgs.policy;
          if (!policy) {
            return {
              content: [{ type: 'text', text: 'policy is required' }],
              isError: true,
            };
          }

          config.dmPolicy = policy;
          saveAccessConfig(config);

          return {
            content: [{ type: 'text', text: `DM policy set to: ${policy}` }],
          };
        }

        case 'group_add': {
          const chatId = actionArgs.chat_id;
          if (!chatId) {
            return {
              content: [{ type: 'text', text: 'chat_id is required' }],
              isError: true,
            };
          }

          config.groups[chatId] = {
            requireMention: true,
            allowFrom: [],
          };
          saveAccessConfig(config);

          return {
            content: [{ type: 'text', text: `Group ${chatId} enabled with default settings` }],
          };
        }

        case 'group_remove': {
          const chatId = actionArgs.chat_id;
          if (!chatId) {
            return {
              content: [{ type: 'text', text: 'chat_id is required' }],
              isError: true,
            };
          }

          delete config.groups[chatId];
          saveAccessConfig(config);

          return {
            content: [{ type: 'text', text: `Group ${chatId} disabled` }],
          };
        }

        case 'set': {
          const key = actionArgs.key;
          const value = actionArgs.value;

          if (!key) {
            return {
              content: [{ type: 'text', text: 'key is required' }],
              isError: true,
            };
          }

          switch (key) {
            case 'ackReaction':
              config.ackReaction = value || '';
              break;
            case 'mentionPatterns':
              try {
                config.mentionPatterns = JSON.parse(value || '[]');
              } catch {
                return {
                  content: [{ type: 'text', text: 'Invalid JSON for mentionPatterns' }],
                  isError: true,
                };
              }
              break;
            default:
              return {
                content: [{ type: 'text', text: `Unknown config key: ${key}` }],
                isError: true,
              };
          }

          saveAccessConfig(config);
          return {
            content: [{ type: 'text', text: `${key} updated` }],
          };
        }

        default:
          return {
            content: [{ type: 'text', text: `Unknown action: ${actionArgs.action}` }],
            isError: true,
          };
      }
    }

    default:
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
});

// ============================================================================
// Permission Request Notification Handler
// ============================================================================

// Handle permission requests from Claude Code
mcp.setNotificationHandler(
  PermissionRequestNotificationSchema,
  async (notification) => {
    console.error('[Permission] Received permission request notification');
    await handlePermissionRequest(notification.params);
  }
);
console.error('[Permission] Handler registered for notifications/claude/channel/permission_request');

// ============================================================================
// Feishu Event Listener (WebSocket Long Connection Mode)
// ============================================================================

async function startFeishuListener(): Promise<void> {
  if (!FEISHU_APP_ID || !FEISHU_APP_SECRET) {
    console.error('[Feishu] Missing FEISHU_APP_ID or FEISHU_APP_SECRET');
    console.error('[Feishu] Please set environment variables and restart');
    return;
  }

  console.error('[Feishu] App ID:', FEISHU_APP_ID.substring(0, 10) + '...');
  console.error('[Feishu] Domain:', FEISHU_DOMAIN === lark.Domain.Lark ? 'Lark (International)' : 'Feishu (China)');

  const eventDispatcher = new lark.EventDispatcher({
    encryptKey: FEISHU_ENCRYPT_KEY,
    loggerLevel: lark.LoggerLevel.error,
  }).register({
    'im.message.receive_v1': async (data) => {
      console.error('[Feishu] ====== EVENT RECEIVED ======');
      console.error('[Feishu] Event type: im.message.receive_v1');
      await handleIncomingMessage(data as lark.im.message.receive_v1.Data);
    },
  });

  // Log all registered events
  console.error('[Feishu] Registered events: im.message.receive_v1');

  // Use WebSocket long connection mode for local development
  // Note: Do NOT pass 'domain' parameter - SDK handles URL construction internally
  // See: https://github.com/larksuite/node-sdk/blob/main/README.md
  const wsClient = new lark.WSClient({
    appId: FEISHU_APP_ID,
    appSecret: FEISHU_APP_SECRET,
    loggerLevel: lark.LoggerLevel.error,
  });

  console.error('[Feishu] Starting WebSocket client...');

  // Start WebSocket - events are handled via EventDispatcher
  try {
    await wsClient.start({
      eventDispatcher,
    });
    console.error('[Feishu] WebSocket connected successfully!');
    console.error('[Feishu] Waiting for messages...');
  } catch (err) {
    console.error('[Feishu] WebSocket connection failed:', err);
    throw err;
  }
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  console.error('[Feishu Channel] Starting...');

  // Restore activeChatId from saved config
  const savedConfig = loadAccessConfig();
  if (savedConfig.activeChatId) {
    activeChatId = savedConfig.activeChatId;
    console.error('[Permission] Restored activeChatId from config:', activeChatId);
  } else {
    console.error('[Permission] No activeChatId found in config. Send a message from Feishu first.');
  }

  // Start HTTP server for permission hook
  await startPermissionHookServer();

  // Connect MCP server to stdio
  const transport = new StdioServerTransport();
  await mcp.connect(transport);

  // DEBUG: Print actual capabilities being sent
  console.error('[DEBUG] Server capabilities:', JSON.stringify((mcp as any)._capabilities, null, 2));
  console.error('[DEBUG] Server name:', 'feishu');
  console.error('[DEBUG] Expected jo6 match: name="feishu" should match allowedChannels entry {kind:"server", name:"feishu"}');

  console.error('[Feishu Channel] MCP server connected to stdio');

  // Start Feishu listener
  await startFeishuListener();

  console.error('[Feishu Channel] Ready to receive messages');
}

main().catch((err) => {
  console.error('[Feishu Channel] Fatal error:', err);
  process.exit(1);
});
