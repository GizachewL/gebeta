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
  rating: { type: Number, default: 1000 },
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  draws: { type: Number, default: 0 },
  gamesPlayed: { type: Number, default: 0 },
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
const User = mongoose.model('User', userSchema);
const Game = mongoose.model('Game', gameSchema);

const sessions = new Map();
const queue = [];
const rooms = new Map();
const online = new Map();

function ratingToLevel(r) {
  if (r < 900) return 'Beginner';
  if (r < 1100) return 'Intermediate';
  if (r < 1300) return 'Advanced';
  if (r < 1500) return 'Expert';
  return 'Master';
}
function publicUser(u) {
  return { id: String(u._id), username: u.username, rating: u.rating, level: ratingToLevel(u.rating),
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
  if (!token || !sessions.has(token)) return null;
  return findUserById(sessions.get(token));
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

app.post('/api/register', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password || String(username).length < 3 || String(password).length < 4)
      return res.status(400).json({ error: 'Username (min 3) and password (min 4) required' });
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
      return res.status(400).json({ error: 'Username: 3-20 letters, numbers, underscore only' });
    if (await findUserByUsername(username))
      return res.status(409).json({ error: 'Username already taken' });
    const hash = await bcrypt.hash(String(password), 10);
    const user = await User.create({ username: String(username), passwordHash: hash, rating: 1000 });
    const token = uuidv4(); sessions.set(token, String(user._id));
    res.status(201).json({ token, user: publicUser(user) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Registration failed' }); }
});
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const user = await findUserByUsername(username || '');
    if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash)))
      return res.status(401).json({ error: 'Invalid username or password' });
    const token = uuidv4(); sessions.set(token, String(user._id));
    res.json({ token, user: publicUser(user) });
  } catch (e) { res.status(500).json({ error: 'Login failed' }); }
});
app.get('/api/me', async (req, res) => {
  try {
    const user = await authUser(req);
    if (!user) return res.status(401).json({ error: 'Not logged in' });
    res.json({ user: publicUser(user) });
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
    if (token && sessions.has(token)) {
      socket.userId = sessions.get(token);
      socket.user = await findUserById(socket.userId);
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
function createRoom(qa, qb) {
  const roomId = uuidv4();
  const firstIsA = Math.random() < 0.5;
  const pA = firstIsA ? qa : qb, pB = firstIsA ? qb : qa;
  const room = {
    id: roomId,
    players: {
      A: { userId: pA.userId, username: pA.username, rating: pA.rating, socketId: pA.socketId },
      B: { userId: pB.userId, username: pB.username, rating: pB.rating, socketId: pB.socketId }
    },
    board: Array(12).fill(4), storeA: 0, storeB: 0, turn: 'A', status: 'playing', chat: [], startedAt: Date.now()
  };
  rooms.set(roomId, room);
  const sa = io.sockets.sockets.get(pA.socketId);
  const sb = io.sockets.sockets.get(pB.socketId);
  if (sa) {
    sa.join(roomId); sa.roomId = roomId;
    sa.emit('match_found', { roomId, yourColor: firstIsA ? 'A' : 'B',
      opponent: { username: pB.username, rating: pB.rating, level: ratingToLevel(pB.rating) },
      you: { username: pA.username, rating: pA.rating, level: ratingToLevel(pA.rating) } });
  }
  if (sb) {
    sb.join(roomId); sb.roomId = roomId;
    sb.emit('match_found', { roomId, yourColor: firstIsA ? 'B' : 'A',
      opponent: { username: pA.username, rating: pA.rating, level: ratingToLevel(pA.rating) },
      you: { username: pB.username, rating: pB.rating, level: ratingToLevel(pB.rating) } });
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
  let pos = startIndex, hand = room.board[pos];
  room.board[pos] = 0;
  const next = i => (i + 1) % 12;
  const owner = i => (i <= 5 ? 'A' : 'B');
  while (true) {
    while (hand > 0) {
      pos = next(pos); room.board[pos]++; hand--;
      if (room.board[pos] === 4 && hand > 0) {
        if (owner(pos) === 'A') room.storeA += 4; else room.storeB += 4;
        room.board[pos] = 0;
      }
    }
    if (room.board[pos] === 4) {
      if (color === 'A') room.storeA += 4; else room.storeB += 4;
      room.board[pos] = 0; break;
    }
    if (room.board[pos] === 1) break;
    hand = room.board[pos]; room.board[pos] = 0;
  }
  if (sideEmpty(room.board, 'A') || sideEmpty(room.board, 'B')) {
    for (let i = 0; i < 6; i++) { room.storeA += room.board[i]; room.board[i] = 0; }
    for (let i = 6; i < 12; i++) { room.storeB += room.board[i]; room.board[i] = 0; }
    endOnlineGame(room); return { ok: true, ended: true };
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
  if (winner === 'draw') await updateRatings(idA, idB, true);
  else if (winner === 'A') await updateRatings(idA, idB, false);
  else await updateRatings(idB, idA, false);
  io.to(room.id).emit('game_over', { winner, storeA: room.storeA, storeB: room.storeB, players: room.players });
  io.to(room.id).emit('game_state', publicRoomState(room));
  try {
    await Game.create({ mode: 'online', scoreA: room.storeA, scoreB: room.storeB, winner,
      playerA: room.players.A.username, playerB: room.players.B.username,
      playerId: idA, opponentId: idB, durationSec: Math.round((Date.now() - room.startedAt) / 1000) });
  } catch (e) {}
  setTimeout(() => rooms.delete(room.id), 60000);
}

io.on('connection', (socket) => {
  if (socket.user && socket.userId) {
    online.set(socket.userId, { username: socket.user.username, rating: socket.user.rating,
      level: ratingToLevel(socket.user.rating), socketId: socket.id });
    broadcastOnline();
  }
  socket.on('hello', async () => {
    if (socket.userId) {
      const u = await findUserById(socket.userId);
      if (u) {
        online.set(socket.userId, { username: u.username, rating: u.rating,
          level: ratingToLevel(u.rating), socketId: socket.id });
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
    const rating = fresh ? fresh.rating : 1000;
    queue.push({ userId: socket.userId, username: socket.user.username, rating, socketId: socket.id, joinedAt: Date.now() });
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
  socket.on('chat', (data) => {
    const roomId = socket.roomId || data?.roomId;
    const room = rooms.get(roomId);
    if (!room || !socket.user) return;
    const text = String(data?.text || '').slice(0, 200).trim();
    if (!text) return;
    const msg = { from: socket.user.username, text, at: Date.now() };
    room.chat.push(msg);
    io.to(roomId).emit('chat', msg);
  });
  // Message to one online player, or to everyone ('*')
  socket.on('direct_chat', (data, reply) => {
    if (typeof reply !== 'function') return;
    if (!socket.user) return reply({ ok: false, error: 'Please log in' });
    const text = String(data?.text || '').slice(0, 200).trim();
    const to = String(data?.to || '');
    if (!text || !to) return reply({ ok: false, error: 'Empty message' });
    if (Date.now() - (socket.lastDirect || 0) < 1000) return reply({ ok: false, error: 'Please wait a second' });
    socket.lastDirect = Date.now();
    const msg = { from: socket.user.username, to, text, at: Date.now() };
    const targets = [...online.values()].filter(o => to === '*' || o.username === to);
    if (!targets.length) return reply({ ok: false, error: 'That player is offline' });
    targets.forEach(o => { if (o.socketId !== socket.id) io.to(o.socketId).emit('direct_chat', msg); });
    reply({ ok: true });
  });
  socket.on('disconnect', () => {
    removeFromQueue(socket.userId);
    if (socket.userId && online.get(socket.userId)?.socketId === socket.id) {
      online.delete(socket.userId); broadcastOnline();
    }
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
  });
});
setInterval(tryMatch, 2000);
async function start() {
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
    console.log('MongoDB connected:', MONGODB_URI.replace(/\/\/.*@/, '//***@'));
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
