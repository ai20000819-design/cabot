const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const SUITS = ['♠', '♣', '♥', '♦'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

const rooms = new Map();

function genId(len = 8) {
    return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function genRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    do {
        code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    } while (rooms.has(code));
    return code;
}

function getCardValue(suit, rank, scoringMode) {
    if (rank === 'JK') return 0;
    if (rank === 'K') return (suit === '♥' || suit === '♦') ? -1 : (scoringMode === 'ten' ? 10 : 13);
    if (rank === 'J') return scoringMode === 'ten' ? 10 : 11;
    if (rank === 'Q') return scoringMode === 'ten' ? 10 : 12;
    return RANKS.indexOf(rank) + 1;
}

function getPower(c) {
    if (!c) return null;
    if (['7', '8'].includes(c.rank)) return { t: 'PEEK_SELF', desc: '自分のカードを1枚見る' };
    if (['9', '10'].includes(c.rank)) return { t: 'PEEK_OTHER', desc: '相手のカードを1枚見る' };
    if (c.rank === 'J') return { t: 'SWAP_BLIND', desc: '別プレイヤーの2枚を見ずに交換' };
    if (c.rank === 'Q') return { t: 'SWAP_SEEN', desc: '別プレイヤーの2枚を見たら必ず交換' };
    return null;
}

function getCardStr(c) {
    return `${c.rank}${c.suit}`;
}

function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
}

/* === ルームタイマー管理 === */
function clearRoomTimers(room) {
    clearTimeout(room.nextTurnTimer);
    room.nextTurnTimer = null;
    clearTimeout(room.interruptTimer);
    room.interruptTimer = null;
    clearTimeout(room.interruptResumeTimer);
    room.interruptResumeTimer = null;
    clearTimeout(room.roundEndTimer);
    room.roundEndTimer = null;
    clearTimeout(room.roundEndCpuTimer);
    room.roundEndCpuTimer = null;
    clearInterval(room.introInterval);
    room.introInterval = null;
    room.timers.forEach(t => clearTimeout(t));
    room.timers = [];
    room.cpuTimers.forEach(t => clearTimeout(t));
    room.cpuTimers = [];
}

function clearCpuTimers(room) {
    room.cpuTimers.forEach(t => clearTimeout(t));
    room.cpuTimers = [];
}

function addRoomTimer(room, fn, delay) {
    const t = setTimeout(() => {
        room.timers = room.timers.filter(x => x !== t);
        fn();
    }, delay);
    room.timers.push(t);
    return t;
}

function addCpuTimer(room, fn, delay) {
    const t = setTimeout(() => {
        room.cpuTimers = room.cpuTimers.filter(x => x !== t);
        fn();
    }, delay);
    room.cpuTimers.push(t);
    return t;
}

function lockCardTemp(room, cardId, duration = 700) {
    if (!cardId) return;
    room.lockedCardIds.add(cardId);
    addRoomTimer(room, () => {
        room.lockedCardIds.delete(cardId);
    }, duration);
}

/* === 状態配信（完全情報隠蔽） === */
function buildPayloadForPlayer(room, receiverIdx) {
    const isRevealAll = (room.phase === 'SHOWING_RESULT' || room.phase === 'GAME_OVER');
    const tempSet = room.tempPeeks.get(receiverIdx);

    const playersView = room.players.map((p, idx) => {
        const cards = p.hand.map((c, slotIdx) => {
            const visible = isRevealAll || (tempSet && tempSet.has(c.id));
            return {
                id: c.id,
                visible,
                card: visible ? { suit: c.suit, rank: c.rank, value: c.value } : null,
                selected: Boolean(
                    room.pendingAbility &&
                    room.pendingAbility.actorIdx === receiverIdx &&
                    room.pendingAbility.card1Id === c.id &&
                    ['SWAP_BLIND_2', 'SWAP_SEEN_2'].includes(room.turnStep)
                ),
                effect: room.cardEffects.get(c.id) || null
            };
        });
        return {
            idx,
            name: p.name,
            isCpu: p.isCpu,
            connected: p.connected,
            totalScore: p.totalScore,
            handCount: p.hand.length,
            cards
        };
    });

    const topDiscard = room.discard.length > 0 ? room.discard[room.discard.length - 1] : null;
    const underDiscard = room.discard.length > 1 ? room.discard[room.discard.length - 2] : null;
    const discardTail = room.discard.slice(-8).map(c => ({ id: c.id, suit: c.suit, rank: c.rank, value: c.value }));
    const isMyDrawn = (receiverIdx === room.turnIdx && room.drawnCard !== null);

    let viewSubState = room.turnStep;
    if (room.phase !== 'PLAYING') {
        viewSubState = room.subState;
    } else if (room.giftCtx) {
        const isTurnActorAction = (
            receiverIdx === room.turnIdx &&
            ['DRAWN_DECISION', 'SELECT_EXCHANGE', 'POWER_CONFIRM', 'PEEKING', 'PEEK_OTHER', 'SWAP_BLIND_1', 'SWAP_BLIND_2', 'SWAP_SEEN_1', 'SWAP_SEEN_2'].includes(room.turnStep)
        );
        if (receiverIdx === room.giftCtx.giverIdx || !isTurnActorAction) {
            viewSubState = 'SELECT_GIFT';
        }
    }

    return {
        roomCode: room.code,
        hostToken: room.hostToken,
        isHost: room.players[receiverIdx] ? room.players[receiverIdx].token === room.hostToken : false,
        myIndex: receiverIdx,
        maxPlayers: room.maxPlayers,
        round: room.round,
        maxRounds: room.maxRounds,
        scoringMode: room.scoringMode,
        fillCpu: room.fillCpu,
        phase: room.phase,
        subState: viewSubState,
        turnIdx: room.turnIdx,
        caboCaller: room.caboCaller,
        deckCount: room.deck.length,
        topDiscard: topDiscard ? { id: topDiscard.id, suit: topDiscard.suit, rank: topDiscard.rank, value: topDiscard.value } : null,
        underDiscard: underDiscard ? { id: underDiscard.id, suit: underDiscard.suit, rank: underDiscard.rank, value: underDiscard.value } : null,
        discardTail,
        myDrawnCard: isMyDrawn ? { id: room.drawnCard.id, suit: room.drawnCard.suit, rank: room.drawnCard.rank, value: room.drawnCard.value } : null,
        drawnFromDiscard: room.drawnFromDiscard,
        pendingPower: (receiverIdx === room.turnIdx && room.pendingPower) ? room.pendingPower : null,
        giftChooserIdx: room.giftCtx ? room.giftCtx.giverIdx : -1,
        introRemain: room.introRemain,
        history: room.history.slice(0, 8),
        players: playersView,
        lastResult: room.lastResult || null
    };
}

function broadcastState(room) {
    room.players.forEach((p, idx) => {
        if (!p.isCpu && p.socketId) {
            io.to(p.socketId).emit('game_state', buildPayloadForPlayer(room, idx));
        }
    });
}

function broadcastEvent(room, eventName, data) {
    room.players.forEach(p => {
        if (!p.isCpu && p.socketId) {
            io.to(p.socketId).emit(eventName, data);
        }
    });
}

function addHistory(room, text) {
    room.history.unshift(text);
    if (room.history.length > 12) room.history.pop();
}

function addCardEffect(room, card, cls, duration = 1200) {
    if (!card) return;
    room.cardEffects.set(card.id, cls);
    addRoomTimer(room, () => {
        if (room.cardEffects.get(card.id) === cls) {
            room.cardEffects.delete(card.id);
            broadcastState(room);
        }
    }, duration);
}

function addTempPeek(room, viewerIdx, cardId, duration = 0) {
    if (!room.tempPeeks.has(viewerIdx)) room.tempPeeks.set(viewerIdx, new Set());
    room.tempPeeks.get(viewerIdx).add(cardId);
    if (duration > 0) {
        addRoomTimer(room, () => {
            const s = room.tempPeeks.get(viewerIdx);
            if (s) s.delete(cardId);
            broadcastState(room);
        }, duration);
    }
}

/* === CPU記憶同期 === */
function getMem(cpu, targetId, idx) {
    if (cpu.idx === targetId) return cpu.known[idx] || null;
    return (cpu.oppKnown[targetId] && cpu.oppKnown[targetId][idx]) ? cpu.oppKnown[targetId][idx] : null;
}

function setMem(cpu, targetId, idx, val) {
    if (cpu.idx === targetId) {
        cpu.known[idx] = val;
    } else if (cpu.oppKnown[targetId]) {
        cpu.oppKnown[targetId][idx] = val;
    }
}

function syncReplaceHand(room, targetId, slotIdx, newCard, isPublic = false) {
    const target = room.players[targetId];
    target.hand[slotIdx] = newCard;
    if (target.isCpu) target.known[slotIdx] = newCard;
    room.players.forEach(cpu => {
        if (!cpu.isCpu || cpu.idx === targetId) return;
        setMem(cpu, targetId, slotIdx, isPublic ? newCard : null);
    });
}

function syncRemoveFromHand(room, targetId, slotIdx) {
    const target = room.players[targetId];
    target.hand.splice(slotIdx, 1);
    target.known.splice(slotIdx, 1);
    room.players.forEach(cpu => {
        if (!cpu.isCpu) return;
        if (cpu.idx !== targetId && cpu.oppKnown[targetId]) {
            cpu.oppKnown[targetId].splice(slotIdx, 1);
        }
    });
}

function syncInsertToHand(room, targetId, slotIdx, newCard, giverId = -1) {
    const target = room.players[targetId];
    target.hand.splice(slotIdx, 0, newCard);
    target.known.splice(slotIdx, 0, null);
    room.players.forEach(cpu => {
        if (!cpu.isCpu) return;
        if (cpu.idx !== targetId && cpu.oppKnown[targetId]) {
            cpu.oppKnown[targetId].splice(slotIdx, 0, (cpu.idx === giverId) ? newCard : null);
        }
    });
}

function syncSwapMemory(room, p1, idx1, card1, p2, idx2, card2, peekerId = -1) {
    room.players.forEach(cpu => {
        if (!cpu.isCpu) return;
        if (cpu.idx === peekerId) {
            setMem(cpu, p1, idx1, card2);
            setMem(cpu, p2, idx2, card1);
        } else {
            const m1 = getMem(cpu, p1, idx1);
            const m2 = getMem(cpu, p2, idx2);
            setMem(cpu, p1, idx1, m2);
            setMem(cpu, p2, idx2, m1);
        }
    });
}

/* === ラウンド開始・山札 === */
function createDeck(scoringMode) {
    const deck = [];
    SUITS.forEach(suit => {
        RANKS.forEach(rank => {
            deck.push({ suit, rank, value: getCardValue(suit, rank, scoringMode), id: genId(8) });
        });
    });
    deck.push({ suit: '★', rank: 'JK', value: 0, id: genId(8) });
    deck.push({ suit: '★', rank: 'JK', value: 0, id: genId(8) });
    shuffle(deck);
    return deck;
}

function ensureDeckOrEnd(room) {
    if (room.deck.length > 0) return true;
    if (room.discard.length > 1) {
        const top = room.discard.pop();
        room.deck = room.discard;
        shuffle(room.deck);
        room.discard = [top];
        broadcastEvent(room, 'toast', { msg: '山札リシャッフル', dur: 1500 });
        return true;
    }
    return false;
}

function startRound(room) {
    clearRoomTimers(room);
    room.phase = 'INTRO_PEEK';
    room.subState = 'INTRO_PEEK';
    room.turnStep = 'INTRO_PEEK';
    room.pendingFinishTurn = false;
    room.caboCaller = -1;
    room.turnIdx = (room.round - 1) % room.players.length;
    room.drawnCard = null;
    room.drawnFromDiscard = false;
    room.pendingPower = null;
    room.pendingAbility = null;
    room.giftCtx = null;
    room.giftQueue = [];
    room.lockedCardIds.clear();
    room.tempPeeks.clear();
    room.cardEffects.clear();
    room.history = [];
    room.lastResult = null;

    room.deck = createDeck(room.scoringMode);
    room.discard = [room.deck.pop()];

    const numP = room.players.length;
    room.players.forEach((p, idx) => {
        p.idx = idx;
        p.hand = [];
        p.known = new Array(4).fill(null);
        p.oppKnown = Array.from({ length: numP }, () => new Array(4).fill(null));
        p.initialCards = new Set();
        p.turnsTaken = 0;
        p.forgotUsed = false;
        for (let i = 0; i < 4; i++) p.hand.push(room.deck.pop());

        if (p.isCpu) {
            p.known[0] = p.hand[0];
            p.known[1] = p.hand[1];
            p.initialCards.add(p.hand[0]);
            p.initialCards.add(p.hand[1]);
        } else {
            addTempPeek(room, idx, p.hand[0].id, 0);
            addTempPeek(room, idx, p.hand[1].id, 0);
        }
    });

    room.introRemain = 5;
    room.introReadySet = new Set();
    broadcastState(room);
    broadcastEvent(room, 'toast', { msg: `Round ${room.round} Start! 手前の2枚を記憶してください`, dur: 2000 });

    room.introInterval = setInterval(() => {
        room.introRemain--;
        if (room.introRemain <= 0) {
            finishIntroPeek(room);
        } else {
            broadcastState(room);
        }
    }, 1000);
}

function finishIntroPeek(room) {
    if (room.phase !== 'INTRO_PEEK') return;
    clearInterval(room.introInterval);
    room.introInterval = null;
    room.tempPeeks.clear();
    room.phase = 'PLAYING';
    room.subState = 'PLAYING';
    room.turnStep = 'BETWEEN_TURNS';
    nextTurn(room);
}

/* === 上がり後のラストマッチ猶予 === */
function scheduleRoundEndFinish(room, delay = 2500) {
    clearTimeout(room.roundEndTimer);
    room.roundEndTimer = setTimeout(() => {
        room.roundEndTimer = null;
        if (room.phase === 'ROUND_END') {
            endRoundProcess(room);
        }
    }, delay);
}

function scheduleRoundEndCpuCheck(room, delay = 850) {
    clearTimeout(room.roundEndCpuTimer);
    room.roundEndCpuTimer = setTimeout(() => {
        room.roundEndCpuTimer = null;
        if (room.phase !== 'ROUND_END') return;
        const topDiscard = room.discard[room.discard.length - 1];
        if (!topDiscard) return;

        for (let i = 0; i < room.players.length; i++) {
            const p = room.players[i];
            if (!p.isCpu || p.hand.length === 0) continue;

            let matchIdx = -1;
            for (let j = 0; j < p.hand.length; j++) {
                if (p.known[j] && p.known[j].rank === topDiscard.rank && !room.lockedCardIds.has(p.hand[j].id) && Math.random() < 0.85) {
                    matchIdx = j;
                    break;
                }
            }
            if (matchIdx !== -1) {
                const card = p.hand[matchIdx];
                broadcastEvent(room, 'se', { type: 'match' });
                broadcastEvent(room, 'anim_move', {
                    from: { type: 'hand', playerIdx: p.idx, slotIdx: matchIdx },
                    to: { type: 'discard' },
                    card: { suit: card.suit, rank: card.rank, value: card.value },
                    discardCardId: card.id
                });
                room.discard.push(card);
                syncRemoveFromHand(room, p.idx, matchIdx);
                addHistory(room, `${p.name}: ラストマッチ[${getCardStr(card)}]！`);
                broadcastEvent(room, 'toast', { msg: `${p.name} がラストマッチ[${getCardStr(card)}]！`, dur: 1500 });
                broadcastState(room);
                scheduleRoundEndFinish(room, 1800);
                scheduleRoundEndCpuCheck(room, 750);
                return;
            }
        }
    }, delay);
}

function enterRoundEndGrace(room, winnerName) {
    if (room.phase !== 'PLAYING') return;
    room.phase = 'ROUND_END';
    room.subState = 'ROUND_END';
    room.turnStep = 'ROUND_END';
    room.giftCtx = null;
    room.giftQueue = [];
    room.pendingFinishTurn = false;
    room.pendingAbility = null;
    room.drawnCard = null;
    room.pendingPower = null;
    clearRoomTimers(room);

    broadcastState(room);
    broadcastEvent(room, 'toast', { msg: `${winnerName} 上がり！最後のカードにラストマッチ可能！`, dur: 2400 });

    scheduleRoundEndFinish(room, 2500);
    scheduleRoundEndCpuCheck(room, 850);
}

function handleRoundEndClick(room, actorIdx, targetPlayerIdx, cardId, expectedTopId) {
    const targetPlayer = room.players[targetPlayerIdx];
    const slotIdx = targetPlayer.hand.findIndex(c => c.id === cardId);

    if (targetPlayerIdx !== actorIdx) {
        if (room.players[actorIdx] && room.players[actorIdx].socketId) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '上がり後は自分の手札のみ出せます', dur: 1200 });
        }
        return;
    }

    if (slotIdx === -1 || room.lockedCardIds.has(cardId)) {
        if (room.players[actorIdx] && room.players[actorIdx].socketId) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差でカードが移動しました（ノーペナルティ）', dur: 1400 });
        }
        return;
    }

    const topDiscard = room.discard[room.discard.length - 1];
    if (!topDiscard) return;

    if (expectedTopId && topDiscard.id !== expectedTopId) {
        const expectedCard = room.discard.find(c => c.id === expectedTopId);
        if (!expectedCard || expectedCard.rank !== topDiscard.rank) {
            if (room.players[actorIdx] && room.players[actorIdx].socketId) {
                io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差で捨て札が変わりました（ノーペナルティ）', dur: 1400 });
            }
            return;
        }
    }

    const clickedCard = targetPlayer.hand[slotIdx];
    if (clickedCard.rank === topDiscard.rank) {
        broadcastEvent(room, 'se', { type: 'match' });
        broadcastEvent(room, 'anim_move', {
            from: { type: 'hand', playerIdx: actorIdx, slotIdx },
            to: { type: 'discard' },
            card: { suit: clickedCard.suit, rank: clickedCard.rank, value: clickedCard.value },
            discardCardId: clickedCard.id
        });
        room.discard.push(clickedCard);
        syncRemoveFromHand(room, actorIdx, slotIdx);
        addHistory(room, `${targetPlayer.name}: ラストマッチ[${getCardStr(clickedCard)}]！`);
        broadcastEvent(room, 'toast', { msg: `${targetPlayer.name} ラストマッチ成功！`, dur: 1500 });
        broadcastState(room);
        scheduleRoundEndFinish(room, 1800);
        scheduleRoundEndCpuCheck(room, 750);
    } else {
        broadcastEvent(room, 'anim_error', { playerIdx: targetPlayerIdx, slotIdx });
        penaltyDraw(room, actorIdx);
    }
}

/* === ターン進行 === */
function nextTurn(room) {
    clearCpuTimers(room);
    clearTimeout(room.nextTurnTimer);
    room.nextTurnTimer = null;

    if (room.phase !== 'PLAYING') return;
    if (room.giftCtx) {
        room.pendingFinishTurn = true;
        return;
    }
    if (room.caboCaller !== -1 && room.turnIdx === room.caboCaller) return endRoundProcess(room);
    if (!ensureDeckOrEnd(room)) return endRoundProcess(room);

    room.tempPeeks.clear();
    room.drawnCard = null;
    room.drawnFromDiscard = false;
    room.pendingPower = null;
    room.pendingAbility = null;
    room.pendingFinishTurn = false;

    const p = room.players[room.turnIdx];
    room.turnStep = 'TURN_IDLE';
    room.cpuPhase = p.isCpu ? 'BEFORE_MAIN' : 'NONE';
    broadcastState(room);

    if (p.isCpu) {
        addCpuTimer(room, () => cpuTurn(room, p), 1050);
    } else {
        broadcastEvent(room, 'toast_player', { targetIdx: p.idx, msg: 'あなたの番です！', dur: 1100 });
    }
}

function resumeCpuTurnIfNeeded(room, delay = 900) {
    if (room.phase !== 'PLAYING' || room.turnStep !== 'TURN_IDLE' || room.giftCtx) return;
    const curTurnPlayer = room.players[room.turnIdx];
    if (!curTurnPlayer || !curTurnPlayer.isCpu) return;
    clearCpuTimers(room);
    if (room.cpuPhase === 'AFTER_MATCH') {
        addCpuTimer(room, () => cpuMainAction(room, curTurnPlayer), delay);
    } else if (room.cpuPhase === 'BEFORE_MAIN') {
        addCpuTimer(room, () => cpuTurn(room, curTurnPlayer), delay);
    }
}

function resumeAfterMatch(room, wasBetweenTurns) {
    if (room.phase !== 'PLAYING') return;
    if (room.giftCtx) return;
    if (room.pendingFinishTurn) {
        finishTurn(room);
        return;
    }
    if (wasBetweenTurns || room.turnStep === 'BETWEEN_TURNS') {
        room.turnStep = 'BETWEEN_TURNS';
        broadcastState(room);
        scheduleNextTurn(room, 900);
    } else if (room.turnStep === 'TURN_IDLE') {
        resumeCpuTurnIfNeeded(room, 850);
    }
    scheduleInterruptCheck(room, 300);
}

function finishTurn(room) {
    if (room.phase !== 'PLAYING') return;
    clearCpuTimers(room);
    room.cpuPhase = 'NONE';
    room.drawnCard = null;
    room.drawnFromDiscard = false;
    room.pendingPower = null;
    room.pendingAbility = null;
    room.tempPeeks.clear();

    if (room.giftCtx) {
        room.pendingFinishTurn = true;
        room.turnStep = 'BETWEEN_TURNS';
        broadcastState(room);
        return;
    }

    room.pendingFinishTurn = false;
    room.turnIdx = (room.turnIdx + 1) % room.players.length;
    room.turnStep = 'BETWEEN_TURNS';
    broadcastState(room);

    scheduleInterruptCheck(room, 350);
    scheduleNextTurn(room, 1300);
}

function scheduleNextTurn(room, delay = 1300) {
    clearTimeout(room.nextTurnTimer);
    room.nextTurnTimer = setTimeout(() => {
        room.nextTurnTimer = null;
        nextTurn(room);
    }, delay);
}

function scheduleInterruptCheck(room, delay = 350) {
    clearTimeout(room.interruptTimer);
    room.interruptTimer = setTimeout(() => {
        room.interruptTimer = null;
        checkCpuInterruptMatch(room);
    }, delay);
}

/* === ペナルティ === */
function penaltyDraw(room, pIdx, reason = '') {
    if (!ensureDeckOrEnd(room)) {
        endRoundProcess(room);
        return;
    }
    const card = room.deck.pop();
    if (!card) return;
    const newIdx = room.players[pIdx].hand.length;
    syncInsertToHand(room, pIdx, newIdx, card, -1);

    const pName = room.players[pIdx].name;
    const prefix = reason ? `${reason} → ` : 'お手つき！ ';
    addHistory(room, `${pName}: ${prefix}${newIdx + 1}番目に+1枚`);
    broadcastEvent(room, 'toast', { msg: `${pName} お手つき！ ${newIdx + 1}番目に+1枚`, dur: 2000 });
    broadcastEvent(room, 'se', { type: 'error' });

    lockCardTemp(room, card.id, 680);
    addCardEffect(room, card, 'penalty-new', 1600);
    broadcastState(room);
    broadcastEvent(room, 'anim_move', {
        from: { type: 'deck' },
        to: { type: 'hand', playerIdx: pIdx, slotIdx: newIdx },
        hideCardId: card.id,
        card: null,
        borderColor: '#ff5252'
    });
}

/* === 交換ヘルパー === */
function performSwap(room, p1, c1, p2, c2, callback, isAbility = false, peekerId = -1, skipPreHighlight = false) {
    const p1Data = room.players[p1];
    const p2Data = room.players[p2];
    if (!p1Data || !p2Data || !p1Data.hand[c1] || !p2Data.hand[c2]) {
        room.pendingAbility = null;
        if (callback) callback();
        return;
    }

    room.turnStep = 'ACTION_WAIT';
    const card1 = p1Data.hand[c1];
    const card2 = p2Data.hand[c2];
    room.lockedCardIds.add(card1.id);
    room.lockedCardIds.add(card2.id);

    const runFlight = () => {
        if (room.phase !== 'PLAYING') {
            room.lockedCardIds.delete(card1.id);
            room.lockedCardIds.delete(card2.id);
            return;
        }
        const idx1 = p1Data.hand.indexOf(card1);
        const idx2 = p2Data.hand.indexOf(card2);
        if (idx1 === -1 || idx2 === -1) {
            room.lockedCardIds.delete(card1.id);
            room.lockedCardIds.delete(card2.id);
            room.pendingAbility = null;
            broadcastState(room);
            if (callback) callback();
            return;
        }

        broadcastEvent(room, 'anim_swap', { p1, c1: idx1, p2, c2: idx2, isAbility });
        if (isAbility) broadcastEvent(room, 'se', { type: 'swap' });

        addRoomTimer(room, () => {
            room.lockedCardIds.delete(card1.id);
            room.lockedCardIds.delete(card2.id);
            if (room.phase !== 'PLAYING') return;
            const cur1 = p1Data.hand.indexOf(card1);
            const cur2 = p2Data.hand.indexOf(card2);
            if (cur1 !== -1 && cur2 !== -1) {
                p1Data.hand[cur1] = card2;
                p2Data.hand[cur2] = card1;
                syncSwapMemory(room, p1, cur1, card1, p2, cur2, card2, peekerId);
                room.tempPeeks.forEach(s => { s.delete(card1.id); s.delete(card2.id); });

                addHistory(room, `${p1Data.name}(${cur1 + 1}番) ⇄ ${p2Data.name}(${cur2 + 1}番): 交換`);
                broadcastEvent(room, 'toast', { msg: `${p1Data.name}(${cur1 + 1}番) ⇄ ${p2Data.name}(${cur2 + 1}番) 交換完了`, dur: 1800 });

                addCardEffect(room, card1, 'just-changed', 1200);
                addCardEffect(room, card2, 'just-changed', 1200);
            }
            room.pendingAbility = null;
            broadcastState(room);
            if (callback) callback();
        }, isAbility ? 900 : 650);
    };

    if (isAbility && !skipPreHighlight) {
        addCardEffect(room, card1, 'swap-highlight', 900);
        addCardEffect(room, card2, 'swap-highlight', 900);
        broadcastEvent(room, 'toast', { msg: `交換予告: ${p1Data.name}(${c1 + 1}番) ⇄ ${p2Data.name}(${c2 + 1}番)`, dur: 1800 });
        broadcastState(room);
        addRoomTimer(room, runFlight, 850);
    } else {
        runFlight();
    }
}

/* === CPU 思考 === */
function cpuEstimateHand(p) {
    let unknownCount = 0;
    let sum = 0;
    p.hand.forEach((c, i) => {
        if (p.known[i]) sum += p.known[i].value;
        else unknownCount++;
    });
    return { sum, unknownCount };
}

function cpuPickWorstSlot(room, p, excludeLocked = false) {
    let worstIdx = -1;
    let worstVal = -99;
    const unknownEst = (room.caboCaller !== -1) ? 7.0 : 6.0;
    p.hand.forEach((c, i) => {
        if (excludeLocked && room.lockedCardIds.has(c.id)) return;
        const val = p.known[i] ? p.known[i].value : unknownEst;
        if (val > worstVal) {
            worstVal = val;
            worstIdx = i;
        }
    });
    return { worstIdx, worstVal };
}

function cpuTurn(room, p) {
    if (room.phase !== 'PLAYING' || room.turnIdx !== p.idx || room.turnStep !== 'TURN_IDLE' || room.giftCtx) return;
    if (p.hand.length === 0) return endRoundProcess(room);

    p.turnsTaken++;
    if (!p.forgotUsed && p.turnsTaken >= 2 && Math.random() < 0.20) {
        const initIdxs = [];
        p.hand.forEach((c, i) => {
            if (p.known[i] && p.initialCards.has(c)) initIdxs.push(i);
        });
        if (initIdxs.length > 0) {
            p.known[initIdxs[Math.floor(Math.random() * initIdxs.length)]] = null;
            p.forgotUsed = true;
        }
    }

    room.cpuPhase = 'BEFORE_MAIN';
    const topDiscard = room.discard[room.discard.length - 1];
    let matchIdx = -1;

    if (topDiscard) {
        for (let i = 0; i < p.hand.length; i++) {
            if (p.known[i] && p.known[i].rank === topDiscard.rank && !room.lockedCardIds.has(p.hand[i].id)) {
                matchIdx = i;
                break;
            }
        }
    }
    if (matchIdx !== -1 && Math.random() >= 0.90) matchIdx = -1;
    if (matchIdx === -1 && topDiscard && p.hand.length >= 3 && Math.random() < 0.08) {
        const unk = [];
        for (let i = 0; i < p.hand.length; i++) {
            if (!p.known[i] && !room.lockedCardIds.has(p.hand[i].id)) unk.push(i);
        }
        if (unk.length > 0) matchIdx = unk[Math.floor(Math.random() * unk.length)];
    }

    if (matchIdx !== -1 && p.hand[matchIdx]) {
        const card = p.hand[matchIdx];
        if (card.rank === topDiscard.rank) {
            broadcastEvent(room, 'se', { type: 'match' });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'hand', playerIdx: p.idx, slotIdx: matchIdx },
                to: { type: 'discard' },
                card: { suit: card.suit, rank: card.rank, value: card.value },
                discardCardId: card.id
            });
            room.discard.push(card);
            syncRemoveFromHand(room, p.idx, matchIdx);
            room.cpuPhase = 'AFTER_MATCH';
            broadcastState(room);
            addHistory(room, `${p.name}: ${matchIdx + 1}番目[${getCardStr(card)}]でマッチ！`);
            broadcastEvent(room, 'toast', { msg: `${p.name} が ${matchIdx + 1}番目[${getCardStr(card)}]でマッチ！`, dur: 1800 });

            if (p.hand.length === 0) {
                enterRoundEndGrace(room, p.name);
                return;
            }

            scheduleInterruptCheck(room, 250);
            addCpuTimer(room, () => {
                if (room.phase !== 'PLAYING' || room.turnStep !== 'TURN_IDLE' || room.giftCtx) return;
                cpuMainAction(room, p);
            }, 780);
            return;
        } else {
            room.turnStep = 'ACTION_WAIT';
            room.lockedCardIds.add(card.id);
            broadcastEvent(room, 'toast', { msg: `${p.name}: ${matchIdx + 1}番目でミス！`, dur: 1000 });
            broadcastEvent(room, 'se', { type: 'error' });
            broadcastEvent(room, 'anim_error', { playerIdx: p.idx, slotIdx: matchIdx });

            addCpuTimer(room, () => {
                room.lockedCardIds.delete(card.id);
                if (room.phase !== 'PLAYING') return;
                penaltyDraw(room, p.idx, `${matchIdx + 1}番目ミス`);
                addCpuTimer(room, () => {
                    if (room.phase !== 'PLAYING') return;
                    room.turnStep = 'TURN_IDLE';
                    room.cpuPhase = 'AFTER_MATCH';
                    if (!room.giftCtx) cpuMainAction(room, p);
                }, 1100);
            }, 600);
            return;
        }
    }

    cpuMainAction(room, p);
}

function cpuMainAction(room, p) {
    if (room.phase !== 'PLAYING' || room.turnIdx !== p.idx || room.turnStep !== 'TURN_IDLE' || room.giftCtx) return;
    if (p.hand.length === 0) return endRoundProcess(room);
    if (!ensureDeckOrEnd(room)) return endRoundProcess(room);

    room.cpuPhase = 'IN_MAIN';
    const est = cpuEstimateHand(p);
    if (room.caboCaller === -1 && est.unknownCount === 0 && est.sum <= 6) {
        room.caboCaller = p.idx;
        broadcastEvent(room, 'se', { type: 'cabo' });
        addHistory(room, `${p.name}: CABO宣言！`);
        broadcastEvent(room, 'toast', { msg: `${p.name} が CABO宣言！`, dur: 2000 });
        finishTurn(room);
        return;
    }

    const { worstIdx, worstVal } = cpuPickWorstSlot(room, p, true);
    const topDiscard = room.discard[room.discard.length - 1];
    const wantDiscard =
        topDiscard &&
        worstIdx !== -1 &&
        topDiscard.value < worstVal &&
        (topDiscard.value <= 3 || (topDiscard.value <= 5 && worstVal >= 9));

    if (wantDiscard) {
        const targetDiscard = topDiscard;
        const targetOldCard = p.hand[worstIdx];
        room.turnStep = 'ACTION_WAIT';
        room.lockedCardIds.add(targetOldCard.id);
        addCardEffect(room, targetOldCard, 'swap-highlight', 700);
        broadcastEvent(room, 'toast', { msg: `${p.name}: 捨て札[${getCardStr(targetDiscard)}] を ${worstIdx + 1}番目 と交換！`, dur: 1800 });
        broadcastState(room);

        addCpuTimer(room, () => {
            room.lockedCardIds.delete(targetOldCard.id);
            if (room.phase !== 'PLAYING') return;
            const curTop = room.discard[room.discard.length - 1];
            const curSlot = p.hand.indexOf(targetOldCard);
            if (!curTop || curTop.id !== targetDiscard.id || curSlot === -1) {
                room.turnStep = 'TURN_IDLE';
                if (!room.giftCtx) cpuMainAction(room, p);
                return;
            }
            const taken = room.discard.pop();

            broadcastEvent(room, 'se', { type: 'swap' });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'discard' },
                to: { type: 'hand', playerIdx: p.idx, slotIdx: curSlot },
                hideCardId: taken.id,
                card: { suit: taken.suit, rank: taken.rank, value: taken.value }
            });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'hand', playerIdx: p.idx, slotIdx: curSlot },
                to: { type: 'discard' },
                card: { suit: targetOldCard.suit, rank: targetOldCard.rank, value: targetOldCard.value },
                discardCardId: targetOldCard.id,
                delay: 250
            });

            lockCardTemp(room, taken.id, 680);
            syncReplaceHand(room, p.idx, curSlot, taken, true);
            room.discard.push(targetOldCard);
            addCardEffect(room, taken, 'just-changed', 1200);
            broadcastState(room);

            addHistory(room, `${p.name}: 捨て札[${getCardStr(taken)}]⇄${curSlot + 1}番目[${getCardStr(targetOldCard)}]`);
            addCpuTimer(room, () => finishTurn(room), 950);
        }, 650);
        return;
    }

    room.turnStep = 'ACTION_WAIT';
    const drawn = room.deck.pop();
    if (!drawn) return endRoundProcess(room);

    broadcastEvent(room, 'se', { type: 'draw' });
    broadcastEvent(room, 'toast', { msg: `${p.name}: 山札を引いて確認中...`, dur: 1000 });
    broadcastState(room);

    addCpuTimer(room, () => {
        if (room.phase !== 'PLAYING') return;
        const { worstIdx: curWorstIdx, worstVal: curWorstVal } = cpuPickWorstSlot(room, p, true);
        const willSwap = (drawn.value < curWorstVal && curWorstIdx !== -1);

        if (willSwap) {
            const targetOldCard = p.hand[curWorstIdx];
            room.lockedCardIds.add(targetOldCard.id);
            addCardEffect(room, targetOldCard, 'swap-highlight', 600);
            broadcastEvent(room, 'toast', { msg: `${p.name}: 引いたカードを ${curWorstIdx + 1}番目 と交換！`, dur: 1700 });
            broadcastState(room);

            addCpuTimer(room, () => {
                room.lockedCardIds.delete(targetOldCard.id);
                if (room.phase !== 'PLAYING') return;
                let curSlot = p.hand.indexOf(targetOldCard);
                if (curSlot === -1) {
                    const fallback = cpuPickWorstSlot(room, p, true);
                    curSlot = fallback.worstIdx;
                }
                const oldCard = curSlot !== -1 ? p.hand[curSlot] : null;
                if (!oldCard) { room.discard.push(drawn); finishTurn(room); return; }

                broadcastEvent(room, 'se', { type: 'swap' });
                broadcastEvent(room, 'anim_move', {
                    from: { type: 'deck' },
                    to: { type: 'hand', playerIdx: p.idx, slotIdx: curSlot },
                    hideCardId: drawn.id,
                    card: null
                });
                broadcastEvent(room, 'anim_move', {
                    from: { type: 'hand', playerIdx: p.idx, slotIdx: curSlot },
                    to: { type: 'discard' },
                    card: { suit: oldCard.suit, rank: oldCard.rank, value: oldCard.value },
                    discardCardId: oldCard.id,
                    delay: 250
                });

                lockCardTemp(room, drawn.id, 680);
                syncReplaceHand(room, p.idx, curSlot, drawn, false);
                room.discard.push(oldCard);
                addCardEffect(room, drawn, 'just-changed', 1200);
                broadcastState(room);

                addHistory(room, `${p.name}: ${curSlot + 1}番目[${getCardStr(oldCard)}]を山札と交換`);
                addCpuTimer(room, () => finishTurn(room), 950);
            }, 500);
        } else {
            broadcastEvent(room, 'se', { type: 'draw' });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'deck' },
                to: { type: 'discard' },
                card: { suit: drawn.suit, rank: drawn.rank, value: drawn.value },
                discardCardId: drawn.id
            });
            room.discard.push(drawn);
            broadcastState(room);
            addHistory(room, `${p.name}: ドロー即捨て [${getCardStr(drawn)}]`);

            addCpuTimer(room, () => {
                if (room.phase !== 'PLAYING') return;
                const pow = getPower(drawn);
                if (pow) {
                    scheduleInterruptCheck(room, 250);
                    executeCpuAbility(room, p, pow, drawn);
                } else {
                    finishTurn(room);
                }
            }, 760);
        }
    }, 500);
}

function executeCpuAbility(room, p, power, drawn) {
    if (room.phase !== 'PLAYING') return;
    room.turnStep = 'ACTION_WAIT';

    if (power.t === 'PEEK_SELF') {
        const unknowns = [];
        p.hand.forEach((c, idx) => { if (!p.known[idx] && !room.lockedCardIds.has(c.id)) unknowns.push(idx); });
        if (unknowns.length === 0) { finishTurn(room); return; }
        const targetIdx = unknowns[Math.floor(Math.random() * unknowns.length)];
        const targetCard = p.hand[targetIdx];
        p.known[targetIdx] = targetCard;

        lockCardTemp(room, targetCard.id, 1300);
        broadcastEvent(room, 'se', { type: 'ability' });
        addCardEffect(room, targetCard, 'peek-lift', 1300);
        broadcastEvent(room, 'toast', { msg: `${p.name} が 【${drawn.rank}】で 自分の${targetIdx + 1}番目 を確認！`, dur: 1800 });
        addHistory(room, `${p.name}: 自分の${targetIdx + 1}番目を確認`);
        broadcastState(room);

        addCpuTimer(room, () => finishTurn(room), 1300);
        return;
    }

    if (power.t === 'PEEK_OTHER') {
        const candidates = [];
        room.players.forEach(opp => {
            if (opp.idx === p.idx || opp.hand.length === 0) return;
            opp.hand.forEach((c, idx) => {
                if (!getMem(p, opp.idx, idx) && !room.lockedCardIds.has(c.id)) {
                    let weight = 1;
                    if (!opp.isCpu) weight += 1;
                    if (opp.hand.length <= 2) weight += 2;
                    if (room.caboCaller === opp.idx) weight += 3;
                    candidates.push({ oppIdx: opp.idx, idx, weight });
                }
            });
        });
        if (candidates.length === 0) { finishTurn(room); return; }
        candidates.sort((a, b) => b.weight - a.weight);
        const topPool = candidates.filter(c => c.weight === candidates[0].weight);
        const pick = topPool[Math.floor(Math.random() * topPool.length)];
        const targetCard = room.players[pick.oppIdx].hand[pick.idx];

        setMem(p, pick.oppIdx, pick.idx, targetCard);
        lockCardTemp(room, targetCard.id, 1300);
        broadcastEvent(room, 'se', { type: 'ability' });
        addCardEffect(room, targetCard, 'peek-lift', 1300);
        const oppName = room.players[pick.oppIdx].name;
        broadcastEvent(room, 'toast', { msg: `${p.name} が 【${drawn.rank}】で ${oppName}の${pick.idx + 1}番目 を確認！`, dur: 1800 });
        addHistory(room, `${p.name}: ${oppName}の${pick.idx + 1}番目を確認`);
        broadcastState(room);

        addCpuTimer(room, () => finishTurn(room), 1300);
        return;
    }

    if (power.t === 'SWAP_BLIND') {
        const { worstIdx, worstVal } = cpuPickWorstSlot(room, p, true);
        if (worstIdx === -1) { finishTurn(room); return; }

        let bestOpp = null;
        let bestOppVal = 99;
        room.players.forEach(opp => {
            if (opp.idx === p.idx || opp.hand.length === 0) return;
            opp.hand.forEach((c, idx) => {
                if (room.lockedCardIds.has(c.id)) return;
                const k = getMem(p, opp.idx, idx);
                if (k && k.value < bestOppVal) { bestOppVal = k.value; bestOpp = { oppIdx: opp.idx, idx }; }
            });
        });

        let targetOpp = null;
        if (bestOpp && bestOppVal <= 4 && bestOppVal < worstVal - 1) {
            targetOpp = bestOpp;
        } else if (worstVal >= 8 || (room.caboCaller !== -1 && worstVal >= 6)) {
            const opps = room.players.filter(o => o.idx !== p.idx && o.hand.some(c => !room.lockedCardIds.has(c.id)));
            if (opps.length > 0) {
                opps.sort((a, b) => {
                    if (room.caboCaller === a.idx) return -1;
                    if (room.caboCaller === b.idx) return 1;
                    return a.hand.length - b.hand.length;
                });
                const chosen = opps[0];
                const avail = [];
                chosen.hand.forEach((c, idx) => { if (!room.lockedCardIds.has(c.id)) avail.push(idx); });
                if (avail.length > 0) {
                    targetOpp = { oppIdx: chosen.idx, idx: avail[Math.floor(Math.random() * avail.length)] };
                }
            }
        }

        if (!targetOpp) {
            addHistory(room, `${p.name}: 【J】能力を見送り`);
            broadcastEvent(room, 'toast', { msg: `${p.name}: 【J】見送り`, dur: 1200 });
            addCpuTimer(room, () => finishTurn(room), 800);
            return;
        }

        performSwap(room, p.idx, worstIdx, targetOpp.oppIdx, targetOpp.idx, () => finishTurn(room), true, -1, false);
        return;
    }

    if (power.t === 'SWAP_SEEN') {
        const { worstIdx, worstVal } = cpuPickWorstSlot(room, p, true);
        let slot1 = worstIdx;
        if (worstVal <= 4) {
            const unk = p.hand.findIndex((c, i) => !p.known[i] && !room.lockedCardIds.has(c.id));
            if (unk !== -1) slot1 = unk;
        }

        let bestOpp = null;
        let bestOppVal = 99;
        room.players.forEach(opp => {
            if (opp.idx === p.idx || opp.hand.length === 0) return;
            opp.hand.forEach((c, idx) => {
                if (room.lockedCardIds.has(c.id)) return;
                const k = getMem(p, opp.idx, idx);
                if (k && k.value < bestOppVal) { bestOppVal = k.value; bestOpp = { oppIdx: opp.idx, idx }; }
            });
        });

        let targetOpp = null;
        if (bestOpp && bestOppVal <= 4) {
            targetOpp = bestOpp;
        } else {
            const opps = room.players.filter(o => o.idx !== p.idx && o.hand.some(c => !room.lockedCardIds.has(c.id)));
            if (opps.length > 0) {
                opps.sort((a, b) => {
                    if (room.caboCaller === a.idx) return -1;
                    if (room.caboCaller === b.idx) return 1;
                    return a.hand.length - b.hand.length;
                });
                const chosen = opps[0];
                const unkIdx = chosen.hand.findIndex((c, i) => !getMem(p, chosen.idx, i) && !room.lockedCardIds.has(c.id));
                const avail = [];
                chosen.hand.forEach((c, idx) => { if (!room.lockedCardIds.has(c.id)) avail.push(idx); });
                if (avail.length > 0) {
                    const idx2 = (unkIdx !== -1) ? unkIdx : avail[Math.floor(Math.random() * avail.length)];
                    targetOpp = { oppIdx: chosen.idx, idx: idx2 };
                }
            }
        }

        if (slot1 === -1 || !targetOpp) { finishTurn(room); return; }

        const card1 = p.hand[slot1];
        const card2 = room.players[targetOpp.oppIdx].hand[targetOpp.idx];
        room.lockedCardIds.add(card1.id);
        room.lockedCardIds.add(card2.id);

        broadcastEvent(room, 'se', { type: 'ability' });
        addCardEffect(room, card1, 'peek-lift', 1300);
        addCardEffect(room, card2, 'peek-lift', 1300);
        const oppName = room.players[targetOpp.oppIdx].name;
        broadcastEvent(room, 'toast', { msg: `${p.name} 【Q】確認中: ${p.name}(${slot1 + 1}番) と ${oppName}(${targetOpp.idx + 1}番)`, dur: 2000 });
        broadcastState(room);

        addRoomTimer(room, () => {
            room.lockedCardIds.delete(card1.id);
            room.lockedCardIds.delete(card2.id);
            if (room.phase !== 'PLAYING') return;
            const cur1 = p.hand.indexOf(card1);
            const cur2 = room.players[targetOpp.oppIdx].hand.indexOf(card2);
            if (cur1 === -1 || cur2 === -1) { finishTurn(room); return; }
            performSwap(room, p.idx, cur1, targetOpp.oppIdx, cur2, () => finishTurn(room), true, p.idx, true);
        }, 1300);
    }
}

/* === CPU 割り込みマッチ === */
function checkCpuInterruptMatch(room) {
    if (room.phase !== 'PLAYING' || room.giftCtx) return;
    if (!['TURN_IDLE', 'BETWEEN_TURNS'].includes(room.turnStep)) return;
    const topDiscard = room.discard[room.discard.length - 1];
    if (!topDiscard) return;

    for (let i = 0; i < room.players.length; i++) {
        const p = room.players[i];
        if (!p.isCpu || p.hand.length === 0) continue;
        if (i === room.turnIdx && room.turnStep === 'TURN_IDLE') continue;

        let matchIdx = -1;
        for (let j = 0; j < p.hand.length; j++) {
            if (p.known[j] && p.known[j].rank === topDiscard.rank && !room.lockedCardIds.has(p.hand[j].id) && Math.random() < 0.85) {
                matchIdx = j;
                break;
            }
        }
        if (matchIdx !== -1) {
            executeCpuInterruptMatch(room, i, matchIdx);
            return;
        }
    }

    for (let i = 0; i < room.players.length; i++) {
        const cpu = room.players[i];
        if (!cpu.isCpu || cpu.hand.length === 0) continue;
        if (i === room.turnIdx && room.turnStep === 'TURN_IDLE') continue;

        for (let oppIdx = 0; oppIdx < room.players.length; oppIdx++) {
            if (oppIdx === i) continue;
            const opp = room.players[oppIdx];
            if (!opp || opp.hand.length === 0) continue;

            for (let slotIdx = 0; slotIdx < opp.hand.length; slotIdx++) {
                const mem = getMem(cpu, oppIdx, slotIdx);
                const oppCard = opp.hand[slotIdx];
                if (mem && oppCard && !room.lockedCardIds.has(oppCard.id) && mem.rank === topDiscard.rank && Math.random() < 0.65) {
                    executeCpuOpponentInterrupt(room, cpu, oppIdx, slotIdx);
                    return;
                }
            }
        }
    }
}

function executeCpuInterruptMatch(room, pIdx, cIdx) {
    const p = room.players[pIdx];
    const card = p.hand[cIdx];
    const topDiscard = room.discard[room.discard.length - 1];
    if (!card || !topDiscard || room.lockedCardIds.has(card.id)) return;

    if (card.rank !== topDiscard.rank) {
        p.known[cIdx] = null;
        penaltyDraw(room, p.idx, '割り込みミス');
        return;
    }

    const prevStep = room.turnStep;
    const hadNextTurn = (room.nextTurnTimer !== null);
    if (hadNextTurn) { clearTimeout(room.nextTurnTimer); room.nextTurnTimer = null; }
    if (prevStep === 'TURN_IDLE' && room.players[room.turnIdx] && room.players[room.turnIdx].isCpu) {
        clearCpuTimers(room);
    }

    broadcastEvent(room, 'se', { type: 'match' });
    broadcastEvent(room, 'anim_move', {
        from: { type: 'hand', playerIdx: p.idx, slotIdx: cIdx },
        to: { type: 'discard' },
        card: { suit: card.suit, rank: card.rank, value: card.value },
        discardCardId: card.id
    });
    room.discard.push(card);
    syncRemoveFromHand(room, p.idx, cIdx);
    broadcastState(room);
    addHistory(room, `${p.name}: ${cIdx + 1}番目[${getCardStr(card)}]で割り込み！`);
    broadcastEvent(room, 'toast', { msg: `${p.name} が ${cIdx + 1}番目[${getCardStr(card)}]で割り込みマッチ！`, dur: 1800 });

    if (p.hand.length === 0) {
        enterRoundEndGrace(room, p.name);
        return;
    }

    scheduleInterruptCheck(room, 250);
    clearTimeout(room.interruptResumeTimer);
    room.interruptResumeTimer = setTimeout(() => {
        room.interruptResumeTimer = null;
        resumeAfterMatch(room, hadNextTurn || prevStep === 'BETWEEN_TURNS');
    }, 750);
}

function executeCpuOpponentInterrupt(room, cpu, oppIdx, oppSlot) {
    const opp = room.players[oppIdx];
    const card = opp.hand[oppSlot];
    const topDiscard = room.discard[room.discard.length - 1];
    if (!card || !topDiscard || card.rank !== topDiscard.rank) {
        setMem(cpu, oppIdx, oppSlot, null);
        return;
    }

    const { worstIdx } = cpuPickWorstSlot(room, cpu, true);
    if (worstIdx === -1 || !cpu.hand[worstIdx]) return;
    const giftCard = cpu.hand[worstIdx];
    if (room.lockedCardIds.has(card.id) || room.lockedCardIds.has(giftCard.id)) return;

    const prevStep = room.turnStep;
    const hadNextTurn = (room.nextTurnTimer !== null);
    if (hadNextTurn) { clearTimeout(room.nextTurnTimer); room.nextTurnTimer = null; }
    if (prevStep === 'TURN_IDLE' && room.players[room.turnIdx] && room.players[room.turnIdx].isCpu) {
        clearCpuTimers(room);
    }

    room.lockedCardIds.add(card.id);
    room.lockedCardIds.add(giftCard.id);
    addCardEffect(room, card, 'swap-highlight', 700);
    addCardEffect(room, giftCard, 'swap-highlight', 700);
    broadcastEvent(room, 'toast', { msg: `${cpu.name} が ${opp.name}の${oppSlot + 1}番目[${getCardStr(card)}]でマッチ＆押し付け！`, dur: 2200 });
    broadcastState(room);

    addRoomTimer(room, () => {
        room.lockedCardIds.delete(card.id);
        room.lockedCardIds.delete(giftCard.id);
        if (room.phase !== 'PLAYING') return;
        const curTop = room.discard[room.discard.length - 1];
        const curOppIdx = opp.hand.indexOf(card);
        const curGiftIdx = cpu.hand.indexOf(giftCard);
        if (curOppIdx === -1 || curGiftIdx === -1 || !curTop || card.rank !== curTop.rank) {
            if (curOppIdx === -1 || !curTop || card.rank !== curTop.rank) setMem(cpu, oppIdx, oppSlot, null);
            resumeAfterMatch(room, hadNextTurn || prevStep === 'BETWEEN_TURNS');
            return;
        }

        broadcastEvent(room, 'se', { type: 'match' });
        broadcastEvent(room, 'anim_move', {
            from: { type: 'hand', playerIdx: oppIdx, slotIdx: curOppIdx },
            to: { type: 'discard' },
            card: { suit: card.suit, rank: card.rank, value: card.value },
            discardCardId: card.id
        });
        broadcastEvent(room, 'anim_move', {
            from: { type: 'hand', playerIdx: cpu.idx, slotIdx: curGiftIdx },
            to: { type: 'hand', playerIdx: oppIdx, slotIdx: curOppIdx },
            hideCardId: giftCard.id,
            card: null,
            delay: 180
        });

        room.discard.push(card);
        syncRemoveFromHand(room, oppIdx, curOppIdx);
        syncRemoveFromHand(room, cpu.idx, curGiftIdx);
        syncInsertToHand(room, oppIdx, curOppIdx, giftCard, cpu.idx);
        addCardEffect(room, giftCard, 'just-changed', 1200);

        addHistory(room, `${cpu.name}→${opp.name}(${curOppIdx + 1}番): マッチ押し付け！`);

        if (cpu.hand.length === 0) {
            enterRoundEndGrace(room, cpu.name);
            lockCardTemp(room, giftCard.id, 860);
            return;
        }

        lockCardTemp(room, giftCard.id, 860);
        broadcastState(room);

        scheduleInterruptCheck(room, 250);
        clearTimeout(room.interruptResumeTimer);
        room.interruptResumeTimer = setTimeout(() => {
            room.interruptResumeTimer = null;
            resumeAfterMatch(room, hadNextTurn || prevStep === 'BETWEEN_TURNS');
        }, 720);
    }, 600);
}

/* === ラウンド終了・リザルト === */
function endRoundProcess(room) {
    if (room.phase === 'SHOWING_RESULT' || room.phase === 'GAME_OVER') return;
    clearRoomTimers(room);
    room.tempPeeks.clear();
    room.cardEffects.clear();
    room.lockedCardIds.clear();
    room.drawnCard = null;
    room.pendingPower = null;
    room.pendingAbility = null;
    room.giftCtx = null;
    room.giftQueue = [];
    room.pendingFinishTurn = false;

    const roundData = room.players.map(p => {
        const base = (p.hand.length === 0) ? -5 : p.hand.reduce((a, c) => a + c.value, 0);
        return { idx: p.idx, baseScore: base, finalScore: base };
    });

    let msg = 'ラウンド終了';
    if (room.caboCaller !== -1) {
        const callerData = roundData.find(d => d.idx === room.caboCaller);
        const othersData = roundData.filter(d => d.idx !== room.caboCaller);
        const cName = room.players[room.caboCaller].name;

        if (room.players[room.caboCaller].hand.length === 0) {
            callerData.finalScore = -5;
            msg = `${cName} CABO成功! (手札0枚上がりにより -5)`;
        } else {
            const isSuccess = othersData.every(o => o.baseScore > callerData.baseScore);
            const isTie = !isSuccess && othersData.some(o => o.baseScore === callerData.baseScore) && othersData.every(o => o.baseScore >= callerData.baseScore);

            if (isSuccess) {
                callerData.finalScore = callerData.baseScore - 10;
                msg = `${cName} CABO成功! (${callerData.baseScore} - 10 = ${callerData.finalScore})`;
            } else {
                callerData.finalScore = callerData.baseScore + 20;
                msg = isTie ? `${cName} CABO失敗 (同点のため +20)` : `${cName} CABO失敗... (+20)`;
            }
        }
    }

    roundData.forEach(d => {
        room.players[d.idx].totalScore += d.finalScore;
    });

    room.phase = 'SHOWING_RESULT';
    room.subState = 'SHOWING_RESULT';
    room.turnStep = 'SHOWING_RESULT';
    room.lastResult = {
        msg,
        isFinal: room.round >= room.maxRounds,
        rows: roundData.map(d => {
            const p = room.players[d.idx];
            return {
                idx: p.idx,
                name: p.name,
                isCaboCaller: p.idx === room.caboCaller,
                roundScore: d.finalScore,
                totalScore: p.totalScore,
                hand: p.hand.map(c => ({ suit: c.suit, rank: c.rank, value: c.value }))
            };
        })
    };

    broadcastEvent(room, 'se', { type: 'end' });
    broadcastState(room);
}

/* === Socket.IO 接続とアクション処理 === */
function findPlayerInRoom(room, socketId) {
    return room.players.findIndex(p => !p.isCpu && p.socketId === socketId);
}

io.on('connection', (socket) => {
    socket.on('create_room', (data, cb) => {
        const name = String((data && data.name) || 'Player').trim().slice(0, 14) || 'Player';
        const maxPlayers = Math.min(4, Math.max(2, parseInt(data && data.maxPlayers, 10) || 4));
        const maxRounds = Math.min(10, Math.max(1, parseInt(data && data.maxRounds, 10) || 3));
        const scoringMode = (data && data.scoringMode === 'face') ? 'face' : 'ten';
        const fillCpu = Boolean(data && data.fillCpu);
        const token = String((data && data.token) || genId(16));

        const code = genRoomCode();
        const room = {
            code,
            hostToken: token,
            maxPlayers,
            maxRounds,
            scoringMode,
            fillCpu,
            phase: 'LOBBY',
            subState: 'LOBBY',
            turnStep: 'LOBBY',
            pendingFinishTurn: false,
            round: 1,
            turnIdx: 0,
            caboCaller: -1,
            deck: [],
            discard: [],
            drawnCard: null,
            drawnFromDiscard: false,
            pendingPower: null,
            pendingAbility: null,
            giftCtx: null,
            giftQueue: [],
            lockedCardIds: new Set(),
            cpuPhase: 'NONE',
            introRemain: 0,
            introReadySet: new Set(),
            tempPeeks: new Map(),
            cardEffects: new Map(),
            history: [],
            lastResult: null,
            timers: [],
            cpuTimers: [],
            nextTurnTimer: null,
            interruptTimer: null,
            interruptResumeTimer: null,
            roundEndTimer: null,
            roundEndCpuTimer: null,
            players: [{
                idx: 0,
                token,
                socketId: socket.id,
                name,
                isCpu: false,
                connected: true,
                totalScore: 0,
                hand: [],
                known: [],
                oppKnown: [],
                initialCards: new Set(),
                turnsTaken: 0,
                forgotUsed: false
            }]
        };

        rooms.set(code, room);
        socket.join(code);
        socket.data.roomCode = code;
        if (cb) cb({ ok: true, code, token });
        broadcastState(room);
    });

    socket.on('join_room', (data, cb) => {
        const code = String((data && data.code) || '').trim().toUpperCase();
        const name = String((data && data.name) || 'Player').trim().slice(0, 14) || 'Player';
        const token = String((data && data.token) || genId(16));
        const room = rooms.get(code);
        if (!room) {
            if (cb) cb({ ok: false, error: '部屋が見つかりません' });
            return;
        }

        const existingIdx = room.players.findIndex(p => !p.isCpu && p.token === token);
        if (existingIdx !== -1) {
            room.players[existingIdx].socketId = socket.id;
            room.players[existingIdx].connected = true;
            if (room.phase === 'LOBBY') room.players[existingIdx].name = name;
            socket.join(code);
            socket.data.roomCode = code;
            if (cb) cb({ ok: true, code, token });
            broadcastEvent(room, 'toast', { msg: `${room.players[existingIdx].name} が復帰しました`, dur: 1500 });
            broadcastState(room);
            return;
        }

        if (room.phase !== 'LOBBY') {
            if (cb) cb({ ok: false, error: 'この部屋はすでにゲーム開始済みです' });
            return;
        }
        if (room.players.length >= room.maxPlayers) {
            if (cb) cb({ ok: false, error: '部屋が満員です' });
            return;
        }

        room.players.push({
            idx: room.players.length,
            token,
            socketId: socket.id,
            name,
            isCpu: false,
            connected: true,
            totalScore: 0,
            hand: [],
            known: [],
            oppKnown: [],
            initialCards: new Set(),
            turnsTaken: 0,
            forgotUsed: false
        });

        socket.join(code);
        socket.data.roomCode = code;
        if (cb) cb({ ok: true, code, token });
        broadcastState(room);
    });

    socket.on('start_game', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'LOBBY') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx === -1 || room.players[pIdx].token !== room.hostToken) return;

        if (!room.fillCpu && room.players.length < 2) {
            socket.emit('toast_player', { targetIdx: pIdx, msg: '2人以上必要です（またはCPU補充をONに）', dur: 1800 });
            return;
        }

        if (room.fillCpu) {
            let cpuNum = 1;
            while (room.players.length < room.maxPlayers) {
                room.players.push({
                    idx: room.players.length,
                    token: null,
                    socketId: null,
                    name: `CPU ${cpuNum++}`,
                    isCpu: true,
                    connected: true,
                    totalScore: 0,
                    hand: [],
                    known: [],
                    oppKnown: [],
                    initialCards: new Set(),
                    turnsTaken: 0,
                    forgotUsed: false
                });
            }
        }

        room.players.forEach(p => { p.totalScore = 0; });
        room.round = 1;
        startRound(room);
    });

    socket.on('intro_ready', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'INTRO_PEEK') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx === -1) return;
        room.introReadySet.add(pIdx);
        const humans = room.players.filter(p => !p.isCpu);
        if (humans.every(h => room.introReadySet.has(h.idx))) {
            finishIntroPeek(room);
        } else {
            socket.emit('toast_player', { targetIdx: pIdx, msg: '他のプレイヤーを待っています...', dur: 1200 });
        }
    });

    socket.on('next_round', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'SHOWING_RESULT') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx === -1 || room.players[pIdx].token !== room.hostToken) return;

        if (room.round < room.maxRounds) {
            room.round++;
            startRound(room);
        } else {
            room.phase = 'LOBBY';
            room.subState = 'LOBBY';
            room.turnStep = 'LOBBY';
            room.players = room.players.filter(p => !p.isCpu);
            room.players.forEach((p, i) => { p.idx = i; p.totalScore = 0; p.hand = []; });
            broadcastState(room);
        }
    });

    socket.on('draw_deck', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'PLAYING' || room.turnStep !== 'TURN_IDLE') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== room.turnIdx) return;
        if (!ensureDeckOrEnd(room)) return endRoundProcess(room);

        room.drawnCard = room.deck.pop();
        room.drawnFromDiscard = false;
        room.turnStep = 'DRAWN_DECISION';
        broadcastEvent(room, 'se', { type: 'draw' });
        broadcastEvent(room, 'toast', { msg: `${room.players[pIdx].name} が山札を引きました`, dur: 1100 });
        broadcastState(room);
    });

    socket.on('draw_discard', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'PLAYING' || room.turnStep !== 'TURN_IDLE') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== room.turnIdx) return;
        if (room.discard.length === 0) return;

        room.drawnCard = room.discard.pop();
        room.drawnFromDiscard = true;
        room.turnStep = 'DRAWN_DECISION';
        broadcastEvent(room, 'se', { type: 'draw' });
        broadcastEvent(room, 'toast', { msg: `${room.players[pIdx].name} が捨て札を拾いました`, dur: 1100 });
        broadcastState(room);
    });

    socket.on('choose_drawn_action', (data) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'PLAYING') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== room.turnIdx || !room.drawnCard) return;

        const action = data && data.action;
        if (action === 'start_exchange' && room.turnStep === 'DRAWN_DECISION') {
            room.turnStep = 'SELECT_EXCHANGE';
            broadcastState(room);
        } else if (action === 'cancel_discard' && (room.turnStep === 'DRAWN_DECISION' || room.turnStep === 'SELECT_EXCHANGE')) {
            if (room.drawnFromDiscard) {
                room.discard.push(room.drawnCard);
                room.drawnCard = null;
                room.drawnFromDiscard = false;
                room.turnStep = 'TURN_IDLE';
                broadcastState(room);
            } else {
                handleDiscardDrawn(room, pIdx);
            }
        } else if (action === 'discard' && (room.turnStep === 'DRAWN_DECISION' || room.turnStep === 'SELECT_EXCHANGE')) {
            if (room.drawnFromDiscard) return;
            handleDiscardDrawn(room, pIdx);
        }
    });

    socket.on('confirm_power', (data) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'PLAYING' || room.turnStep !== 'POWER_CONFIRM') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== room.turnIdx || !room.pendingPower) return;

        if (data && data.use) {
            const t = room.pendingPower.t;
            if (t === 'PEEK_SELF') room.turnStep = 'PEEKING';
            else if (t === 'PEEK_OTHER') room.turnStep = 'PEEK_OTHER';
            else if (t === 'SWAP_BLIND') room.turnStep = 'SWAP_BLIND_1';
            else if (t === 'SWAP_SEEN') room.turnStep = 'SWAP_SEEN_1';
            room.pendingPower = null;
            broadcastState(room);
        } else {
            room.pendingPower = null;
            finishTurn(room);
        }
    });

    socket.on('call_cabo', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.phase !== 'PLAYING' || room.turnStep !== 'TURN_IDLE') return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== room.turnIdx || room.caboCaller !== -1) return;

        room.caboCaller = pIdx;
        broadcastEvent(room, 'se', { type: 'cabo' });
        addHistory(room, `${room.players[pIdx].name}: CABO宣言！`);
        broadcastEvent(room, 'toast', { msg: `${room.players[pIdx].name} が CABO宣言！残り各1ターン！`, dur: 2200 });
        finishTurn(room);
    });

    socket.on('click_card', (data) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || (room.phase !== 'PLAYING' && room.phase !== 'ROUND_END')) return;
        const actorIdx = findPlayerInRoom(room, socket.id);
        if (actorIdx === -1) return;

        const targetPlayerIdx = Number(data && data.targetPlayerIdx);
        const cardId = String((data && data.cardId) || '');
        const expectedTopId = data && data.expectedTopId ? String(data.expectedTopId) : null;

        if (!Number.isInteger(targetPlayerIdx) || !room.players[targetPlayerIdx]) return;

        if (room.phase === 'ROUND_END') {
            handleRoundEndClick(room, actorIdx, targetPlayerIdx, cardId, expectedTopId);
            return;
        }

        const targetPlayer = room.players[targetPlayerIdx];
        const slotIdx = targetPlayer.hand.findIndex(c => c.id === cardId);

        if (room.giftCtx && actorIdx === room.giftCtx.giverIdx) {
            if (targetPlayerIdx !== actorIdx || slotIdx === -1) {
                socket.emit('toast_player', { targetIdx: actorIdx, msg: '自分の手札から送る1枚を選んでください', dur: 1200 });
                return;
            }
            if (room.lockedCardIds.has(cardId)) {
                socket.emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差でカードが移動しました', dur: 1200 });
                return;
            }

            const giftCard = targetPlayer.hand[slotIdx];
            const destIdx = room.giftCtx.targetIdx;
            const destSlot = Math.min(room.giftCtx.targetSlot, room.players[destIdx].hand.length);
            const resumeCtx = room.giftCtx;

            syncRemoveFromHand(room, actorIdx, slotIdx);
            syncInsertToHand(room, destIdx, destSlot, giftCard, actorIdx);
            addCardEffect(room, giftCard, 'just-changed', 1200);
            addHistory(room, `${targetPlayer.name}: ${slotIdx + 1}番目を${room.players[destIdx].name}(${destSlot + 1}番)へ押し付け`);

            if (targetPlayer.hand.length === 0) {
                enterRoundEndGrace(room, targetPlayer.name);
                lockCardTemp(room, giftCard.id, 680);
                broadcastEvent(room, 'se', { type: 'swap' });
                broadcastEvent(room, 'anim_move', {
                    from: { type: 'hand', playerIdx: actorIdx, slotIdx },
                    to: { type: 'hand', playerIdx: destIdx, slotIdx: destSlot },
                    hideCardId: giftCard.id,
                    card: null
                });
                return;
            }

            lockCardTemp(room, giftCard.id, 680);

            let nextGift = null;
            while (room.giftQueue.length > 0) {
                const cand = room.giftQueue.shift();
                if (room.players[cand.giverIdx] && room.players[cand.giverIdx].hand.length > 0) {
                    nextGift = cand;
                    break;
                }
            }

            if (nextGift) {
                room.giftCtx = {
                    giverIdx: nextGift.giverIdx,
                    targetIdx: nextGift.targetIdx,
                    targetSlot: nextGift.targetSlot,
                    wasBetweenTurns: resumeCtx.wasBetweenTurns || nextGift.wasBetweenTurns
                };
            } else {
                room.giftCtx = null;
            }

            broadcastState(room);
            broadcastEvent(room, 'se', { type: 'swap' });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'hand', playerIdx: actorIdx, slotIdx },
                to: { type: 'hand', playerIdx: destIdx, slotIdx: destSlot },
                hideCardId: giftCard.id,
                card: null
            });

            if (!nextGift) {
                clearTimeout(room.interruptResumeTimer);
                room.interruptResumeTimer = setTimeout(() => {
                    room.interruptResumeTimer = null;
                    resumeAfterMatch(room, resumeCtx.wasBetweenTurns);
                }, 680);
            }
            return;
        }

        if (actorIdx === room.turnIdx && ['SELECT_EXCHANGE', 'PEEKING', 'PEEK_OTHER', 'SWAP_BLIND_1', 'SWAP_BLIND_2', 'SWAP_SEEN_1', 'SWAP_SEEN_2'].includes(room.turnStep)) {
            if (slotIdx === -1) return;
            handleTurnCardAction(room, actorIdx, targetPlayerIdx, slotIdx);
            return;
        }

        if (actorIdx === room.turnIdx && ['DRAWN_DECISION', 'POWER_CONFIRM'].includes(room.turnStep)) {
            socket.emit('toast_player', { targetIdx: actorIdx, msg: '画面の確認を先に選んでください', dur: 1000 });
            return;
        }

        if (slotIdx === -1 || room.lockedCardIds.has(cardId)) {
            socket.emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差でカードが移動しました（ノーペナルティ）', dur: 1400 });
            return;
        }

        const topDiscard = room.discard[room.discard.length - 1];
        if (!topDiscard) return;

        if (expectedTopId && topDiscard.id !== expectedTopId) {
            const expectedCard = room.discard.find(c => c.id === expectedTopId);
            if (!expectedCard || expectedCard.rank !== topDiscard.rank) {
                socket.emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差で捨て札が変わりました（ノーペナルティ）', dur: 1400 });
                return;
            }
        }

        const clickedCard = targetPlayer.hand[slotIdx];
        if (clickedCard.rank === topDiscard.rank) {
            const hadGift = Boolean(room.giftCtx);
            const wasBetweenTurns = (room.turnStep === 'BETWEEN_TURNS');
            const wasCpuTurnIdle = (room.turnStep === 'TURN_IDLE' && room.players[room.turnIdx].isCpu);
            if (wasBetweenTurns) { clearTimeout(room.nextTurnTimer); room.nextTurnTimer = null; }
            if (wasCpuTurnIdle) { clearCpuTimers(room); }

            broadcastEvent(room, 'se', { type: 'match' });
            broadcastEvent(room, 'anim_move', {
                from: { type: 'hand', playerIdx: targetPlayerIdx, slotIdx },
                to: { type: 'discard' },
                card: { suit: clickedCard.suit, rank: clickedCard.rank, value: clickedCard.value },
                discardCardId: clickedCard.id
            });
            room.discard.push(clickedCard);
            syncRemoveFromHand(room, targetPlayerIdx, slotIdx);

            if (targetPlayerIdx === actorIdx) {
                addHistory(room, `${targetPlayer.name}: ${slotIdx + 1}番目[${getCardStr(clickedCard)}]でマッチ！`);
                broadcastEvent(room, 'toast', { msg: `${targetPlayer.name} マッチ成功！`, dur: 1500 });

                if (targetPlayer.hand.length === 0) {
                    enterRoundEndGrace(room, targetPlayer.name);
                    return;
                }

                broadcastState(room);
                if (!hadGift) {
                    if (wasBetweenTurns) {
                        scheduleNextTurn(room, 1200);
                    } else if (wasCpuTurnIdle) {
                        resumeCpuTurnIfNeeded(room, 1000);
                    }
                    scheduleInterruptCheck(room, 400);
                }
            } else {
                const giftTask = {
                    giverIdx: actorIdx,
                    targetIdx: targetPlayerIdx,
                    targetSlot: slotIdx,
                    wasBetweenTurns
                };
                addHistory(room, `${room.players[actorIdx].name} が ${targetPlayer.name}の${slotIdx + 1}番(${getCardStr(clickedCard)})でマッチ！`);
                if (hadGift) {
                    room.giftQueue.push(giftTask);
                    broadcastEvent(room, 'toast', { msg: `${room.players[actorIdx].name} も相手カードでマッチ！（押し付け待機中）`, dur: 2000 });
                    broadcastState(room);
                } else {
                    clearTimeout(room.interruptTimer);
                    room.interruptTimer = null;
                    room.giftCtx = giftTask;
                    broadcastEvent(room, 'toast', { msg: `${room.players[actorIdx].name} が相手カードでマッチ！押し付け選択中...`, dur: 2000 });
                    broadcastState(room);
                }
            }
        } else {
            broadcastEvent(room, 'anim_error', { playerIdx: targetPlayerIdx, slotIdx });
            penaltyDraw(room, actorIdx);
        }
    });

    socket.on('disconnect', () => {
        const code = socket.data.roomCode;
        if (!code) return;
        const room = rooms.get(code);
        if (!room) return;
        const pIdx = findPlayerInRoom(room, socket.id);
        if (pIdx !== -1) {
            room.players[pIdx].connected = false;
            room.players[pIdx].socketId = null;
            broadcastState(room);
        }
        const anyConnected = room.players.some(p => !p.isCpu && p.connected);
        if (!anyConnected) {
            setTimeout(() => {
                const r = rooms.get(code);
                if (r && !r.players.some(p => !p.isCpu && p.connected)) {
                    clearRoomTimers(r);
                    rooms.delete(code);
                }
            }, 30 * 60 * 1000);
        }
    });
});

function handleDiscardDrawn(room, pIdx) {
    const card = room.drawnCard;
    room.discard.push(card);
    room.drawnCard = null;
    room.drawnFromDiscard = false;
    broadcastEvent(room, 'se', { type: 'draw' });
    addHistory(room, `${room.players[pIdx].name}: [${getCardStr(card)}] を捨てた`);

    const pow = getPower(card);
    // 能力なしなら全員に、能力ありなら「確認モーダルが出る本人以外」にアニメーションを送る
    room.players.forEach((p, idx) => {
        if (!p.isCpu && p.socketId) {
            if (pow && idx === pIdx) return;
            io.to(p.socketId).emit('anim_move', {
                from: { type: 'deck' },
                to: { type: 'discard' },
                card: { suit: card.suit, rank: card.rank, value: card.value },
                discardCardId: card.id
            });
        }
    });

    if (pow) {
        room.pendingPower = { rank: card.rank, t: pow.t, desc: pow.desc };
        room.turnStep = 'POWER_CONFIRM';
        broadcastState(room);
    } else {
        finishTurn(room);
    }
}
function handleTurnCardAction(room, actorIdx, targetIdx, slotIdx) {
    const targetPlayer = room.players[targetIdx];

    if (room.turnStep === 'SELECT_EXCHANGE') {
        if (targetIdx !== actorIdx) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '交換するのは自分の手札だけです！', dur: 1200 });
            return;
        }
        const old = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(old.id)) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: 'タッチの差でカードが移動しました', dur: 1200 });
            return;
        }
        const newCard = room.drawnCard;
        broadcastEvent(room, 'se', { type: 'swap' });
        broadcastEvent(room, 'anim_move', {
            from: { type: 'hand', playerIdx: actorIdx, slotIdx },
            to: { type: 'discard' },
            card: { suit: old.suit, rank: old.rank, value: old.value },
            discardCardId: old.id
        });
        lockCardTemp(room, newCard.id, 400);
        syncReplaceHand(room, actorIdx, slotIdx, newCard, room.drawnFromDiscard);
        room.discard.push(old);
        room.drawnCard = null;
        room.drawnFromDiscard = false;
        room.turnStep = 'ACTION_WAIT';
        addCardEffect(room, newCard, 'just-changed', 1200);
        broadcastState(room);
        addHistory(room, `${targetPlayer.name}: ${slotIdx + 1}番目[${getCardStr(old)}]を捨てて交換`);
        addRoomTimer(room, () => finishTurn(room), 700);
        return;
    }

    if (room.turnStep === 'PEEKING') {
        if (targetIdx !== actorIdx) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '自分のカードを選んでください', dur: 1200 });
            return;
        }
        const card = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card.id)) return;
        room.turnStep = 'ACTION_WAIT';
        lockCardTemp(room, card.id, 1900);
        addTempPeek(room, actorIdx, card.id, 2200);
        addCardEffect(room, card, 'peek-lift', 1600);
        broadcastEvent(room, 'se', { type: 'ability' });
        broadcastEvent(room, 'toast', { msg: `${room.players[actorIdx].name} が自分の${slotIdx + 1}番目を確認しました`, dur: 1800 });
        addHistory(room, `${room.players[actorIdx].name}: 自分の${slotIdx + 1}番目を確認`);
        broadcastState(room);
        addRoomTimer(room, () => finishTurn(room), 1900);
        return;
    }

    if (room.turnStep === 'PEEK_OTHER') {
        if (targetIdx === actorIdx) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '相手プレイヤーのカードを選んでください', dur: 1200 });
            return;
        }
        const card = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card.id)) return;
        room.turnStep = 'ACTION_WAIT';
        lockCardTemp(room, card.id, 1900);
        addTempPeek(room, actorIdx, card.id, 2200);
        addCardEffect(room, card, 'peek-lift', 1600);
        broadcastEvent(room, 'se', { type: 'ability' });
        broadcastEvent(room, 'toast', { msg: `${room.players[actorIdx].name} が ${targetPlayer.name}の${slotIdx + 1}番目を確認しました`, dur: 1800 });
        addHistory(room, `${room.players[actorIdx].name}: ${targetPlayer.name}の${slotIdx + 1}番目を確認`);
        broadcastState(room);
        addRoomTimer(room, () => finishTurn(room), 1900);
        return;
    }

    if (room.turnStep === 'SWAP_BLIND_1') {
        const card = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card.id)) return;
        room.lockedCardIds.add(card.id);
        room.pendingAbility = { actorIdx, p1: targetIdx, c1: slotIdx, card1Id: card.id };
        room.turnStep = 'SWAP_BLIND_2';
        broadcastState(room);
        return;
    }

    if (room.turnStep === 'SWAP_BLIND_2') {
        if (targetIdx === room.pendingAbility.p1) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '同じプレイヤーのカードは選べません！', dur: 1400 });
            return;
        }
        const card2 = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card2.id)) return;
        const { p1, card1Id } = room.pendingAbility;
        room.lockedCardIds.delete(card1Id);
        const curC1 = room.players[p1].hand.findIndex(c => c.id === card1Id);
        if (curC1 === -1) { finishTurn(room); return; }
        performSwap(room, p1, curC1, targetIdx, slotIdx, () => finishTurn(room), true, -1, true);
        return;
    }

    if (room.turnStep === 'SWAP_SEEN_1') {
        const card = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card.id)) return;
        room.lockedCardIds.add(card.id);
        addTempPeek(room, actorIdx, card.id, 0);
        broadcastEvent(room, 'se', { type: 'ability' });
        room.pendingAbility = { actorIdx, p1: targetIdx, c1: slotIdx, card1Id: card.id };
        room.turnStep = 'SWAP_SEEN_2';
        broadcastState(room);
        return;
    }

    if (room.turnStep === 'SWAP_SEEN_2') {
        if (targetIdx === room.pendingAbility.p1) {
            io.to(room.players[actorIdx].socketId).emit('toast_player', { targetIdx: actorIdx, msg: '同じプレイヤーのカードは選べません！', dur: 1400 });
            return;
        }
        const card2 = targetPlayer.hand[slotIdx];
        if (room.lockedCardIds.has(card2.id)) return;
        room.lockedCardIds.add(card2.id);
        addTempPeek(room, actorIdx, card2.id, 0);
        room.turnStep = 'ACTION_WAIT';
        broadcastEvent(room, 'se', { type: 'ability' });
        broadcastEvent(room, 'toast', { msg: `${room.players[actorIdx].name} が2枚を確認中... (2秒後に必ず交換)`, dur: 2000 });
        broadcastState(room);

        const { p1, card1Id } = room.pendingAbility;
        addRoomTimer(room, () => {
            room.lockedCardIds.delete(card1Id);
            room.lockedCardIds.delete(card2.id);
            if (room.phase !== 'PLAYING') return;
            const curC1 = room.players[p1].hand.findIndex(c => c.id === card1Id);
            const curC2 = targetPlayer.hand.indexOf(card2);
            if (curC1 === -1 || curC2 === -1) { finishTurn(room); return; }
            performSwap(room, p1, curC1, targetIdx, curC2, () => finishTurn(room), true, actorIdx, true);
        }, 2000);
    }
}

server.listen(PORT, () => {
    console.log(`Cabot Online server running on http://localhost:${PORT}`);
});