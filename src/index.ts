#!/usr/bin/env node
/**
 * Personal Slack MCP Server
 *
 * Uses a Slack user token (xoxp-...) to interact with Slack as YOU,
 * giving access to all your channels, DMs, and the search API.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ─── Constants ───────────────────────────────────────────────────────────────

const SLACK_API_BASE = "https://slack.com/api";
const CHARACTER_LIMIT = 25000;

// ─── Slack API Client ────────────────────────────────────────────────────────

function getToken(): string {
  const token = process.env.SLACK_USER_TOKEN;
  if (!token) {
    throw new Error(
      "SLACK_USER_TOKEN environment variable is required. " +
      "Set it to your Slack user token (xoxp-...)."
    );
  }
  return token;
}

async function slackApi<T = Record<string, unknown>>(
  method: string,
  params: Record<string, string | number | boolean | undefined> = {}
): Promise<T> {
  const token = getToken();

  // Remove undefined values
  const cleanParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      cleanParams[key] = String(value);
    }
  }

  const url = new URL(`${SLACK_API_BASE}/${method}`);

  const response = await fetch(url.toString(), {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(cleanParams).toString(),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  const data = await response.json() as Record<string, unknown>;

  if (!data.ok) {
    const errorMsg = (data.error as string) || "Unknown Slack API error";
    throw new Error(`Slack API error: ${errorMsg}`);
  }

  return data as T;
}

// ─── Formatting Helpers ──────────────────────────────────────────────────────

function formatTimestamp(ts: string): string {
  const date = new Date(parseFloat(ts) * 1000);
  return date.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function truncateText(text: string, maxLength: number = CHARACTER_LIMIT): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "\n\n... [truncated — use filters or pagination to see more]";
}

// ─── Interfaces ──────────────────────────────────────────────────────────────

interface SlackMessage {
  type: string;
  user?: string;
  username?: string;
  text: string;
  ts: string;
  thread_ts?: string;
  reply_count?: number;
  reactions?: Array<{ name: string; count: number }>;
  channel?: { id: string; name: string };
  permalink?: string;
}

interface SlackChannel {
  id: string;
  name: string;
  is_channel: boolean;
  is_private: boolean;
  is_im: boolean;
  is_mpim: boolean;
  is_member: boolean;
  is_archived: boolean;
  topic?: { value: string };
  purpose?: { value: string };
  num_members?: number;
}

interface SlackUser {
  id: string;
  name: string;
  real_name?: string;
  profile?: {
    display_name?: string;
    email?: string;
    title?: string;
    status_text?: string;
    status_emoji?: string;
    image_72?: string;
  };
  is_admin?: boolean;
  is_bot?: boolean;
  tz?: string;
  deleted?: boolean;
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "slack-user-mcp-server",
  version: "1.0.0",
});

// ─── Tool: Search Messages ───────────────────────────────────────────────────

server.registerTool(
  "slack_search_messages",
  {
    title: "Search Slack Messages",
    description: `Search for messages across your entire Slack workspace using the Slack search API.
This uses YOUR user token, so it searches everything you have access to — channels, DMs, group messages.

Supports Slack search modifiers:
  - from:@username — messages from a specific user
  - in:#channel — messages in a specific channel
  - has:link / has:reaction / has:star — filter by attributes
  - before:YYYY-MM-DD / after:YYYY-MM-DD — date filters
  - is:thread — only threaded messages
,
Args:
  - query (string): Slack search query (supports search modifiers)
  - sort (string): Sort by "timestamp" or "score" (default: timestamp)
  - sort_dir (string): Sort direction "asc" or "desc" (default: desc)
  - count (number): Number of results to return, 1-100 (default: 20)
  - page (number): Page number for pagination (default: 1)

Returns: List of matching messages with text, author, channel, timestamp, and permalink.

Examples:
  - "from:me" — your own recent messages
  - "from:@scott.jensen after:2026-03-01" — your messages this month
  - "in:#general budget" — messages about "budget" in #general`,
    inputSchema: {
      query: z.string().min(1).describe("Slack search query"),
      sort: z.enum(["timestamp", "score"]).default("timestamp").describe("Sort by timestamp or relevance score"),
      sort_dir: z.enum(["asc", "desc"]).default("desc").describe("Sort direction"),
      count: z.number().int().min(1).max(100).default(20).describe("Number of results per page"),
      page: z.number().int().min(1).default(1).describe("Page number"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ query, sort, sort_dir, count, page }) => {
    try {
      const data = await slackApi<{
        messages: {
          total: number;
          paging: { count: number; total: number; page: number; pages: number };
          matches: SlackMessage[];
        };
      }>("search.messages", { query, sort, sort_dir, count, page });

      const matches = data.messages?.matches || [];
      const total = data.messages?.total || 0;
      const paging = data.messages?.paging;

      if (matches.length === 0) {
        return {
          content: [{ type: "text", text: `No messages found for query: "${query}"` }],
        };
      }

      const lines: string[] = [
        `# Search Results: "${query}"`,
        `Found ${total} messages (showing page ${paging?.page || 1} of ${paging?.pages || 1})`,
        "",
      ];

      for (const msg of matches) {
        const channel = msg.channel ? `#${msg.channel.name}` : "unknown";
        const user = msg.username || msg.user || "unknown";
        const time = formatTimestamp(msg.ts);
        lines.push(`**${user}** in ${channel} — ${time}`);
        lines.push(msg.text || "(no text)");
        if (msg.permalink) lines.push(`[View in Slack](${msg.permalink})`);
        lines.push("");
      }

      if (paging && paging.pages > paging.page) {
        lines.push(`*Page ${paging.page} of ${paging.pages} — use page: ${paging.page + 1} to see more*`);
      }

      return {
        content: [{ type: "text", text: truncateText(lines.join("\n")) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error searching messages: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: List Channels ─────────────────────────────────────────────────────

server.registerTool(
  "slack_list_channels",
  {
    title: "List Slack Channels",
    description: `List Slack channels you have access to. Can filter to only channels you've joined.

Args:
  - types (string): Comma-separated channel types: public_channel, private_channel, mpim, im (default: public_channel,private_channel)
  - exclude_archived (boolean): Exclude archived channels (default: true)
  - limit (number): Max channels to return, 1-200 (default: 100)
  - cursor (string): Pagination cursor from a previous response

Returns: List of channels with id, name, topic, purpose, and member count.`,
    inputSchema: {
      types: z.string().default("public_channel,private_channel").describe("Comma-separated channel types"),
      exclude_archived: z.boolean().default(true).describe("Exclude archived channels"),
      limit: z.number().int().min(1).max(200).default(100).describe("Max channels to return"),
      cursor: z.string().optional().describe("Pagination cursor"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ types, exclude_archived, limit, cursor }) => {
    try {
      const data = await slackApi<{
        channels: SlackChannel[];
        response_metadata?: { next_cursor?: string };
      }>("conversations.list", {
        types,
        exclude_archived,
        limit,
        cursor,
      });

      const channels = data.channels || [];
      const nextCursor = data.response_metadata?.next_cursor;

      if (channels.length === 0) {
        return { content: [{ type: "text", text: "No channels found." }] };
      }

      const lines: string[] = [`# Slack Channels (${channels.length})`, ""];

      for (const ch of channels) {
        const privacy = ch.is_private ? "private" : "public";
        const archived = ch.is_archived ? " [archived]" : "";
        const members = ch.num_members !== undefined ? ` (${ch.num_members} members)` : "";
        const topic = ch.topic?.value ? ` — ${ch.topic.value}` : "";
        lines.push(`- **#${ch.name}** (${ch.id}) [${privacy}]${archived}${members}${topic}`);
      }

      if (nextCursor) {
        lines.push("", `*More channels available — use cursor: "${nextCursor}"*`);
      }

      return {
        content: [{ type: "text", text: truncateText(lines.join("\n")) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error listing channels: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Get Channel History ───────────────────────────────────────────────

server.registerTool(
  "slack_get_channel_history",
  {
    title: "Get Slack Channel History",
    description: `Fetch recent messages from a Slack channel, DM, or group message.
Uses your user token so you can access any channel you're a member of.

Args:
  - channel (string): Channel ID (e.g. C012AB3CD) or name (e.g. #general)
  - limit (number): Number of messages to return, 1-200 (default: 50)
  - oldest (string): Start of time range as Unix timestamp (optional)
  - latest (string): End of time range as Unix timestamp (optional)
  - inclusive (boolean): Include messages with oldest/latest timestamps (default: true)

Returns: List of messages with text, author, timestamp, reactions, and thread info.`,
    inputSchema: {
      channel: z.string().min(1).describe("Channel ID or name (e.g. C012AB3CD or #general)"),
      limit: z.number().int().min(1).max(200).default(50).describe("Number of messages to return"),
      oldest: z.string().optional().describe("Start of time range (Unix timestamp)"),
      latest: z.string().optional().describe("End of time range (Unix timestamp)"),
      inclusive: z.boolean().default(true).describe("Include boundary messages"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ channel, limit, oldest, latest, inclusive }) => {
    try {
      // Resolve channel name to ID if needed
      let channelId = channel;
      if (channel.startsWith("#")) {
        const listData = await slackApi<{ channels: SlackChannel[] }>(
          "conversations.list",
          { types: "public_channel,private_channel", limit: 1000 }
        );
        const match = listData.channels?.find(
          (ch) => ch.name === channel.slice(1)
        );
        if (!match) {
          return {
            content: [{ type: "text", text: `Channel not found: ${channel}` }],
          };
        }
        channelId = match.id;
      }

      const data = await slackApi<{ messages: SlackMessage[] }>(
        "conversations.history",
        { channel: channelId, limit, oldest, latest, inclusive }
      );

      const messages = data.messages || [];

      if (messages.length === 0) {
        return { content: [{ type: "text", text: "No messages found in this channel." }] };
      }

      const lines: string[] = [`# Channel History (${messages.length} messages)`, ""];

      for (const msg of messages.reverse()) {
        const user = msg.user || "unknown";
        const time = formatTimestamp(msg.ts);
        const thread = msg.reply_count ? ` [${msg.reply_count} replies]` : "";
        const reactions = msg.reactions
          ? ` | ${msg.reactions.map((r) => `:${r.name}: ${r.count}`).join(" ")}`
          : "";
        lines.push(`**<@${user}>** — ${time}${thread}${reactions}`);
        lines.push(msg.text || "(no text)");
        lines.push("");
      }

      return {
        content: [{ type: "text", text: truncateText(lines.join("\n")) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error fetching history: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Post Message ──────────────────────────────────────────────────────

server.registerTool(
  "slack_post_message",
  {
    title: "Post Slack Message",
    description: `Post a message to a Slack channel or DM as YOU (your user account).

Args:
  - channel (string): Channel ID or name (e.g. C012AB3CD or #general)
  - text (string): Message text (supports Slack mrkdwn formatting)
  - thread_ts (string): If provided, post as a reply in this thread

Returns: Confirmation with message timestamp and channel.`,
    inputSchema: {
      channel: z.string().min(1).describe("Channel ID or name"),
      text: z.string().min(1).describe("Message text (supports Slack mrkdwn)"),
      thread_ts: z.string().optional().describe("Thread timestamp to reply to"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async ({ channel, text, thread_ts }) => {
    try {
      const params: Record<string, string | undefined> = {
        channel,
        text,
        thread_ts,
        as_user: "true",
      };

      const data = await slackApi<{ ts: string; channel: string }>(
        "chat.postMessage",
        params
      );

      return {
        content: [{
          type: "text",
          text: `Message posted successfully.\nChannel: ${data.channel}\nTimestamp: ${data.ts}`,
        }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error posting message: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Lookup User ───────────────────────────────────────────────────────

server.registerTool(
  "slack_lookup_user",
  {
    title: "Lookup Slack User",
    description: `Search for Slack users by name or email address.

Args:
  - query (string): Name or email to search for

Returns: List of matching users with id, name, email, title, and status.`,
    inputSchema: {
      query: z.string().min(1).describe("Name or email to search for"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ query }) => {
    try {
      // Slack doesn't have a direct user search API, so we list all and filter
      const data = await slackApi<{ members: SlackUser[] }>("users.list");
      const members = data.members || [];
      const queryLower = query.toLowerCase();

      const matches = members.filter((u) => {
        if (u.deleted) return false;
        const name = (u.real_name || "").toLowerCase();
        const displayName = (u.profile?.display_name || "").toLowerCase();
        const email = (u.profile?.email || "").toLowerCase();
        const username = (u.name || "").toLowerCase();
        return (
          name.includes(queryLower) ||
          displayName.includes(queryLower) ||
          email.includes(queryLower) ||
          username.includes(queryLower)
        );
      });

      if (matches.length === 0) {
        return { content: [{ type: "text", text: `No users found matching "${query}"` }] };
      }

      const lines: string[] = [`# User Search: "${query}" (${matches.length} results)`, ""];

      for (const user of matches) {
        lines.push(`## ${user.real_name || user.name} (${user.id})`);
        lines.push(`- **Username**: ${user.name}`);
        if (user.profile?.display_name) lines.push(`- **Display Name**: ${user.profile.display_name}`);
        if (user.profile?.email) lines.push(`- **Email**: ${user.profile.email}`);
        if (user.profile?.title) lines.push(`- **Title**: ${user.profile.title}`);
        if (user.profile?.status_text) lines.push(`- **Status**: ${user.profile.status_emoji || ""} ${user.profile.status_text}`);
        if (user.is_admin) lines.push(`- **Admin**: Yes`);
        if (user.tz) lines.push(`- **Timezone**: ${user.tz}`);
        lines.push("");
      }

      return {
        content: [{ type: "text", text: truncateText(lines.join("\n")) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error looking up user: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Get User Info ─────────────────────────────────────────────────────

server.registerTool(
  "slack_get_user_info",
  {
    title: "Get Slack User Info",
    description: `Get detailed profile information for a specific Slack user by their user ID.

Args:
  - user_id (string): Slack user ID (e.g. U012AB3CD)

Returns: User profile with id, name, email, title, timezone, and status.`,
    inputSchema: {
      user_id: z.string().min(1).describe("Slack user ID (e.g. U012AB3CD)"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ user_id }) => {
    try {
      const data = await slackApi<{ user: SlackUser }>("users.info", { user: user_id });
      const user = data.user;

      const lines: string[] = [
        `# ${user.real_name || user.name}`,
        "",
        `- **ID**: ${user.id}`,
        `- **Username**: ${user.name}`,
      ];
      if (user.profile?.display_name) lines.push(`- **Display Name**: ${user.profile.display_name}`);
      if (user.profile?.email) lines.push(`- **Email**: ${user.profile.email}`);
      if (user.profile?.title) lines.push(`- **Title**: ${user.profile.title}`);
      if (user.profile?.status_text) lines.push(`- **Status**: ${user.profile.status_emoji || ""} ${user.profile.status_text}`);
      if (user.is_admin) lines.push(`- **Admin**: Yes`);
      if (user.is_bot) lines.push(`- **Bot**: Yes`);
      if (user.tz) lines.push(`- **Timezone**: ${user.tz}`);

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error getting user info: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Get My Identity ───────────────────────────────────────────────────

server.registerTool(
  "slack_auth_test",
  {
    title: "Get My Slack Identity",
    description: `Check which Slack user this token belongs to and verify the connection is working.

Takes no arguments. Returns your user ID, username, team name, and team ID.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async () => {
    try {
      const data = await slackApi<{
        user_id: string;
        user: string;
        team: string;
        team_id: string;
        url: string;
      }>("auth.test");

      return {
        content: [{
          type: "text",
          text: [
            `# Authenticated as: ${data.user}`,
            "",
            `- **User ID**: ${data.user_id}`,
            `- **Username**: ${data.user}`,
            `- **Team**: ${data.team}`,
            `- **Team ID**: ${data.team_id}`,
            `- **URL**: ${data.url}`,
          ].join("\n"),
        }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error authenticating: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Tool: Get Thread Replies ────────────────────────────────────────────────

server.registerTool(
  "slack_get_thread",
  {
    title: "Get Slack Thread Replies",
    description: `Fetch all replies in a Slack thread.

Args:
  - channel (string): Channel ID where the thread exists
  - thread_ts (string): Timestamp of the parent message

Returns: List of all messages in the thread.`,
    inputSchema: {
      channel: z.string().min(1).describe("Channel ID"),
      thread_ts: z.string().min(1).describe("Parent message timestamp"),
      limit: z.number().int().min(1).max(200).default(100).describe("Max replies to return"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ channel, thread_ts, limit }) => {
    try {
      const data = await slackApi<{ messages: SlackMessage[] }>(
        "conversations.replies",
        { channel, ts: thread_ts, limit }
      );

      const messages = data.messages || [];

      if (messages.length === 0) {
        return { content: [{ type: "text", text: "No messages found in this thread." }] };
      }

      const lines: string[] = [`# Thread (${messages.length} messages)`, ""];

      for (const msg of messages) {
        const user = msg.user || "unknown";
        const time = formatTimestamp(msg.ts);
        const reactions = msg.reactions
          ? ` | ${msg.reactions.map((r) => `:${r.name}: ${r.count}`).join(" ")}`
          : "";
        lines.push(`**<@${user}>** — ${time}${reactions}`);
        lines.push(msg.text || "(no text)");
        lines.push("");
      }

      return {
        content: [{ type: "text", text: truncateText(lines.join("\n")) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error fetching thread: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  // Validate token on startup
  const token = process.env.SLACK_USER_TOKEN;
  if (!token) {
    console.error("ERROR: SLACK_USER_TOKEN environment variable is required.");
    console.error("Set it to your Slack user token (starts with xoxp-).");
    console.error("");
    console.error("To get a user token:");
    console.error("1. Go to https://api.slack.com/apps and create a new app");
    console.error("2. Under OAuth & Permissions, add these User Token Scopes:");
    console.error("   - search:read (search messages)");
    console.error("   - channels:read, channels:history (public channels)");
    console.error("   - groups:read, groups:history (private channels)");
    console.error("   - im:read, im:history (DMs)");
    console.error("   - mpim:read, mpim:history (group DMs)");
    console.error("   - users:read, users:read.email (user info)");
    console.error("   - chat:write (post messages)");
    console.error("3. Install the app to your workspace");
    console.error("4. Copy the User OAuth Token (xoxp-...)");
    process.exit(1);
  }

  if (!token.startsWith("xoxp-")) {
    console.error("WARNING: Token does not start with 'xoxp-'. Make sure you're using a User token, not a Bot token.");
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Slack User MCP Server running via stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
