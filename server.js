const express = require('express');
const path = require('path');
const webpush = require('web-push');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '1mb' }));

const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://er-gestao.onrender.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
}

app.get('/health', (req, res) => res.status(200).json({ status: 'ok', servico: 'ER GESTAO', uptime_segundos: Math.floor(process.uptime()) }));
app.get('/api/push/public-key', (req, res) => {
  if (!process.env.VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'Chave VAPID não configurada.' });
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

async function autenticar(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'Sessão não informada.' });
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) return res.status(401).json({ error: 'Sessão inválida.' });
    req.user = data.user;
    next();
  } catch (e) { res.status(401).json({ error: 'Não foi possível validar a sessão.' }); }
}

app.post('/api/push/subscribe', autenticar, async (req, res) => {
  try {
    const { subscription, ambiente } = req.body || {};
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) return res.status(400).json({ error: 'Inscrição push incompleta.' });
    if (!['empresa', 'cs_locacoes'].includes(ambiente)) return res.status(400).json({ error: 'Empresa inválida.' });
    const { error } = await supabaseAdmin.from('push_subscriptions').upsert({
      user_id: req.user.id, ambiente, endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh, auth: subscription.keys.auth
    }, { onConflict: 'endpoint,ambiente' });
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Erro ao salvar inscrição push.' }); }
});

app.post('/api/push/test', autenticar, async (req, res) => {
  try {
    const { ambiente } = req.body || {};
    if (!['empresa', 'cs_locacoes'].includes(ambiente)) return res.status(400).json({ error: 'Empresa inválida.' });
    const { data, error } = await supabaseAdmin.from('push_subscriptions').select('endpoint,p256dh,auth').eq('user_id', req.user.id).eq('ambiente', ambiente);
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ error: 'Nenhum aparelho inscrito para esta empresa.' });
    const payload = JSON.stringify({ title: 'ER GESTÃO', body: 'As notificações estão funcionando!', url: '/' });
    const results = await Promise.allSettled(data.map(s => webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload)));
    const sent = results.filter(x => x.status === 'fulfilled').length;
    if (!sent) return res.status(502).json({ error: 'Não foi possível enviar a notificação.' });
    res.json({ ok: true, sent });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Erro ao enviar notificação de teste.' }); }
});

app.use(express.static(path.join(__dirname)));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.listen(PORT, () => console.log(`[ER GESTAO] Servidor rodando na porta ${PORT}`));
