import { spawn, type ChildProcess } from "node:child_process";

export interface RunClaudeOptions {
  /** 已有的 claude 会话 ID，用于 --resume 维持该 Agent 的上下文 */
  sessionId?: string;
  /** 系统提示（人设 + 协作规则） */
  systemPrompt?: string;
  /** 流式文本增量回调 */
  onDelta?: (text: string) => void;
  /** 中止信号 */
  signal?: AbortSignal;
  /** 工作目录，默认 $HOME */
  cwd?: string;
  /** 单次调用超时（毫秒），默认 5 分钟 */
  timeoutMs?: number;
}

export interface RunClaudeResult {
  /** 最终完整文本（以 result 行为准） */
  text: string;
  /** 本次 claude 会话 ID（用于后续 resume） */
  claudeSessionId: string;
  costUsd?: number;
}

/**
 * 调用本地 claude CLI，流式输出文本。
 * - 首次调用：带 --system-prompt，不带 --resume
 * - 后续调用：带 --resume，不带 --system-prompt（会话保留人设）
 *   若 resume 失败则回退为全新会话。
 */
export function runClaude(
  task: string,
  opts: RunClaudeOptions = {},
): Promise<RunClaudeResult> {
  return doRun(task, opts).catch((err) => {
    // 若是 resume 调用失败，回退为全新会话
    if (opts.sessionId) {
      return doRun(task, { ...opts, sessionId: undefined });
    }
    throw err;
  });
}

function doRun(task: string, opts: RunClaudeOptions): Promise<RunClaudeResult> {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      task,
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--tools",
      "", // 纯文本推理，禁用所有工具，避免权限弹窗
    ];
    // 首次调用带系统提示；resume 时不带（会话已保留）
    if (opts.systemPrompt && !opts.sessionId) {
      args.push("--system-prompt", opts.systemPrompt);
    }
    if (opts.sessionId) {
      args.push("--resume", opts.sessionId);
    }

    const cwd = opts.cwd ?? process.env.HOME ?? process.cwd();
    const child: ChildProcess = spawn("claude", args, { cwd });

    let fullText = "";
    let claudeSessionId = "";
    let costUsd: number | undefined;
    let buffer = "";
    let stderrBuf = "";

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let evt: any;
      try {
        evt = JSON.parse(line);
      } catch {
        return;
      }
      // 捕获会话 ID
      if (evt.session_id && !claudeSessionId) claudeSessionId = evt.session_id;
      // 文本增量
      if (
        evt.type === "stream_event" &&
        evt.event?.type === "content_block_delta" &&
        evt.event?.delta?.type === "text_delta"
      ) {
        const t: string = evt.event.delta.text ?? "";
        if (t) {
          fullText += t;
          opts.onDelta?.(t);
        }
      }
      // 最终结果行（更可靠的完整文本）
      if (evt.type === "result") {
        if (evt.session_id) claudeSessionId = evt.session_id;
        if (typeof evt.result === "string") fullText = evt.result;
        if (typeof evt.total_cost_usd === "number")
          costUsd = evt.total_cost_usd;
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf += chunk;
    });

    const finalize = () => {
      if (buffer.trim()) handleLine(buffer);
      buffer = "";
    };

    child.on("close", (code) => {
      finalize();
      if (code !== 0) {
        reject(new Error(`claude exited ${code}: ${stderrBuf.slice(-500)}`));
        return;
      }
      resolve({ text: fullText, claudeSessionId, costUsd });
    });
    child.on("error", (err) => reject(err));

    if (opts.signal) {
      opts.signal.addEventListener(
        "abort",
        () => {
          child.kill("SIGTERM");
        },
        { once: true },
      );
    }

    // 超时保护：防止 claude 子进程挂起导致整轮任务卡死（busy 无法复位）
    const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
    let settled = false;
    const markSettled = () => {
      settled = true;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      reject(new Error(`claude 超时 (${timeoutMs / 1000}s)`));
    }, timeoutMs);
    child.on("close", () => markSettled());
    child.on("error", () => markSettled());
  });
}
