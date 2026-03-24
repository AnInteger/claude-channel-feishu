#!/usr/bin/env node
/**
 * Permission Hook for Claude Code
 *
 * This script receives permission requests from Claude Code and forwards them
 * to the Feishu Channel HTTP server, which will send them to Feishu for approval.
 *
 * Environment variables:
 * - FEISHU_PERMISSION_HOOK_PORT: Port for the HTTP server (default: 34567)
 */

const PORT = parseInt(process.env.FEISHU_PERMISSION_HOOK_PORT || '34567');

async function main() {
  // Read hook input from stdin
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
  }

  if (!input.trim()) {
    console.error('[Permission Hook] No input received');
    process.exit(0);
  }

  try {
    const data = JSON.parse(input);
    console.error('[Permission Hook] Received:', JSON.stringify(data, null, 2));

    // Extract permission request details
    const { request_id, tool_name, description, input_preview } = data;

    if (!request_id || !tool_name) {
      console.error('[Permission Hook] Missing required fields');
      process.exit(0);
    }

    // Forward to Feishu Channel HTTP server
    const response = await fetch(`http://127.0.0.1:${PORT}/permission-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        request_id,
        tool_name,
        description: description || '',
        input_preview: input_preview || '',
      }),
    });

    if (!response.ok) {
      console.error('[Permission Hook] Failed to forward request:', response.status);
    } else {
      console.error('[Permission Hook] Request forwarded successfully');
    }
  } catch (err) {
    console.error('[Permission Hook] Error:', err);
  }

  // Exit without blocking - the permission response will come through Feishu
  process.exit(0);
}

main();
