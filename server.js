const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// No Railway, o volume anexado informa o próprio caminho; ele tem prioridade para os dados nunca irem
// parar no disco temporário do container (que é apagado a cada deploy).
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const FOTOS_DIR = path.join(__dirname, 'public', 'fotos');
const ENSAIO_DIR = path.join(__dirname, 'public', 'ensaio');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'formatura2027';

if (!process.env.ADMIN_PASSWORD) {
  console.warn('⚠️  ADMIN_PASSWORD não definida — usando a senha padrão "formatura2027". Defina uma em produção!');
}

if (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn('⚠️  Rodando no Railway SEM volume anexado: presenças e recados serão apagados a cada deploy!');
}

// ---------- "Banco" em arquivo JSON ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
console.log(`💾 Dados em ${DB_FILE}`);

function loadDb() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return { presencas: db.presencas || [], recados: db.recados || [], gastos: db.gastos || [] };
  } catch {
    return { presencas: [], recados: [], gastos: [] };
  }
}

let db = loadDb();

function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- Helpers ----------
const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const cleanText = (v, max) => String(v ?? '').trim().replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').slice(0, max);

// Limite simples por IP para evitar spam
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = req.ip + req.path;
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      return res.status(429).json({ erro: 'Muitas tentativas. Tente de novo em alguns minutos.' });
    }
    list.push(now);
    hits.set(key, list);
    next();
  };
}

function requireAdmin(req, res, next) {
  const senha = req.get('x-admin-password') || req.query.senha || '';
  const a = Buffer.from(String(senha));
  const b = Buffer.from(ADMIN_PASSWORD);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  res.status(401).json({ erro: 'Senha incorreta.' });
}

function resumo() {
  const confirmados = db.presencas.filter((p) => p.colacao || p.festa);
  const pessoas = (p) => 1 + p.acompanhantes;
  return {
    confirmacoes: confirmados.length,
    colacao: confirmados.filter((p) => p.colacao).reduce((s, p) => s + pessoas(p), 0),
    festa: confirmados.filter((p) => p.festa).reduce((s, p) => s + pessoas(p), 0),
    vegetarianos: confirmados.filter((p) => p.festa && p.vegetariano).length,
  };
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
// Fotos do ensaio não mudam depois de geradas: o navegador pode guardar por bastante tempo
app.use('/ensaio', express.static(ENSAIO_DIR, {
  maxAge: '30d',
  setHeaders: (res, f) => {
    if (f.endsWith('.json')) res.setHeader('Cache-Control', 'no-cache');
    if (f.endsWith('.avif')) res.setHeader('Content-Type', 'image/avif'); // o Express 4 não conhece a extensão
  },
}));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// Confirmação de presença
app.post('/api/presencas', rateLimit(8, 10 * 60 * 1000), (req, res) => {
  const nome = clean(req.body.nome, 80);
  const contato = clean(req.body.contato, 120);
  const colacao = Boolean(req.body.colacao);
  const festa = Boolean(req.body.festa);
  const acompanhantes = Math.max(0, Math.min(2, parseInt(req.body.acompanhantes, 10) || 0));
  const vegetariano = Boolean(req.body.vegetariano);
  const mensagem = cleanText(req.body.mensagem, 500);

  if (nome.length < 2) return res.status(400).json({ erro: 'Informe seu nome.' });
  if (req.body.site) return res.status(201).json({ ok: true }); // honeypot anti-robô

  // Se a mesma pessoa confirmar de novo, atualiza em vez de duplicar
  const chave = nome.toLowerCase();
  const existente = db.presencas.find((p) => p.nome.toLowerCase() === chave);
  const registro = { nome, contato, colacao, festa, acompanhantes, vegetariano, mensagem, atualizadoEm: new Date().toISOString() };

  if (existente) {
    Object.assign(existente, registro);
  } else {
    db.presencas.push({ id: crypto.randomUUID(), criadoEm: registro.atualizadoEm, ...registro });
  }
  saveDb();
  res.status(201).json({ ok: true, atualizado: Boolean(existente) });
});

// Mural de recados
app.get('/api/recados', (req, res) => {
  const recados = db.recados
    .filter((r) => !r.oculto && !r.pendente)
    .map(({ id, nome, texto, criadoEm }) => ({ id, nome, texto, criadoEm }))
    .reverse();
  res.json(recados);
});

app.post('/api/recados', rateLimit(5, 10 * 60 * 1000), (req, res) => {
  const nome = clean(req.body.nome, 60);
  const texto = cleanText(req.body.texto, 600);
  if (req.body.site) return res.status(201).json({ ok: true });
  if (nome.length < 2) return res.status(400).json({ erro: 'Informe seu nome.' });
  if (texto.length < 2) return res.status(400).json({ erro: 'Escreva um recado.' });

  // Recados novos só aparecem no mural depois de aprovados no painel
  db.recados.push({ id: crypto.randomUUID(), nome, texto, criadoEm: new Date().toISOString(), oculto: false, pendente: true });
  saveDb();
  res.status(201).json({ ok: true });
});

// Galeria: lista as imagens e vídeos de public/fotos (ordem alfabética)
app.get('/api/fotos', (req, res) => {
  let arquivos = [];
  try {
    arquivos = fs
      .readdirSync(FOTOS_DIR)
      .filter((f) => /\.(jpe?g|png|webp|gif|avif|mp4|webm)$/i.test(f))
      .sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  } catch {}
  // Imagem com o mesmo nome de um vídeo vira a capa dele (e não aparece sozinha)
  const ehVideo = (f) => /\.(mp4|webm)$/i.test(f);
  const nome = (f) => path.parse(f).name;
  const capas = new Map(
    arquivos.filter((f) => !ehVideo(f) && arquivos.some((v) => ehVideo(v) && nome(v) === nome(f))).map((f) => [nome(f), f])
  );
  res.json(
    arquivos.filter((f) => ehVideo(f) || !capas.has(nome(f))).map((f) => ({
      src: '/fotos/' + encodeURIComponent(f),
      video: ehVideo(f),
      capa: ehVideo(f) && capas.has(nome(f)) ? '/fotos/' + encodeURIComponent(capas.get(nome(f))) : undefined,
      legenda: path.parse(f).name.replace(/^\d+[-_ ]*/, '').replace(/[-_]+/g, ' '),
    }))
  );
});

// Ensaio: lista gerada por "npm run ensaio" + se há original em alta para baixar
app.get('/api/ensaio', (req, res) => {
  let fotos = [];
  try {
    fotos = JSON.parse(fs.readFileSync(path.join(ENSAIO_DIR, 'fotos.json'), 'utf8'));
  } catch {}
  res.json(fotos.map((f) => ({ ...f, original: fs.existsSync(path.join(ENSAIO_DIR, 'originais', f.id + '.jpg')) })));
});

// ---------- Admin ----------
app.get('/api/admin/presencas', requireAdmin, (req, res) => res.json({ resumo: resumo(), presencas: db.presencas }));

app.get('/api/admin/presencas.csv', requireAdmin, (req, res) => {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const linhas = [
    ['Nome', 'Contato', 'Vai à festa', 'Acompanhantes', 'Cardápio', 'Mensagem', 'Confirmado em'].map(esc).join(';'),
    ...db.presencas.map((p) =>
      [p.nome, p.contato, p.festa ? 'Sim' : 'Não', p.acompanhantes, p.vegetariano ? 'Vegetariano' : 'Normal', p.mensagem, p.atualizadoEm]
        .map(esc)
        .join(';')
    ),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lista-de-presenca.csv"');
  res.send('﻿' + linhas.join('\n'));
});

app.delete('/api/admin/presencas/:id', requireAdmin, (req, res) => {
  db.presencas = db.presencas.filter((p) => p.id !== req.params.id);
  saveDb();
  res.json({ ok: true });
});

app.get('/api/admin/recados', requireAdmin, (req, res) => res.json([...db.recados].reverse()));

app.patch('/api/admin/recados/:id', requireAdmin, (req, res) => {
  const recado = db.recados.find((r) => r.id === req.params.id);
  if (!recado) return res.status(404).json({ erro: 'Recado não encontrado.' });
  if ('oculto' in req.body) recado.oculto = Boolean(req.body.oculto);
  if ('pendente' in req.body) recado.pendente = Boolean(req.body.pendente);
  saveDb();
  res.json(recado);
});

app.delete('/api/admin/recados/:id', requireAdmin, (req, res) => {
  db.recados = db.recados.filter((r) => r.id !== req.params.id);
  saveDb();
  res.json({ ok: true });
});

// Gastos da festa: checklist do que contratar. Valores em centavos para a soma não errar;
// "por pessoa" multiplica pelas pessoas informadas ou, se ficar vazio, pelas confirmadas na festa.
function lerGasto(body, g = {}) {
  if ('nome' in body) g.nome = clean(body.nome, 80);
  if ('tipo' in body) g.tipo = body.tipo === 'pessoa' ? 'pessoa' : 'fixo';
  if ('centavos' in body) g.centavos = Math.max(0, Math.min(1e10, Math.round(Number(body.centavos)) || 0));
  if ('pessoas' in body) {
    const n = parseInt(body.pessoas, 10);
    g.pessoas = n > 0 ? Math.min(n, 5000) : null;
  }
  if ('obs' in body) g.obs = clean(body.obs, 200);
  if ('contratado' in body) g.contratado = Boolean(body.contratado);
  if ('pago' in body) g.pago = Boolean(body.pago);
  return g;
}

app.get('/api/admin/gastos', requireAdmin, (req, res) => res.json({ pessoasFesta: resumo().festa, gastos: db.gastos }));

app.post('/api/admin/gastos', requireAdmin, (req, res) => {
  const g = lerGasto(req.body, { tipo: 'fixo', centavos: 0, pessoas: null, obs: '', contratado: false, pago: false });
  if (!g.nome || g.nome.length < 2) return res.status(400).json({ erro: 'Informe o item.' });
  db.gastos.push({ id: crypto.randomUUID(), criadoEm: new Date().toISOString(), ...g });
  saveDb();
  res.status(201).json(g);
});

app.patch('/api/admin/gastos/:id', requireAdmin, (req, res) => {
  const gasto = db.gastos.find((g) => g.id === req.params.id);
  if (!gasto) return res.status(404).json({ erro: 'Item não encontrado.' });
  const novo = lerGasto(req.body, { ...gasto });
  if (!novo.nome || novo.nome.length < 2) return res.status(400).json({ erro: 'Informe o item.' });
  Object.assign(gasto, novo);
  saveDb();
  res.json(gasto);
});

app.delete('/api/admin/gastos/:id', requireAdmin, (req, res) => {
  db.gastos = db.gastos.filter((g) => g.id !== req.params.id);
  saveDb();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`🎓 Site da formatura rodando em http://localhost:${PORT}`);
  console.log(`   Painel da lista de presença: http://localhost:${PORT}/admin`);
});
