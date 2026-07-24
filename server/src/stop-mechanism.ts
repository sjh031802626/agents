import { runClaude } from './agent-runtime.js';
import type { TaskType, VerifyStatus } from './types.js';
import {
  SIGNAL_DISCUSSION_COMPLETE,
  SIGNAL_TASK_COMPLETE,
} from './types.js';

const GENERIC_SYSTEM_PROMPT =
  '你是一个精确的分类/判定助手。只按要求输出指定的词，不要输出任何多余内容。';

/** 提取并移除输出中的停止信号，返回 {clean, signal} */
export function detectSignals(output: string): {
  cleaned: string;
  hasTaskComplete: boolean;
  hasDiscussionComplete: boolean;
} {
  const hasTaskComplete = output.includes(SIGNAL_TASK_COMPLETE);
  const hasDiscussionComplete = output.includes(SIGNAL_DISCUSSION_COMPLETE);
  const cleaned = output
    .replace(SIGNAL_TASK_COMPLETE, '')
    .replace(SIGNAL_DISCUSSION_COMPLETE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return { cleaned, hasTaskComplete, hasDiscussionComplete };
}

/** 自动分类任务类型：goal（有明确交付目标）/ exploratory（开放式讨论） */
export async function classifyTask(userMessage: string): Promise<TaskType> {
  const prompt = `判断以下用户消息属于哪种类型，只回复一个英文词：goal 或 exploratory。
- goal：有明确交付目标，如写报告、查信息、写代码、做方案、解决问题。
- exploratory：开放式讨论，如头脑风暴、聊聊、讨论一下、交换观点。

用户消息：
"""
${userMessage}
"""
只回复 goal 或 exploratory。`;

  const res = await runClaude(prompt, { systemPrompt: GENERIC_SYSTEM_PROMPT });
  const t = res.text.toLowerCase();
  if (t.includes('exploratory')) return 'exploratory';
  return 'goal';
}

/** 目标型任务：验证当前产出是否满足用户原始需求 */
export async function verifyResult(
  originalTask: string,
  result: string,
): Promise<{ status: VerifyStatus; detail: string }> {
  const prompt = `你在验证一个任务的完成结果是否满足用户需求。

【用户原始需求】
${originalTask}

【当前产出结果】
${result}

请判断当前结果是否满足用户需求，只回复以下三个英文词之一，并在下一行用一句话说明理由：
- satisfied：结果已满足需求
- unsatisfied：结果未满足需求，还有明显缺失
- uncertain：信息不足，无法判断

格式：
<词>
<一句话理由>`;

  const res = await runClaude(prompt, { systemPrompt: GENERIC_SYSTEM_PROMPT });
  const text = res.text.trim();
  const firstLine = text.split('\n')[0].toLowerCase();
  const detail = text.split('\n').slice(1).join('\n').trim();
  let status: VerifyStatus = 'uncertain';
  if (firstLine.includes('satisfied') && !firstLine.includes('unsatisfied')) {
    status = 'satisfied';
  } else if (firstLine.includes('unsatisfied')) {
    status = 'unsatisfied';
  }
  return { status, detail };
}
