const $ = (s) => document.querySelector(s);
let token = localStorage.getItem('relay_token');
let me, socket, users = [], rooms = [], online = new Set(), active = null;
let unread = {}, mode = 'login', lastTyping = 0, typingTimer;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/login')) signOut();
    throw new Error(data.error || 'Something went wrong. Try again.');
  }
  return data;
}
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};

/* ----- sign in / create account ----- */
function setMode(m) {
  mode = m;
  const login = m === 'login';
  $('#authSub').textContent = login ? 'Sign in to join the conversation.' : 'Create an account to start chatting.';
  $('#authBtn').textContent = login ? 'Sign in' : 'Create account';
  $('#authSwitch').textContent = login ? 'Create an account' : 'I already have an account';
  $('#p').autocomplete = login ? 'current-password' : 'new-password';
  $('#authErr').textContent = '';
}
$('#authSwitch').onclick = (e) => { e.preventDefault(); setMode(mode === 'login' ? 'register' : 'login'); };
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  $('#authErr').textContent = '';
  try {
    const d = await api(mode === 'login' ? '/api/login' : '/api/register',
      { username: $('#u').value, password: $('#p').value });
    token = d.token;
    localStorage.setItem('relay_token', token);
    me = d.user;
    start();
  } catch (err) { $('#authErr').textContent = err.message; }
};
function signOut() {
  localStorage.removeItem('relay_token');
  token = null;
  if (socket) socket.disconnect();
  location.reload();
}
$('#out').onclick = signOut;

/* ----- start ----- */
async function start() {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  $('#meName').textContent = me.username;
  [users, rooms] = await Promise.all([api('/api/users'), api('/api/rooms')]);
  connect();
  openRoom(rooms.find((r) => r.name === 'general') || rooms[0]);
}
function connect() {
  socket = io({ auth: { token } });
  socket.on('connect', () => {
    $('#status').textContent = 'online';
    $('#status').classList.remove('bad');
    if (active) loadMessages();
  });
  socket.on('disconnect', () => {
    $('#status').textContent = 'reconnecting…';
    $('#status').classList.add('bad');
  });
  socket.on('connect_error', (err) => { if (err.message === 'unauthorized') signOut(); });
  socket.on('presence', (ids) => { online = new Set(ids); renderSide(); });
  socket.on('user:new', (u) => { if (!users.some((x) => x.id === u.id)) users.push(u); renderSide(); });
  socket.on('room:new', (r) => { if (!rooms.some((x) => x.id === r.id)) rooms.push(r); renderSide(); });
  socket.on('message:new', (m) => {
    if (active && m.roomId === active.id) { addMessage(m); }
    else if (m.userId !== me.id) { unread[m.roomId] = (unread[m.roomId] || 0) + 1; renderSide(); }
  });
  socket.on('message:deleted', ({ id }) => {
    const node = document.querySelector(`[data-id="${id}"]`);
    if (node) node.remove();
  });
  socket.on('typing', ({ roomId, username }) => {
    if (!active || roomId !== active.id) return;
    $('#typing').textContent = username + ' is typing…';
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => ($('#typing').textContent = ''), 2000);
  });
}

/* ----- sidebar ----- */
const userName = (id) => (users.find((u) => u.id === id) || {}).username || 'user';
const roomLabel = (r) => r.isDm ? userName(r.members.find((i) => i !== me.id)) : '# ' + r.name;
function item(label, room, extra) {
  const li = el('li');
  if (active && room && active.id === room.id) li.className = 'on';
  const b = el('button');
  const span = el('span', label, extra);
  b.appendChild(span);
  if (room && unread[room.id]) b.appendChild(el('span', unread[room.id], 'badge'));
  li.appendChild(b);
  return [li, b];
}
function renderSide() {
  const lists = { room: $('#roomList'), dm: $('#dmList'), user: $('#userList') };
  Object.values(lists).forEach((l) => (l.innerHTML = ''));
  rooms.filter((r) => !r.isDm).forEach((r) => {
    const [li, b] = item('# ' + r.name, r);
    b.onclick = () => openRoom(r);
    lists.room.appendChild(li);
  });
  rooms.filter((r) => r.isDm).forEach((r) => {
    const other = r.members.find((i) => i !== me.id);
    const [li, b] = item(userName(other), r, 'dot' + (online.has(other) ? ' on' : ''));
    b.onclick = () => openRoom(r);
    lists.dm.appendChild(li);
  });
  users.filter((u) => u.id !== me.id).forEach((u) => {
    const [li, b] = item(u.username, null, 'dot' + (online.has(u.id) ? ' on' : ''));
    b.onclick = async () => {
      try { const r = await api('/api/dm', { userId: u.id }); if (!rooms.some((x) => x.id === r.id)) rooms.push(r); openRoom(r); }
      catch (err) { alert(err.message); }
    };
    lists.user.appendChild(li);
  });
}
$('#addRoom').onclick = async () => {
  const name = prompt('Room name (letters, numbers, dashes)');
  if (!name) return;
  try { const r = await api('/api/rooms', { name }); if (!rooms.some((x) => x.id === r.id)) rooms.push(r); openRoom(r); }
  catch (err) { alert(err.message); }
};
$('#menu').onclick = () => $('#side').classList.toggle('open');

/* ----- messages ----- */
async function openRoom(r) {
  active = r;
  unread[r.id] = 0;
  $('#title').textContent = roomLabel(r);
  $('#typing').textContent = '';
  $('#side').classList.remove('open');
  renderSide();
  await loadMessages();
  $('#text').focus();
}
async function loadMessages() {
  const id = active.id;
  const list = await api(`/api/rooms/${id}/messages`);
  if (!active || active.id !== id) return;
  const box = $('#msgs');
  box.innerHTML = '';
  if (!list.length) box.appendChild(el('p', 'No messages yet. Say hello.', 'empty'));
  list.forEach(addMessage);
}
function addMessage(m) {
  const box = $('#msgs');
  const empty = box.querySelector('.empty');
  if (empty) empty.remove();
  const mine = m.userId === me.id;
  const d = el('div', null, 'm' + (mine ? ' me' : ''));
  d.dataset.id = m.id;
  const meta = el('small');
  meta.appendChild(el('b', mine ? 'you' : m.username));
  meta.appendChild(el('span', new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
  if (mine) {
    const del = el('button', 'Delete', 'del');
    del.onclick = () => socket.emit('message:delete', { id: m.id });
    meta.appendChild(del);
  }
  d.appendChild(meta);
  d.appendChild(el('div', m.text));
  box.appendChild(d);
  box.scrollTop = box.scrollHeight;
}
$('#composer').onsubmit = (e) => {
  e.preventDefault();
  const text = $('#text').value.trim();
  if (!text || !active) return;
  socket.emit('message:send', { roomId: active.id, text }, (ack) => {
    if (!ack || !ack.ok) alert('Message not sent. Check your connection and try again.');
  });
  $('#text').value = '';
};
$('#text').oninput = () => {
  if (active && Date.now() - lastTyping > 1500) { lastTyping = Date.now(); socket.emit('typing', { roomId: active.id }); }
};

/* ----- boot ----- */
(async () => {
  if (!token) return;
  try { me = await api('/api/me'); start(); } catch { /* sign-in screen stays */ }
})();
