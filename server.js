const http = require('http');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const db = new DatabaseSync(process.env.DB_FILE || path.join(__dirname, 'chat.db'));

/* ---------- Database ---------- */
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 username TEXT NOT NULL UNIQUE COLLATE NOCASE,
 password_hash TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 name TEXT NOT NULL UNIQUE,
 is_dm INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id),
 text TEXT NOT NULL,
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
`);
for (const name of ['general', 'random']) {
  db.prepare('INSERT OR IGNORE INTO rooms (name, is_dm) VALUES (?, 0)').run(name);
}
const MSG = `SELECT m.id, m.room_id AS roomId, m.user_id AS userId, u.username, m.text,
  m.created_at AS createdAt FROM messages m JOIN users u ON u.id = m.user_id`;
const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username FROM users WHERE id = ?'),
  allUsers: db.prepare('SELECT id, username FROM users ORDER BY username'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  roomByName: db.prepare('SELECT * FROM rooms WHERE name = ?'),
  publicRooms: db.prepare('SELECT * FROM rooms WHERE is_dm = 0 ORDER BY name'),
  dmRooms: db.prepare('SELECT * FROM rooms WHERE is_dm = 1 AND (name LIKE ? OR name LIKE ?)'),
  insertRoom: db.prepare('INSERT INTO rooms (name, is_dm) VALUES (?, ?)'),
  messages: db.prepare(`${MSG} WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 100`),
  messageById: db.prepare(`${MSG} WHERE m.id = ?`),
  insertMessage: db.prepare('INSERT INTO messages (room_id, user_id, text, created_at) VALUES (?, ?, ?, ?)'),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ? AND user_id = ?'),
};

/* ---------- Helpers ---------- */
const dmName = (a, b) => `dm:${Math.min(a, b)}:${Math.max(a, b)}`;
const roomView = (r) => ({
  id: r.id, name: r.name, isDm: !!r.is_dm,
  members: r.is_dm ? r.name.split(':').slice(1).map(Number) : null,
});
const canAccess = (room, userId) =>
  !room.is_dm || room.name.split(':').slice(1).map(Number).includes(userId);
const roomsFor = (userId) => [
  ...q.publicRooms.all(),
  ...q.dmRooms.all(`dm:${userId}:%`, `dm:%:${userId}`),
].map(roomView);
const sign = (u) => jwt.sign({ id: u.id, username: u.username }, SECRET, { expiresIn: '7d' });

/* ---------- HTTP API ---------- */
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, SECRET);
    if (!q.userById.get(req.user.id)) throw new Error('gone');
    next();
  } catch {
    res.status(401).json({ error: 'Please sign in again.' });
  }
}
function credentials(body = {}) {
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username))
    return { error: 'Username must be 3-20 letters, numbers or underscores.' };
  if (password.length < 6) return { error: 'Password must be at least 6 characters.' };
  return { username, password };
}

app.post('/api/register', (req, res) => {
  const c = credentials(req.body);
  if (c.error) return res.status(400).json({ error: c.error });
  if (q.userByName.get(c.username)) return res.status(409).json({ error: 'That username is taken.' });
  const info = q.insertUser.run(c.username, bcrypt.hashSync(c.password, 10), Date.now());
  const user = { id: Number(info.lastInsertRowid), username: c.username };
  io.emit('user:new', user);
  res.json({ token: sign(user), user });
});
app.post('/api/login', (req, res) => {
  const row = q.userByName.get(String((req.body || {}).username || '').trim());
  if (!row || !bcrypt.compareSync(String(req.body.password || ''), row.password_hash))
    return res.status(401).json({ error: 'Wrong username or password.' });
  const user = { id: row.id, username: row.username };
  res.json({ token: sign(user), user });
});
app.get('/api/me', auth, (req, res) => res.json(q.userById.get(req.user.id)));
app.get('/api/users', auth, (req, res) => res.json(q.allUsers.all()));
app.get('/api/rooms', auth, (req, res) => res.json(roomsFor(req.user.id)));
app.post('/api/rooms', auth, (req, res) => {
  const name = String(req.body.name || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9-]{2,24}$/.test(name))
    return res.status(400).json({ error: 'Room names use 2-24 letters, numbers or dashes.' });
  if (q.roomByName.get(name)) return res.status(409).json({ error: 'A room with that name already exists.' });
  const room = roomView(q.roomById.get(Number(q.insertRoom.run(name, 0).lastInsertRowid)));
  io.socketsJoin(`room:${room.id}`);
  io.emit('room:new', room);
  res.json(room);
});
app.post('/api/dm', auth, (req, res) => {
  const other = q.userById.get(Number(req.body.userId));
  if (!other || other.id === req.user.id) return res.status(400).json({ error: 'Pick another user.' });
  const name = dmName(req.user.id, other.id);
  let row = q.roomByName.get(name);
  if (!row) row = q.roomById.get(Number(q.insertRoom.run(name, 1).lastInsertRowid));
  const room = roomView(row);
  for (const uid of room.members) {
    io.in(`user:${uid}`).socketsJoin(`room:${room.id}`);
    io.to(`user:${uid}`).emit('room:new', room);
  }
  res.json(room);
});
app.get('/api/rooms/:id/messages', auth, (req, res) => {
  const room = q.roomById.get(Number(req.params.id));
  if (!room || !canAccess(room, req.user.id)) return res.status(404).json({ error: 'Room not found.' });
  res.json(q.messages.all(room.id).reverse());
});

/* ---------- Real-time (Socket.IO) ---------- */
const onlineCount = new Map(); // userId -> number of open sockets
const broadcastPresence = () => io.emit('presence', [...onlineCount.keys()]);

io.use((socket, next) => {
  try {
    const user = jwt.verify(socket.handshake.auth.token, SECRET);
    if (!q.userById.get(user.id)) throw new Error('gone');
    socket.user = user;
    next();
  } catch {
    next(new Error('unauthorized'));
  }
});

io.on('connection', (socket) => {
  const { id: userId, username } = socket.user;
  socket.join(`user:${userId}`);
  for (const r of roomsFor(userId)) socket.join(`room:${r.id}`);
  onlineCount.set(userId, (onlineCount.get(userId) || 0) + 1);
  broadcastPresence();

  socket.on('message:send', ({ roomId, text } = {}, ack = () => {}) => {
    text = String(text || '').trim();
    const room = q.roomById.get(Number(roomId));
    if (!text || text.length > 1000 || !room || !canAccess(room, userId)) return ack({ ok: false });
    const id = Number(q.insertMessage.run(room.id, userId, text, Date.now()).lastInsertRowid);
    io.to(`room:${room.id}`).emit('message:new', q.messageById.get(id));
    ack({ ok: true });
  });

  socket.on('message:delete', ({ id } = {}) => {
    const msg = q.messageById.get(Number(id));
    if (!msg || msg.userId !== userId) return;
    q.deleteMessage.run(msg.id, userId);
    io.to(`room:${msg.roomId}`).emit('message:deleted', { id: msg.id, roomId: msg.roomId });
  });

  socket.on('typing', ({ roomId } = {}) => {
    const room = q.roomById.get(Number(roomId));
    if (room && canAccess(room, userId)) socket.to(`room:${room.id}`).emit('typing', { roomId: room.id, username });
  });

  socket.on('disconnect', () => {
    const n = (onlineCount.get(userId) || 1) - 1;
    if (n <= 0) onlineCount.delete(userId); else onlineCount.set(userId, n);
    broadcastPresence();
  });
});

server.listen(PORT, () => console.log(`Chat running at http://localhost:${PORT}`));
