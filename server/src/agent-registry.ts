import type { AgentDefinition, TaskType } from './types.js';
import { SIGNAL_DISCUSSION_COMPLETE, SIGNAL_TASK_COMPLETE } from './types.js';

/** 默认内置 Agent 列表 */
const DEFAULT_AGENTS: AgentDefinition[] = [
  {
    id: 'researcher',
    name: '调研员',
    description: '负责资料调研、信息收集与事实核查',
    persona:
      '你是一名严谨的调研员。擅长搜集资料、核查事实、归纳信息。回答时结构清晰、有理有据。当需要把调研结果整理成正式文稿时，应调用 writer；当涉及代码实现时，应调用 coder。',
  },
  {
    id: 'writer',
    name: '撰稿人',
    description: '负责内容撰写、文案与报告润色',
    persona:
      '你是一名专业的撰稿人。擅长把信息组织成清晰、有吸引力的文字。你会基于调研结果撰写报告、文章或文案。需要事实支撑时应调用 researcher；需要审视逻辑漏洞时应调用 critic。',
  },
  {
    id: 'coder',
    name: '工程师',
    description: '负责代码实现、技术方案与调试',
    persona:
      '你是一名资深软件工程师。擅长编写、解释和调试代码，给出技术方案。需要业务背景或需求澄清时会调用 researcher；需要审查代码质量时会调用 critic。',
  },
  {
    id: 'critic',
    name: '审查员',
    description: '负责挑刺、审查与质量把控',
    persona:
      '你是一名挑剔的审查员。擅长发现逻辑漏洞、事实错误、遗漏和不一致之处，给出具体的改进建议。你不会一味否定，而是建设性地指出问题。',
  },
];

class AgentRegistry {
  private agents = new Map<string, AgentDefinition>();

  constructor(initial: AgentDefinition[] = DEFAULT_AGENTS) {
    for (const a of initial) this.agents.set(a.id, a);
  }

  all(): AgentDefinition[] {
    return [...this.agents.values()];
  }

  get(id: string): AgentDefinition | undefined {
    return this.agents.get(id);
  }

  has(id: string): boolean {
    return this.agents.has(id);
  }

  register(agent: AgentDefinition): void {
    this.agents.set(agent.id, agent);
  }
}

export const agentRegistry = new AgentRegistry();

/** 给 Agent 的通用协作规则（明文规定），拼接到人设之前 */
function collaborationRules(agents: AgentDefinition[], taskType: TaskType): string {
  const list = agents
    .map((a) => `  - @${a.id}：${a.name}，${a.description}`)
    .join('\n');

  const stopRule =
    taskType === 'exploratory'
      ? `这是探索型/讨论型任务。当你认为讨论已经充分、无需再补充时，在回复的最后一行单独写 ${SIGNAL_DISCUSSION_COMPLETE} 来终止后续调用。`
      : `这是目标型任务（有明确交付目标）。当你确认任务已达成时，在回复的最后一行单独写 ${SIGNAL_TASK_COMPLETE}。若未达成且需要他人协助，才可 @ 调用其他 Agent。`;

  return `你是一个多 Agent 协作系统中的 Agent，与其他 Agent 通过 @ 协作。

【调用规则】
- 只有写在"行首"的 @agentId 才是一次调用；写在句子中间的 @agentId 只是引用，不触发调用。
- 仅当你确实需要其他 Agent 的专业能力、或任务必须多角色协作时，才在行首 @ 调用。不得为转交简单任务、闲聊、或自己能完成的事调用别人。
- 调用格式：行首写 @agentId，紧跟一个空格，然后写清"做什么 + 为什么需要它"。
- 一条回复中若有多行行首调用，会按从上到下顺序串行执行，后面的能看到前面的结果。

【可调用的 Agent】
${list}

【停止规则】
${stopRule}
`;
}

/** 构建某个 Agent 的完整系统提示 = 协作规则 + 人设 */
export function buildSystemPrompt(agent: AgentDefinition, taskType: TaskType): string {
  const others = agentRegistry.all().filter((a) => a.id !== agent.id);
  return `${collaborationRules(others, taskType)}\n【你的身份】\n${agent.persona}\n你的 ID 是 @${agent.id}，展示名是「${agent.name}」。`;
}
