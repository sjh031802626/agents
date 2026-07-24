import type { AgentDefinition, Mention, ParsedMessage } from './types.js';

const MENTION_RE = /@([a-zA-Z0-9_-]+)/g;

/**
 * 解析一段文本中的 @ 提及：
 * - 行首（去除前导空白后第一个 token 即 @agentId）= 调用，其后内容为入参
 * - 其余位置的 @agentId = 引用（仅展示，不触发调用）
 *
 * @param text 原始文本（用户输入 或 Agent 输出）
 * @param agents 已知 Agent 列表，用于判定 @agentId 是否合法
 */
export function parseMessage(
  text: string,
  agents: AgentDefinition[],
): ParsedMessage {
  const known = new Set(agents.map((a) => a.id));
  const calls: Mention[] = [];
  const references: Mention[] = [];

  const lines = text.split('\n');
  let offset = 0; // 当前行在原文中的起始偏移

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const leadingWs = line.length - trimmed.length;

    // 判断行首是否为 @agentId
    const head = MENTION_RE.exec(trimmed);
    MENTION_RE.lastIndex = 0;

    if (head && head.index === 0) {
      const agentId = head[1];
      if (known.has(agentId)) {
        // 行首调用：入参为 @agentId 之后的内容（去首空格）
        const after = trimmed.slice(head[0].length).replace(/^\s/, '');
        calls.push({
          type: 'call',
          agentId,
          argument: after,
          line: i,
          startOffset: offset + leadingWs,
        });
        offset += line.length + 1;
        continue;
      }
    }

    // 非行首调用：扫描行内引用
    let m: RegExpExecArray | null;
    MENTION_RE.lastIndex = 0;
    while ((m = MENTION_RE.exec(line)) !== null) {
      const agentId = m[1];
      if (known.has(agentId)) {
        references.push({
          type: 'reference',
          agentId,
          argument: '',
          line: i,
          startOffset: offset + m.index,
        });
      }
    }

    offset += line.length + 1;
  }

  // 纯文本 body：移除行首调用标记，保留内容
  const body = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trimStart();
      const head = MENTION_RE.exec(trimmed);
      MENTION_RE.lastIndex = 0;
      if (head && head.index === 0) {
        const agentId = head[1];
        if (known.has(agentId)) {
          return trimmed.slice(head[0].length).replace(/^\s/, '');
        }
      }
      return line;
    })
    .join('\n');

  return { calls, references, body };
}

/**
 * 判断某段输出中，最后一个"行首调用"之后是否还有实质内容。
 * 用于 resume 规则：若调用是最后一行 -> 纯交接（不 resume）；否则 resume。
 */
export function hasTrailingContentAfterLastCall(
  text: string,
  agents: AgentDefinition[],
): { hasTrailing: boolean; lastCallLine: number } {
  const parsed = parseMessage(text, agents);
  if (parsed.calls.length === 0) {
    return { hasTrailing: false, lastCallLine: -1 };
  }
  const lastCallLine = parsed.calls[parsed.calls.length - 1].line;
  const lines = text.split('\n');
  // 检查 lastCallLine 之后是否还有非空（非信号、非空白）内容
  let hasTrailing = false;
  for (let i = lastCallLine + 1; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      hasTrailing = true;
      break;
    }
  }
  return { hasTrailing, lastCallLine };
}
