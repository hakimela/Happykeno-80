const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { InMemoryStore } = require('./store');
const { CoreKenoEngine } = require('./coreGameEngine');

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

const store = new InMemoryStore();
const engine = new CoreKenoEngine(io, store);

const origAdvancePhase = engine.advancePhase.bind(engine);
engine.advancePhase = async function () {
  if (engine.state.phase === 'CALCULATING') {
    const completedSummary = {
      roundNumber: engine.state.roundNumber,
      seed: engine.state.seed,
      drawnNumbers: [...engine.state.drawnNumbers],
      tickets: engine.state.roundTickets.map((t) => ({ ...t })),
      totalBet: engine.state.roundTickets.reduce((s, t) => s + t.bet, 0),
      totalPayout: engine.state.roundTickets.reduce((s, t) => s + t.payout, 0),
      endedAt: new Date().toISOString(),
    };
    await store.recordCompletedRound(completedSummary);
    io.emit('round:completed', completedSummary);
  }
  return await origAdvancePhase();
};

app.get('/api/health', (req, res) => {
  res.json({ ok: true, round: engine.state.roundNumber, phase: engine.state.phase });
});

app.get('/api/wallet/:playerId', (req, res) => {
  res.json({ ok: true, wallet: store.getPlayerWallets(req.params.playerId) });
});

app.get('/api/history', (req, res) => {
  res.json({ ok: true, history: store.roundHistory });
});

app.post('/api/deposit', async (req, res) => {
  const { playerId, amount, txId, method } = req.body || {};
  const result = await engine.processDeposit(playerId, amount, txId, method);
  const statusCode = result.ok ? 200 : 400;
  res.status(statusCode).json({
    ...result,
    wallet: store.getPlayerWallets(playerId),
  });
});

app.post('/api/withdraw', async (req, res) => {
  const { playerId, amount, destination } = req.body || {};
  const result = await engine.requestWithdraw(playerId, amount, destination);
  const statusCode = result.ok ? 200 : 400;
  res.status(statusCode).json({
    ...result,
    wallet: store.getPlayerWallets(playerId),
  });
});

io.on('connection', (socket) => {
  const queryPlayerId = socket.handshake.query.playerId || 'player_101';
  const playerId = String(queryPlayerId);
  socket.join(`player:${playerId}`);

  socket.emit('round:state', {
    roundNumber: engine.state.roundNumber,
    phase: engine.state.phase,
    secondsRemaining: engine.state.secondsRemaining,
    drawnNumbers: engine.state.drawnNumbers,
    activeTicketsCount: engine.state.roundTickets.length,
  });
  socket.emit('wallet:update', store.getPlayerWallets(playerId));

  socket.on('ticket:place', async (payload, ack) => {
    const picks = payload && payload.picks;
    const bet = payload && payload.bet;
    const res = await engine.placeTicket(playerId, picks, bet);

    if (res.ok) {
      socket.emit('wallet:update', store.getPlayerWallets(playerId));
      io.emit('round:tickets_count', {
        roundNumber: engine.state.roundNumber,
        activeTicketsCount: engine.state.roundTickets.length,
      });
    }
    if (typeof ack === 'function') ack(res);
  });

  socket.on('deposit:submit', async (payload, ack) => {
    const { amount, txId, method } = payload || {};
    const res = await engine.processDeposit(playerId, amount, txId, method);
    socket.emit('wallet:update', store.getPlayerWallets(playerId));
    if (typeof ack === 'function') ack(res);
  });

  socket.on('withdraw:submit', async (payload, ack) => {
    const { amount, destination } = payload || {};
    const res = await engine.requestWithdraw(playerId, amount, destination);
    socket.emit('wallet:update', store.getPlayerWallets(playerId));
    if (typeof ack === 'function') ack(res);
  });
});

engine.start();

server.listen(PORT, () => {
  console.log(`Happy Keno 80 Backend running on port ${PORT}`);
});