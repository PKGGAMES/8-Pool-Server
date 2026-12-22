/**
 * server.js — Servidor WebSocket 8-Pool Online (Godot 4.8)
 *
 * Correção definitiva para Android / Termux:
 * - perMessageDeflate: false (compatibilidade total com WebSocketPeer do Godot 4.8 no Android)
 * - TCP_NODELAY (resposta instantânea, zero atraso)
 * - HTTP healthcheck em http://127.0.0.1:9090 (permite testar no navegador do celular)
 * - Salas aguardando o 2º jogador NÃO expiram por tempo (tempo ilimitado)
 * - Reconexão automática por token se o HOST minimizar o app
 */

const http = require('http');
const WebSocket = require('ws');
const crypto = require('crypto');
const os = require('os');

// ================= TROQUE O IP AQUI =================
// 127.0.0.1  = só o próprio aparelho (teste local)
// 192.168.x.x = IP Wi-Fi deste aparelho (outro celular consegue entrar)
const IP_SERVIDOR = '127.0.0.1';
const PORTA_SERVIDOR = 9090;
// ====================================================

const HOST = process.env.HOST || IP_SERVIDOR;
const PORT = parseInt(process.env.PORT || String(PORTA_SERVIDOR), 10);
const RECONNECT_TIMEOUT_PARTIDA_MS = parseInt(process.env.RECONNECT_TIMEOUT_MS || '180000', 10);
const LIMITE_JOGADORES = 2;

// Servidor HTTP simples para healthcheck + upgrade WebSocket
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
        ok: true,
        servidor: '8-Pool WebSocket',
        salas_ativas: Object.keys(salas).length,
    }));
});

const wss = new WebSocket.Server({
    server,
    perMessageDeflate: false,
    clientTracking: true,
});

server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
        console.error(`[ERRO] A porta ${PORT} já está em uso. Feche a instância anterior com: pkill -f "node server.js"`);
    } else if (err && err.code === 'EADDRNOTAVAIL') {
        console.error(`[ERRO] O IP ${HOST} não existe neste aparelho. Corrija IP_SERVIDOR no server.js.`);
    } else {
        console.error('[ERRO] Falha no servidor:', err ? err.message : err);
    }
    process.exit(1);
});

server.listen(PORT, HOST, () => {
    console.log(`[8-Pool] Servidor WebSocket ativo em ws://${HOST}:${PORT}`);
    console.log(`[8-Pool] No jogo, use no campo SERVIDOR: ws://${HOST === '0.0.0.0' ? 'IP-DO-APARELHO' : HOST}:${PORT}`);
    for (const lista of Object.values(os.networkInterfaces())) {
        for (const info of lista || []) {
            if (info.family === 'IPv4' && !info.internal && HOST !== info.address) {
                console.log(`[8-Pool] Para jogar em 2 celulares, coloque IP_SERVIDOR = '${info.address}'`);
            }
        }
    }
});

/**
 * salas[codigo] = {
 *   hostUuid: string,
 *   limite_jogadores: 2,
 *   started: boolean,
 *   slots: [Slot | null, Slot | null]
 * }
 */
const salas = {};

function gerarCodigoSala() {
    for (let i = 0; i < 500; i++) {
        const codigo = String(Math.floor(1000 + Math.random() * 9000));
        if (!salas[codigo]) return codigo;
    }
    return null;
}

function gerarToken() {
    return crypto.randomBytes(16).toString('hex');
}

function enviar(ws, cmd, content = {}) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ cmd, content }));
    }
}

function broadcast(roomCode, cmd, content = {}, excludeUuid = null) {
    const sala = salas[roomCode];
    if (!sala) return;
    const msgString = JSON.stringify({ cmd, content });
    for (const slot of sala.slots) {
        if (slot && slot.ws && slot.ws.readyState === WebSocket.OPEN && slot.uuid !== excludeUuid) {
            slot.ws.send(msgString);
        }
    }
}

function limparTimer(slot) {
    if (slot && slot.timerQueda) {
        clearTimeout(slot.timerQueda);
        slot.timerQueda = null;
    }
}

function outroSlot(sala, papel) {
    return sala.slots[1 - papel];
}

function removerSalaSeVazia(codigo) {
    const sala = salas[codigo];
    if (!sala) return;
    const s0 = sala.slots[0];
    const s1 = sala.slots[1];
    if (!s0 && !s1) {
        delete salas[codigo];
        console.log(`[-] Sala ${codigo} encerrada e removida da memória.`);
        return;
    }
    if (!sala.started) return;

    const ambosOffline = (!s0 || !s0.ws) && (!s1 || !s1.ws);
    const ambosSemTimer = (!s0 || !s0.timerQueda) && (!s1 || !s1.timerQueda);
    if (ambosOffline && ambosSemTimer) {
        delete salas[codigo];
        console.log(`[-] Sala ${codigo} expirada e removida da memória.`);
    }
}

function desvincularSocket(ws, saiuExplicitamente) {
    const codigo = ws.room;
    const papel = ws.papel;
    if (!codigo || papel === undefined || papel === null) return;

    ws.room = null;
    ws.papel = null;

    const sala = salas[codigo];
    if (!sala) return;

    const slot = sala.slots[papel];
    if (!slot || slot.ws !== ws) return;

    slot.ws = null;
    limparTimer(slot);

    const adv = outroSlot(sala, papel);

    if (saiuExplicitamente) {
        console.log(`[<] Jogador ${slot.uuid} saiu da sala ${codigo}.`);
        sala.slots[papel] = null;
        if (adv && adv.ws) {
            enviar(adv.ws, 'opponent_left', { uuid: slot.uuid });
        }
        removerSalaSeVazia(codigo);
        return;
    }

    if (!sala.started) {
        console.log(`[<] HOST desconectou temporariamente da sala ${codigo}. Sala mantida aberta.`);
        return;
    }

    console.log(`[<] Jogador ${slot.uuid} desconectou da sala ${codigo}. Aguardando reconexão...`);
    if (adv && adv.ws) {
        enviar(adv.ws, 'opponent_disconnected', {
            uuid: slot.uuid,
            tolerancia: Math.round(RECONNECT_TIMEOUT_PARTIDA_MS / 1000),
        });
    }

    slot.timerQueda = setTimeout(() => {
        slot.timerQueda = null;
        if (slot.ws) return;
        const salaAtual = salas[codigo];
        if (!salaAtual) return;
        salaAtual.slots[papel] = null;
        const oponente = outroSlot(salaAtual, papel);
        if (oponente && oponente.ws) {
            enviar(oponente.ws, 'opponent_left', { uuid: slot.uuid });
        }
        removerSalaSeVazia(codigo);
    }, RECONNECT_TIMEOUT_PARTIDA_MS);

    removerSalaSeVazia(codigo);
}

wss.on('connection', (ws, req) => {
    if (ws._socket && typeof ws._socket.setNoDelay === 'function') {
        ws._socket.setNoDelay(true);
    }

    ws.uuid = crypto.randomUUID();
    ws.room = null;
    ws.papel = null;
    ws.isAlive = true;

    const ipCliente = (req && req.socket && req.socket.remoteAddress) || (ws._socket && ws._socket.remoteAddress) || 'local';
    console.log(`[+] Cliente conectado: ${ws.uuid} (${ipCliente})`);

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    enviar(ws, 'joined_server', { uuid: ws.uuid });

    ws.on('message', (message) => {
        ws.isAlive = true;
        let data;
        try {
            data = JSON.parse(message.toString('utf8'));
        } catch {
            return;
        }
        if (!data || typeof data !== 'object') return;

        const cmd = String(data.cmd || '');
        const content = data.content && typeof data.content === 'object' ? data.content : {};

        if (cmd !== 'ping' && cmd !== 'game_event') {
            console.log(`[MSG] ${ws.uuid.slice(0, 8)} -> ${cmd}`, JSON.stringify(content));
        }

        switch (cmd) {
            case 'ping':
                enviar(ws, 'pong', {});
                break;

            case 'create_room': {
                desvincularSocket(ws, true);
                const codigo = gerarCodigoSala();
                if (!codigo) {
                    enviar(ws, 'error', { code: 'limite_salas', msg: 'Servidor cheio no momento.' });
                    return;
                }
                const token = gerarToken();
                salas[codigo] = {
                    hostUuid: ws.uuid,
                    limite_jogadores: LIMITE_JOGADORES,
                    started: false,
                    slots: [
                        { uuid: ws.uuid, token, papel: 0, ws, timerQueda: null },
                        null,
                    ],
                };
                ws.room = codigo;
                ws.papel = 0;
                console.log(`[+] Sala ${codigo} criada por ${ws.uuid.slice(0, 8)} (HOST) — sem limite de tempo.`);
                enviar(ws, 'room_created', {
                    code: codigo,
                    is_host: true,
                    papel: 0,
                    token,
                });
                break;
            }

            case 'join_room': {
                desvincularSocket(ws, true);
                const salaCode = String(content.code || '').replace(/\D/g, '').slice(0, 4);
                if (!/^\d{4}$/.test(salaCode)) {
                    enviar(ws, 'error', { code: 'codigo_invalido', msg: 'Digite um código de 4 dígitos.' });
                    return;
                }
                const sala = salas[salaCode];
                if (!sala || !sala.slots[0]) {
                    enviar(ws, 'error', { code: 'sala_inexistente', msg: 'Sala não encontrada!' });
                    return;
                }
                if (sala.slots[1]) {
                    enviar(ws, 'error', { code: 'sala_cheia', msg: 'A sala está cheia!' });
                    return;
                }
                const token = gerarToken();
                sala.slots[1] = { uuid: ws.uuid, token, papel: 1, ws, timerQueda: null };
                sala.started = true;
                ws.room = salaCode;
                ws.papel = 1;

                console.log(`[>] Jogador ${ws.uuid.slice(0, 8)} entrou na sala ${salaCode} (CLIENTE).`);

                enviar(ws, 'room_joined', {
                    code: salaCode,
                    is_host: false,
                    papel: 1,
                    token,
                });

                enviar(sala.slots[0].ws, 'room_ready', {
                    code: salaCode,
                    papel: 0,
                });
                enviar(ws, 'room_ready', {
                    code: salaCode,
                    papel: 1,
                    token,
                });
                break;
            }

            case 'reconnect': {
                const salaCode = String(content.code || '').replace(/\D/g, '').slice(0, 4);
                const token = String(content.token || '');
                const sala = salas[salaCode];
                if (!sala) {
                    enviar(ws, 'error', { code: 'reconexao_falhou', msg: 'Sala expirada ou encerrada.' });
                    return;
                }
                const slot = sala.slots.find((s) => s && s.token === token);
                if (!slot) {
                    enviar(ws, 'error', { code: 'reconexao_falhou', msg: 'Sessão expirada.' });
                    return;
                }
                if (slot.ws && slot.ws !== ws) {
                    slot.ws.room = null;
                    slot.ws.papel = null;
                    try {
                        slot.ws.close();
                    } catch {}
                }
                limparTimer(slot);
                slot.ws = ws;
                ws.uuid = slot.uuid;
                ws.room = salaCode;
                ws.papel = slot.papel;

                const adv = outroSlot(sala, slot.papel);
                const advOnline = Boolean(adv && adv.ws && adv.ws.readyState === WebSocket.OPEN);
                console.log(`[~] Jogador ${slot.uuid.slice(0, 8)} reconectou na sala ${salaCode}.`);
                enviar(ws, 'reconnected', {
                    code: salaCode,
                    papel: slot.papel,
                    adversario_conectado: advOnline,
                });
                if (sala.started && advOnline) {
                    enviar(ws, 'room_ready', {
                        code: salaCode,
                        papel: slot.papel,
                    });
                    enviar(adv.ws, 'opponent_reconnected', { uuid: slot.uuid });
                } else if (advOnline) {
                    enviar(adv.ws, 'opponent_reconnected', { uuid: slot.uuid });
                }
                break;
            }

            case 'leave_room':
                desvincularSocket(ws, true);
                break;

            case 'game_event':
                if (ws.room && salas[ws.room]) {
                    broadcast(
                        ws.room,
                        'game_event',
                        {
                            evento: String(content.evento || ''),
                            dados: content.dados && typeof content.dados === 'object' ? content.dados : {},
                        },
                        ws.uuid
                    );
                }
                break;
        }
    });

    ws.on('close', (code, reason) => {
        console.log(`[x] Cliente desconectou: ${ws.uuid.slice(0, 8)} (code=${code}, reason=${reason ? reason.toString() : ''})`);
        desvincularSocket(ws, false);
    });
    ws.on('error', (err) => {
        console.log(`[!] Erro socket ${ws.uuid.slice(0, 8)}: ${err ? err.message : ''}`);
        desvincularSocket(ws, false);
    });
});

const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
            desvincularSocket(ws, false);
            return ws.terminate();
        }
        ws.isAlive = false;
        ws.ping();
    });
}, 25000);

wss.on('close', () => clearInterval(heartbeat));
