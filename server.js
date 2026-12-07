
const express = require('express');
const path = require('path');
const webpush = require('web-push');
console.log('CHAVES VAPID:', webpush.generateVAPIDKeys());
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// Configuração das notificações
function configurarPush() {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT;

  if (publicKey && privateKey && subject) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    return true;
  }

  return false;
}

// Endpoint de saúde
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    servico: 'ER GESTAO - Servidor Leve',
    timestamp: new Date().toISOString(),
    uptime_segundos: Math.floor(process.uptime())
  });
});

// Teste de envio de notificação
app.post('/api/push/test', async (req, res) => {
  try {
    if (!configurarPush()) {
      return res.status(503).json({
        erro: 'Notificações ainda não configuradas no servidor.'
      });
    }

    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const ambiente = req.body.ambiente;

    if (!token || !['empresa', 'locacao'].includes(ambiente)) {
      return res.status(400).json({ erro: 'Dados inválidos.' });
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !anonKey || !serviceKey) {
      return res.status(503).json({
        erro: 'Supabase ainda não configurado no servidor.'
      });
    }

    // Confirma a identidade do usuário
    const usuarioResposta = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`
      }
    });

    if (!usuarioResposta.ok) {
      return res.status(401).json({ erro: 'Sessão inválida.' });
    }

    const usuario = await usuarioResposta.json();

    // Busca somente as inscrições do usuário e da empresa selecionada
    const consulta = new URL(`${supabaseUrl}/rest/v1/push_subscriptions`);

    consulta.searchParams.set('user_id', `eq.${usuario.id}`);
    consulta.searchParams.set('ambiente', `eq.${ambiente}`);
    consulta.searchParams.set('select', 'endpoint,p256dh,auth');

    const inscricoesResposta = await fetch(consulta, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`
      }
    });

    if (!inscricoesResposta.ok) {
      throw new Error('Não foi possível consultar as inscrições.');
    }

    const inscricoes = await inscricoesResposta.json();

    if (!inscricoes.length) {
      return res.status(404).json({
        erro: 'Nenhum dispositivo cadastrado para receber notificações.'
      });
    }

    const mensagem = JSON.stringify({
      title: 'ER GESTÃO',
      body: 'Notificações ativadas com sucesso!',
      url: '/'
    });

    const resultados = await Promise.allSettled(
      inscricoes.map(inscricao =>
        webpush.sendNotification(
          {
            endpoint: inscricao.endpoint,
            keys: {
              p256dh: inscricao.p256dh,
              auth: inscricao.auth
            }
          },
          mensagem
        )
      )
    );

    const enviados = resultados.filter(r => r.status === 'fulfilled').length;

    res.json({
      sucesso: true,
      enviados,
      total: inscricoes.length
    });

  } catch (erro) {
    console.error('[ER PUSH]', erro);
    res.status(500).json({ erro: 'Falha ao enviar notificação.' });
  }
});

// Serve o aplicativo
app.use(express.static(path.join(__dirname)));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Inicia o servidor
app.listen(PORT, () => {
  console.log(`[ER GESTAO] Servidor rodando na porta ${PORT}`);
});
