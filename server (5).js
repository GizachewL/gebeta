/**
 * Gebeta Backend - Gizachew Hatau
 * Full multiplayer, chat, online users, side-empty endgame
 */
const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000
});

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/gebeta';

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true, minlength: 3, maxlength: 20 },
  passwordHash: { type: String, required: true },
  email: String,   // private: never sent to other players
  gender: String,  // private
  rating: { type: Number, default: 800 },
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  draws: { type: Number, default: 0 },
  gamesPlayed: { type: Number, default: 0 },
  groupReadAt: Date,
  createdAt: { type: Date, default: Date.now }
});
const gameSchema = new mongoose.Schema({
  date: { type: Date, default: Date.now },
  playerId: String,
  mode: { type: String, default: 'local' },
  scoreA: { type: Number, default: 0 },
  scoreB: { type: Number, default: 0 },
  winner: { type: String, enum: ['A', 'B', 'draw'], default: 'draw' },
  durationSec: Number,
  playerA: String,
  playerB: String,
  opponentId: String
});
const messageSchema = new mongoose.Schema({
  from: String, to: String, text: String,   // to is a username, or '*' for the public group
  replyTo: { type: Object },                // { id, from, text } of the quoted message
  at: { type: Date, default: Date.now },
  readAt: { type: Date, default: null },
  editedAt: Date,
  deleted: Boolean
});
messageSchema.index({ to: 1, at: -1 });
messageSchema.index({ from: 1, at: -1 });
// Logins are saved in the database so they survive a server restart.
// Only a hash of each token is stored; unused logins expire after 30 days.
const sessionSchema = new mongoose.Schema({
  tokenHash: { type: String, unique: true },
  userId: String,
  usedAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 }
});
const Session = mongoose.model('Session', sessionSchema);
const User = mongoose.model('User', userSchema);
const Message = mongoose.model('Message', messageSchema);
const Game = mongoose.model('Game', gameSchema);

const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex');
async function createSession(userId) {
  const token = uuidv4();
  await Session.create({ tokenHash: hashToken(token), userId });
  return token;
}
// returns the user id for a valid token and restarts its 30 days
async function sessionUserId(token) {
  if (!token) return null;
  const s = await Session.findOneAndUpdate({ tokenHash: hashToken(token) }, { usedAt: new Date() });
  return s ? s.userId : null;
}
const queue = [];
const rooms = new Map();
const online = new Map();

// Level needs BOTH online wins and rating (keep in step with index.html)
const LEVELS = [['Master', 50, 1500], ['Expert', 25, 1300], ['Advanced', 10, 1100], ['Intermediate', 3, 900]];
function levelFor(rating, wins = 0) {
  const found = LEVELS.find(([, w, r]) => wins >= w && rating >= r);
  return found ? found[0] : 'Beginner';
}
// what a player sees about themself; leaderboard and lists use publicUser (no gender)
const ownUser = u => ({ ...publicUser(u), gender: u.gender });
function publicUser(u) {
  return { id: String(u._id), username: u.username, rating: u.rating, level: levelFor(u.rating, u.wins),
    wins: u.wins || 0, losses: u.losses || 0, draws: u.draws || 0, gamesPlayed: u.gamesPlayed || 0 };
}
function broadcastOnline() {
  const list = [...online.values()].map(o => ({ username: o.username, rating: o.rating, level: o.level }));
  io.emit('online_users', { count: list.length, users: list });
}
async function findUserByUsername(name) {
  return User.findOne({ username: new RegExp('^' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') });
}
async function findUserById(id) {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
  return User.findById(id);
}
async function authUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  return findUserById(await sessionUserId(token));
}
async function updateRatings(winnerId, loserId, draw) {
  const K = 32;
  const w = await findUserById(winnerId);
  const l = await findUserById(loserId);
  if (!w || !l) return;
  if (draw) {
    const ew = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
    w.rating = Math.round(w.rating + K * (0.5 - ew));
    l.rating = Math.round(l.rating + K * (0.5 - (1 - ew)));
    w.draws = (w.draws || 0) + 1; l.draws = (l.draws || 0) + 1;
  } else {
    const expectedW = 1 / (1 + Math.pow(10, (l.rating - w.rating) / 400));
    w.rating = Math.round(w.rating + K * (1 - expectedW) + 15);
    l.rating = Math.round(l.rating + K * (0 - (1 - expectedW)));
    w.wins = (w.wins || 0) + 1; l.losses = (l.losses || 0) + 1;
  }
  w.gamesPlayed = (w.gamesPlayed || 0) + 1; l.gamesPlayed = (l.gamesPlayed || 0) + 1;
  w.rating = Math.max(400, Math.min(2400, w.rating));
  l.rating = Math.max(400, Math.min(2400, l.rating));
  await w.save(); await l.save();
}

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.set('trust proxy', 1);
app.post('/api/register', async (req, res) => {
  try {
    const body = req.body || {};
    const username = String(body.username || ''), password = String(body.password || '');
    const email = String(body.email || '').trim().toLowerCase(), gender = String(body.gender || '');
    if (username.length < 3 || password.length < 4)
      return res.status(400).json({ error: 'Username (min 3) and password (min 4) required' });
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
      return res.status(400).json({ error: 'Username: 3-20 letters, numbers, underscore only' });
    if (email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: 'Enter a valid email' });
    if (!['female', 'male'].includes(gender))
      return res.status(400).json({ error: 'Choose your gender' });
    if (await findUserByUsername(username))
      return res.status(409).json({ error: 'Username already taken' });
    if (await User.findOne({ email }))
      return res.status(409).json({ error: 'Email already registered' });
    const hash = await bcrypt.hash(password, 10);
    const user = await User.create({ username, passwordHash: hash, email, gender, rating: 800 });
    const token = await createSession(String(user._id));
    res.status(201).json({ token, user: ownUser(user) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Registration failed' }); }
});
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const user = await findUserByUsername(username || '');
    if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash)))
      return res.status(401).json({ error: 'Invalid username or password' });
    const token = await createSession(String(user._id));
    res.json({ token, user: ownUser(user) });
  } catch (e) { res.status(500).json({ error: 'Login failed' }); }
});
app.post('/api/logout', async (req, res) => {
  try {
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) await Session.deleteOne({ tokenHash: hashToken(h.slice(7)) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
app.get('/api/me', async (req, res) => {
  try {
    const user = await authUser(req);
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    res.json({ user: ownUser(user) });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
app.get('/api/leaderboard', async (req, res) => {
  try {
    const top = await User.find().sort({ rating: -1 }).limit(20).lean();
    res.json({ leaderboard: top.map(u => publicUser(u)) });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
app.get('/api/online', (req, res) => {
  const list = [...online.values()].map(o => ({ username: o.username, rating: o.rating, level: o.level }));
  res.json({ count: list.length, users: list, queue: queue.length, rooms: rooms.size });
});
app.get('/api/health', async (req, res) => {
  const dbOk = mongoose.connection.readyState === 1;
  res.json({ status: dbOk ? 'ok' : 'degraded', game: 'Gebeta', author: 'Gizachew Hatau',
    mongodb: dbOk ? 'connected' : 'disconnected', users: dbOk ? await User.countDocuments() : 0,
    online: online.size, queue: queue.length, rooms: rooms.size });
});
app.get('/api/games', async (req, res) => {
  try {
    const filter = {};
    if (req.query.playerId) filter.$or = [{ playerId: req.query.playerId }, { opponentId: req.query.playerId }];
    const list = await Game.find(filter).sort({ date: -1 }).limit(50).lean();
    res.json({ games: list, total: list.length });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
app.post('/api/games', async (req, res) => {
  try {
    const body = req.body || {};
    const entry = await Game.create({
      playerId: typeof body.playerId === 'string' ? body.playerId.slice(0, 64) : 'anonymous',
      mode: body.mode || 'local',
      scoreA: Number.isFinite(body.scoreA) ? body.scoreA : 0,
      scoreB: Number.isFinite(body.scoreB) ? body.scoreB : 0,
      winner: ['A', 'B', 'draw'].includes(body.winner) ? body.winner : 'draw',
      durationSec: body.durationSec ?? null, playerA: body.playerA, playerB: body.playerB
    });
    res.status(201).json({ ok: true, game: entry });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});
app.get('*', (req, res) => {
  const pub = path.join(__dirname, 'public', 'index.html');
  const root = path.join(__dirname, 'index.html');
  res.sendFile(fs.existsSync(pub) && fs.statSync(pub).size > 100 ? pub : root);
});

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    const userId = await sessionUserId(token);
    if (userId) {
      socket.userId = userId;
      socket.user = await findUserById(userId);
    }
    next();
  } catch (e) { next(); }
});

function removeFromQueue(userId) {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].userId === userId) queue.splice(i, 1);
}
function tryMatch() {
  if (queue.length < 2) return;
  queue.sort((a, b) => a.joinedAt - b.joinedAt);
  for (let i = 0; i < queue.length; i++) {
    for (let j = i + 1; j < queue.length; j++) {
      const a = queue[i], b = queue[j];
      const close = Math.abs(a.rating - b.rating) <= 250;
      const waited = Date.now() - Math.min(a.joinedAt, b.joinedAt) > 5000;
      if (close || waited) {
        queue.splice(j, 1); queue.splice(i, 1);
        createRoom(a, b); return tryMatch();
      }
    }
  }
  if (queue.length >= 2 && Date.now() - queue[0].joinedAt > 4000) {
    const a = queue.shift(), b = queue.shift();
    if (a && b) createRoom(a, b);
  }
}
function createRoom(qa, qb, rated = true) {
  const roomId = uuidv4();
  const firstIsA = Math.random() < 0.5;
  const pA = firstIsA ? qa : qb, pB = firstIsA ? qb : qa;
  const room = {
    id: roomId,
    rated,
    players: {
      A: { userId: pA.userId, username: pA.username, gender: pA.gender, rating: pA.rating, socketId: pA.socketId },
      B: { userId: pB.userId, username: pB.username, gender: pB.gender, rating: pB.rating, socketId: pB.socketId }
    },
    board: Array(12).fill(4), storeA: 0, storeB: 0, turn: 'A', status: 'playing', startedAt: Date.now()
  };
  rooms.set(roomId, room);
  const sa = io.sockets.sockets.get(pA.socketId);
  const sb = io.sockets.sockets.get(pB.socketId);
  if (sa) {
    sa.join(roomId); sa.roomId = roomId;
    sa.emit('match_found', { roomId, yourColor: firstIsA ? 'A' : 'B',
      opponent: { username: pB.username, gender: pB.gender, rating: pB.rating, level: pB.level },
      you: { username: pA.username, rating: pA.rating, level: pA.level } });
  }
  if (sb) {
    sb.join(roomId); sb.roomId = roomId;
    sb.emit('match_found', { roomId, yourColor: firstIsA ? 'B' : 'A',
      opponent: { username: pA.username, gender: pA.gender, rating: pA.rating, level: pA.level },
      you: { username: pB.username, rating: pB.rating, level: pB.level } });
  }
  io.to(roomId).emit('game_state', publicRoomState(room));
  console.log('Match', pA.username, 'vs', pB.username);
}
function publicRoomState(room) {
  return { roomId: room.id, board: room.board, storeA: room.storeA, storeB: room.storeB,
    turn: room.turn, status: room.status,
    players: { A: { username: room.players.A.username, rating: room.players.A.rating },
      B: { username: room.players.B.username, rating: room.players.B.rating } } };
}
function sideEmpty(board, color) {
  const [from, to] = color === 'A' ? [0, 5] : [6, 11];
  for (let i = from; i <= to; i++) if (board[i] > 0) return false;
  return true;
}
function applyMove(room, color, startIndex) {
  if (room.status !== 'playing' || room.turn !== color) return { ok: false, error: 'Not your turn' };
  if (color === 'A' && (startIndex < 0 || startIndex > 5)) return { ok: false, error: 'Invalid pit' };
  if (color === 'B' && (startIndex < 6 || startIndex > 11)) return { ok: false, error: 'Invalid pit' };
  if (room.board[startIndex] === 0) return { ok: false, error: 'Empty pit' };
  let pos = startIndex, hand = room.board[pos], dropped = 0;
  room.board[pos] = 0;
  const next = i => (i + 1) % 12;
  while (true) {
    while (hand > 0) {
      pos = next(pos); room.board[pos]++; hand--; dropped++;
    }
    if (room.board[pos] === 4) { // only the last seed captures
      if (color === 'A') room.storeA += 4; else room.storeB += 4;
      room.board[pos] = 0; break;
    }
    if (room.board[pos] === 1 || dropped > 500) break; // 500 guards against an endless turn
    hand = room.board[pos]; room.board[pos] = 0;
  }
  room.turn = color === 'A' ? 'B' : 'A';
  if (sideEmpty(room.board, room.turn)) {
    for (let i = 0; i < 6; i++) { room.storeA += room.board[i]; room.board[i] = 0; }
    for (let i = 6; i < 12; i++) { room.storeB += room.board[i]; room.board[i] = 0; }
    endOnlineGame(room); return { ok: true, ended: true };
  }
  return { ok: true };
}
async function endOnlineGame(room) {
  if (room.status === 'finished') return;
  for (let i = 0; i < 6; i++) { room.storeA += room.board[i]; room.board[i] = 0; }
  for (let i = 6; i < 12; i++) { room.storeB += room.board[i]; room.board[i] = 0; }
  room.status = 'finished';
  let winner = 'draw';
  if (room.storeA > room.storeB) winner = 'A';
  else if (room.storeB > room.storeA) winner = 'B';
  const idA = room.players.A.userId, idB = room.players.B.userId;
  if (!room.rated) { /* friendly game: no rating or level change */ }
  else if (winner === 'draw') await updateRatings(idA, idB, true);
  else if (winner === 'A') await updateRatings(idA, idB, false);
  else await updateRatings(idB, idA, false);
  io.to(room.id).emit('game_over', { winner, rated: room.rated, storeA: room.storeA, storeB: room.storeB, players: room.players });
  io.to(room.id).emit('game_state', publicRoomState(room));
  try {
    await Game.create({ mode: 'online', scoreA: room.storeA, scoreB: room.storeB, winner,
      playerA: room.players.A.username, playerB: room.players.B.username,
      playerId: idA, opponentId: idB, durationSec: Math.round((Date.now() - room.startedAt) / 1000) });
  } catch (e) {}
  setTimeout(() => rooms.delete(room.id), 60000);
}

const challenges = new Map(); // challenger userId -> invitation
const isPlaying = userId => [...rooms.values()].some(r => r.status === 'playing' &&
  (r.players.A.userId === userId || r.players.B.userId === userId));
function endChallenge(fromId, { tellSender = false, declined = false } = {}) {
  const c = challenges.get(fromId);
  if (!c) return;
  clearTimeout(c.timer); challenges.delete(fromId);
  const target = online.get(c.toId);
  if (target) io.to(target.socketId).emit('challenge_ended', { name: c.from });
  if (tellSender) io.to(c.socketId).emit('challenge_ended', { name: c.toName, declined });
}
const publicMessage = m => ({ id: String(m._id), from: m.from, to: m.to, text: m.deleted ? '' : m.text,
  at: m.at, replyTo: m.replyTo || null, read: !!m.readAt, edited: !!m.editedAt, deleted: !!m.deleted });
// every message of one conversation, as seen by player `me`
const between = (me, peer) => peer === '*' ? { to: '*' } : { $or: [{ from: me, to: peer }, { from: peer, to: me }] };
// group messages reach everyone logged in; private ones only the two people
function publish(event, m) {
  if (m.to === '*') io.to('chat:all').emit(event, m);
  else io.to('user:' + m.to).to('user:' + m.from).emit(event, m);
}
// a reply can only quote a message from the same conversation
async function quoteOf(id, me, peer) {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
  const m = await Message.findOne({ _id: id, deleted: { $ne: true }, ...between(me, peer) });
  return m ? { id: String(m._id), from: m.from, text: m.text.slice(0, 80) } : null;
}
function forfeit(socket) {
    if (socket.roomId) {
      const room = rooms.get(socket.roomId);
      if (room && room.status === 'playing') {
        const color = room.players.A.userId === socket.userId ? 'A' : 'B';
        const sum = room.board.reduce((a, b) => a + b, 0);
        if (color === 'A') { room.storeB += room.storeA + sum; room.storeA = 0; }
        else { room.storeA += room.storeB + sum; room.storeB = 0; }
        for (let i = 0; i < 12; i++) room.board[i] = 0;
        endOnlineGame(room);
      }
    }
  socket.roomId = null;
}

io.on('connection', (socket) => {
  if (socket.user && socket.userId) {
    online.set(socket.userId, { username: socket.user.username, rating: socket.user.rating,
      level: levelFor(socket.user.rating, socket.user.wins), socketId: socket.id });
    broadcastOnline();
    socket.join('user:' + socket.user.username);
    socket.join('chat:all');
  }
  socket.on('hello', async () => {
    if (socket.userId) {
      const u = await findUserById(socket.userId);
      if (u) {
        online.set(socket.userId, { username: u.username, rating: u.rating,
          level: levelFor(u.rating, u.wins), socketId: socket.id });
        broadcastOnline();
      }
    }
    socket.emit('online_users', { count: online.size,
      users: [...online.values()].map(o => ({ username: o.username, rating: o.rating, level: o.level })) });
  });
  socket.on('find_match', async () => {
    if (!socket.user || !socket.userId) return socket.emit('error_msg', 'Please log in to play online');
    removeFromQueue(socket.userId);
    if (socket.roomId) { socket.leave(socket.roomId); socket.roomId = null; }
    const fresh = await findUserById(socket.userId);
    const rating = fresh ? fresh.rating : 800;
    queue.push({ userId: socket.userId, username: socket.user.username, gender: socket.user.gender, rating, level: levelFor(rating, fresh?.wins), socketId: socket.id, joinedAt: Date.now() });
    socket.emit('queue_status', { inQueue: true, position: queue.length, rating });
    tryMatch();
  });
  socket.on('cancel_match', () => {
    removeFromQueue(socket.userId);
    socket.emit('queue_status', { inQueue: false });
  });
  socket.on('make_move', (data) => {
    const roomId = socket.roomId || data?.roomId;
    const room = rooms.get(roomId);
    if (!room || !socket.userId) return;
    let color = null;
    if (room.players.A.userId === socket.userId) color = 'A';
    if (room.players.B.userId === socket.userId) color = 'B';
    if (!color) return;
    room.players[color].socketId = socket.id;
    const result = applyMove(room, color, data.index);
    if (!result.ok) return socket.emit('error_msg', result.error);
    io.to(roomId).emit('game_state', publicRoomState(room));
  });
  // ---------- Chat ----------
  // Who is asking always comes from the login token, never from the message data,
  // so a player can only reach chats they are part of. peer '*' is the public group.
  const chat = (event, handler) => socket.on(event, async (data, reply) => {
    if (typeof reply !== 'function') return;
    if (!socket.user) return reply({ ok: false, error: 'Please log in' });
    try { reply(await handler(data || {}, socket.user.username)); }
    catch (e) { console.error(e); reply({ ok: false, error: 'Failed' }); }
  });

  chat('chat:list', async (data, me) => {
    const mine = await Message.find({ $or: [{ from: me }, { to: me }], to: { $ne: '*' } })
      .sort({ at: -1 }).limit(2000).lean();
    const chats = new Map();
    for (const m of mine) {
      const peer = m.from === me ? m.to : m.from;
      if (!chats.has(peer)) chats.set(peer, { peer, last: publicMessage(m), unread: 0 });
      if (m.to === me && !m.readAt) chats.get(peer).unread++;
    }
    const u = await findUserById(socket.userId);
    const [last] = await Message.find({ to: '*' }).sort({ at: -1 }).limit(1).lean();
    const unread = await Message.countDocuments({ to: '*', from: { $ne: me }, at: { $gt: u.groupReadAt || u.createdAt || new Date(0) } });
    return { ok: true, chats: [{ peer: '*', last: last ? publicMessage(last) : null, unread }, ...chats.values()] };
  });
  // find any registered player by part of their name (only names are returned)
  chat('chat:users', async ({ q }, me) => {
    q = String(q || '').trim().slice(0, 20);
    if (!/^[a-zA-Z0-9_]+$/.test(q)) return { ok: true, users: [] };
    const found = await User.find({ username: new RegExp(q, 'i') }).limit(30).lean();
    return { ok: true, users: found.map(u => u.username).filter(n => n !== me) };
  });
  chat('chat:history', async ({ peer, before }, me) => {
    const filter = between(me, String(peer || ''));
    const when = new Date(before || NaN);
    if (!isNaN(when)) filter.at = { $lt: when };
    const list = await Message.find(filter).sort({ at: -1 }).limit(50).lean();
    return { ok: true, messages: list.reverse().map(publicMessage), more: list.length === 50 };
  });
  chat('chat:send', async ({ peer, text, replyTo }, me) => {
    peer = String(peer || '').trim();
    text = String(text || '').slice(0, 500).trim();
    if (!peer || !text) return { ok: false, error: 'Empty message' };
    if (Date.now() - (socket.lastSent || 0) < 500) return { ok: false, error: 'Please wait a second' };
    socket.lastSent = Date.now();
    if (peer !== '*') {
      const target = await findUserByUsername(peer);
      if (!target) return { ok: false, error: 'No player has that name' };
      peer = target.username;
      if (peer === me) return { ok: false, error: 'You cannot message yourself' };
      if (await Message.countDocuments({ from: me, to: peer, readAt: null }) >= 100)
        return { ok: false, error: 'Too many unread messages for this player' };
    }
    const message = publicMessage(await Message.create({ from: me, to: peer, text,
      replyTo: await quoteOf(replyTo, me, peer) }));
    publish('chat:message', message);
    return { ok: true, message };
  });
  chat('chat:read', async ({ peer }, me) => {
    if (peer === '*') await User.updateOne({ _id: socket.userId }, { groupReadAt: new Date() });
    else {
      const r = await Message.updateMany({ from: String(peer), to: me, readAt: null }, { readAt: new Date() });
      if (r && r.modifiedCount) io.to('user:' + peer).emit('chat:read', { by: me });
    }
    return { ok: true };
  });
  // Only the writer can edit or delete a message
  const ownMessage = (id, me) => mongoose.Types.ObjectId.isValid(id) ? Message.findOne({ _id: id, from: me, deleted: { $ne: true } }) : null;
  async function change(id, update) {
    await Message.updateOne({ _id: id }, update);
    const message = publicMessage(await Message.findOne({ _id: id }));
    // quotes of this message must not keep the old words
    await Message.updateMany({ 'replyTo.id': message.id }, { 'replyTo.text': message.text.slice(0, 80) });
    publish('chat:changed', message);
    return { ok: true, message };
  }
  chat('chat:edit', async ({ id, text }, me) => {
    text = String(text || '').slice(0, 500).trim();
    if (!text) return { ok: false, error: 'Empty message' };
    if (!await ownMessage(id, me)) return { ok: false, error: 'Message not found' };
    return change(id, { text, editedAt: new Date() });
  });
  chat('chat:delete', async ({ id }, me) => {
    if (!await ownMessage(id, me)) return { ok: false, error: 'Message not found' };
    return change(id, { text: '', deleted: true, replyTo: null });
  });
  socket.on('chat:typing', data => {
    const peer = String(data?.peer || '');
    if (socket.user && peer && peer !== '*') io.to('user:' + peer).emit('chat:typing', { from: socket.user.username });
  });
  // ---------- Friend challenges ----------
  socket.on('challenge', (data, reply) => {
    if (typeof reply !== 'function') return;
    if (!socket.user) return reply({ ok: false, error: 'Please log in' });
    const name = String(data?.to || '').trim().toLowerCase();
    const target = [...online.entries()].find(([, o]) => o.username.toLowerCase() === name);
    if (!target) return reply({ ok: false, error: 'That player is offline' });
    const [toId, o] = target;
    if (toId === socket.userId) return reply({ ok: false, error: 'You cannot invite yourself' });
    if (isPlaying(socket.userId)) return reply({ ok: false, error: 'Finish your current game first' });
    const busy = isPlaying(toId) || [...challenges].some(([from, c]) => c.toId === toId && from !== socket.userId);
    if (busy) return reply({ ok: false, error: 'That player is busy' });
    endChallenge(socket.userId); // only one invitation at a time
    const me = online.get(socket.userId) || {};
    const from = socket.user.username;
    const timer = setTimeout(() => endChallenge(socket.userId, { tellSender: true }), 60000);
    challenges.set(socket.userId, { toId, toName: o.username, from, socketId: socket.id, timer });
    io.to(o.socketId).emit('challenge_received', { from, level: me.level, rating: me.rating });
    reply({ ok: true, to: o.username });
  });
  socket.on('challenge_cancel', () => endChallenge(socket.userId));
  socket.on('challenge_reply', async (data, reply) => {
    if (typeof reply !== 'function') return;
    const found = [...challenges].find(([, c]) => c.toId === socket.userId && c.from === data?.from);
    if (!found) return reply({ ok: false, error: 'That invitation has ended' });
    const [fromId, c] = found;
    if (!data.accept) { endChallenge(fromId, { tellSender: true, declined: true }); return reply({ ok: true }); }
    clearTimeout(c.timer); challenges.delete(fromId);
    const host = io.sockets.sockets.get(c.socketId);
    if (!host || isPlaying(fromId) || isPlaying(socket.userId)) return reply({ ok: false, error: 'That invitation has ended' });
    const entry = async (s) => {
      const u = await findUserById(s.userId);
      return { userId: s.userId, username: u.username, gender: u.gender, rating: u.rating, level: levelFor(u.rating, u.wins), socketId: s.id };
    };
    try {
      const a = await entry(host), b = await entry(socket);
      for (const s of [host, socket]) {
        removeFromQueue(s.userId);
        if (s.roomId) s.leave(s.roomId);
        endChallenge(s.userId);
      }
      createRoom(a, b, false);
      reply({ ok: true });
    } catch (e) { console.error(e); reply({ ok: false, error: 'That invitation has ended' }); }
  });
  socket.on('leave_game', () => forfeit(socket));
  socket.on('disconnect', () => {
    removeFromQueue(socket.userId);
    if (socket.userId && online.get(socket.userId)?.socketId === socket.id) {
      online.delete(socket.userId); broadcastOnline();
    }
    endChallenge(socket.userId);
    for (const [from, c] of challenges) if (c.toId === socket.userId) endChallenge(from, { tellSender: true });
    forfeit(socket);
  });
});
setInterval(tryMatch, 2000);
async function start() {
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
    console.log('MongoDB connected:', MONGODB_URI.replace(/\/\/.*@/, '//***@'));
    // an earlier version deleted delivered messages after 30 days; remove that rule
    await Message.collection.dropIndex('deliveredAt_1').catch(() => {});
  } catch (e) {
    console.error('MongoDB connection failed:', e.message);
    process.exit(1);
  }
  server.listen(PORT, '0.0.0.0', () => {
    console.log('Gebeta server on port ' + PORT);
    console.log('Software by Gizachew Hatau');
  });
}
start();
