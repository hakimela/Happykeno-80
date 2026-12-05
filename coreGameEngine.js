const crypto = require('crypto');

const PHASE_DURATIONS = {
  BETTING: 60,
  CALCULATING: 5,
  DRAWING: 15,
};

const MIN_BET_ETB = 2;
const MAX_TICKETS_PER_ROUND = 10;
const BIG_WIN_CAP_ETB = 25000;

const PAYOUT_MULTIPLIERS = {
  1: { 1: 3 },
  2: { 1: 1, 2: 9 },
  3: { 2: 2, 3: 24 },
  4: { 2: 1, 3: 5, 4: 75 },
  5: { 3: 2, 4: 15, 5: 250 },
  6: { 3: 1, 4: 6, 5: 50, 6: 600 },
  7: { 4: 3, 5: 20, 6: 120, 7: 1200 },
  8: { 4: 2, 5: 10, 6: 50, 7: 300, 8: 2500 },
  9: { 5: 5, 6: 25, 7: 100, 8: 600, 9: 4000 },
  10: { 5: 3, 6: 15, 7: 60, 8: 250, 9: 1000, 10: 5000 },
};

class CoreKenoEngine {
  constructor(io, store) {
    this.io = io;
    this.store = store;
    this.timer = null;
    this.drawInterval = null;
    this.state = {
      roundNumber: store.roundNumber || 101,
      phase: 'BETTING',
      secondsRemaining: PHASE_DURATIONS.BETTING,
      seed: crypto.randomBytes(12).toString('hex'),
      drawnNumbers: [],
      roundTickets: [],
      winPercent: store.winPercent ?? 85,
      vaults: store.vaults || {
        betVault: { balance: 0, pct: 100 },
        returnedVault: { balance: 0, pct: 0 },
        depositVault: { balance: 0, pct: 0 },
        claimPromoVault: { balance: 0, pct: 0 },
      },
      supportConfig: store.supportConfig || {
        enabled: true,
        maxGive: 500,
        stopAboveVaultPct: 15,
      },
    };
  }

  start() {
    this.emitRoundState();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.drawInterval) clearInterval(this.drawInterval);
  }

  async tick() {
    this.state.secondsRemaining -= 1;

    if (this.state.secondsRemaining <= 0) {
      await this.advancePhase();
      return;
    }

    this.io.emit('round:tick', {
      roundNumber: this.state.roundNumber,
      phase: this.state.phase,
      secondsRemaining: this.state.secondsRemaining,
      drawnNumbers: this.state.drawnNumbers,
      activeTicketsCount: this.state.roundTickets.length,
    });
  }

  async advancePhase() {
    if (this.state.phase === 'BETTING') {
      this.state.phase = 'CALCULATING';
      this.state.secondsRemaining = PHASE_DURATIONS.CALCULATING;
      await this.prepareRoundDrawAndPayouts();
      this.emitRoundState();
      return;
    }

    if (this.state.phase === 'CALCULATING') {
      this.state.phase = 'DRAWING';
      this.state.secondsRemaining = PHASE_DURATIONS.DRAWING;
      this.state.drawnNumbers = [];
      this.emitRoundState();
      this.startBallStream();
      return;
    }

    if (this.state.phase === 'DRAWING') {
      if (this.drawInterval) {
        clearInterval(this.drawInterval);
        this.drawInterval = null;
      }
      await this.settleTicketsToWinWallet();
      this.state.roundNumber += 1;
      this.state.phase = 'BETTING';
      this.state.secondsRemaining = PHASE_DURATIONS.BETTING;
      this.state.seed = crypto.randomBytes(12).toString('hex');
      this.state.drawnNumbers = [];
      this.state.roundTickets = [];
      await this.store.saveEngineSnapshot({
        roundNumber: this.state.roundNumber,
        seed: this.state.seed,
        vaults: this.state.vaults,
      });
      this.emitRoundState();
    }
  }

  generateTwentyNumbers(seedHex) {
    const pool = Array.from({ length: 80 }, (_, i) => i + 1);
    let hash = crypto.createHash('sha256').update(seedHex).digest();
    let counter = 0;

    for (let i = pool.length - 1; i > 0; i--) {
      if (counter + 4 > hash.length) {
        hash = crypto.createHash('sha256').update(`${seedHex}:${counter}`).digest();
        counter = 0;
      }
      const randVal = hash.readUInt32BE(counter);
      counter += 4;
      const j = randVal % (i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, 20);
  }

  computeRawTicketPayout(ticket, drawnSet) {
    const pickCount = ticket.picks.length;
    const hits = ticket.picks.filter((n) => drawnSet.has(n)).length;
    const mult = (PAYOUT_MULTIPLIERS[pickCount] && PAYOUT_MULTIPLIERS[pickCount][hits]) || 0;
    const capped = Math.min(ticket.bet * mult, BIG_WIN_CAP_ETB);
    return { hits, rawPayout: capped };
  }

  getActiveVaultPool() {
    const v = this.state.vaults;
    const pctSum =
      (v.betVault.pct || 0) +
      (v.returnedVault.pct || 0) +
      (v.depositVault.pct || 0) +
      (v.claimPromoVault.pct || 0);
    const scale = pctSum > 0 ? Math.min(1, pctSum / 100) : 0;

    const totalVaultCash =
      (v.betVault.balance || 0) +
      (v.returnedVault.balance || 0) +
      (v.depositVault.balance || 0) +
      (v.claimPromoVault.balance || 0);

    return totalVaultCash * scale * ((this.state.winPercent || 0) / 100);
  }

  async prepareRoundDrawAndPayouts() {
    const finalDraw = this.generateTwentyNumbers(this.state.seed);
    this.state._pendingFinalDraw = finalDraw;
    const drawnSet = new Set(finalDraw);

    let totalRawPayout = 0;
    for (const t of this.state.roundTickets) {
      const { hits, rawPayout } = this.computeRawTicketPayout(t, drawnSet);
      t.hits = hits;
      t.rawPayout = rawPayout;
      totalRawPayout += rawPayout;
    }

    const availablePool = this.getActiveVaultPool();
    const ratio =
      totalRawPayout > availablePool && totalRawPayout > 0
        ? Math.max(0, availablePool / totalRawPayout)
        : 1;

    for (const t of this.state.roundTickets) {
      t.payout = Math.min(Math.floor(t.rawPayout * ratio), BIG_WIN_CAP_ETB);
      t.status = t.payout > 0 ? 'WON' : 'LOST';
    }
  }

  startBallStream() {
    const balls = this.state._pendingFinalDraw || this.generateTwentyNumbers(this.state.seed);
    let idx = 0;

    const pushBall = () => {
      if (idx >= balls.length) {
        if (this.drawInterval) {
          clearInterval(this.drawInterval);
          this.drawInterval = null;
        }
        return;
      }
      this.state.drawnNumbers.push(balls[idx]);
      this.io.emit('draw:ball', {
        roundNumber: this.state.roundNumber,
        ball: balls[idx],
        drawnNumbers: [...this.state.drawnNumbers],
      });
      idx += 1;
    };

    pushBall();
    this.drawInterval = setInterval(pushBall, 700);
  }

  async settleTicketsToWinWallet() {
    for (const t of this.state.roundTickets) {
      if (t.payout > 0) {
        await this.store.runAtomic(async (tx) => {
          await tx.creditWinWallet(t.playerId, t.payout, `ROUND_${this.state.roundNumber}_WIN`);
        });
        this.io.to(`player:${t.playerId}`).emit('wallet:update', this.store.getPlayerWallets(t.playerId));
        if (t.payout >= BIG_WIN_CAP_ETB) {
          this.io.emit('big_win:banner', {
            playerId: t.playerId,
            roundNumber: this.state.roundNumber,
            amount: t.payout,
          });
        }
      }
    }
  }

  async placeTicket(playerId, rawPicks, rawBet) {
    if (this.state.phase !== 'BETTING') {
      return { ok: false, error: 'BETTING_CLOSED' };
    }

    const picks = [...new Set((rawPicks || []).map(Number))].filter((n) => n >= 1 && n <= 80);
    const bet = Number(rawBet);

    if (picks.length < 1 || picks.length > 10) {
      return { ok: false, error: 'INVALID_PICKS_COUNT' };
    }

    if (!Number.isFinite(bet) || bet < MIN_BET_ETB) {
      return { ok: false, error: 'MIN_BET_IS_2_ETB' };
    }

    const playerTicketsInRound = this.state.roundTickets.filter((t) => t.playerId === playerId);
    if (playerTicketsInRound.length >= MAX_TICKETS_PER_ROUND) {
      return { ok: false, error: 'MAX_10_TICKETS_REACHED' };
    }

    const signature = `${picks.slice().sort((a, b) => a - b).join(',')}|${bet}`;
    const sameTicketCount = playerTicketsInRound.filter((t) => t.signature === signature).length;
    if (sameTicketCount >= 10) {
      return { ok: false, error: 'SAME_TICKET_MAX_10_TIMES' };
    }

    return await this.store.runAtomic(async (tx) => {
      const mainBal = await tx.getMainWallet(playerId);
      if (mainBal < MIN_BET_ETB || bet > mainBal) {
        return { ok: false, error: 'EXCEEDS_MAIN_WALLET_BALANCE' };
      }

      await tx.debitMainWallet(playerId, bet, `ROUND_${this.state.roundNumber}_BET`);
      this.state.vaults.betVault.balance += bet;

      const ticket = {
        id: `T-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        playerId,
        roundNumber: this.state.roundNumber,
        picks: picks.sort((a, b) => a - b),
        bet,
        signature,
        payout: 0,
        status: 'OPEN',
      };

      this.state.roundTickets.push(ticket);
      return { ok: true, ticket };
    });
  }

  async processDeposit(playerId, amount, txId, method) {
    const amt = Number(amount);
    const cleanTx = String(txId || '').trim();
    if (!playerId || !Number.isFinite(amt) || amt < MIN_BET_ETB || !cleanTx) {
      return { ok: false, error: 'INVALID_DEPOSIT_INPUT' };
    }

    if (await this.store.isTxIdUsed(cleanTx)) {
      return { ok: false, error: 'DUPLICATE_TX_ID' };
    }

    const matchedSms = await this.store.findMatchingIncomingSms({ txId: cleanTx, amount: amt });
    if (matchedSms) {
      return await this.store.runAtomic(async (tx) => {
        await tx.markSmsConsumed(matchedSms.id, playerId);
        await tx.markTxIdUsed(cleanTx);
        await tx.creditMainWallet(playerId, amt, `DEPOSIT_${method || 'SMS'}_${cleanTx}`);
        this.state.vaults.depositVault.balance += amt;
        return { ok: true, status: 'APPROVED', credited: amt };
      });
    }

    const pending = await this.store.savePendingDeposit({
      playerId,
      amount: amt,
      txId: cleanTx,
      method: method || 'UNKNOWN',
      status: 'PENDING',
    });
    return { ok: true, status: 'PENDING', deposit: pending };
  }

  async requestWithdraw(playerId, amount, destination) {
    const amt = Number(amount);
    const dest = String(destination || '').trim();
    if (!playerId || !Number.isFinite(amt) || amt <= 0 || !dest) {
      return { ok: false, error: 'INVALID_WITHDRAW_INPUT' };
    }

    return await this.store.runAtomic(async (tx) => {
      const winBal = await tx.getWinWallet(playerId);
      const pendingSum = await tx.getPendingWithdrawSum(playerId);
      if (amt > winBal || pendingSum + amt > winBal) {
        return { ok: false, error: 'INSUFFICIENT_WIN_WALLET_INSTANT_REJECT' };
      }

      const record = await tx.recordWithdraw({
        playerId,
        amount: amt,
        destination: dest,
        status: 'PENDING',
      });
      return { ok: true, withdrawal: record };
    });
  }

  emitRoundState() {
    this.io.emit('round:state', {
      roundNumber: this.state.roundNumber,
      phase: this.state.phase,
      secondsRemaining: this.state.secondsRemaining,
      drawnNumbers: this.state.drawnNumbers,
      activeTicketsCount: this.state.roundTickets.length,
    });
  }
}

module.exports = { CoreKenoEngine };