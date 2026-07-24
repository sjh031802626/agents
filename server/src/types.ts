// 核心类型定义与全局配置

/** Agent 定义 */
export interface AgentDefinition {
  id: string; // 唯一标识，用于 @ 调用，如 "researcher"
  name: string; // 展示名
  description: string; // 一句话能力描述，用于 @ 补全
  persona: string; // 人设/角色设定
}

/** 任务类型 */
export type TaskType = 'goal' | 'exploratory';

/** 验证结果状态 */
export type VerifyStatus = 'satisfied' | 'unsatisfied' | 'uncertain';

/** 解析出的 @ 提及 */
export interface Mention {
  type: 'call' | 'reference'; // 行首=调用, 行内=引用
  agentId: string;
  argument: string; // 调用入参（行首调用时为 @ 后的内容）
  line: number;
  /** 该 @call 在原文中的起始字符偏移（用于判断是否为最后一行） */
  startOffset: number;
}

/** 消息解析结果 */
export interface ParsedMessage {
  calls: Mention[]; // 行首调用，按出现顺序
  references: Mention[]; // 行内引用
  /** 移除所有 @ 标记后的纯文本（用于展示/传参） */
  body: string;
}

/** 对话消息记录 */
export interface ConversationMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'agent';
  agentId?: string;
  content: string;
  depth: number;
  parentId?: string;
  createdAt: number;
}

// ====== 全局配置常量（安全网） ======

/** 单次任务内最大调用深度（A->B->A 嵌套层数） */
export const MAX_DEPTH = 4;

/** 单次任务内所有 Agent 调用总次数上限 */
export const MAX_TOTAL_CALLS = 20;

/** 目标型任务未通过验证时，最多 nudge（催促重做）次数 */
export const MAX_NUDGES = 2;

/** 停止信号 */
export const SIGNAL_TASK_COMPLETE = '[TASK_COMPLETE]';
export const SIGNAL_DISCUSSION_COMPLETE = '[DISCUSSION_COMPLETE]';

// ====== 编排器事件（推送给前端） ======

export type OrchestratorEvent =
  | { type: 'turn_start'; sessionId: string; userMessage: string }
  | { type: 'task_classified'; sessionId: string; taskType: TaskType }
  | {
      type: 'agent_start';
      sessionId: string;
      agentId: string;
      agentName: string;
      task: string;
      depth: number;
      callerId?: string;
    }
  | { type: 'agent_delta'; sessionId: string; agentId: string; text: string }
  | { type: 'agent_end'; sessionId: string; agentId: string; output: string }
  | {
      type: 'agent_call';
      sessionId: string;
      fromAgentId: string;
      fromAgentName: string;
      toAgentId: string;
      toAgentName: string;
      task: string;
    }
  | {
      type: 'result_returned';
      sessionId: string;
      toAgentId: string;
      toAgentName: string;
      fromAgentId: string;
      fromAgentName: string;
      result: string;
    }
  | {
      type: 'verify';
      sessionId: string;
      status: VerifyStatus;
      detail?: string;
    }
  | { type: 'escalate'; sessionId: string; message: string }
  | { type: 'discussion_complete'; sessionId: string; agentId: string }
  | { type: 'nudge'; sessionId: string; agentId: string; message: string }
  | { type: 'task_complete'; sessionId: string; agentId: string }
  | { type: 'turn_end'; sessionId: string }
  | { type: 'error'; sessionId: string; message: string };

export type EmitFn = (event: OrchestratorEvent) => void;
