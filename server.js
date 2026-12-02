const express = require('express');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode');
const { createClient } = require('@supabase/supabase-js');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());

const SUPABASE_URL = "https://rlsjdmuufarfkjmyfanl.supabase.co";
const SUPABASE_KEY = "sb_publishable_O2NXNhKiw5ism295beG6aA_-UNynzkG";
const GEMINI_API_KEY = "AQ.Ab8RN6KMlcP7FNhYBlIQ_MuD9FjSyV7x8RM57HaVRSxpkmBPig";
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

let sock = null, lastQrDataUrl = null, connectionStatus = "Desconectado...", ultimoNumeroConectado = null;

function normalizarPlaca(t) { return (t || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function extrairNumeroPuro(str) { if (!str) return 0; return parseFloat(String(str).replace(/[^0-9]/g, '')) || 0; }

// ATUALIZAÇÃO RÁPIDA DE HODÔMETRO E HORÍMETRO POR QUALQUER PLACA CADASTRADA
async function atualizarOdometroPorPlaca(placaInformada, kmRaw, horasRaw) {
  const placaLimpa = normalizarPlaca(placaInformada);
  const kmNovo = extrairNumeroPuro(kmRaw);
  const horasNovas = extrairNumeroPuro(horasRaw);

  const { data: veics } = await supabase.from('veiculos').select('*');
  const veiculo = (veics || []).find(v => normalizarPlaca(v.placa) === placaLimpa);

  if (!veiculo) {
    const listaPlacas = (veics || []).map(v => v.placa).filter(Boolean).join(', ');
    return `⚠️ Não encontrei nenhum veículo com a placa *${placaInformada}*.\n\nPlacas cadastradas no sistema: ${listaPlacas || 'Nenhuma placa cadastrada'}.`;
  }

  const agora = new Date();
  const dataHoraFmt = agora.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  // 1. Atualiza no Supabase
  const payload = { updated_at: agora.toISOString() };
  if (kmNovo > 0) payload.km_horimetro_atual = kmNovo;

  let meta = {};
  if (veiculo.observacoes) {
    try { meta = JSON.parse(veiculo.observacoes); } catch(e) {}
  }
  if (typeof meta !== 'object' || meta === null) meta = {};
  if (kmNovo > 0) meta.km_atual = kmNovo;
  if (horasNovas > 0) meta.horas_atual = horasNovas;
  meta.ultimo_registro = { data_hora: dataHoraFmt, km: kmNovo, horas: horasNovas };
  payload.observacoes = JSON.stringify(meta);

  await supabase.from('veiculos').update(payload).eq('id', veiculo.id);

  // 2. Recalcula manutenções programadas
  const { data: manuts } = await supabase.from('manutencoes').select('*').eq('veiculo_id', veiculo.id);
  let alertas = [];

  (manuts || []).forEach(m => {
    let kmProx = m.proximo_km_horimetro || 0;
    let horasProx = 0;
    if (m.observacoes) {
      try {
        const mo = JSON.parse(m.observacoes);
        if (mo.km_prox) kmProx = mo.km_prox;
        if (mo.horas_prox) horasProx = mo.horas_prox;
      } catch(e) {}
    }

    if (kmNovo > 0 && kmProx > 0) {
      const difKm = kmProx - kmNovo;
      if (difKm < 0) alertas.push(`🔴 *VENCIDA:* ${m.descricao_servico} (ultrapassou ${Math.abs(difKm).toLocaleString('pt-BR')} km!)`);
      else if (difKm <= 2000) alertas.push(`⚠️ *ATENÇÃO (Próxima):* ${m.descricao_servico} (restam apenas ${difKm.toLocaleString('pt-BR')} km)`);
    }

    if (horasNovas > 0 && horasProx > 0) {
      const difH = horasProx - horasNovas;
      if (difH < 0) alertas.push(`🔴 *VENCIDA:* ${m.descricao_servico} (ultrapassou ${Math.abs(difH).toLocaleString('pt-BR')} horas!)`);
      else if (difH <= 50) alertas.push(`⚠️ *ATENÇÃO (Próxima):* ${m.descricao_servico} (restam apenas ${difH.toLocaleString('pt-BR')} horas)`);
    }
  });

  const statusRevisoes = alertas.length > 0 
    ? `\n\n📋 *Situação das Revisões:*\n${alertas.join('\n')}`
    : `\n\n🟢 *Revisões em dia:* Nenhuma manutenção preventiva vencida ou próxima.`;

  return `✅ *Atualizado com Sucesso!*\n\n` +
    `🚛 *Veículo:* ${veiculo.nome} (${veiculo.placa})\n` +
    (kmNovo > 0 ? `⏱️ *KM Atual:* ${new Intl.NumberFormat('pt-BR').format(kmNovo)} km\n` : '') +
    (horasNovas > 0 ? `⏳ *Horímetro:* ${new Intl.NumberFormat('pt-BR').format(horasNovas)} h\n` : '') +
    `📅 *Data/Hora:* ${dataHoraFmt}` +
    statusRevisoes;
}

// CÉREBRO DA IA (ENTENDE MENSAGENS CURTAS, GASTOS E PERGUNTAS)
async function processarIA(texto, audioBase64 = null) {
  try {
    const { data: veics } = await supabase.from('veiculos').select('nome, placa');
    const placasLista = (veics || []).map(v => v.placa).filter(Boolean).join(', ');

    // 1. RECONHECIMENTO DIRETO RÁPIDO PARA MENSAGENS CURTAS TIPO: "RVC-1H35 100000km 1000horas"
    const textoLimpo = texto.trim();
    for (const v of (veics || [])) {
      if (v.placa && normalizarPlaca(textoLimpo).includes(normalizarPlaca(v.placa))) {
        // Encontrou a placa na mensagem, tenta extrair KM e Horas
        const matchKm = textoLimpo.match(/(\d[\d\.\,]*)\s*(km|quilometros|quilômetros)/i);
        const matchHoras = textoLimpo.match(/(\d[\d\.\,]*)\s*(h|hrs|horas|horimetro|horímetro)/i);

        if (matchKm || matchHoras) {
          const kmVal = matchKm ? matchKm[1] : 0;
          const horasVal = matchHoras ? matchHoras[1] : 0;
          return await atualizarOdometroPorPlaca(v.placa, kmVal, horasVal);
        }
      }
    }

    // 2. SE NÃO FOR FORMATO CURTO DIRETO, CHAMA O GEMINI COM TODAS AS PLACAS CONHECIDAS
    const prompt = `Você é o ASSISTENTE ER da ER GUINDASTES.
Placas cadastradas na frota: ${placasLista || 'Nenhuma'}.
MENSAGEM: "${texto}".

REGRAS:
1. ATUALIZAR KM OU HORÍMETRO (ex: "RVC-1H35 está com 185000 km e 4250 horas", "RVC-1H35 100000 1000", "placa ABC1234 com 90000 km"):
   Escreva exatamente: [ATUALIZAR_ODOMETRO: PLACA | KM_NUMERO | HORAS_NUMERO]
2. PERGUNTA GERAL OU CONTA ("quanto é...", "que dia é hoje"): RESPONDA DIRETAMENTE a resposta inteligente.
3. GASTO/DIESEL: escreva "[GASTO: valor | categoria | ambiente | descricao]" e confirme.
4. MANUTENÇÃO: escreva "[MANUTENCAO: valor | ambiente | descricao]" e confirme.
5. LEMBRETE: escreva "[LEMBRETE: tarefa | ISO_DATA_HORA]" e confirme.`;

    const parts = [{ text: prompt }];
    if (audioBase64) parts.unshift({ inline_data: { mime_type: "audio/ogg", data: audioBase64 } });

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ parts }] })
    });

    const json = await res.json();
    if (json.error) return `Erro Google: ${json.error.message}`;

    let resp = json.candidates?.[0]?.content?.parts?.[0]?.text || "";
    if (!resp) return "Olá! Como posso ajudar na ER Guindastes?";

    if (resp.includes('[ATUALIZAR_ODOMETRO:')) {
      const m = resp.match(/\[ATUALIZAR_ODOMETRO:\s*([^\|]+)\s*\|\s*([^\|]+)\s*\|\s*([^\]]+)\]/);
      if (m) return await atualizarOdometroPorPlaca(m[1].trim(), m[2].trim(), m[3].trim());
    }
    if (resp.includes('[GASTO:')) {
      const m = resp.match(/\[GASTO:\s*([\d\.]+)\s*\|\s*([^\|]+)\s*\|\s*([^\|]+)\s*\|\s*([^\]]+)\]/);
      if (m) await supabase.from('gastos').insert({ valor: parseFloat(m[1]), categoria: m[2].trim(), ambiente: m[3].trim(), descricao: m[4].trim(), data: new Date().toISOString().slice(0, 10) });
      return resp.replace(/\[GASTO:[^\]]+\]/, '').trim();
    }
    if (resp.includes('[MANUTENCAO:')) {
      const m = resp.match(/\[MANUTENCAO:\s*([\d\.]+)\s*\|\s*([^\|]+)\s*\|\s*([^\]]+)\]/);
      if (m) await supabase.from('manutencoes').insert({ valor: parseFloat(m[1]), ambiente: m[2].trim(), descricao_servico: m[3].trim(), data_manutencao: new Date().toISOString().slice(0, 10) });
      return resp.replace(/\[MANUTENCAO:[^\]]+\]/, '').trim();
    }
    if (resp.includes('[LEMBRETE:')) {
      const m = resp.match(/\[LEMBRETE:\s*([^\|]+)\s*\|\s*([^\]]+)\]/);
      if (m) await supabase.from('lembretes').insert({ descricao: m[1].trim(), data_hora: new Date(m[2].trim()).toISOString(), status: 'pendente', telefone_destino: ultimoNumeroConectado });
      return resp.replace(/\[LEMBRETE:[^\]]+\]/, '').trim();
    }

    return resp;
  } catch (err) {
    return "Olá! Tive uma falha temporária. Pode repetir?";
  }
}

// DISPARADOR DE LEMBRETES NO WHATSAPP
setInterval(async () => {
  if (!sock || connectionStatus !== "CONECTADO COM SUCESSO!") return;
  try {
    const agora = new Date().toISOString();
    const { data: pendentes } = await supabase.from('lembretes').select('*').eq('status', 'pendente').lte('data_hora', agora).limit(5);
    for (const l of (pendentes || [])) {
      const dest = l.telefone_destino || ultimoNumeroConectado;
      if (dest) {
        await sock.sendMessage(dest, { text: `🔔 *LEMBRETE DO ASSISTENTE ER!*\n\n📌 *Compromisso:* ${l.descricao}` });
        await supabase.from('lembretes').update({ status: 'notificado' }).eq('id', l.id);
      }
    }
  } catch (e) {}
}, 30000);

// BAILEYS WHATSAPP
async function initWhatsApp() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState('./baileys_auth_info');
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({ version, logger: pino({ level: 'silent' }), printQRInTerminal: false, auth: state, browser: ['ASSISTENTE ER', 'Chrome', '1.0'] });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) { lastQrDataUrl = await qrcode.toDataURL(qr); connectionStatus = "Aguardando leitura do QR Code..."; }
      if (connection === 'close') {
        connectionStatus = "Desconectado. Reconectando...";
        lastQrDataUrl = null;
        if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) setTimeout(initWhatsApp, 5000);
      } else if (connection === 'open') { connectionStatus = "CONECTADO COM SUCESSO!"; lastQrDataUrl = null; }
    });
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const from = msg.key.remoteJid;
        ultimoNumeroConectado = from;
        const texto = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || "";
        let audio = null;
        if (msg.message.audioMessage) {
          try { const b = await downloadMediaMessage(msg, 'buffer', {}); audio = b.toString('base64'); } catch (e) {}
        }
        if (texto.trim() || audio) {
          const resp = await processarIA(texto, audio);
          await sock.sendMessage(from, { text: resp });
        }
      }
    });
  } catch (e) {}
}
initWhatsApp();

// ROTAS
app.get('/health', (req, res) => res.status(200).json({ status: 'ok', servico: 'ASSISTENTE ER', whatsapp: connectionStatus }));
app.get('/qrcode', (req, res) => {
  res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>QR Code</title><script src="https://cdn.tailwindcss.com"></script><meta http-equiv="refresh" content="5"></head><body class="bg-slate-50 min-h-screen flex items-center justify-center p-4"><div class="bg-white border rounded-3xl p-8 max-w-sm w-full text-center shadow-sm space-y-4"><h1 class="text-xl font-bold">ASSISTENTE ER</h1><div class="p-3 bg-slate-50 border rounded-2xl text-xs font-semibold text-blue-600">${connectionStatus}</div>${lastQrDataUrl ? `<img src="${lastQrDataUrl}" class="w-64 h-64 mx-auto rounded-xl border p-2" />` : '<p class="text-xs text-slate-400 py-8">WhatsApp Conectado com Sucesso!</p>'}</div></body></html>`);
});
app.use(express.static(path.join(__dirname)));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.listen(PORT, () => console.log(`[ASSISTENTE ER] Rodando na porta ${PORT}`));
