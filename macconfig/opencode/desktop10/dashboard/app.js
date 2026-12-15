const $ = id => document.getElementById(id);
const make = (tag, text) => {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
};
const time = value => new Date(value).toLocaleTimeString('en-US', {hour:'numeric',minute:'2-digit'});
const day = value => {
  // A date without a time is a label, not midnight UTC.
  const date = new Date(value.length === 10 ? value+'T12:00' : value);
  return date.toLocaleDateString('en-US', {month:'short',day:'numeric',year:'numeric'});
};
let data = {};
let online = false;
let synced;

function navigate() {
  const pages = ['overview','activity','review'];
  const name = pages.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
  for (const id of pages) $(id).hidden = id !== name;
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === '#'+name) a.setAttribute('aria-current','page');
    else a.removeAttribute('aria-current');
  }
  $('pulse').hidden = name === 'review';
  window.scrollTo(0,0);
}
window.addEventListener('hashchange',navigate);
navigate();

const checks = [...document.querySelectorAll('#plan input[type=checkbox]')];
function progress() {
  const done = checks.filter(box => box.checked).length;
  $('progress').hidden = !checks.length;
  $('progress').textContent = `${done}/${checks.length} done`;
  $('progress').style.setProperty('--done', `${100*done/(checks.length || 1)}%`);
  const first = checks.find(box => !box.checked);
  for (const box of checks) box.closest('article').classList.toggle('priority',box===first);
  const jump = $('jump');
  jump.hidden = false;
  jump.disabled = !first;
  jump.textContent = first ? `Next: ${first.dataset.next || first.getAttribute('aria-label')} →`
                           : 'Nothing needs your attention';
  jump.onclick = () => {
    const details = first.closest('article').querySelector('details');
    details.open = true;
    details.querySelector('summary').focus({preventScroll:true});
    details.scrollIntoView({block:'center'});
  };
}
async function initPlan() {
  const status = $('plan-save');
  for (const box of checks) box.disabled = true;
  let records = {};
  try { records = await window.desktop10.load(); }
  catch { status.textContent = 'Could not load saved progress.'; }
  for (const box of checks) {
    const key = 'focus:'+box.id;
    box.checked = records[key]?.value ?? (localStorage.getItem(key) === 'done');
    box.disabled = false;
    box.onchange = async () => {
      box.disabled = true;
      status.textContent = 'Saving…';
      try {
        await window.desktop10.save(key,box.checked);
        localStorage.removeItem(key);
        status.textContent = 'Saved';
      } catch {
        box.checked = !box.checked;
        status.textContent = 'Not saved. Try again.';
      } finally {
        box.disabled = false;
        progress();
      }
    };
  }
  progress();
}
initPlan();

function tick() {
  const now = new Date();
  const h = now.getHours();
  $('greeting').textContent = h<5 ? 'Hey' : h<12 ? 'Good morning' : h<18 ? 'Good afternoon' : 'Good evening';
  $('date').textContent = now.toLocaleDateString('en-US',{weekday:'long',month:'long',day:'numeric'})+' · '+time(now);
  const a = online && data.agent;
  const active = a?.status === 'active';
  const due = Math.ceil((a?.nextDueAt - Date.now())/1000);
  const late = active && due < -60;
  const failed = a?.lastOutcome === 'failed';
  $('status').toggleAttribute('data-warn', !active || late || failed);
  $('health').textContent = !online ? 'Disconnected' : !a ? 'Moby unavailable'
    : !active ? `Schedule ${a.status}` : late ? 'Check overdue' : failed ? 'Last check failed'
    : a.busy ? 'Moby working' : 'Moby online';
  $('next').textContent = !active || late ? '' : due > 0
    ? `· Check in ${Math.floor(due/60)}:${String(due%60).padStart(2,'0')}` : '· Check due now';
  $('sync').textContent = synced ? `${online ? 'Synced' : 'Last synced'} at ${time(synced)}` : '';
}
setInterval(tick,1000);

function session() {
  const a = data.agent;
  $('metrics').replaceChildren();
  if (!a || !online) $('metrics').textContent = 'Live status unavailable.';
  else for (const [k,v] of Object.entries({
    Model:a.model, Session:a.busy?'Working':'Idle', Schedule:a.status,
    'Last check':a.lastRunAt ? `${time(a.lastRunAt)} · ${a.lastOutcome}` : '—',
    'Next check':a.nextDueAt ? time(a.nextDueAt) : '—', 'Total checks':a.runCount,
  })) $('metrics').append(make('dt',k),make('dd',v));
  $('watchers').replaceChildren();
  for (const w of data.watches || []) {
    const p = make('p',w.title || w.name);
    const when = w.checked ? new Date(w.checked).toLocaleString() : 'No checks yet';
    p.append(make('small',`${w.error?'Check failed':'Last check'} · ${when}`));
    $('watchers').append(p);
  }
  if (!data.watches?.length) $('watchers').textContent = data.watches ? 'No URL watchers.' : 'Unavailable';
}
$('info').onclick = $('status').onclick = () => $('session').showModal();
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelector('button').onclick = () => dialog.close();
  dialog.onclick = e => { if (e.target === dialog && !dialog.matches(':hover')) dialog.close(); };
}

function timeline() {
  $('recent').replaceChildren();
  $('history').replaceChildren();
  if (!data.activity?.length) {
    $('recent').textContent = $('history').textContent = data.activity ? 'No work logged yet.' : 'Activity unavailable.';
    return;
  }
  // Some old headings have only a date. Group after converting timestamped
  // entries to local time, keeping the overview in original log order.
  const groups = new Map();
  data.activity.forEach(({title,date},i) => {
    const dateLabel = day(date);
    if (!groups.has(dateLabel)) {
      const group = document.createElement('ol');
      group.className = 'timeline';
      groups.set(dateLabel,group);
    }
    const row = make('li',title);
    const stamp = make('time',date.length>10 ? time(date) : dateLabel.split(',')[0]);
    stamp.dateTime = date;
    stamp.title = dateLabel;
    row.append(stamp);
    if (i<5) $('recent').append(row.cloneNode(true));
    if (date.length===10) stamp.remove();
    row.id = 'log-'+i;
    groups.get(dateLabel).append(row);
  });
  for (const [label,group] of groups) $('history').append(make('h3',label),group);
}

function reviews() {
  const list = $('items');
  list.replaceChildren();
  const count = data.review?.filter(x => x.status === 'open').length;
  $('count').hidden = !count;
  $('count').textContent = count || '';
  data.review?.forEach((item,i) => {
    if ($('filter').value && item.status !== $('filter').value) return;
    const card = document.createElement('div');
    card.className = 'panel';
    card.id = 'item-'+i;
    card.append(make('small',`${item.status} · ${day(item.date)}`),make('h3',item.title),make('p',item.ask));
    list.append(card);
  });
  if (!list.children.length) list.textContent = data.review ? 'No matching reviews.' : 'Review queue unavailable.';
}
$('filter').onchange = reviews;

function graph() {
  const key = $('source').value;
  const chart = $('chart');
  chart.replaceChildren();
  if (!data.events) {
    $('summary').textContent = 'Inbox history unavailable.';
    return;
  }
  const numbers = data.events.map(e => key === 'all' ? e.mail+e.messages+e.other : e[key]);
  const max = Math.max(1,...numbers);
  const start = new Date(data.events[0].start);
  const since = start.toLocaleDateString('en-US',{month:'short',day:'numeric'});
  const summary = `${numbers.reduce((a,b)=>a+b,0)} processed since ${since}, ${time(start)}`;
  $('summary').textContent = summary;
  data.events.forEach((e,i) => {
    const bar = document.createElement('button');
    const fill = document.createElement('span');
    fill.style.height = 100*numbers[i]/max+'%';
    if (!numbers[i]) fill.style.background = '#45475a';
    const detail = `${time(e.start)} · ${e.mail} mail · ${e.messages} messages · ${e.other} other`;
    bar.setAttribute('aria-label',detail);
    bar.onfocus = bar.onmouseenter = bar.onclick = () => $('summary').textContent = detail;
    bar.onblur = bar.onmouseleave = () => $('summary').textContent = summary;
    bar.append(fill);
    chart.append(bar);
  });
}
$('source').onchange = graph;

function search() {
  const results = $('matches');
  results.replaceChildren();
  const query = $('query').value.trim().toLowerCase();
  function add(kind,title,body,show) {
    if (!(title+' '+body).toLowerCase().includes(query)) return;
    const result = make('button',title);
    result.append(make('small',kind));
    result.onclick = () => {
      $('search').close();
      const target = show();
      requestAnimationFrame(() => {
        target.scrollIntoView({block:'center'});
        target.classList.add('highlight');
        setTimeout(()=>target.classList.remove('highlight'),1800);
      });
    };
    results.append(result);
  }
  for (const d of document.querySelectorAll('#plan details')) {
    add('Focus',d.querySelector('summary').firstChild.textContent,d.textContent,()=>{
      location.hash='overview';
      d.open=true;
      return d;
    });
  }
  data.review?.forEach((r,i)=>add('Review',r.title,r.ask,()=>{
    $('filter').value='';
    reviews();
    location.hash='review';
    return $('item-'+i);
  }));
  data.activity?.forEach((r,i)=>add('Activity · '+day(r.date),r.title,r.date,()=>{
    location.hash='activity';
    return $('log-'+i);
  }));
  if (!results.children.length) results.textContent = 'No results found.';
}
$('query').oninput = search;
$('query').onkeydown = e => { if (e.key==='Enter') $('matches').firstElementChild?.click(); };
$('find').onclick = () => {
  $('query').value='';
  search();
  $('search').showModal();
};
document.addEventListener('keydown',e=>{
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==='k' && !$('session').open) {
    e.preventDefault();
    $('find').click();
  }
});

async function refresh() {
  try {
    const response = await fetch('/api/live',{signal:AbortSignal.timeout(13000)});
    if (!response.ok) throw new Error(response.status);
    const latest = await response.json();
    const previous = data;
    data = latest;
    online = true;
    synced = Date.now();
    const changed = key => JSON.stringify(previous[key]) !== JSON.stringify(latest[key]);
    if (changed('activity')) timeline();
    if (changed('review')) reviews();
    if (changed('events')) graph();
    if ($('search').open && (changed('review')||changed('activity'))) search();
  } catch {
    online = false;
    if (!synced) {
      $('sync').textContent = 'Unable to sync';
      timeline();
      reviews();
      graph();
    }
  }
  session();
  tick();
}
refresh();
setInterval(()=>{ if (!document.hidden) refresh(); },15000);
document.addEventListener('visibilitychange',()=>{ if (!document.hidden) refresh(); });
