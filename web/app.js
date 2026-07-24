const { createApp, ref, reactive, computed, nextTick, onMounted } = Vue;

const AGENT_COLORS = {
  researcher: '#3b82f6',
  writer: '#10b981',
  coder: '#f59e0b',
  critic: '#ef4444',
};

createApp({
  setup() {
    const agents = ref([]);
    const sessions = ref([]);
    const currentSessionId = ref(null);
    const sessionTitle = ref('');
    const messages = ref([]); // {key, type:'user'|'agent'|'chip', ...}
    const input = ref('');
    const busy = ref(false);
    const wsReady = ref(false);
    const badge = reactive({ show: false, type: 'goal' });
    const timelineEl = ref(null);
    const inputEl = ref(null);

    // @ 补全状态
    const ac = reactive({ show: false, items: [], active: 0, atIdx: -1 });

    let ws = null;
    let nodeStack = []; // 当前 agent 卡片引用栈，delta 路由到栈顶
    let keySeq = 0;

    const canSend = computed(
      () => !busy.value && !!currentSessionId.value && input.value.trim() && wsReady.value,
    );

    function agentColor(id) {
      return AGENT_COLORS[id] || '#8b5cf6';
    }
    function escapeHtml(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
    function scrollBottom() {
      nextTick(() => {
        const el = timelineEl.value;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }

    // ---------- 初始化 ----------
    async function init() {
      try {
        agents.value = await (await fetch('/api/agents')).json();
      } catch (e) {
        console.error('fetch agents failed', e);
      }
      await loadSessions();
      connectWs();
    }

    function connectWs() {
      ws = new WebSocket(`ws://${location.host}/`);
      ws.onopen = () => {
        wsReady.value = true;
        console.log('ws connected');
      };
      ws.onmessage = (e) => handleEvent(JSON.parse(e.data));
      ws.onclose = () => {
        wsReady.value = false;
        console.log('ws closed, reconnect in 1s');
        setTimeout(connectWs, 1000);
      };
      ws.onerror = (e) => console.error('ws error', e);
    }

    // ---------- 会话 ----------
    async function loadSessions() {
      const res = await fetch('/api/sessions');
      sessions.value = await res.json();
    }
    async function createSession() {
      const title = `新会话 ${sessions.value.length + 1}`;
      const res = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      const s = await res.json();
      await loadSessions();
      openSession(s.id);
    }
    async function openSession(id) {
      currentSessionId.value = id;
      const res = await fetch(`/api/sessions/${id}`);
      const data = await res.json();
      sessionTitle.value = data.session.title;
      badge.show = false;
      // 回放历史
      messages.value = [];
      nodeStack = [];
      for (const m of data.messages) {
        if (m.role === 'user') {
          messages.value.push({ key: ++keySeq, type: 'user', text: m.content });
        } else {
          messages.value.push({
            key: ++keySeq,
            type: 'agent',
            agentId: m.agentId,
            agentName: agentName(m.agentId),
            depth: m.depth,
            text: m.content,
            done: true,
          });
        }
      }
      scrollBottom();
    }
    function agentName(id) {
      const a = agents.value.find((x) => x.id === id);
      return a ? a.name : id;
    }

    // ---------- 事件处理 ----------
    function handleEvent(evt) {
      if (evt.type === 'connected') return;
      if (evt.type === 'error') {
        pushChip('⚠ ' + escapeHtml(evt.message), 'err');
        return;
      }
      if (!currentSessionId.value || evt.sessionId !== currentSessionId.value) return;

      switch (evt.type) {
        case 'turn_start':
          messages.value.push({ key: ++keySeq, type: 'user', text: evt.userMessage });
          nodeStack = [];
          busy.value = true;
          scrollBottom();
          break;
        case 'task_classified':
          badge.show = true;
          badge.type = evt.taskType;
          break;
        case 'agent_start': {
          const card = reactive({
            key: ++keySeq,
            type: 'agent',
            agentId: evt.agentId,
            agentName: evt.agentName,
            depth: evt.depth,
            text: '',
            done: false,
          });
          messages.value.push(card);
          nodeStack.push(card);
          if (evt.task) {
            pushChip(
              `<span style="color:#64748b">▸ ${escapeHtml(
                evt.callerId ? '@' + evt.callerId : '用户',
              )} 指派任务</span>`,
            );
          }
          scrollBottom();
          break;
        }
        case 'agent_delta': {
          const top = nodeStack[nodeStack.length - 1];
          if (top) top.text += evt.text;
          scrollBottom();
          break;
        }
        case 'agent_end': {
          const top = nodeStack[nodeStack.length - 1];
          if (top) {
            top.done = true;
            if (evt.output) top.text = evt.output;
          }
          nodeStack.pop();
          scrollBottom();
          break;
        }
        case 'agent_call':
          pushChip(
            `<span style="color:${agentColor(evt.fromAgentId)}">@${escapeHtml(
              evt.fromAgentId,
            )}</span> → 调用 <span style="color:${agentColor(
              evt.toAgentId,
            )}">@${escapeHtml(evt.toAgentId)}</span>：${escapeHtml(evt.task)}`,
            'call',
          );
          break;
        case 'result_returned':
          pushChip(
            `<span style="color:${agentColor(evt.fromAgentId)}">@${escapeHtml(
              evt.fromAgentId,
            )}</span> 结果已回传 <span style="color:${agentColor(
              evt.toAgentId,
            )}">@${escapeHtml(evt.toAgentId)}</span> 继续`,
            'result',
          );
          break;
        case 'verify':
          pushChip(
            `验证：${
              { satisfied: '✅ 已满足', unsatisfied: '❌ 未满足', uncertain: '❓ 无法判断' }[
                evt.status
              ]
            } ${escapeHtml(evt.detail || '')}`,
            evt.status,
          );
          break;
        case 'nudge':
          pushChip(`🔁 催促 @${escapeHtml(evt.agentId)} 继续`, 'nudge');
          break;
        case 'discussion_complete':
          pushChip(`🛑 @${escapeHtml(evt.agentId)} 终止讨论`, 'done');
          break;
        case 'task_complete':
          pushChip(`✅ @${escapeHtml(evt.agentId)} 任务达成`, 'done');
          break;
        case 'escalate':
          pushChip(`⤴ 上升用户：${escapeHtml(evt.message)}`, 'escalate');
          break;
        case 'turn_end':
          busy.value = false;
          nodeStack = [];
          scrollBottom();
          break;
      }
    }

    function pushChip(html, cls) {
      messages.value.push({ key: ++keySeq, type: 'chip', html, cls: cls || '' });
      scrollBottom();
    }

    // ---------- 发送 ----------
    function sendMessage() {
      if (!canSend.value) return;
      ws.send(JSON.stringify({ type: 'message', sessionId: currentSessionId.value, text: input.value.trim() }));
      input.value = '';
      ac.show = false;
    }

    // ---------- @ 补全 ----------
    function onInput() {
      const ta = inputEl.value;
      const pos = ta.selectionStart;
      const before = input.value.slice(0, pos);
      const atIdx = before.lastIndexOf('@');
      if (atIdx === -1) {
        ac.show = false;
        return;
      }
      const chBefore = atIdx === 0 ? ' ' : before[atIdx - 1];
      if (!/\s/.test(chBefore)) {
        ac.show = false;
        return;
      }
      const frag = before.slice(atIdx + 1);
      if (frag.includes(' ') || frag.includes('\n') || frag.length > 24) {
        ac.show = false;
        return;
      }
      const matches = agents.value.filter((a) => a.id.startsWith(frag.toLowerCase()));
      if (!matches.length) {
        ac.show = false;
        return;
      }
      ac.items = matches;
      ac.active = 0;
      ac.atIdx = atIdx;
      ac.show = true;
    }

    function pickAutocomplete(id) {
      const ta = inputEl.value;
      const pos = ta.selectionStart;
      const before = input.value.slice(0, pos);
      const after = input.value.slice(pos);
      const atIdx = ac.atIdx;
      input.value = before.slice(0, atIdx) + '@' + id + ' ' + after;
      const newPos = atIdx + id.length + 2;
      nextTick(() => {
        ta.focus();
        ta.setSelectionRange(newPos, newPos);
      });
      ac.show = false;
    }

    function onKeydown(e) {
      // 拦截按键自动重复：避免"Enter 选中 Agent"后紧接着的重复 Enter 触发发送
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (ac.show && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab')) {
        e.preventDefault();
        if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
          ac.active = (ac.active + 1) % ac.items.length;
        } else {
          ac.active = (ac.active - 1 + ac.items.length) % ac.items.length;
        }
        return;
      }
      if (ac.show && (e.key === 'Enter' || e.key === 'Return')) {
        e.preventDefault();
        pickAutocomplete(ac.items[ac.active].id);
        return;
      }
      if (ac.show && e.key === 'Escape') {
        ac.show = false;
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    }

    onMounted(init);

    return {
      agents,
      sessions,
      currentSessionId,
      sessionTitle,
      messages,
      input,
      busy,
      badge,
      ac,
      timelineEl,
      inputEl,
      canSend,
      agentColor,
      createSession,
      openSession,
      sendMessage,
      onInput,
      onKeydown,
      pickAutocomplete,
    };
  },
}).mount('#app');
