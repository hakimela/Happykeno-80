const crypto = require('crypto');

class InMemoryStore {
  constructor() {
    this.roundNumber = 101;
    this.phase = 'BETTING';
    this.secondsRemaining = 60;
    this.seed = 'R101-INIT';
    this.winPercent = 85;
    this.supportConfig = {
      enabled: true,
      maxGive: 500,
      stopAboveVaultPct: 15,
    };
    this.vaults = {
      betVault: { balance: 0, pct: 100 },
      returnedVault: { balance: 0, pct: 0 },
      depositVault: { balance: 0, pct: 0 },
      claimPromoVault: { balance: 0, pct: 0 },
    };
    this.drawnNumbers = [];
    this.roundTickets = [];
    this.roundHistory = [];

    this.players = new Map([
      [
        'player_101',
        {
          playerId: 'player_101',
          name: 'Haki',
          phone: '+251916177714',
          mainWallet: 2500,
          winWallet: 0,
        },
      ],
    ]);

    this.incomingSms = [];
    this.usedTxIds = new Set();
    this.deposits = [];
    this.withdrawals = [];
    this.ledger = [];
  }

  ensurePlayer(playerId, meta = {}) {
    if (!this.players.has(playerId)) {
      this.players.set(playerId, {
        playerId,
        name: meta.name || playerId,
        phone: meta.phone || '',
        mainWallet: 0,
        winWallet: 0,
      });
    }
    return this.players.get(playerId);
  }

  getPlayerWallets(playerId) {
    const p = this.ensurePlayer(playerId);
    return {
      playerId: p.playerId,
      name: p.name,
      phone: p.phone,
      mainWallet: p.mainWallet,
      winWallet: p.winWallet,
    };
  }

  async runAtomic(fn) {
    const tx = {
      getMainWallet: async (playerId) => this.ensurePlayer(playerId).mainWallet,
      getWinWallet: async (playerId) => this.ensurePlayer(playerId).winWallet,
      debitMainWallet: async (playerId, amount, reason) => {
        const p = this.ensurePlayer(playerId);
        if (p.mainWallet < amount) throw new Error('INSUFFICIENT_MAIN_WALLET');
        p.mainWallet -= amount;
        this.ledger.push({
          id: crypto.randomUUID(),
          playerId,
          wallet: 'MAIN',
          delta: -amount,
          reason,
          at: new Date().toISOString(),
        });
      },
      creditMainWallet: async (playerId, amount, reason) => {
        const p = this.ensurePlayer(playerId);
        p.mainWallet += amount;
        this.ledger.push({
          id: crypto.randomUUID(),
          playerId,
          wallet: 'MAIN',
          delta: amount,
          reason,
          at: new Date().toISOString(),
        });
      },
      creditWinWallet: async (playerId, amount, reason) => {
        const p = this.ensurePlayer(playerId);
        p.winWallet += amount;
        this.ledger.push({
          id: crypto.randomUUID(),
          playerId,
          wallet: 'WIN',
          delta: amount,
          reason,
          at: new Date().toISOString(),
        });
      },
      debitWinWallet: async (playerId, amount, reason) => {
        const p = this.ensurePlayer(playerId);
        if (p.winWallet < amount) throw new Error('INSUFFICIENT_WIN_WALLET');
        p.winWallet -= amount;
        this.ledger.push({
          id: crypto.randomUUID(),
          playerId,
          wallet: 'WIN',
          delta: -amount,
          reason,
          at: new Date().toISOString(),
        });
      },
      getPendingWithdrawSum: async (playerId) => {
        return this.withdrawals
          .filter((w) => w.playerId === playerId && w.status === 'PENDING')
          .reduce((sum, w) => sum + w.amount, 0);
      },
      recordWithdraw: async (entry) => {
        const rec = {
          id: `WD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          createdAt: new Date().toISOString(),
          ...entry,
        };
        this.withdrawals.unshift(rec);
        return rec;
      },
      markSmsConsumed: async (smsId, playerId) => {
        const sms = this.incomingSms.find((s) => s.id === smsId);
        if (sms) {
          sms.consumed = true;
          sms.consumedBy = playerId;
        }
      },
      markTxIdUsed: async (txId) => {
        this.usedTxIds.add(txId);
      },
    };
    return await fn(tx);
  }

  async isTxIdUsed(txId) {
    return this.usedTxIds.has(txId);
  }

  async findMatchingIncomingSms({ txId, amount }) {
    return (
      this.incomingSms.find(
        (s) => !s.consumed && s.txId === txId && Number(s.amount) === Number(amount)
      ) || null
    );
  }

  async savePendingDeposit(dep) {
    const record = {
      id: `DEP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      createdAt: new Date().toISOString(),
      ...dep,
    };
    this.deposits.unshift(record);
    return record;
  }

  async saveEngineSnapshot(snap) {
    Object.assign(this, snap);
  }

  async recordCompletedRound(summary) {
    this.roundHistory.unshift(summary);
    if (this.roundHistory.length > 50) this.roundHistory.pop();
  }
}

module.exports = { InMemoryStore };