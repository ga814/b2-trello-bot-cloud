const express = require('express');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion } = require('@whiskeysockets/baileys');
const axios = require('axios');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

// ============================================================
// CONFIGURAÇÕES GERAIS (B2 ENERGIA SOLAR — TRELLO + WHATSAPP 24/7)
// ============================================================
const PORT = process.env.PORT || 3000;
const RENDER_PUBLIC_URL = process.env.RENDER_PUBLIC_URL || 'https://b2-trello-bot-cloud.onrender.com';

const TRELLO_KEY = process.env.TRELLO_KEY || '';
const TRELLO_TOKEN = process.env.TRELLO_TOKEN || '';

const BOARD_PROJETOS_ID = '6a67bc403bcaf1d86f059114'; // Quadro Projetos
const GROUP_JID = '120363022411446531@g.us'; // Grupo Vendas interno / Equipe

const BOARD_PLANEJAMENTO_ID = '6a91fe1d2d808b8526c8a1ad'; // Quadro PLANEJAMENTO SEMANAL
const DEMANDAS_CONFIG = {
    '6b09ae28d3a15e082ceec3c3': {
        name: 'Elizangela',
        phone: '5527999532478',
        listName: '📌 Demandas | Elizangela'
    },
    '6b09afca13b76e9b54349745': {
        name: 'Gabriel Barboza',
        phone: '5527995835404',
        listName: '📌 Demandas | Gabriel Barboza'
    },
    '6b09afcb6832c58574d82e39': {
        name: 'Cristiano',
        phone: '5527997221810',
        listName: '📌 Demandas | Cristiano'
    }
};

// Persistência de sessão no GitHub privado (para sobreviver a reinícios do Render Free)
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || 'ga814/volts-cloud-bot';
const GITHUB_STATE_BRANCH = process.env.GITHUB_STATE_BRANCH || 'session-state';
const API_SECRET = process.env.API_SECRET || 'b2-volts-2026';

const AUTH_DIR = path.join(__dirname, 'auth_info');
const SEEN_ACTIONS_FILE = path.join(__dirname, 'seen_actions.json');

let seenActions = new Set();
let currentSock = null;
let waStatus = 'starting'; // starting | qr_ready | connected | disconnected
let latestQrDataUrl = null;
let lastTrelloCheck = null;
let isMonitoring = false;
let hasSeededInitial = false;
let syncTimer = null;

// ============================================================
// PERSISTÊNCIA DE ESTADO (GITHUB PRIVADO — BRANCH session-state)
// ============================================================
function ghHeaders() {
    return {
        Authorization: `token ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'volts-cloud-bot'
    };
}

async function ensureStateBranch() {
    if (!GITHUB_TOKEN) return false;
    try {
        await axios.get(`https://api.github.com/repos/${GITHUB_REPO}/branches/${GITHUB_STATE_BRANCH}`, {
            headers: ghHeaders(),
            timeout: 8000
        });
        return true;
    } catch (e) {
        if (e.response?.status !== 404) {
            console.warn('[STATE SYNC] Erro ao checar branch:', e.message);
            return false;
        }
        try {
            const mainRef = await axios.get(`https://api.github.com/repos/${GITHUB_REPO}/git/ref/heads/main`, {
                headers: ghHeaders(),
                timeout: 8000
            });
            await axios.post(`https://api.github.com/repos/${GITHUB_REPO}/git/refs`, {
                ref: `refs/heads/${GITHUB_STATE_BRANCH}`,
                sha: mainRef.data.object.sha
            }, { headers: ghHeaders(), timeout: 8000 });
            console.log(`[STATE SYNC] Branch privada '${GITHUB_STATE_BRANCH}' criada.`);
            return true;
        } catch (err) {
            console.error('[STATE SYNC] Erro ao criar branch:', err.message);
            return false;
        }
    }
}

async function ghGetJsonFile(filePath) {
    if (!GITHUB_TOKEN) return null;
    try {
        const res = await axios.get(
            `https://api.github.com/repos/${GITHUB_REPO}/contents/${filePath}?ref=${GITHUB_STATE_BRANCH}`,
            { headers: ghHeaders(), timeout: 10000 }
        );
        const decoded = Buffer.from(res.data.content, 'base64').toString('utf-8');
        return { data: JSON.parse(decoded), sha: res.data.sha };
    } catch (e) {
        return null;
    }
}

async function ghPutJsonFile(filePath, obj) {
    if (!GITHUB_TOKEN) return;
    try {
        const ok = await ensureStateBranch();
        if (!ok) return;
        const existing = await ghGetJsonFile(filePath);
        const contentB64 = Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64');
        const payload = {
            message: `sync ${filePath} (${new Date().toISOString()})`,
            content: contentB64,
            branch: GITHUB_STATE_BRANCH
        };
        if (existing?.sha) payload.sha = existing.sha;
        await axios.put(
            `https://api.github.com/repos/${GITHUB_REPO}/contents/${filePath}`,
            payload,
            { headers: ghHeaders(), timeout: 15000 }
        );
    } catch (e) {
        console.warn(`[STATE SYNC] Falha ao salvar ${filePath}:`, e.response?.status || e.message);
    }
}

async function restoreStateFromCloud() {
    if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

    // 1. Restaura seen_actions.json local ou nuvem
    if (fs.existsSync(SEEN_ACTIONS_FILE)) {
        try {
            seenActions = new Set(JSON.parse(fs.readFileSync(SEEN_ACTIONS_FILE, 'utf-8')));
            hasSeededInitial = seenActions.size > 0;
        } catch (e) {}
    } else if (GITHUB_TOKEN) {
        const remoteSeen = await ghGetJsonFile('state/seen_actions.json');
        if (remoteSeen?.data && Array.isArray(remoteSeen.data)) {
            seenActions = new Set(remoteSeen.data);
            hasSeededInitial = seenActions.size > 0;
            fs.writeFileSync(SEEN_ACTIONS_FILE, JSON.stringify(remoteSeen.data), 'utf-8');
            console.log(`[STATE SYNC] Restauradas ${seenActions.size} ações vistas do Trello.`);
        }
    }

    // 2. Restaura auth_info (sessão WhatsApp) da nuvem se pasta local estiver vazia
    const existingFiles = fs.readdirSync(AUTH_DIR);
    if (existingFiles.length === 0 && GITHUB_TOKEN) {
        const remoteAuth = await ghGetJsonFile('state/wa_auth_bundle.json');
        if (remoteAuth?.data && typeof remoteAuth.data === 'object') {
            let count = 0;
            for (const [fname, content] of Object.entries(remoteAuth.data)) {
                fs.writeFileSync(path.join(AUTH_DIR, fname), content, 'utf-8');
                count++;
            }
            console.log(`[STATE SYNC] ✅ Sessão WhatsApp restaurada da nuvem (${count} arquivos)!`);
        }
    }
}

function scheduleCloudSync() {
    if (!GITHUB_TOKEN) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
        try {
            // Salva creds.json + pre-keys essenciais (compacto e rápido)
            if (fs.existsSync(AUTH_DIR)) {
                const bundle = {};
                for (const fname of fs.readdirSync(AUTH_DIR)) {
                    const fpath = path.join(AUTH_DIR, fname);
                    if (fs.statSync(fpath).isFile()) {
                        bundle[fname] = fs.readFileSync(fpath, 'utf-8');
                    }
                }
                if (Object.keys(bundle).length > 0 && bundle['creds.json']) {
                    await ghPutJsonFile('state/wa_auth_bundle.json', bundle);
                }
            }
            if (seenActions.size > 0) {
                await ghPutJsonFile('state/seen_actions.json', Array.from(seenActions).slice(-2000));
            }
        } catch (e) {
            console.warn('[STATE SYNC] Erro no backup periódico:', e.message);
        }
    }, 10000);
}

function saveSeenActions() {
    try {
        fs.writeFileSync(SEEN_ACTIONS_FILE, JSON.stringify(Array.from(seenActions).slice(-2000)), 'utf-8');
        scheduleCloudSync();
    } catch (e) {
        console.error('[ERRO AO SALVAR SEEN_ACTIONS]:', e.message);
    }
}

// ============================================================
// MONITORAMENTO TRELLO (PROJETOS + PLANEJAMENTO SEMANAL)
// ============================================================
async function getNumeroProjetoFromCard(cardId, cardName = '') {
    const regex = /\b0?(4500\d{7,9})\b/;
    try {
        const urlComm = `https://api.trello.com/1/cards/${cardId}/actions?filter=commentCard&limit=10&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`;
        const resComm = await axios.get(urlComm, { timeout: 6000 });
        for (const act of (resComm.data || [])) {
            const m = (act?.data?.text || '').match(regex);
            if (m) return m[1];
        }
    } catch (e) {}
    try {
        const urlCard = `https://api.trello.com/1/cards/${cardId}?fields=name,desc&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`;
        const resCard = await axios.get(urlCard, { timeout: 6000 });
        const mDesc = (resCard.data?.desc || '').match(regex);
        if (mDesc) return mDesc[1];
        const mName = (resCard.data?.name || cardName || '').match(regex);
        if (mName) return mName[1];
    } catch (e) {}
    const mFallback = (cardName || '').match(regex);
    return mFallback ? mFallback[1] : null;
}

async function seedInitialTrelloActions() {
    if (hasSeededInitial) return;
    console.log('[TRELLO] Primeira inicialização: marcando ações antigas como lidas para evitar spam...');
    try {
        const [resProj, resPlan] = await Promise.all([
            axios.get(`https://api.trello.com/1/boards/${BOARD_PROJETOS_ID}/actions?filter=updateCard:idList&limit=30&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`, { timeout: 8000 }),
            axios.get(`https://api.trello.com/1/boards/${BOARD_PLANEJAMENTO_ID}/actions?filter=createCard,updateCard:idList,copyCard&limit=30&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`, { timeout: 8000 })
        ]);
        for (const a of (resProj.data || [])) seenActions.add(a.id);
        for (const a of (resPlan.data || [])) seenActions.add(a.id);
        hasSeededInitial = true;
        saveSeenActions();
        console.log(`[TRELLO] Seed concluído (${seenActions.size} ações anteriores ignoradas).`);
    } catch (e) {
        console.error('[TRELLO SEED ERROR]:', e.message);
    }
}

async function checkTrelloProjetos(sock) {
    try {
        const url = `https://api.trello.com/1/boards/${BOARD_PROJETOS_ID}/actions?filter=updateCard:idList&limit=15&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`;
        const res = await axios.get(url, { timeout: 8000 });
        const actions = res.data || [];

        for (const action of [...actions].reverse()) {
            if (seenActions.has(action.id)) continue;

            const card = action.data?.card;
            const lb = action.data?.listBefore?.name || 'Origem';
            const la = action.data?.listAfter?.name || 'Destino';
            const cardName = card?.name || 'Cliente';

            let msg = null;
            const laLower = la.toLowerCase();
            const isTracked =
                laLower.includes('aprovado') ||
                laLower.includes('vistoria') ||
                laLower.includes('concluíd') || laLower.includes('concluid') ||
                laLower.includes('pendência') || laLower.includes('pendencia') ||
                laLower.includes('concessionária') || laLower.includes('concessionaria');

            let linhaProjeto = '';
            if (isTracked && card?.id) {
                const numeroProjeto = await getNumeroProjetoFromCard(card.id, cardName);
                if (numeroProjeto) {
                    linhaProjeto = `🔢 *Número do Projeto:* ${numeroProjeto}\n`;
                }
            }

            if (laLower.includes('aprovado')) {
                msg = `⚡ *PROJETO APROVADO!* ⚡\n\n` +
                      `👤 *Cliente:* ${cardName}\n` +
                      linhaProjeto +
                      `📍 *Status:* ${lb} ➔ *${la}* ✅`;
            } else if (laLower.includes('vistoria')) {
                msg = `📋 *PROJETO PRONTO PARA VISTORIA!* 📋\n\n` +
                      `👤 *Cliente:* ${cardName}\n` +
                      linhaProjeto +
                      `📍 *Status:* ${lb} ➔ *${la}* 🔍`;
            } else if (laLower.includes('concluíd') || laLower.includes('concluid')) {
                msg = `🎉 *PROJETO CONCLUÍDO / LIGADO!* 🎉\n\n` +
                      `👤 *Cliente:* ${cardName}\n` +
                      linhaProjeto +
                      `📍 *Status:* ${lb} ➔ *${la}* 🚀`;
            } else if (laLower.includes('pendência') || laLower.includes('pendencia')) {
                let motivo = 'Consulte os detalhes diretamente no cartão do Trello.';
                try {
                    const urlComm = `https://api.trello.com/1/cards/${card.id}/actions?filter=commentCard&limit=1&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`;
                    const resComm = await axios.get(urlComm, { timeout: 6000 });
                    if (resComm.data && resComm.data.length > 0 && resComm.data[0].data?.text) {
                        motivo = resComm.data[0].data.text.trim();
                    }
                } catch (e) {}

                msg = `⚠️ *ATENÇÃO: PROJETO COM PENDÊNCIA!* ⚠️\n\n` +
                      `👤 *Cliente:* ${cardName}\n` +
                      linhaProjeto +
                      `📍 *Movido:* ${lb} ➔ *${la}* 🛑\n\n` +
                      `📝 *Motivo / Detalhes:*\n${motivo}`;
            } else if (laLower.includes('concessionária') || laLower.includes('concessionaria')) {
                msg = `📑 *PROJETO ENVIADO PARA A CONCESSIONÁRIA!* 📑\n\n` +
                      `👤 *Cliente:* ${cardName}\n` +
                      linhaProjeto +
                      `📍 *Status:* ${lb} ➔ *${la}* ⚡\n` +
                      `⏳ *Prazo EDP:* 12 dias úteis`;
            }

            if (msg) {
                console.log(`[WHATSAPP PROJETOS] Notificando: ${cardName} (${lb} -> ${la})`);
                try {
                    await sock.sendMessage(GROUP_JID, { text: msg });
                } catch (sendErr) {
                    console.error('[WHATSAPP PROJETOS SEND ERROR]:', sendErr.message);
                }
            }

            seenActions.add(action.id);
            saveSeenActions();
        }
    } catch (err) {
        console.error('[TRELLO PROJETOS ERROR]:', err.message);
    }
}

function formatDemandaMessage(responsavelName, cardName, cardUrl) {
    return `🔔 *Nova Demanda no Trello*\n\n` +
           `Olá, ${responsavelName}! Uma nova atividade foi atribuída a você:\n\n` +
           `📋 *${cardName}*\n\n` +
           `🔗 *Acesse aqui:* ${cardUrl}`;
}

async function checkTrelloPlanejamento(sock) {
    try {
        const url = `https://api.trello.com/1/boards/${BOARD_PLANEJAMENTO_ID}/actions?filter=createCard,updateCard:idList,copyCard&limit=20&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`;
        const res = await axios.get(url, { timeout: 8000 });
        const actions = res.data || [];

        for (const action of [...actions].reverse()) {
            if (seenActions.has(action.id)) continue;

            let targetListId = null;
            let cardId = null;

            if (action.type === 'createCard' && action.data?.list?.id && DEMANDAS_CONFIG[action.data.list.id]) {
                targetListId = action.data.list.id;
                cardId = action.data.card.id;
            } else if (action.type === 'updateCard' && action.data?.listAfter?.id && DEMANDAS_CONFIG[action.data.listAfter.id]) {
                targetListId = action.data.listAfter.id;
                cardId = action.data.card.id;
            } else if (action.type === 'copyCard' && action.data?.list?.id && DEMANDAS_CONFIG[action.data.list.id]) {
                targetListId = action.data.list.id;
                cardId = action.data.card.id;
            }

            if (targetListId && cardId && DEMANDAS_CONFIG[targetListId]) {
                const config = DEMANDAS_CONFIG[targetListId];
                let cardName = 'Atividade';
                let cardUrl = `https://trello.com/c/${cardId}`;

                try {
                    const cardRes = await axios.get(
                        `https://api.trello.com/1/cards/${cardId}?fields=name,shortUrl,url&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`,
                        { timeout: 6000 }
                    );
                    cardName = cardRes.data.name || cardName;
                    cardUrl = cardRes.data.shortUrl || cardRes.data.url || cardUrl;
                } catch (e) {}

                const msg = formatDemandaMessage(config.name, cardName, cardUrl);
                const recipientJid = `${config.phone}@s.whatsapp.net`;

                try {
                    await sock.sendMessage(recipientJid, { text: msg });
                    console.log(`[DEMANDA PLANEJAMENTO] ✅ Notificado ${config.name}: ${cardName}`);
                } catch (sendErr) {
                    console.error('[DEMANDA SEND ERROR]:', sendErr.message);
                }
            }

            seenActions.add(action.id);
            saveSeenActions();
        }
    } catch (err) {
        console.error('[TRELLO PLANEJAMENTO ERROR]:', err.message);
    }
}

// ============================================================
// CONEXÃO WHATSAPP (BAILEYS)
// ============================================================
async function startWhatsApp() {
    try {
        waStatus = 'connecting';
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        let waVersion;
        try {
            const v = await fetchLatestWaWebVersion({});
            if (v?.version) waVersion = v.version;
        } catch (e) {}

        const sock = makeWASocket({
            ...(waVersion ? { version: waVersion } : {}),
            auth: state,
            browser: ['B2 Energia Solar Cloud', 'Chrome', '2.0.0'],
            syncFullHistory: false
        });

        sock.ev.on('creds.update', async () => {
            await saveCreds();
            scheduleCloudSync();
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                waStatus = 'qr_ready';
                try {
                    latestQrDataUrl = await QRCode.toDataURL(qr, { width: 340, margin: 2 });
                    console.log(`[WHATSAPP] 📱 QR Code pronto! Acesse ${RENDER_PUBLIC_URL}/qr para conectar.`);
                } catch (e) {}
            }

            if (connection === 'close') {
                currentSock = null;
                waStatus = 'disconnected';
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                console.log('[WHATSAPP] Conexão encerrada. Status:', statusCode, '| Reconectar?', shouldReconnect);
                if (statusCode === DisconnectReason.loggedOut) {
                    // Limpa sessão antiga para permitir novo QR Code
                    try {
                        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                        fs.mkdirSync(AUTH_DIR, { recursive: true });
                    } catch (e) {}
                    setTimeout(startWhatsApp, 3000);
                } else if (shouldReconnect) {
                    setTimeout(startWhatsApp, 4000);
                }
            } else if (connection === 'open') {
                currentSock = sock;
                waStatus = 'connected';
                latestQrDataUrl = null;
                console.log('[WHATSAPP] ✅ Conectado 24/7 na nuvem com sucesso!');
                scheduleCloudSync();

                if (!isMonitoring) {
                    isMonitoring = true;
                    await seedInitialTrelloActions();
                    const runChecks = async () => {
                        if (!currentSock) return;
                        lastTrelloCheck = new Date().toISOString();
                        await checkTrelloProjetos(currentSock);
                        await checkTrelloPlanejamento(currentSock);
                    };
                    runChecks();
                    setInterval(runChecks, 5000);
                    console.log('[TRELLO] 🚀 Monitoramento ativo a cada 5s (Projetos + Planejamento Semanal)!');
                }
            }
        });
    } catch (err) {
        console.error('[WHATSAPP FATAL]:', err.message);
        setTimeout(startWhatsApp, 5000);
    }
}

// ============================================================
// SERVIDOR EXPRESS (HEALTH + PÁGINA QR MOBILE + API SEND)
// ============================================================
const app = express();
app.use(express.json());

app.get(['/', '/health'], (req, res) => {
    res.json({
        ok: true,
        service: 'b2-trello-bot-cloud',
        whatsapp: waStatus,
        monitoring: isMonitoring,
        lastTrelloCheck,
        uptimeSeconds: Math.floor(process.uptime()),
        qrUrl: `${RENDER_PUBLIC_URL}/qr`
    });
});

app.get('/qr', (req, res) => {
    const html = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="6" />
  <title>B2 Energia Solar — WhatsApp Cloud Bot</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #1e293b; border-radius: 16px; padding: 28px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 999px; font-weight: 600; font-size: 13px; margin: 10px 0 18px; }
    .ok { background: #166534; color: #dcfce7; }
    .wait { background: #854d0e; color: #fef9c3; }
    img { background: #fff; padding: 12px; border-radius: 12px; max-width: 280px; width: 100%; }
    p { color: #cbd5e1; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>⚡ B2 Energia Solar — Bot 24/7</h1>
    ${waStatus === 'connected'
        ? `<div class="badge ok">✅ WhatsApp Conectado</div>
           <p>O robô está ativo na nuvem monitorando o Trello (Projetos + Planejamento Semanal) mesmo com o PC desligado!</p>`
        : latestQrDataUrl
            ? `<div class="badge wait">📱 Aguardando leitura do QR Code</div>
               <img src="${latestQrDataUrl}" alt="QR Code WhatsApp" />
               <p>Abra o <b>WhatsApp</b> → <b>Dispositivos conectados</b> → <b>Conectar dispositivo</b> e aponte a câmera para o QR Code acima.</p>`
            : `<div class="badge wait">⏳ Iniciando conexão (${waStatus})...</div>
               <p>Atualizando automaticamente em 6 segundos...</p>`
    }
  </div>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
});

const LIST_APROVACOES_ID = '6b23f261082fc1d8f294888';   // 💰 Aprovações Comerciais | Elizangela
const LABEL_PENDENTE_ID = '6b1aa55123176ff19afa6f11';    // Pendente de aprovação
const LABEL_FEITO_ID = '6aa9757b962be6348d0c4769';       // FEITO
const GROUP_APROVACOES_JID = '120363415811798240@g.us';  // Aprovações Comerciais | Elizangela – B2
const ZAP_LIST_IDS = [
    '6b23ed818f7b3b3188800c6b',
    '6b23ed7d67fa781d55181bf4',
    '6b23ed8f2d644f76effc6563'
];

app.get('/aprovacoes', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'aprovacoes.html'));
});

app.get('/aprovacoes-manifest.json', (req, res) => {
    res.json({
        name: 'Aprovações Comerciais B2',
        short_name: 'Aprovações B2',
        start_url: '/aprovacoes',
        display: 'standalone',
        background_color: '#0b1120',
        theme_color: '#0f172a'
    });
});

app.get('/api/aprovacoes/init', async (req, res) => {
    const trelloConfigured = !!(TRELLO_KEY && TRELLO_TOKEN);
    const recentClients = [];
    const history = [];

    if (trelloConfigured) {
        for (const listId of ZAP_LIST_IDS) {
            try {
                const r = await axios.get(
                    `https://api.trello.com/1/lists/${listId}/cards?fields=name&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`,
                    { timeout: 5000 }
                );
                for (const c of (r.data || []).slice(0, 6)) {
                    const cleanName = (c.name || '').split('—')[0].split('|')[0].replace(/^[🔴🔁⏳📋📞]\s*/, '').trim();
                    if (cleanName && !recentClients.includes(cleanName)) recentClients.push(cleanName);
                }
            } catch (e) {}
        }

        try {
            const hRes = await axios.get(
                `https://api.trello.com/1/lists/${LIST_APROVACOES_ID}/cards?fields=name,shortUrl,idLabels,dateLastActivity&key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`,
                { timeout: 6000 }
            );
            for (const c of (hRes.data || []).slice(0, 15)) {
                const labels = c.idLabels || [];
                const status = labels.includes(LABEL_FEITO_ID) ? 'APROVADO' : 'PENDENTE';
                history.push({
                    id: c.id,
                    name: c.name,
                    cardUrl: c.shortUrl,
                    status,
                    dateText: c.dateLastActivity ? new Date(c.dateLastActivity).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
                });
            }
        } catch (e) {}
    }

    res.json({
        trelloConfigured,
        whatsappConnected: !!currentSock && waStatus === 'connected',
        groupName: 'Aprovações Comerciais | Elizangela – B2',
        recentClients: recentClients.slice(0, 10),
        history
    });
});

app.post('/api/aprovacoes/solicitar', async (req, res) => {
    if (!TRELLO_KEY || !TRELLO_TOKEN) {
        return res.status(503).json({ ok: false, error: 'TRELLO_KEY/TRELLO_TOKEN não configurados no Render.' });
    }
    const {
        tipo = 'Exceção Comercial',
        cliente = '',
        detalhe = '',
        valorTabela = '',
        valorProposto = '',
        observacao = '',
        origem = 'Painel 4G/5G'
    } = req.body || {};

    if (!cliente.trim() || !detalhe.trim()) {
        return res.status(400).json({ ok: false, error: 'Cliente e detalhe do pedido são obrigatórios.' });
    }

    const titlePrefix = tipo.includes('Desconto') ? '💸' : tipo.includes('Prazo') ? '⏳' : tipo.includes('Pagamento') ? '💳' : '💼';
    const cardName = `${titlePrefix} ${cliente.trim()} — ${detalhe.trim()}`.slice(0, 140);
    const descLines = [
        `**Tipo:** ${tipo}`,
        `**Cliente:** ${cliente.trim()}`,
        `**Pedido:** ${detalhe.trim()}`,
        valorTabela ? `**Valor Tabela:** ${valorTabela}` : '',
        valorProposto ? `**Valor Proposto:** ${valorProposto}` : '',
        observacao ? `**Observação:** ${observacao}` : '',
        `**Solicitante:** Gabriel Serpa`,
        `**Origem:** ${origem}`,
        `**Data/Hora:** ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`
    ].filter(Boolean).join('\n');

    try {
        const cardRes = await axios.post(
            `https://api.trello.com/1/cards?key=${TRELLO_KEY}&token=${TRELLO_TOKEN}`,
            {
                idList: LIST_APROVACOES_ID,
                name: cardName,
                desc: descLines,
                pos: 'top',
                idLabels: [LABEL_PENDENTE_ID]
            },
            { timeout: 10000 }
        );
        const card = cardRes.data;

        if (currentSock && waStatus === 'connected') {
            const msg = `💼 *SOLICITAÇÃO DE APROVAÇÃO COMERCIAL*\n\n👤 *Cliente:* ${cliente.trim()}\n📌 *Tipo:* ${tipo}\n📝 *Pedido:* ${detalhe.trim()}\n🔗 *Trello:* ${card.shortUrl}\n\n🙋‍♂️ *Solicitante:* Gabriel Serpa\n⏳ *Status:* Aguardando retorno da Elizangela`;
            await currentSock.sendMessage(GROUP_APROVACOES_JID, { text: msg }).catch(() => {});
        }

        return res.json({ ok: true, cardUrl: card.shortUrl, cardId: card.id });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/send', async (req, res) => {
    const authHeader = req.headers['x-api-secret'] || req.body?.secret;
    if (authHeader !== API_SECRET) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    if (!currentSock || waStatus !== 'connected') {
        return res.status(503).json({ ok: false, error: 'WhatsApp not connected', status: waStatus });
    }
    const { target, text } = req.body || {};
    if (!target || !text) {
        return res.status(400).json({ ok: false, error: 'Missing target or text' });
    }
    try {
        await currentSock.sendMessage(target, { text });
        return res.json({ ok: true, target, time: new Date().toISOString() });
    } catch (err) {
        return res.status(500).json({ ok: false, error: err.message });
    }
});

// Auto-ping interno a cada 10 min (reforço adicional ao GitHub Actions)
setInterval(() => {
    axios.get(`${RENDER_PUBLIC_URL}/health`, { timeout: 10000 }).catch(() => {});
}, 10 * 60 * 1000);

app.listen(PORT, async () => {
    console.log(`[SERVER] 🚀 Rodando na porta ${PORT} (${RENDER_PUBLIC_URL})`);
    await restoreStateFromCloud();
    await startWhatsApp();
});
