// Served independently of the agent's page. A rewrite can replace every widget
// without losing the conversation, an outstanding reply or an unsent draft.
(() => {
  const host = document.createElement('desktop10-chat');
  document.body.append(host);
  const root = host.attachShadow({mode:'open'});
  root.innerHTML = `
    <style>
      :host {display:block;height:54px;color-scheme:dark;--peach:#fab387;--ink:#1e1e2e}
      * {box-sizing:border-box}
      [hidden] {display:none!important}
      .dock {
        position:fixed;z-index:2147483646;right:max(16px,env(safe-area-inset-right));
        bottom:max(16px,env(safe-area-inset-bottom));font:13px/1.55 Hack,monospace;
        color:#cdd6f4;letter-spacing:normal;text-align:left;
      }
      button,textarea {font:inherit;color:inherit;background:none;border:0;margin:0}
      button {display:flex;align-items:center;justify-content:center;cursor:pointer;gap:9px;padding:0}
      button:focus-visible,textarea:focus-visible {outline:2px solid var(--peach);outline-offset:3px}
      button:disabled {opacity:.46;cursor:default}
      button:enabled:hover {filter:brightness(1.12)}
      svg {width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
      #launch,#send {color:var(--ink);background:var(--peach);font-weight:bold;border-radius:12px}
      #launch {height:44px;padding:0 17px;box-shadow:0 4px 20px #11111b80}
      #launch.unread::after {content:"";width:10px;height:10px;background:#a6e3a1;position:absolute;top:-3px;right:-3px;border:3px solid var(--ink);border-radius:50%}
      section {
        display:flex;flex-direction:column;width:min(380px,100vw - 32px);height:min(465px,100dvh - 40px);
        border:1px solid #fab38766;background:var(--ink);border-radius:16px;
        box-shadow:0 18px 60px #11111bbd,0 4px 10px #11111b66;overflow:hidden;
      }
      header {display:flex;align-items:center;gap:10px;padding:12px 16px;background:#28283d;
        color:var(--peach);font-size:15px;font-weight:700;border-bottom:1px solid #fab38729}
      #close {margin-left:auto;border-radius:6px;width:30px;height:30px}
      #close:hover {background:#fab38718}
      #log {overflow:auto;overscroll-behavior:contain;padding:14px;flex:1;min-height:0;scrollbar-width:thin}
      #intro {padding:8px 4px;color:#a6adc8}
      h3 {font-size:16px;margin:0 0 6px;color:#cdd6f4}
      #intro button {margin-top:12px;border:1px solid #fab38744;border-radius:9px;padding:7px 10px;color:var(--peach);text-align:left}
      #intro button:hover {background:#fab3870a}
      p {padding:10px 12px;margin:0 0 12px;white-space:pre-wrap;overflow-wrap:anywhere;
        width:fit-content;max-width:94%;border-radius:12px 12px 12px 3px;background:#313146}
      p.mine {margin-left:auto;border-radius:12px 12px 3px 12px;background:#fab38724;color:#f5e0dc}
      #status {color:#a6adc8;font-size:12px;padding:0 16px 9px}
      #status:empty {display:none}
      #composer {display:flex;align-items:end;gap:8px;margin:0 12px 12px;padding:8px;border-radius:12px;
        border:1px solid #585b70;background:#181825}
      #composer:focus-within {border-color:var(--peach)}
      textarea {outline:none!important;flex:1;min-width:0;resize:none;padding:6px 3px;max-height:112px}
      textarea::placeholder {color:#9399b2}
      #send {width:34px;height:34px;border-radius:8px}
      @media(max-width:500px){textarea {font-size:16px}}
      ::selection {background:var(--peach);color:var(--ink)}
    </style>
    <div class="dock">
      <button id="launch" aria-label="Chat with Desktop 10" aria-controls="panel" aria-expanded="false">
        <svg viewBox="0 0 24 24"><path d="M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 2-2Z"/><path d="M8 9v3m8-3v3"/></svg>
        <span>Chat</span>
      </button>
      <section id="panel" aria-label="Chat with Desktop 10" hidden>
        <header>
          <svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="13" rx="3"/><path d="M12 7V3H9m0 9v3m6-3v3M1 12v3m22-3v3"/></svg>
          Desktop 10
          <button id="close" aria-label="Minimize chat"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>
        </header>
        <div id="log" role="log" aria-label="Conversation">
          <div id="intro">
            <h3>What’s on your mind?</h3>
            Ask your background agent a question or give it a task.
            <button>What’s next today?</button>
            <button>What changed since yesterday?</button>
          </div>
        </div>
        <div id="status" role="status"></div>
        <div id="composer">
          <textarea rows="1" aria-label="Message Desktop 10" placeholder="Message Desktop 10…" maxlength="4000"></textarea>
          <button id="send" aria-label="Send message" disabled>
            <svg viewBox="0 0 24 24"><path d="M12 20V4M5 11l7-7 7 7"/></svg>
          </button>
        </div>
      </section>
    </div>`;

  const $ = id => root.getElementById(id);
  const input = root.querySelector('textarea');
  const key = 'desktop10.chat.v1';
  const chat = JSON.parse(sessionStorage.getItem(key) || '{"turns":[]}');
  const save = () => sessionStorage.setItem(key,JSON.stringify(chat));
  const pending = () => chat.turns.at(-1)?.pending;
  const headers = {'X-Desktop10':'chat'};
  let sending = false;

  function compose() {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    $('send').disabled = sending || pending() || !input.value.trim();
    chat.draft = input.value;
    save();
  }
  function toggle(open) {
    chat.open = open;
    if (open) chat.unread = false;
    $('panel').hidden = !open;
    $('launch').hidden = open;
    $('launch').setAttribute('aria-expanded',String(open));
    $('launch').classList.toggle('unread',!!chat.unread);
    $('launch').querySelector('span').textContent = chat.unread ? 'New reply' : pending() ? 'Waiting…' : 'Chat';
    if (open) {
      compose();
      $('log').scrollTop = $('log').scrollHeight;
      input.focus({preventScroll:true});
    }
    save();
  }
  function bubble(text,mine) {
    const p = document.createElement('p');
    p.classList.toggle('mine',mine);
    p.textContent = text;
    $('log').append(p);
  }
  function render() {
    $('log').querySelectorAll('p').forEach(el => el.remove());
    $('intro').hidden = chat.turns.length > 0;
    for (const turn of chat.turns) {
      bubble(turn.text,true);
      if (turn.answer) bubble(turn.answer,false);
    }
    $('log').scrollTop = $('log').scrollHeight;
  }

  async function receive() {
    const turn = chat.turns.at(-1);
    if (!turn?.pending) return;
    try {
      const response = await fetch(`/api/chat/${turn.id}`,{headers,signal:AbortSignal.timeout(12000)});
      if (!response.ok) throw new Error();
      const result = await response.json();
      const waiting = ['queued','working'].includes(result.state);
      $('status').textContent = waiting ? (result.state === 'queued' ? 'Queued · waiting for the agent…' : 'Working…') : '';
      if (turn.answer !== result.answer) {
        turn.answer = result.answer;
        render();
      }
      if (!waiting) {
        turn.pending = false;
        if (result.state !== 'succeeded' || !turn.answer) {
          turn.answer = [turn.answer,'No complete reply. Check the Desktop 10 session.'].filter(Boolean).join('\n\n');
          render();
        }
        chat.unread = !chat.open;
        compose();
        if (!chat.open) toggle(false);
        return;
      }
    } catch {
      $('status').textContent = 'Reconnecting to the agent…';
    }
    setTimeout(receive,document.hidden ? 10000 : 2500);
  }
  async function send() {
    const text = input.value.trim();
    if (!text || sending || pending()) return;
    sending = true;
    document.body.setAttribute('data-chat-sending','');
    input.readOnly = true;
    $('send').disabled = true;
    $('status').textContent = 'Sending…';
    try {
      const response = await fetch('/api/chat',{
        method:'POST',headers:{...headers,'Content-Type':'application/json'},
        body:JSON.stringify({text}),signal:AbortSignal.timeout(10000)
      });
      if (!response.ok) throw new Error();
      const {id} = await response.json();
      chat.turns = [...chat.turns.slice(-19),{id,text,pending:true}];
      input.value = '';
      $('status').textContent = 'Queued…';
      render();
      receive();
    } catch {
      $('status').textContent = 'Couldn’t confirm delivery. Check the session before retrying.';
    } finally {
      sending = false;
      input.readOnly = false;
      document.body.removeAttribute('data-chat-sending');
      compose();
      if (chat.open) input.focus();
    }
  }
  $('launch').onclick = () => toggle(true);
  $('close').onclick = () => { toggle(false); $('launch').focus(); };
  $('send').onclick = send;
  input.oninput = compose;
  input.onkeydown = e => {
    if (e.key==='Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  };
  root.addEventListener('keydown',e => {
    if (e.key==='Escape' && chat.open) $('close').click();
  });
  for (const btn of $('intro').querySelectorAll('button')) {
    btn.onclick = () => { input.value = btn.textContent; compose(); input.focus(); };
  }
  input.value = chat.draft || '';
  render();
  toggle(!!chat.open);
  receive();
})();
