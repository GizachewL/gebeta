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
  blocked: { type: [String], default: [] }, // usernames this player has blocked
  banned: Boolean,                          // set by an admin after a report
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
  file: { type: Object },                   // { id, key, name, type, size, kind } of a shared file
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
const groupSchema = new mongoose.Schema({
  name: String, owner: String, members: [String],
  readAt: { type: Object, default: {} },    // username -> last time they opened the group
  createdAt: { type: Date, default: Date.now }
});
const reportSchema = new mongoose.Schema({
  by: String, against: String, messageId: String, text: String, fileName: String,
  at: { type: Date, default: Date.now }, open: { type: Boolean, default: true }
});
const Group = mongoose.model('Group', groupSchema);
const Report = mongoose.model('Report', reportSchema);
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
// only this one file is served from the project folder, so server code and settings stay private
app.get('/google6ab355502e5ab498.html', (req, res) => res.sendFile(path.join(__dirname, 'google6ab355502e5ab498.html')));

app.set('trust proxy', 1);

// ---------- Shared files (kept in MongoDB so they survive restarts and redeploys) ----------
const MB = 1024 * 1024;
const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 10) * MB;
const USER_QUOTA = (Number(process.env.USER_QUOTA_MB) || 50) * MB;
const TOTAL_QUOTA = (Number(process.env.TOTAL_QUOTA_MB) || 300) * MB; // keeps files from filling the database
// only these open inside the page; everything else (HTML, SVG, programs...) is download-only
const INLINE = {
  image: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/wav', 'audio/aac', 'audio/x-m4a']
};
const kindOf = type => Object.keys(INLINE).find(k => INLINE[k].includes(type)) || 'file';
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'files' });
const fileDocs = () => mongoose.connection.db.collection('files.files');
const uploading = new Set();
async function usedBytes(match) {
  const [r] = await fileDocs().aggregate([{ $match: match }, { $group: { _id: null, n: { $sum: '$length' } } }]).toArray();
  return r ? r.n : 0;
}
async function removeFile(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) return;
  await bucket().delete(new mongoose.Types.ObjectId(id)).catch(() => {});
}

app.post('/api/files', async (req, res, next) => {
  try {
    const user = await authUser(req);
    if (!user) return res.status(401).json({ error: 'Please log in' });
    if (user.banned) return res.status(403).json({ error: 'Your account cannot send messages' });
    req.username = user.username; next();
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
}, express.raw({ type: () => true, limit: MAX_FILE }), async (req, res) => {
  const me = req.username;
  if (uploading.has(me)) return res.status(429).json({ error: 'Please wait a second' });
  uploading.add(me);
  try {
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) return res.status(400).json({ error: 'Empty file' });
    if (await usedBytes({ 'metadata.owner': me }) + data.length > USER_QUOTA ||
        await usedBytes({}) + data.length > TOTAL_QUOTA)
      return res.status(413).json({ error: 'No storage space left' });
    let name = 'file';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'file')); } catch (e) {}
    name = name.replace(/[\x00-\x1f\x7f\\/\u202a-\u202e\u2066-\u2069]/g, '').slice(-100).toWellFormed?.() || 'file';
    const type = String(req.headers['x-file-type'] || '').split(';')[0].trim().toLowerCase().slice(0, 100);
    const key = crypto.randomBytes(16).toString('hex');
    const up = bucket().openUploadStream(name, { metadata: { owner: me, type, key, attached: false } });
    await new Promise((ok, fail) => { up.on('error', fail); up.on('finish', ok); up.end(data); });
    res.status(201).json({ id: String(up.id) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed' }); }
  finally { uploading.delete(me); }
});

// The long random key in the address is what protects a file: <img> and <video> cannot send a login.
app.get('/api/files/:id/:key', async (req, res) => {
  try {
    const { id, key } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) return res.sendStatus(404);
    const f = await fileDocs().findOne({ _id: new mongoose.Types.ObjectId(id) });
    if (!f || f.metadata.key !== key) return res.sendStatus(404);
    const inline = kindOf(f.metadata.type) !== 'file';
    res.set({
      'Content-Type': inline ? f.metadata.type : 'application/octet-stream',
      'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" +
        encodeURIComponent(f.filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=3600',
      'Accept-Ranges': 'bytes'
    });
    // video players (especially on iPhone) ask for the file in pieces
    let start = 0, end = f.length - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
      else start = Math.max(0, f.length - Number(range[2]));
      if (start > end || start >= f.length) return res.status(416).set('Content-Range', 'bytes */' + f.length).end();
      res.status(206).set('Content-Range', `bytes ${start}-${end}/${f.length}`);
    }
    res.set('Content-Length', String(end - start + 1));
    bucket().openDownloadStream(f._id, { start, end: end + 1 }).on('error', () => res.destroy()).pipe(res);
  } catch (e) { console.error(e); res.sendStatus(500); }
});

// STUN finds a direct route for calls. Some mobile networks also need a TURN relay (set the TURN_ variables).
app.get('/api/ice', async (req, res) => {
  try {
    if (!await authUser(req)) return res.status(401).json({ error: 'Please log in' });
    const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    if (process.env.TURN_URL) iceServers.push({ urls: process.env.TURN_URL.split(','),
      username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
    res.json({ iceServers });
  } catch (e) { res.status(500).json({ error: 'Failed' }); }
});

// uploads that were never sent in a message are removed after an hour
setInterval(async () => {
  try {
    if (mongoose.connection.readyState !== 1) return;
    const old = await fileDocs().find({ 'metadata.attached': false, uploadDate: { $lt: new Date(Date.now() - 3600000) } }).toArray();
    for (const f of old) await removeFile(String(f._id));
  } catch (e) { console.error(e); }
}, 3600000);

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
// ---------- Safety and groups ----------
// put your own username in ADMIN_USERS (register it first) to review reports
const ADMINS = String(process.env.ADMIN_USERS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const isAdmin = name => ADMINS.includes(String(name).toLowerCase());
const userByName = name => User.findOne({ username: name });
async function blockedBetween(a, b) {
  const [x, y] = [await userByName(a), await userByName(b)];
  return !!(x?.blocked?.includes(b) || y?.blocked?.includes(a));
}
const isGroup = peer => String(peer).startsWith('g:');
// the group, only if `me` is a member of it
async function groupFor(peer, me) {
  const id = String(peer).slice(2);
  if (!isGroup(peer) || !mongoose.Types.ObjectId.isValid(id)) return null;
  const g = await Group.findOne({ _id: id });
  return g && g.members.includes(me) ? g : null;
}
const publicGroup = g => ({ peer: 'g:' + g._id, name: g.name, owner: g.owner, members: [...g.members] });
const calls = new Map(); // call id -> who is on it
const inCall = name => [...calls.values()].some(c => c.from === name || c.to === name);
function endCall(id) {
  const c = calls.get(id);
  if (!c) return;
  clearTimeout(c.timer); calls.delete(id);
  io.to(c.fromSocket).emit('call:end', { id });
  io.to(c.toSocket || 'user:' + c.to).emit('call:end', { id });
}
const publicMessage = m => ({ id: String(m._id), from: m.from, to: m.to, text: m.deleted ? '' : m.text,
  at: m.at, replyTo: m.replyTo || null, read: !!m.readAt, edited: !!m.editedAt, deleted: !!m.deleted, file: m.deleted ? null : m.file || null });
// every message of one conversation, as seen by player `me`
const between = (me, peer) => peer === '*' || isGroup(peer) ? { to: peer } : { $or: [{ from: me, to: peer }, { from: peer, to: me }] };
// group messages reach everyone logged in; private ones only the two people
async function publish(event, m) {
  if (isGroup(m.to)) {
    const g = await Group.findOne({ _id: m.to.slice(2) });
    for (const name of g ? g.members : []) io.to('user:' + name).emit(event, m);
  }
  else if (m.to === '*') io.to('chat:all').emit(event, m);
  else io.to('user:' + m.to).to('user:' + m.from).emit(event, m);
}
// a reply can only quote a message from the same conversation
async function quoteOf(id, me, peer) {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
  const m = await Message.findOne({ _id: id, deleted: { $ne: true }, ...between(me, peer) });
  return m ? { id: String(m._id), from: m.from, text: (m.text || m.file?.name || '').slice(0, 80) } : null;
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
    const mine = await Message.find({ $or: [{ from: me }, { to: me }], to: { $ne: '*', $not: /^g:/ } })
      .sort({ at: -1 }).limit(2000).lean();
    const chats = new Map();
    for (const m of mine) {
      const peer = m.from === me ? m.to : m.from;
      if (!chats.has(peer)) chats.set(peer, { peer, last: publicMessage(m), unread: 0 });
      if (m.to === me && !m.readAt) chats.get(peer).unread++;
    }
    const u = await findUserById(socket.userId);
    const [last] = await Message.find({ to: '*' }).sort({ at: -1 }).limit(1).lean();
    const skip = [me, ...(u.blocked || [])];
    const unread = await Message.countDocuments({ to: '*', from: { $nin: skip }, at: { $gt: u.groupReadAt || u.createdAt || new Date(0) } });
    const groups = await Group.find({ members: me }).lean();
    for (const g of groups) {
      const peer = 'g:' + g._id;
      const [end] = await Message.find({ to: peer }).sort({ at: -1 }).limit(1).lean();
      chats.set(peer, { peer, last: end ? publicMessage(end) : null,
        unread: await Message.countDocuments({ to: peer, from: { $nin: skip }, at: { $gt: g.readAt?.[me] || g.createdAt } }) });
    }
    return { ok: true, chats: [{ peer: '*', last: last ? publicMessage(last) : null, unread }, ...chats.values()],
      groups: groups.map(publicGroup), blocked: [...(u.blocked || [])], admin: isAdmin(me),
      reports: isAdmin(me) ? await Report.countDocuments({ open: true }) : 0 };
  });
  // find any registered player by part of their name (only names are returned)
  chat('chat:users', async ({ q }, me) => {
    q = String(q || '').trim().slice(0, 20);
    if (!/^[a-zA-Z0-9_]+$/.test(q)) return { ok: true, users: [] };
    const found = await User.find({ username: new RegExp(q, 'i') }).limit(30).lean();
    return { ok: true, users: found.map(u => u.username).filter(n => n !== me) };
  });
  chat('chat:history', async ({ peer, before }, me) => {
    peer = String(peer || '');
    if (isGroup(peer) && !await groupFor(peer, me)) return { ok: false, error: 'You are not in this group' };
    const filter = between(me, peer);
    const when = new Date(before || NaN);
    if (!isNaN(when)) filter.at = { $lt: when };
    const list = await Message.find(filter).sort({ at: -1 }).limit(50).lean();
    return { ok: true, messages: list.reverse().map(publicMessage), more: list.length === 50 };
  });
  chat('chat:send', async ({ peer, text, replyTo, fileId }, me) => {
    peer = String(peer || '').trim();
    text = String(text || '').slice(0, 500).trim();
    if (!peer || (!text && !fileId)) return { ok: false, error: 'Empty message' };
    if (Date.now() - (socket.lastSent || 0) < 500) return { ok: false, error: 'Please wait a second' };
    socket.lastSent = Date.now();
    if ((await userByName(me))?.banned) return { ok: false, error: 'Your account cannot send messages' };
    if (isGroup(peer)) {
      if (!await groupFor(peer, me)) return { ok: false, error: 'You are not in this group' };
    } else if (peer !== '*') {
      const target = await findUserByUsername(peer);
      if (!target) return { ok: false, error: 'No player has that name' };
      peer = target.username;
      if (peer === me) return { ok: false, error: 'You cannot message yourself' };
      if (await blockedBetween(me, peer)) return { ok: false, error: 'You cannot contact this player' };
      if (await Message.countDocuments({ from: me, to: peer, readAt: null }) >= 100)
        return { ok: false, error: 'Too many unread messages for this player' };
    }
    let file = null;
    if (fileId) {
      // only your own upload, and only once
      if (!mongoose.Types.ObjectId.isValid(fileId)) return { ok: false, error: 'File not found' };
      const mine = { _id: new mongoose.Types.ObjectId(fileId), 'metadata.owner': me, 'metadata.attached': false };
      const f = await fileDocs().findOne(mine);
      const claimed = f && await fileDocs().updateOne(mine, { $set: { 'metadata.attached': true } });
      if (!claimed || !claimed.modifiedCount) return { ok: false, error: 'File not found' };
      file = { id: String(f._id), key: f.metadata.key, name: f.filename, type: f.metadata.type,
        size: f.length, kind: kindOf(f.metadata.type) };
    }
    const message = publicMessage(await Message.create({ from: me, to: peer, text, file,
      replyTo: await quoteOf(replyTo, me, peer) }));
    await publish('chat:message', message);
    return { ok: true, message };
  });
  chat('chat:read', async ({ peer }, me) => {
    peer = String(peer || '');
    if (peer === '*') await User.updateOne({ _id: socket.userId }, { groupReadAt: new Date() });
    else if (isGroup(peer)) {
      const g = await groupFor(peer, me);
      if (g) await Group.updateOne({ _id: g._id }, { ['readAt.' + me]: new Date() });
    } else {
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
    await publish('chat:changed', message);
    return { ok: true, message };
  }
  chat('chat:edit', async ({ id, text }, me) => {
    text = String(text || '').slice(0, 500).trim();
    const old = await ownMessage(id, me);
    if (!old) return { ok: false, error: 'Message not found' };
    if (!text && !old.file) return { ok: false, error: 'Empty message' };
    return change(id, { text, editedAt: new Date() });
  });
  chat('chat:delete', async ({ id }, me) => {
    const old = await ownMessage(id, me);
    if (!old) return { ok: false, error: 'Message not found' };
    if (old.file) await removeFile(old.file.id);
    return change(id, { text: '', deleted: true, replyTo: null, file: null });
  });
  // ---------- Block, report, review ----------
  chat('chat:block', async ({ name, on }, me) => {
    const other = await findUserByUsername(String(name || ''));
    if (!other || other.username === me) return { ok: false, error: 'No player has that name' };
    const u = await userByName(me);
    const list = new Set(u.blocked || []);
    on ? list.add(other.username) : list.delete(other.username);
    await User.updateOne({ _id: socket.userId }, { blocked: [...list] });
    if (on) for (const [id, c] of calls) if ([c.from, c.to].includes(me) && [c.from, c.to].includes(other.username)) endCall(id);
    return { ok: true, blocked: [...list] };
  });
  chat('chat:report', async ({ id }, me) => {
    const m = mongoose.Types.ObjectId.isValid(id) ? await Message.findOne({ _id: id, deleted: { $ne: true } }) : null;
    // only a message you are able to see
    const visible = m && m.from !== me && (m.to === '*' || m.to === me || !!await groupFor(m.to, me));
    if (!visible) return { ok: false, error: 'Message not found' };
    if (!await Report.findOne({ by: me, messageId: String(m._id) }))
      await Report.create({ by: me, against: m.from, messageId: String(m._id), text: m.text, fileName: m.file?.name });
    return { ok: true };
  });
  chat('admin:reports', async (data, me) => {
    if (!isAdmin(me)) return { ok: false, error: 'Not allowed' };
    const list = await Report.find({ open: true }).sort({ at: -1 }).limit(50).lean();
    const reports = [];
    for (const r of list) {
      const m = await Message.findOne({ _id: r.messageId });
      reports.push({ id: String(r._id), by: r.by, against: r.against, text: r.text, fileName: r.fileName,
        url: m && !m.deleted && m.file ? '/api/files/' + m.file.id + '/' + m.file.key : null });
    }
    return { ok: true, reports };
  });
  chat('admin:resolve', async ({ id, action }, me) => {
    if (!isAdmin(me)) return { ok: false, error: 'Not allowed' };
    const r = mongoose.Types.ObjectId.isValid(id) ? await Report.findOne({ _id: id }) : null;
    if (!r) return { ok: false, error: 'Message not found' };
    if (action === 'delete' || action === 'ban') {
      const m = await Message.findOne({ _id: r.messageId, deleted: { $ne: true } });
      if (m) {
        if (m.file) await removeFile(m.file.id);
        await change(r.messageId, { text: '', deleted: true, replyTo: null, file: null });
      }
    }
    if (action === 'ban' && !isAdmin(r.against)) await User.updateOne({ username: r.against }, { banned: true });
    await Report.updateOne({ _id: r._id }, { open: false });
    return { ok: true };
  });

  // ---------- Groups ----------
  const tellGroup = (names, group) => names.forEach(n => io.to('user:' + n).emit('group:changed', group));
  // turns typed names into real players who have not blocked (or been blocked by) `me`
  async function invitees(names, me) {
    const out = [];
    for (const n of (Array.isArray(names) ? names : []).slice(0, 50)) {
      const u = await findUserByUsername(String(n).trim());
      if (u && u.username !== me && !await blockedBetween(me, u.username)) out.push(u.username);
    }
    return out;
  }
  chat('group:create', async ({ name, members }, me) => {
    name = String(name || '').trim().slice(0, 40);
    if (!name) return { ok: false, error: 'Give the group a name' };
    if ((await userByName(me))?.banned) return { ok: false, error: 'Your account cannot send messages' };
    if (await Group.countDocuments({ owner: me }) >= 20) return { ok: false, error: 'You have too many groups' };
    const others = await invitees(members, me);
    if (!others.length) return { ok: false, error: 'Add at least one player' };
    const g = await Group.create({ name, owner: me, members: [...new Set([me, ...others])] });
    tellGroup(g.members, publicGroup(g));
    return { ok: true, group: publicGroup(g) };
  });
  chat('group:add', async ({ peer, members }, me) => {
    const g = await groupFor(peer, me);
    if (!g) return { ok: false, error: 'You are not in this group' };
    const list = [...new Set([...g.members, ...await invitees(members, me)])];
    if (list.length === g.members.length) return { ok: false, error: 'No player has that name' };
    if (list.length > 50) return { ok: false, error: 'The group is full' };
    await Group.updateOne({ _id: g._id }, { members: list });
    const group = { ...publicGroup(g), members: list };
    tellGroup(list, group);
    return { ok: true, group };
  });
  // leave yourself, or the owner removes someone
  chat('group:remove', async ({ peer, name }, me) => {
    const g = await groupFor(peer, me);
    if (!g) return { ok: false, error: 'You are not in this group' };
    if (name !== me && g.owner !== me) return { ok: false, error: 'Not allowed' };
    const list = g.members.filter(n => n !== name);
    const owner = list.includes(g.owner) ? g.owner : list[0];
    await Group.updateOne({ _id: g._id }, { members: list, owner });
    io.to('user:' + name).emit('group:changed', { peer: 'g:' + g._id, removed: true });
    const group = { ...publicGroup(g), members: list, owner };
    tellGroup(list, group);
    return { ok: true };
  });
  socket.on('chat:typing', async data => {
    const peer = String(data?.peer || '');
    if (socket.user && peer && peer !== '*' && !isGroup(peer) && !await blockedBetween(socket.user.username, peer)) io.to('user:' + peer).emit('chat:typing', { from: socket.user.username });
  });
  // ---------- Audio and video calls (sound and picture travel between the two players, not through here) ----------
  socket.on('call:invite', async (data, reply) => {
    if (typeof reply !== 'function') return;
    if (!socket.user) return reply({ ok: false, error: 'Please log in' });
    const me = socket.user.username, wanted = String(data?.to || '').toLowerCase();
    const target = [...online.values()].find(o => o.username.toLowerCase() === wanted);
    if (!target) return reply({ ok: false, error: 'That player is offline' });
    const to = target.username;
    if (to === me) return reply({ ok: false, error: 'You cannot call yourself' });
    if ((await userByName(me))?.banned || await blockedBetween(me, to)) return reply({ ok: false, error: 'You cannot contact this player' });
    if (inCall(me) || inCall(to)) return reply({ ok: false, error: 'That player is busy' });
    const id = uuidv4(), video = !!data.video;
    const timer = setTimeout(() => endCall(id), 45000);
    calls.set(id, { from: me, fromSocket: socket.id, to, toSocket: null, timer });
    io.to('user:' + to).emit('call:incoming', { id, from: me, video });
    reply({ ok: true, id });
  });
  socket.on('call:accept', (data, reply) => {
    if (typeof reply !== 'function') return;
    const c = calls.get(data?.id);
    if (!c || c.toSocket || socket.user?.username !== c.to) return reply({ ok: false, error: 'The call ended' });
    clearTimeout(c.timer); c.toSocket = socket.id;
    socket.to('user:' + c.to).emit('call:end', { id: data.id }); // stop ringing in other tabs
    io.to(c.fromSocket).emit('call:accepted', { id: data.id });
    reply({ ok: true });
  });
  socket.on('call:signal', msg => {
    const c = calls.get(msg?.id);
    if (!c || !c.toSocket || !msg.data || JSON.stringify(msg.data).length > 30000) return;
    const to = socket.id === c.fromSocket ? c.toSocket : socket.id === c.toSocket ? c.fromSocket : null;
    if (to) io.to(to).emit('call:signal', { id: msg.id, data: msg.data });
  });
  socket.on('call:end', msg => {
    const c = calls.get(msg?.id);
    if (!c) return;
    // the two devices on the call, or the person being rung who has not answered yet
    if (socket.id === c.fromSocket || socket.id === c.toSocket || (!c.toSocket && socket.user?.username === c.to))
      endCall(msg.id);
  });
  // ---------- Friend challenges ----------
  socket.on('challenge', async (data, reply) => {
    if (typeof reply !== 'function') return;
    if (!socket.user) return reply({ ok: false, error: 'Please log in' });
    const name = String(data?.to || '').trim().toLowerCase();
    const target = [...online.entries()].find(([, o]) => o.username.toLowerCase() === name);
    if (!target) return reply({ ok: false, error: 'That player is offline' });
    const [toId, o] = target;
    if (toId === socket.userId) return reply({ ok: false, error: 'You cannot invite yourself' });
    if (await blockedBetween(socket.user.username, o.username)) return reply({ ok: false, error: 'You cannot contact this player' });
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
    for (const [id, c] of calls) {
      const ringingNobody = socket.user?.username === c.to && !c.toSocket && !io.sockets.adapter.rooms.get('user:' + c.to)?.size;
      if (c.fromSocket === socket.id || c.toSocket === socket.id || ringingNobody) endCall(id);
    }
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
