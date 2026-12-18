import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from 'socket.io';

const app = express();
const httpServer = createServer(app);
const clientUrl = process.env.CLIENT_URL ?? 'http://localhost:5173';
const io = new Server(httpServer, { cors: { origin: clientUrl } });
const JWT_SECRET = process.env.JWT_SECRET ?? 'development-secret-change-me';
const port = Number(process.env.PORT ?? 4000);

app.use(cors({ origin: clientUrl }));
app.use(express.json());

const users = new Map();
const quizzes = new Map();
const games = new Map();
const gameTimers = new Map();

const publicUser = (user) => ({ id: user.id, name: user.name, email: user.email, role: user.role });
const signUser = (user) => jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: '7d' });

function auth(request, response, next) {
  const header = request.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return response.status(401).json({ message: 'Authentication required' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = users.get(payload.sub);
    if (!user) return response.status(401).json({ message: 'Session expired' });
    request.user = user;
    return next();
  } catch { return response.status(401).json({ message: 'Invalid session' }); }
}

function gameByCode(code) { return [...games.values()].find((game) => game.code === String(code).toUpperCase()); }

function leaderboard(game) {
  return [...game.players.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((player, index) => ({ rank: index + 1, id: player.id, name: player.name, score: player.score }));
}

function safeState(game, viewerId) {
  const quiz = quizzes.get(game.quizId);
  const current = quiz?.questions[game.currentQuestionIndex];
  const isOpen = game.status === 'LIVE' && Boolean(game.deadline) && Date.now() < game.deadline;
  const viewer = game.players.get(viewerId);
  return {
    id: game.id, code: game.code, status: game.status, title: quiz?.title ?? 'Live Quiz',
    questionNumber: game.currentQuestionIndex + 1, totalQuestions: quiz?.questions.length ?? 0,
    question: game.status === 'LIVE' && current ? { id: current.id, text: current.text, options: current.options } : null,
    deadline: game.deadline, isOpen, answered: Boolean(viewer?.answered.has(current?.id)),
    leaderboard: leaderboard(game), playerCount: game.players.size,
    viewer: viewer ? { score: viewer.score, rank: leaderboard(game).find((item) => item.id === viewerId)?.rank ?? null } : null,
  };
}

function emitState(game) {
  for (const player of game.players.values()) if (player.socketId) io.to(player.socketId).emit('game:state', safeState(game, player.id));
  if (game.hostSocketId) io.to(game.hostSocketId).emit('game:state', safeState(game, game.hostId));
}

function endQuestion(game) { if (game.status === 'LIVE') { game.deadline = Date.now() - 1; emitState(game); } }

function openQuestion(game, index) {
  const quiz = quizzes.get(game.quizId);
  game.currentQuestionIndex = index; game.deadline = Date.now() + 10_000;
  const oldTimer = gameTimers.get(game.id); if (oldTimer) clearTimeout(oldTimer);
  gameTimers.set(game.id, setTimeout(() => endQuestion(game), 10_050)); emitState(game);
}

function createGame(userId, quizId) {
  const quiz = quizzes.get(quizId);
  const game = { id: randomUUID(), code: Math.random().toString(36).slice(2, 8).toUpperCase(), hostId: userId, hostSocketId: null, quizId, status: 'WAITING', currentQuestionIndex: 0, deadline: null, players: new Map() };
  games.set(game.id, game); quiz.gameId = game.id; return game;
}

app.get('/health', (_request, response) => response.json({ status: 'ok', service: 'live-quiz-server' }));

app.post('/api/auth/register', async (request, response) => {
  const { name, email, password, role = 'PLAYER' } = request.body ?? {};
  if (!name || !email || !password) return response.status(400).json({ message: 'Name, email and password are required' });
  const normalizedEmail = email.trim().toLowerCase();
  if ([...users.values()].some((user) => user.email === normalizedEmail)) return response.status(409).json({ message: 'Email already registered' });
  const user = { id: randomUUID(), name: name.trim(), email: normalizedEmail, role: role === 'HOST' ? 'HOST' : 'PLAYER', passwordHash: await bcrypt.hash(password, 10) };
  users.set(user.id, user); return response.status(201).json({ token: signUser(user), user: publicUser(user) });
});

app.post('/api/auth/login', async (request, response) => {
  const { email, password } = request.body ?? {};
  const user = [...users.values()].find((item) => item.email === email?.trim().toLowerCase());
  if (!user || !(await bcrypt.compare(password ?? '', user.passwordHash))) return response.status(401).json({ message: 'Invalid email or password' });
  return response.json({ token: signUser(user), user: publicUser(user) });
});

app.get('/api/me', auth, (request, response) => response.json({ user: publicUser(request.user) }));

app.get('/api/quizzes', auth, (request, response) => {
  const items = [...quizzes.values()].filter((quiz) => quiz.hostId === request.user.id).map(({ questions, ...quiz }) => quiz);
  response.json({ quizzes: items });
});

app.post('/api/quizzes', auth, (request, response) => {
  if (request.user.role !== 'HOST') return response.status(403).json({ message: 'Host access required' });
  const { title, description = '', questions = [] } = request.body ?? {};
  if (!title || !Array.isArray(questions) || questions.length === 0) return response.status(400).json({ message: 'Title and at least one question are required' });
  const cleaned = questions.map((question) => ({ id: randomUUID(), text: String(question.text ?? '').trim(), options: (question.options ?? []).map((option) => String(option).trim()), correctIndex: Number(question.correctIndex) }));
  if (cleaned.some((question) => !question.text || question.options.length !== 4 || question.options.some((option) => !option) || question.correctIndex < 0 || question.correctIndex > 3)) return response.status(400).json({ message: 'Each question needs text, four options and a valid answer' });
  const quiz = { id: randomUUID(), hostId: request.user.id, title: title.trim(), description: description.trim(), questions: cleaned, createdAt: new Date().toISOString(), gameId: null };
  quizzes.set(quiz.id, quiz); response.status(201).json({ quiz: { ...quiz, questions: undefined } });
});

app.post('/api/quizzes/:id/launch', auth, (request, response) => {
  const quiz = quizzes.get(request.params.id);
  if (!quiz || quiz.hostId !== request.user.id) return response.status(404).json({ message: 'Quiz not found' });
  const game = createGame(request.user.id, quiz.id); response.status(201).json({ game: { id: game.id, code: game.code, title: quiz.title } });
});

app.get('/api/games/:code', auth, (request, response) => {
  const game = gameByCode(request.params.code);
  if (!game) return response.status(404).json({ message: 'Game not found' });
  response.json({ game: safeState(game, request.user.id) });
});

io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token, JWT_SECRET); const user = users.get(payload.sub);
    if (!user) throw new Error('Unknown user'); socket.user = user; return next();
  } catch { return next(new Error('Unauthorized')); }
});

io.on('connection', (socket) => {
  socket.emit('server:ready', { socketId: socket.id });
  socket.on('game:join', ({ code }) => {
    const game = gameByCode(code); if (!game) return socket.emit('game:error', { message: 'Game code not found' });
    socket.join(game.id);
    if (socket.user.id === game.hostId) game.hostSocketId = socket.id;
    else { const existing = game.players.get(socket.user.id) ?? { id: socket.user.id, name: socket.user.name, score: 0, answered: new Set(), socketId: socket.id }; existing.socketId = socket.id; game.players.set(socket.user.id, existing); }
    socket.emit('game:state', safeState(game, socket.user.id)); emitState(game);
  });
  socket.on('host:start', ({ code }) => { const game = gameByCode(code); if (!game || socket.user.id !== game.hostId || game.status !== 'WAITING') return; game.status = 'LIVE'; openQuestion(game, 0); });
  socket.on('host:next', ({ code }) => { const game = gameByCode(code); const quiz = game && quizzes.get(game.quizId); if (!game || !quiz || socket.user.id !== game.hostId || game.status !== 'LIVE') return; if (game.currentQuestionIndex + 1 >= quiz.questions.length) { game.status = 'FINISHED'; game.deadline = null; emitState(game); return; } openQuestion(game, game.currentQuestionIndex + 1); });
  socket.on('host:end', ({ code }) => { const game = gameByCode(code); if (!game || socket.user.id !== game.hostId) return; game.status = 'FINISHED'; game.deadline = null; const timer = gameTimers.get(game.id); if (timer) clearTimeout(timer); emitState(game); });
  socket.on('player:answer', ({ code, optionIndex }) => {
    const game = gameByCode(code); const quiz = game && quizzes.get(game.quizId); const player = game?.players.get(socket.user.id); const question = quiz?.questions[game.currentQuestionIndex];
    if (!game || !quiz || !player || game.status !== 'LIVE' || !question) return socket.emit('answer:result', { ok: false, message: 'Answers are closed' });
    if (Date.now() >= game.deadline) return socket.emit('answer:result', { ok: false, message: 'Time is up' });
    if (player.answered.has(question.id)) return socket.emit('answer:result', { ok: false, message: 'You already answered' });
    player.answered.add(question.id); const correct = Number(optionIndex) === question.correctIndex; const elapsedSeconds = (Date.now() - (game.deadline - 10_000)) / 1000; const points = correct ? Math.max(0, Math.round(1000 - elapsedSeconds * 80)) : 0;
    player.score += points; socket.emit('answer:result', { ok: true, correct, points }); emitState(game);
  });
  socket.on('disconnect', () => { for (const game of games.values()) { if (game.hostSocketId === socket.id) game.hostSocketId = null; const player = game.players.get(socket.user?.id); if (player?.socketId === socket.id) player.socketId = null; } });
});

httpServer.listen(port, () => console.log(`Live quiz server listening on port ${port}`));
