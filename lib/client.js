// 自动思考深度客户端实时胶囊
//
// 挂到 DSH Web 的 conversation.composer.dock 插槽（输入框底栏，与影子盘状态条同级）。
// 档位由宿主侧 agent/request 瀑布决策，客户端只轮询只读路由 /api/auto-reasoning.effort。
//
// 会话隔离：决策在宿主侧按 sessionId 归档，这里把当前会话 id 作为查询参数带上，
// 否则多会话会共享同一条「最近一次」记录。
// 会话 id 取自对话根节点的 data-conversation-session 属性 —— 该属性由
// @deepseek-ai/dsh-client-ui-conversation 渲染，是客户端唯一可见的会话身份来源。
window.__ModuleLoader__.load({
  id: "dsh-yum-preset",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require("react");

    const T = {
      ink2: 'var(--dsw-alias-label-secondary, GrayText)',
      green: 'var(--dsw-alias-state-success-primary, #1a7f37)',
      amber: 'var(--dsw-alias-state-warn-primary, #9a6700)',
      red: 'var(--dsw-alias-state-error-primary, #c0392b)',
      purple: '#a855f7',
      blue: '#3b82f6',
    };

    const EFFORT_COLORS = [
      [/^(max|xhigh)$/, T.purple],
      [/^high$/, T.red],
      [/^medium$/, T.amber],
      [/^(low|minimal)$/, T.green],
    ];

    const colorFor = (level) => {
      const l = String(level || '').toLowerCase();
      for (const [re, c] of EFFORT_COLORS) if (re.test(l)) return c;
      return T.blue;
    };

    /** 当前会话 id；DOM 上没有（hero 态 / 加载中）时返回空串。 */
    const currentSessionId = () => {
      try {
        const el = document.querySelector('[data-conversation-session]');
        return el ? el.getAttribute('data-conversation-session') || '' : '';
      } catch {
        return '';
      }
    };

    const VIA_LABEL = {
      sentinel: '会话首次',
      echo: '每轮重评',
      orphan: '子代理接管',
      forced: '强制接管',
      handpicked: '用户手选',
    };

    const SKIP_LABEL = {
      'no-ladder': '模型无档位 · 回落默认',
      error: '决策异常 · 回落默认',
      'no-prompt': '取不到提示词 · 按 routine 评分',
    };

    const AutoEffortPill = () => {
      const [level, setLevel] = React.useState(null);
      const [score, setScore] = React.useState(null);
      const [detail, setDetail] = React.useState('');
      // 2026-10-30 大肥鱼修：`backend` 一直**没声明**，但 :134 调 setBackend(...)、
      // :183/:205 在 render 里读 backend ⇒ 渲染期 ReferenceError ⇒ 整个胶囊子树被
      // React 拆掉，表现为「插件 UI 凭空消失、宿主日志一条不报」。补上声明即修。
      const [backend, setBackend] = React.useState(null);
      const [forced, setForced] = React.useState(false);
      const [singleTier, setSingleTier] = React.useState(false);
      const [handpicked, setHandpicked] = React.useState(null);
      // 2026-10-23 Round 253：判档是**主通道**答的还是**备用通道**答的。
      //   主通道是免费档 `jev-1.13-free` + 3.5s 超时，实测多数决策由备用通道
      //   `typesafe/jev-1.14` 代答 —— 这直接影响「这个档位可信不可信」，必须可见。
      // 2026-10-30 R422：模型阶梯的**天花板**。阶梯里没有 max 时（如
      //   antigravity/gemini-3.8-flash 只有 low/medium/high），score>8 想要 max 也只能
      //   回退到 high ⇒ 该会话物理上出不了 max。旧 UI 只显示阶梯名，看起来像「max 坏了」，
      //   现在把「本模型最高 X 档」明写出来。
      const [ceiling, setCeiling] = React.useState(null);
        // Round 257：主通道 429 冷却是否让这次决策跳过了主通道（+ 剩余时长）
        const [primarySkipped, setPrimarySkipped] = React.useState(false);
        const [cooldownMs, setCooldownMs] = React.useState(0);
      const [busy, setBusy] = React.useState(false);
      const [hint, setHint] = React.useState('');

      // 胶囊三态（2026-10-05 默认语义反转后）：
      //   auto      = 默认接管。遇用户手选则让位（这是用户的显式选择，不该被覆盖）
      //   forced    = 点击后。无条件接管，连手选也压过 —— 手选期间回到 auto 的唯一出口
      //   让位中    = 刚检测到手选档位，暂不接管
      const toggleForced = async () => {
        const sid = currentSessionId();
        if (sid === '') { setHint('没有可用的会话 id，点不动'); return; }
        setBusy(true);
        try {
          const res = await fetch('/api/auto-reasoning.force', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, forced: !forced }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.ok !== true) {
            setHint(`切换失败 HTTP ${res.status}`);
            return;
          }
          setForced(data.forced === true);
          setHint(data.forced
            ? '已强制接管：即使你手选档位也由插件决定'
            : '已回到默认：手选档位时自动让位');
        } catch (e) {
          setHint('切换失败：' + String(e).slice(0, 60));
        } finally {
          setBusy(false);
        }
      };

      React.useEffect(() => {
        let cancelled = false;

        const poll = async () => {
          try {
            const sid = currentSessionId();
            const url = '/api/auto-reasoning.effort' + (sid ? '?sessionId=' + encodeURIComponent(sid) : '');
            const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
            if (!res.ok) return;
            const data = await res.json();
            if (cancelled || !data) return;
            if (typeof data.forced === 'boolean') setForced(data.forced);
            if (typeof data.handpickedEffort === 'string') setHandpicked(data.handpickedEffort);
            else if (!forced) setHandpicked(null);

            const d = data.decision;
            if (d) {
              setLevel(d.effort);
              setScore(d.score);
              setBackend(typeof d.backend === 'string' ? d.backend : null);
              setPrimarySkipped(d.primarySkipped === true);
              setCooldownMs(Number(d.primaryCooldownMs) || 0);
              const isSingle = Boolean(d.singleTier || (Array.isArray(d.ladder) && d.ladder.length === 1));
              setSingleTier(isSingle);
              // 天花板：阶梯里没有 max 时明说「本模型最高 X 档」，避免被读成「max 坏了」。
              // ⚠ 现场算、不取服务端串 —— 服务端串是**全局最后一次**决策的，
              //   而这里是**本会话**的 ladder，两者在并发会话下不是一回事。
              setCeiling(
                isSingle || !Array.isArray(d.ladder) || d.ladder.length === 0
                  ? null
                  : d.ladder.includes('max')
                    ? null
                    : (['xhigh', 'high', 'medium', 'low', 'minimal'].find((t) => d.ladder.includes(t)) ?? null),
              );
              const via = VIA_LABEL[d.via] ? ` · ${VIA_LABEL[d.via]}` : '';
              if (d.skipped && !d.effort) {
                // 插件接管了，但没能产出档位：显式说出来，别让它看起来像「插件没挂」
                setDetail(`${d.model} · ${SKIP_LABEL[d.skipped] || d.skipped} · ${d.skippedDetail || ''}${via}`);
                return;
              }
              const singleNote = isSingle ? ' · ⚠ 单档无选择' : '';
              const ceilingNote = ceiling ? ` · 本模型最高 ${ceiling} 档(无 max)` : '';
              setDetail(
                `${d.model} · ${d.reason} · src=${d.source || '?'} · 阶梯 ${Array.isArray(d.ladder) ? d.ladder.join('/') : '-'}${singleNote}${ceilingNote}${via} · 会话 ${d.sessionId}` +
                  (d.skipped ? ` · ⚠ ${SKIP_LABEL[d.skipped] || d.skipped}` : '')
              );
              return;
            }
            setCeiling(null);
            setSingleTier(false);
            setLevel(null);
            setScore(null);
            setDetail(
              data.enabled
                ? `已见 agent/request ${data.seen} 次 · 接管 ${data.takenOver || 0} 次 · 本会话尚无决策`
                : '插件未启用',
            );
          } catch {}
        };

        poll();
        const timer = setInterval(poll, 3000);
        return () => { cancelled = true; clearInterval(timer); };
      }, []);

      const color = forced ? T.purple : handpicked ? T.ink2 : colorFor(level);
      // 备用通道代答时加 `·备用`：让「这个档位是谁判的」在 UI 上可见，
      // 而不是只能翻 /api 的 reason 后缀才知道。
      const fbMark = backend === 'jev-model-fallback' ? '·备用' : '';
      // 冷却标记：这次决策**没打主通道**（主通道 429 冷却中）。
      // 与 ·备用 分开标：·备用 只说「谁答的」，·冷却 说「为什么没打主通道」。
      const coolMark = primarySkipped ? '·冷却' : '';
      const label = forced
        ? `⚡强制接管 (${level ?? '待定'}${singleTier ? '·单档' : ''}${fbMark}${coolMark})`
        : handpicked
          ? `让位给手选 ${handpicked}`
          : level
            ? singleTier
              ? `Auto (${level}${fbMark}${coolMark}) · 单档`
              : `Auto (${level}${fbMark}${coolMark})`
            : 'auto · 待接管';
      const text = label + (score == null || singleTier ? '' : ` · ${score}/10`);
      const title =
        (forced
          ? `【强制接管中】本会话所有请求的档位都由插件决定，你手选的档位也会被压过。${singleTier ? '（该模型为单档模型，无法调档）' : ''}点击 = 回到默认。`
          : handpicked
            ? `【已让位】检测到你手选了「${handpicked}」，插件不接管。点击 = 强制接管，压过手选。`
            : singleTier
              ? `【单档模型·无选择空间】该模型网关仅提供单一思考档位 (${level})，无法按任务复杂度动态升降档。`
              : '【默认自动接管】档位由插件按任务复杂度逐轮决定。你手选档位时插件会自动让位。') +
        (backend === 'jev-model-fallback'
          ? '\n⚠ 本次档位由**备用通道**代答（主通道是免费档 + 3.5s 超时，没答上来）。备用通道的判档质量未经校准，仅供参考。'
          : '') +
        (primarySkipped
          ? '\n⏳ 主通道正处于 429 冷却（免费档配额耗尽），本次**直接跳过**了它，剩余约 '
            + Math.round(cooldownMs / 1000) + 's。冷却期内不再浪费一次必败请求。'
          : '') +
        (hint ? '\n' + hint : '') + (detail ? '\n' + detail : '');

      return React.createElement(
        'div',
        {
          title,
          role: 'button',
          onClick: toggleForced,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '2px 8px',
            borderRadius: 999,
            border: `${forced ? '2px' : '1px'} solid ${color}${forced ? 'cc' : '44'}`,
            background: forced
              ? `color-mix(in srgb, ${color} 22%, transparent)`
              : `color-mix(in srgb, ${color} 10%, transparent)`,
            marginRight: 8,
            maxWidth: 260,
            cursor: busy ? 'progress' : 'pointer',
            opacity: busy ? 0.6 : 1,
            userSelect: 'none',
          },
        },
        [
          React.createElement('span', {
            key: 'dot',
            style: {
              width: 6,
              height: 6,
              borderRadius: 999,
              background: color,
              flexShrink: 0,
              boxShadow: `0 0 6px ${color}`,
            },
          }),
          React.createElement(
            'span',
            {
              key: 'label',
              style: {
                fontSize: 11,
                fontWeight: 700,
                color,
                fontFamily: 'monospace',
                letterSpacing: '0.02em',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              },
            },
            text
          ),
        ]
      );
    };

    // Mobile foreground reconnect (2026-11-05). Reversible: delete this block + its
    // one call in apply(ctx) to roll back.
    // Why: on a sleeping/backgrounded phone Wi-Fi stays up, navigator.onLine stays true,
    // so dsh-client-connection's online/offline watcher never fires. A half-open
    // WebSocket never emits close, so ConnectionController stays "connected" until the
    // user manually pulls to refresh. On returning to foreground call the public
    // connection.reconnect() (MANUAL_RECONNECT) once, throttled.
    function installMobileReconnect(ctx) {
      if (typeof window === 'undefined' || typeof document === 'undefined') return;
      // Touch-only gate (2026-11-05): desktop browsers also fire visibilitychange/focus
      // when a tab is restored or the window is minimized. Only phones/tablets with a
      // coarse primary pointer should install the foreground reconnect listener.
      var coarse = false;
      try {
        coarse = (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
          || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0);
      } catch (e) {}
      if (!coarse) return;
      var KEY = '__MOBILE_RECONNECT__';
      if (window[KEY] && window[KEY].installed) return window[KEY];
      var state = window[KEY] = window[KEY] || {};
      if (state.installed) return state;

      state.installed = true;
      state.version = '20261105.1';
      state.reconnects = 0;
      state.MIN_AWAY_MS = 2500;
      state.COOLDOWN_MS = 4000;
      state.startedAt = Date.now();
      state.lastActiveAt = Date.now();
      state.HEARTBEAT_MS = 3000;
      state.GAP_MS = 6000;
      state.hiddenAt = 0;
      state.lastReconnectAt = 0;
      state.lastForegroundAt = 0;
      state.lastReason = '';
      state.lastReconnectReason = '';
      state.lastBeforeGen = null;
      state.lastError = '';

      function getConnection() {
        try { return ctx.get('connection'); } catch (e) { return null; }
      }

      function onForeground(reason) {
        var now = Date.now();
        state.lastForegroundAt = now;
        state.lastReason = reason;
        if (document.hidden) return;
        if (now - state.startedAt < 2000) return;
        var away = state.hiddenAt ? now - state.hiddenAt : 0;
        if (away > 0 && away < state.MIN_AWAY_MS) return;
        if (now - state.lastReconnectAt < state.COOLDOWN_MS) return;
        var connection = getConnection();
        if (!connection || typeof connection.reconnect !== 'function') {
          state.lastError = 'connection service unavailable';
          return;
        }
        var beforeGen = null;
        try {
          var snap = connection.generation && connection.generation.getSnapshot();
          beforeGen = snap && snap.id != null ? snap.id : null;
        } catch (e) {}
        state.lastReconnectAt = now;
        try {
          connection.reconnect();
          state.reconnects += 1;
          state.lastBeforeGen = beforeGen;
          state.lastReconnectReason = reason;
          state.lastError = '';
          state.hiddenAt = 0;
          console.info('[mobile-reconnect] reconnect issued reason=' + reason + ' away=' + away + ' beforeGen=' + String(beforeGen));
        } catch (error) {
          state.lastError = String((error && error.message) || error);
          console.warn('[mobile-reconnect] reconnect threw:', error);
        }
      }

      function onHidden() { state.hiddenAt = Date.now(); }
      function onVisibilityChange() {
        if (document.hidden) onHidden();
        else onForeground('visibilitychange');
      }
      function onFocus() { if (!document.hidden) onForeground('focus'); }
      function onPageShow(event) {
        if (event && event.persisted) onForeground('pageshow:persisted');
        else state.hiddenAt = 0;
      }

      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('blur', onHidden);
      window.addEventListener('focus', onFocus);
      window.addEventListener('pageshow', onPageShow);
      if (!document.hidden) state.hiddenAt = 0;

      // Foreground heartbeat: no event needed. When the page is frozen/backgrounded
      // timers stop (or document.hidden blocks this branch), so lastActiveAt stalls;
      // the first tick after resuming sees a large gap and reconnects. This covers
      // mobile browsers that do not dispatch visibilitychange/focus/pageshow.
      var heartbeat = setInterval(function () {
        if (document.hidden) return;
        var now = Date.now();
        var gap = now - state.lastActiveAt;
        state.lastActiveAt = now;
        if (gap > state.GAP_MS) onForeground('heartbeat-gap');
      }, state.HEARTBEAT_MS);

      state.trigger = function (reason) {
        state.startedAt = 0;
        onForeground(reason || 'manual');
      };
      state.dispose = function () {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('blur', onHidden);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('pageshow', onPageShow);
        clearInterval(heartbeat);
        state.installed = false;
      };
      return state;
    }

    function apply(ctx) {
      installMobileReconnect(ctx);
      const slots = ctx.get("slots");
      if (!slots) {
        // 2026-10-30 大肥鱼：原来这里是 `if (!slots) return;` —— 拿不到 slots 就**静默返回**，
        // 表现为「插件 UI 凭空消失、无日志无告警」，与 dsh-ops 记的
        // 「ctx.inject(["webServer"], register) 静默不执行」同族。
        // 只加痕迹，不改控制流（仍然 return，不抛错）。
        console.warn('[dsh-yum-preset] slots 服务不可用 ⇒ 自动思考胶囊未挂载（界面不会报错，只会看不见）');
        return;
      }

      slots.inject('conversation.composer.dock', () => {
        // 第二条痕迹：inject 的工厂函数只有在该 slot 真正渲染时才会被调用。
        // 若这条不出现，说明 slots 服务在、但 dock 位置没人渲染 ⇒ 与「没挂载」不同病。
        console.warn('[dsh-yum-preset] 自动思考胶囊已挂载到 conversation.composer.dock');
        return slots.register(
          { name: 'conversation.composer.dock', id: 'auto-reasoning-pill', order: 5 },
          () => React.createElement(AutoEffortPill, null)
        );
      });
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  },
});
