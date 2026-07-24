import { agentRegistry, buildSystemPrompt } from './agent-registry.js';
import { runClaude } from './agent-runtime.js';
import { sessionManager } from './session-manager.js';
import {
  classifyTask,
  detectSignals,
  verifyResult,
} from './stop-mechanism.js';
import { hasTrailingContentAfterLastCall, parseMessage } from './message-parser.js';
import {
  MAX_DEPTH,
  MAX_NUDGES,
  MAX_TOTAL_CALLS,
  type EmitFn,
  type OrchestratorEvent,
  type TaskType,
} from './types.js';

interface TurnContext {
  sessionId: string;
  taskType: TaskType;
  originalTask: string;
  emit: EmitFn;
  discussionHalted: boolean;
  taskComplete: boolean;
  callStack: string[];
  callCount: number;
  nudges: number;
  abort: AbortController;
}

class Orchestrator {
  /**
   * 处理用户消息：分类 -> 解析 @ -> 串行执行 -> 目标型则验证
   */
  async handleUserMessage(sessionId: string, text: string, emit: EmitFn) {
    const ctx: TurnContext = {
      sessionId,
      taskType: 'goal',
      originalTask: text,
      emit,
      discussionHalted: false,
      taskComplete: false,
      callStack: [],
      callCount: 0,
      nudges: 0,
      abort: new AbortController(),
    };

    emit({ type: 'turn_start', sessionId, userMessage: text });

    // 1. 任务类型自动分类
    const taskType = await classifyTask(text);
    ctx.taskType = taskType;
    sessionManager.setTaskType(sessionId, taskType);
    sessionManager.addMessage({
      sessionId,
      role: 'user',
      content: text,
      depth: 0,
    });
    emit({ type: 'task_classified', sessionId, taskType });

    // 2. 解析用户消息中的行首 @ 调用
    const { calls } = parseMessage(text, agentRegistry.all());

    if (calls.length === 0) {
      // 无 @ 调用 -> 引导用户
      const available = agentRegistry
        .all()
        .map((a) => `@${a.id}（${a.name}）`)
        .join('、');
      emit({
        type: 'escalate',
        sessionId,
        message: `请用 @ 指定要对话的 Agent，例如：@researcher 帮我调研一下 XX。\n可用 Agent：${available}`,
      });
      emit({ type: 'turn_end', sessionId });
      return;
    }

    // 3. 串行执行各调用（后者能看到前者结果）
    let lastResult = '';
    let lastAgentId = calls[0].agentId;
    let prevAgentId = '';
    for (const call of calls) {
      lastAgentId = call.agentId;
      // 把上一步结果作为上下文传给本步
      const task = lastResult
        ? `${call.argument}\n\n[上一步 @${prevAgentId} 的产出结果]：\n${lastResult}`
        : call.argument;
      lastResult = await this.executeTurn(ctx, call.agentId, task, 0);
      prevAgentId = call.agentId;
      // 用户显式 @ 的多个调用必须全部执行，不因某 Agent 发出完成信号而中断
    }

    // 4. 目标型任务：对最终结果做验证（若尚未声明完成）
    if (ctx.taskType === 'goal' && !ctx.taskComplete && !ctx.discussionHalted) {
      await this.verifyLoop(ctx, lastAgentId, lastResult);
    }

    emit({ type: 'turn_end', sessionId });
  }

  /** 中止当前会话进行中的任务 */
  abort(sessionId: string) {
    // 简化：触发全局 abort（单实例下足够）
    // 如需按 session 隔离，可维护 map
  }

  /**
   * 执行单个 Agent 回合：运行 -> 检测信号 -> 解析 @ -> 执行子调用 -> resume
   * 返回该 Agent（或其接力子 Agent）的最终产出文本。
   */
  private async executeTurn(
    ctx: TurnContext,
    agentId: string,
    task: string,
    depth: number,
  ): Promise<string> {
    const agent = agentRegistry.get(agentId);
    if (!agent) {
      ctx.emit({ type: 'error', sessionId: ctx.sessionId, message: `未知 Agent: @${agentId}` });
      return '';
    }

    // 安全网：深度 / 环 / 总次数
    if (depth > MAX_DEPTH) {
      ctx.emit({
        type: 'error',
        sessionId: ctx.sessionId,
        message: `调用深度超过上限 ${MAX_DEPTH}，停止 @${agentId}`,
      });
      return '';
    }
    if (ctx.callStack.includes(agentId)) {
      ctx.emit({
        type: 'error',
        sessionId: ctx.sessionId,
        message: `检测到调用环（${[...ctx.callStack, agentId].join(' -> ')}），停止`,
      });
      return '';
    }
    ctx.callCount++;
    if (ctx.callCount > MAX_TOTAL_CALLS) {
      ctx.emit({
        type: 'error',
        sessionId: ctx.sessionId,
        message: `总调用次数超过上限 ${MAX_TOTAL_CALLS}，停止`,
      });
      return '';
    }

    ctx.callStack.push(agentId);
    try {
      return await this.runAgentOnce(ctx, agentId, task, depth);
    } finally {
      ctx.callStack.pop();
    }
  }

  /** 单次运行 Agent 并处理其输出（信号 / 子调用 / resume） */
  private async runAgentOnce(
    ctx: TurnContext,
    agentId: string,
    task: string,
    depth: number,
  ): Promise<string> {
    const agent = agentRegistry.get(agentId)!;
    const sysPrompt = buildSystemPrompt(agent, ctx.taskType);
    const claudeSid = sessionManager.getClaudeSession(ctx.sessionId, agentId);

    ctx.emit({
      type: 'agent_start',
      sessionId: ctx.sessionId,
      agentId,
      agentName: agent.name,
      task,
      depth,
      callerId: ctx.callStack.length > 1 ? ctx.callStack[ctx.callStack.length - 2] : undefined,
    });

    let output = '';
    const res = await runClaude(task, {
      sessionId: claudeSid,
      systemPrompt: sysPrompt,
      signal: ctx.abort.signal,
      onDelta: (t) => {
        output += t;
        ctx.emit({ type: 'agent_delta', sessionId: ctx.sessionId, agentId, text: t });
      },
    });
    output = res.text;
    sessionManager.setClaudeSession(ctx.sessionId, agentId, res.claudeSessionId);
    sessionManager.addMessage({
      sessionId: ctx.sessionId,
      role: 'agent',
      agentId,
      content: output,
      depth,
    });

    // 信号检测
    const sig = detectSignals(output);
    if (sig.hasDiscussionComplete) {
      ctx.discussionHalted = true;
      ctx.emit({ type: 'discussion_complete', sessionId: ctx.sessionId, agentId });
      ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: sig.cleaned });
      return sig.cleaned;
    }
    if (sig.hasTaskComplete) {
      ctx.taskComplete = true;
      ctx.emit({ type: 'task_complete', sessionId: ctx.sessionId, agentId });
      ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: sig.cleaned });
      return sig.cleaned;
    }

    // 解析该 Agent 输出中的行首 @ 调用
    const { calls } = parseMessage(output, agentRegistry.all());

    if (calls.length === 0) {
      ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: sig.cleaned });
      return sig.cleaned;
    }

    // 有子调用：串行执行，后者能看到前者结果
    let lastSubResult = '';
    let lastCallAgentId = '';
    let lastCallAgentName = '';
    for (const call of calls) {
      if (ctx.discussionHalted || ctx.taskComplete) break;
      const callee = agentRegistry.get(call.agentId);
      if (!callee) continue;
      ctx.emit({
        type: 'agent_call',
        sessionId: ctx.sessionId,
        fromAgentId: agentId,
        fromAgentName: agent.name,
        toAgentId: call.agentId,
        toAgentName: callee.name,
        task: call.argument,
      });
      // 传入消息：讲清做什么（argument 本身已含 what+why）
      const subTask = `「${agent.name}」调用你。\n任务：${call.argument}`;
      lastSubResult = await this.executeTurn(ctx, call.agentId, subTask, depth + 1);
      lastCallAgentId = call.agentId;
      lastCallAgentName = callee.name;
    }

    // resume 规则：若最后一个 @ 调用之后还有内容 -> resume 当前 Agent
    const { hasTrailing } = hasTrailingContentAfterLastCall(output, agentRegistry.all());
    if (
      hasTrailing &&
      lastSubResult &&
      !ctx.discussionHalted &&
      !ctx.taskComplete
    ) {
      ctx.emit({
        type: 'result_returned',
        sessionId: ctx.sessionId,
        toAgentId: agentId,
        toAgentName: agent.name,
        fromAgentId: lastCallAgentId,
        fromAgentName: lastCallAgentName,
        result: lastSubResult,
      });
      const resumeMsg = `你调用的 @${lastCallAgentId} 已完成，返回如下：\n"""\n${lastSubResult}\n"""\n请基于此继续完成你的任务。完成后若已达成请写 ${'[TASK_COMPLETE]'}，若是探索型且讨论充分请写 ${'[DISCUSSION_COMPLETE]'}。`;
      const res2 = await runClaude(resumeMsg, {
        sessionId: res.claudeSessionId,
        signal: ctx.abort.signal,
        onDelta: (t) => {
          ctx.emit({ type: 'agent_delta', sessionId: ctx.sessionId, agentId, text: t });
        },
      });
      sessionManager.addMessage({
        sessionId: ctx.sessionId,
        role: 'agent',
        agentId,
        content: res2.text,
        depth,
      });
      output += '\n' + res2.text;
      const sig2 = detectSignals(res2.text);
      if (sig2.hasDiscussionComplete) {
        ctx.discussionHalted = true;
        ctx.emit({ type: 'discussion_complete', sessionId: ctx.sessionId, agentId });
      }
      if (sig2.hasTaskComplete) {
        ctx.taskComplete = true;
        ctx.emit({ type: 'task_complete', sessionId: ctx.sessionId, agentId });
      }
    }

    const final = detectSignals(output).cleaned;
    ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: final });
    return final;
  }

  /** 目标型任务验证循环：满足->完成；未满足->nudge 重做；判不了->上升用户 */
  private async verifyLoop(
    ctx: TurnContext,
    agentId: string,
    initialResult: string,
  ) {
    let current = initialResult;
    const agent = agentRegistry.get(agentId);

    while (
      ctx.nudges < MAX_NUDGES &&
      !ctx.taskComplete &&
      !ctx.discussionHalted
    ) {
      const { status, detail } = await verifyResult(ctx.originalTask, current);
      ctx.emit({ type: 'verify', sessionId: ctx.sessionId, status, detail });

      if (status === 'satisfied') {
        ctx.taskComplete = true;
        ctx.emit({ type: 'task_complete', sessionId: ctx.sessionId, agentId });
        return;
      }
      if (status === 'uncertain') {
        ctx.emit({
          type: 'escalate',
          sessionId: ctx.sessionId,
          message: `无法判断任务是否达成。\n原始需求：${ctx.originalTask}\n当前结果：${current}\n请确认是否完成，或补充需要。`,
        });
        return;
      }

      // unsatisfied -> nudge
      ctx.nudges++;
      const nudgeMsg = `任务似乎还未达成。原始需求：${ctx.originalTask}\n当前结果：${current}\n验证意见：${detail}\n请继续完善，或在行首 @ 调用其他 Agent 协助。`;
      ctx.emit({ type: 'nudge', sessionId: ctx.sessionId, agentId, message: nudgeMsg });

      const claudeSid = sessionManager.getClaudeSession(ctx.sessionId, agentId);
      let nudgeOutput = '';
      const res = await runClaude(nudgeMsg, {
        sessionId: claudeSid,
        signal: ctx.abort.signal,
        onDelta: (t) => {
          nudgeOutput += t;
          ctx.emit({ type: 'agent_delta', sessionId: ctx.sessionId, agentId, text: t });
        },
      });
      nudgeOutput = res.text;
      sessionManager.addMessage({
        sessionId: ctx.sessionId,
        role: 'agent',
        agentId,
        content: nudgeOutput,
        depth: 0,
      });

      const sig = detectSignals(nudgeOutput);
      if (sig.hasTaskComplete) {
        ctx.taskComplete = true;
        ctx.emit({ type: 'task_complete', sessionId: ctx.sessionId, agentId });
        ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: sig.cleaned });
        return;
      }
      if (sig.hasDiscussionComplete) {
        ctx.discussionHalted = true;
        ctx.emit({ type: 'discussion_complete', sessionId: ctx.sessionId, agentId });
        ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: sig.cleaned });
        return;
      }

      // nudge 回复中的子调用：执行之
      const { calls } = parseMessage(nudgeOutput, agentRegistry.all());
      if (calls.length > 0) {
        let lastSub = '';
        for (const call of calls) {
          if (ctx.discussionHalted || ctx.taskComplete) break;
          const callee = agentRegistry.get(call.agentId);
          if (!callee) continue;
          ctx.emit({
            type: 'agent_call',
            sessionId: ctx.sessionId,
            fromAgentId: agentId,
            fromAgentName: agent?.name ?? agentId,
            toAgentId: call.agentId,
            toAgentName: callee.name,
            task: call.argument,
          });
          const subTask = `「${agent?.name ?? agentId}」调用你。\n任务：${call.argument}`;
          lastSub = await this.executeTurn(ctx, call.agentId, subTask, 1);
        }
        current = lastSub || sig.cleaned;
        ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: current });
      } else {
        current = sig.cleaned;
        ctx.emit({ type: 'agent_end', sessionId: ctx.sessionId, agentId, output: current });
      }
    }

    // nudge 次数用尽仍不满足 -> 上升用户
    if (!ctx.taskComplete && !ctx.discussionHalted) {
      ctx.emit({
        type: 'escalate',
        sessionId: ctx.sessionId,
        message: `Agent 在 ${MAX_NUDGES} 次催促后仍未达成任务。\n原始需求：${ctx.originalTask}\n最新结果：${current}\n请提供更多指引。`,
      });
    }
  }
}

export const orchestrator = new Orchestrator();
