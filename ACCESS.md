# Feishu — Access & Delivery

飞书机器人是公开可访问的。任何知道机器人名称的人都可以发送消息给它，如果没有访问控制，这些消息会直接流入你的 Claude Code 会话。本文档描述的访问模型决定谁能通过。

默认情况下，来自未知发送者的私聊会触发**配对流程**：机器人回复一个 6 字符的配对码并丢弃消息。你在 Claude Code 会话中运行 `/feishu:access pair <code>` 来批准他们。批准后，他们的消息将通过。

所有状态保存在 `~/.claude/channels/feishu/access.json`。`/feishu:access` 技能命令编辑此文件；服务器在每条入站消息时重新读取，因此更改立即生效无需重启。设置 `FEISHU_ACCESS_MODE=static` 可将配置固定为启动时的磁盘状态（静态模式下配对不可用，因为需要运行时写入）。

## 快速概览

| | |
| --- | --- |
| 默认策略 | `pairing` |
| 发送者 ID | Open ID (例如 `ou_xxxxx`) |
| 群组 ID | Chat ID (例如 `oc_xxxxx`) |
| `ackReaction` | 飞书支持的表情类型 |
| 配置文件 | `~/.claude/channels/feishu/access.json` |

## 私聊策略

`dmPolicy` 控制如何处理不在白名单中的发送者的私聊。

| 策略 | 行为 |
| --- | --- |
| `pairing` (默认) | 回复配对码，丢弃消息。使用 `/feishu:access pair <code>` 批准。 |
| `allowlist` | 静默丢弃。无回复。适用于机器人用户名可猜测且配对回复会吸引垃圾信息的情况。 |
| `disabled` | 丢弃所有消息，包括白名单用户和群组。 |

```
/feishu:access policy allowlist
```

## 用户 ID

飞书通过 **Open ID** 识别用户，格式如 `ou_xxxxx`。用户名是可选且可变的；Open ID 是永久的。白名单存储 Open ID。

配对会自动捕获 ID。要手动查找 ID，可以让对方发送消息给机器人，然后运行 `/feishu:access` 查看最近的未配对消息。

```
/feishu:access allow ou_xxxxx
/feishu:access remove ou_xxxxx
```

## 群组

群组默认关闭。逐个启用。

```
/feishu:access group add oc_xxxxx
```

群组 ID 格式如 `oc_xxxxx`。可在飞书开放平台的机器人管理页面找到，或添加机器人后运行 `/feishu:access` 查看最近的群组消息。

默认 `requireMention: true`，机器人仅在 @ 提及时响应。使用 `--no-mention` 处理每条消息。

```
/feishu:access group add oc_xxxxx --no-mention
/feishu:access group remove oc_xxxxx
```

## @ 提及检测

在 `requireMention: true` 的群组中，以下任何情况都会触发机器人：

- 机器人的结构化 @ 提及
- 匹配 `mentionPatterns` 中任何正则表达式的文本

```
/feishu:access set mentionPatterns '["^hey claude\\b", "\\bassistant\\b"]'
```

## 消息投递

使用 `/feishu:access set <key> <value>` 配置出站行为。

**`ackReaction`** 在收到消息时添加表情反应。飞书支持固定的表情类型列表：

> THUMBSUP, MUSCLE, HAPPY, SAD, LAUGH, HEART, BROKEN_HEART, OK, NM, WOW, SURPRISED, SCOWL, ANGRY, OKOK, FIGHTING, HANDSHAKE, DOGE, FACEPALM, LOVEYA, SERIOUSLY, GREENDAY, HEARTEYES, MYBAD, NOOOOO, LETITBE, CHRISTMAS, PUMPKIN, GIFT, FIREWORKS, TIGER, NEWYEAR, MONEY, ROCKET, YES, NO, APPLAUD, CHICKEN

```
/feishu:access set ackReaction EYES
/feishu:access set ackReaction ""
```

## 技能参考

| 命令 | 效果 |
| --- | --- |
| `/feishu:access` | 打印当前状态：策略、白名单、待处理配对、启用的群组。 |
| `/feishu:access pair a4f91c` | 批准配对码 `a4f91c`。将发送者添加到 `allowFrom` 并在飞书中发送确认。 |
| `/feishu:access deny a4f91c` | 丢弃待处理的配对码。发送者不会收到通知。 |
| `/feishu:access allow ou_xxxxx` | 直接添加用户 ID。 |
| `/feishu:access remove ou_xxxxx` | 从白名单移除。 |
| `/feishu:access policy allowlist` | 设置 `dmPolicy`。值：`pairing`、`allowlist`、`disabled`。 |
| `/feishu:access group add oc_xxxxx` | 启用群组。 |
| `/feishu:access group remove oc_xxxxx` | 禁用群组。 |
| `/feishu:access set ackReaction EYES` | 设置配置键：`ackReaction`、`mentionPatterns`。 |

## 配置文件

`~/.claude/channels/feishu/access.json`。文件不存在时等同于 `pairing` 策略和空列表，因此第一条私聊会触发配对。

```jsonc
{
  // 处理不在 allowFrom 中的发送者的私聊
  "dmPolicy": "pairing",

  // 允许私聊的用户 Open ID
  "allowFrom": ["ou_xxxxx"],

  // 机器人活跃的群组。空对象 = 仅私聊
  "groups": {
    "oc_xxxxx": {
      // true: 仅响应 @ 提及
      // false: 响应所有消息
      "requireMention": true,
      // 限制这些发送者触发。空 = 任何成员（受 requireMention 约束）
      "allowFrom": []
    }
  },

  // 不区分大小写的正则表达式，算作提及
  "mentionPatterns": ["^hey claude\\b"],

  // 表情反应类型。空字符串禁用
  "ackReaction": "EYES"
}
```
