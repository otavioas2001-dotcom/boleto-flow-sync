const fs = require('fs');
const path = require('path');
const { buscarFaturasPJ } = require('../lib/pj');
const { buscarFaturasPJLegado } = require('../lib/pj-legado');
const { buscarFaturasPF } = require('../lib/pf');

// Portal novo exige CNPJ valido (dv correto). Empresas cadastradas por CAEPF
// (pessoa fisica com atividade economica) tem o mesmo tamanho de CNPJ mas
// nao passam nesse digito verificador — pra essas o portal novo rejeita de cara
// com "CNPJ invalido", entao usamos o portal antigo (codigo + senha).
function validaDigitoVerificadorCNPJ(cnpj) {
  const d = (cnpj || '').replace(/\D/g, '');
  if (d.length !== 14) return false;
  const calc = (base, pesos) => {
    let soma = 0;
    for (let i = 0; i < pesos.length; i++) soma += parseInt(base[i], 10) * pesos[i];
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  const d1 = calc(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calc(d.slice(0, 12) + d1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${d1}${d2}` === d.slice(12);
}

// Desde 03/12/2026 o portal novo (minhasfaturas) pede captcha de imagem, que o robo nao
// resolve. O portal antigo (codigo + senha) segue sem captcha, entao quem tem senha vai
// por ele; o portal novo fica so pra empresa sem senha e pra capital (NotreDame, que
// nao esta no portal antigo da Hapvida).
async function buscarFaturasEmpresa(empresa) {
  if (empresa.senha && !/^ndi-/.test(empresa.slug || '')) {
    return buscarFaturasPJLegado(empresa);
  }
  if (empresa.cnpj && validaDigitoVerificadorCNPJ(empresa.cnpj)) {
    return buscarFaturasPJ({ cnpj: empresa.cnpj, codigo: empresa.codigo, slug: empresa.slug });
  }
  return { ok: false, erro: empresa.cnpj ? 'cnpj_invalido_e_sem_senha_legado' : 'faltam_credenciais' };
}

function carregarEnv(nomeArquivo) {
  const envPath = path.join(__dirname, '..', nomeArquivo || '.env');
  if (!fs.existsSync(envPath)) return {};
  const raw = fs.readFileSync(envPath, 'utf8');
  const env = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}

// Fonte da carteira: por padrao o endpoint do dashboard (GET /api/public/portfolio),
// que devolve empresas/clientes com id (uuid) do banco e a senha ja descriptografada.
// Sem PORTFOLIO_URL configurada, cai pro carteira.json local (so serve pra teste manual —
// sem id do dashboard nao da pra mandar o resultado pro ingest-invoices).
// Em 24/10 (HTTP 401 — o endpoint responde 401 tambem quando a consulta do token
// falha no banco) e 25/10 (fetch failed) o servidor oscilou bem na hora e a rodada
// do Joao inteira se perdeu. Tenta 4 vezes, com 2 min entre as tentativas.
async function buscarCarteiraComRetentativa(env, tentativas = 4, esperaMs = 120000) {
  let ultimoErro;
  for (let i = 1; i <= tentativas; i++) {
    try {
      const resp = await fetch(env.PORTFOLIO_URL, {
        headers: { 'x-ingest-token': env.INGEST_TOKEN },
        signal: AbortSignal.timeout(120000),
      });
      if (resp.ok) return await resp.json();
      ultimoErro = new Error(`Falha ao buscar carteira remota: HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
    } catch (e) {
      ultimoErro = new Error(`Falha ao buscar carteira remota: ${e.message}`);
    }
    console.log(`[carteira] tentativa ${i}/${tentativas} falhou — ${ultimoErro.message}`);
    if (i < tentativas) await new Promise(r => setTimeout(r, esperaMs));
  }
  throw ultimoErro;
}

async function carregarCarteiraRemota(env) {
  const dados = await buscarCarteiraComRetentativa(env);

  // accessType 'none' = capital + CAEPF: nao existe portal de boleto pra elas, o
  // Boleto Flow so manda lembrete recorrente pelo dia do vencimento. Tentar o portal
  // so gerava pendencia falsa ("precisa de senha") na aba Verificacoes.
  const agenda = c => ({
    entrouEm: c.enteredAt || null,
    proximoVencimentoAberto: c.nextOpenDueDate || null,
    abertoVistoEm: c.openLastSeenAt || null,
  });

  const empresas = (dados.companies || []).filter(c => c.accessType !== 'none').map(c => ({
    dashboardId: c.id,
    codigo: c.companyCode,
    cnpj: c.document || undefined,
    senha: c.password || undefined,
    slug: c.portalSlug || undefined,
    usuario: '',
    ...agenda(c),
  }));

  // PF sem codigo do usuario (ex.: carteira da Livy, onde o cadastro so traz o CPF)
  // tambem vem como 'none': o lembrete sai pelo dia do vencimento, o portal so diria
  // "Nao encontramos uma fatura" (77 falhas falsas na rodada de 02/12/2026).
  const clientes = (dados.clients || []).filter(c => c.accessType !== 'none').map(c => ({
    dashboardId: c.id,
    cpf: c.cpf,
    carteirinha: c.cardNumber,
    slug: c.portalSlug || undefined,
    team: c.team || undefined,
    ...agenda(c),
  }));

  return { empresas, clientes };
}

// Quem nao precisa ser visto hoje (regra combinada com o Otavio em 24/11/2026):
// - Entrou ha menos de 10 dias: o 1o boleto vence no minimo 30 dias depois da entrada,
//   entao nao tem o que achar ainda.
// - Ja tem boleto em aberto que vence daqui a mais de 5 dias: so confere de 3 em 3 dias
//   (o pagamento leva ~3 dias uteis pra compensar, olhar todo dia nao adianta).
//   Perto do vencimento ou vencido volta a olhar todo dia, pra dar baixa logo e nao
//   mandar lembrete pra quem ja pagou.
// Sem os campos (painel antigo), verifica todo mundo como antes.
const DIAS_CARENCIA_ENTRADA = 10;
const HORAS_ENTRE_CHECAGENS_COM_BOLETO = 60; // rodada ~diaria: pula 2 dias, olha no 3o
const DIAS_PERTO_DO_VENCIMENTO = 5;
const DIA_MS = 24 * 60 * 60 * 1000;

function motivoParaPular(alvo, agora = Date.now()) {
  if (alvo.entrouEm) {
    const entrada = Date.parse(alvo.entrouEm);
    if (entrada && agora - entrada < DIAS_CARENCIA_ENTRADA * DIA_MS) return 'entrada_recente';
  }
  if (alvo.proximoVencimentoAberto && alvo.abertoVistoEm) {
    const vencimento = Date.parse(`${alvo.proximoVencimentoAberto}T12:00:00-03:00`);
    const vistoEm = Date.parse(alvo.abertoVistoEm);
    const vencimentoLonge = vencimento - agora > DIAS_PERTO_DO_VENCIMENTO * DIA_MS;
    const vistoRecente = agora - vistoEm < HORAS_ENTRE_CHECAGENS_COM_BOLETO * 60 * 60 * 1000;
    if (vencimentoLonge && vistoRecente) return 'boleto_aberto_visto_recente';
  }
  return null;
}

// Divide a carteira em partes pra rodar em paralelo no GitHub (--parte=2/3). A ordem
// vem do painel (por nome), entao a mesma empresa cai sempre na mesma parte.
function filtrarParte(lista, parte, offset = 0) {
  if (!parte) return lista;
  return lista.filter((_, i) => (i + offset) % parte.total === parte.numero - 1);
}

function carregarCarteiraLocal() {
  const arquivo = path.join(__dirname, '..', 'carteira.json');
  if (!fs.existsSync(arquivo)) {
    throw new Error('carteira.json nao encontrado — copie carteira.exemplo.json e preencha com dados reais (esse arquivo nao vai pro git). Ou configure PORTFOLIO_URL/INGEST_TOKEN no .env pra usar o dashboard como fonte.');
  }
  return JSON.parse(fs.readFileSync(arquivo, 'utf8'));
}

async function carregarCarteira(env) {
  if (env.PORTFOLIO_URL && env.INGEST_TOKEN) {
    return carregarCarteiraRemota(env);
  }
  return carregarCarteiraLocal();
}

// Contrato real de POST /api/public/ingest-invoices: { targetType, targetId (uuid), invoices[] }.
// So da pra chamar quando a fatura veio de uma entidade com id do dashboard (modo remoto).
async function enviarParaIngest({ env, targetType, targetId, faturas }) {
  if (!env.INGEST_URL || !env.INGEST_TOKEN) {
    return { enviado: false, motivo: 'INGEST_URL/INGEST_TOKEN nao configurados no .env — resultado so ficou local' };
  }
  if (!targetId) {
    return { enviado: false, motivo: 'sem id do dashboard (carteira.json local nao tem uuid) — rode via PORTFOLIO_URL pra ingerir de verdade' };
  }

  const payload = {
    targetType,
    targetId,
    invoices: faturas.map(f => ({
      externalId: f.id,
      referenceMonth: (f.reference_month || '').replace('/', '-'),
      dueDate: f.due_date,
      amountCents: f.amount_cents,
      barcode: f.barcode || undefined,
      category: f.category || undefined,
      pdfBase64: f.pdfBuffer ? f.pdfBuffer.toString('base64') : undefined,
    })),
  };

  const resp = await fetch(env.INGEST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-ingest-token': env.INGEST_TOKEN,
    },
    body: JSON.stringify(payload),
  });

  const corpo = await resp.json().catch(() => null);
  if (!resp.ok) {
    return { enviado: false, motivo: `HTTP ${resp.status}: ${JSON.stringify(corpo)}` };
  }
  return { enviado: true, resultado: corpo };
}

async function dispararLembretes(env) {
  // carteira nova: o robo ja verifica os boletos, mas os lembretes so comecam na data combinada (LEMBRETES_A_PARTIR=AAAA-MM-DD, horario de Brasilia)
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  if (env.LEMBRETES_A_PARTIR && hoje < env.LEMBRETES_A_PARTIR) {
    return { enviado: false, motivo: `lembretes so a partir de ${env.LEMBRETES_A_PARTIR}` };
  }
  if (!env.INGEST_URL || !env.INGEST_TOKEN) {
    return { enviado: false, motivo: 'INGEST_URL/INGEST_TOKEN nao configurados' };
  }
  const baseUrl = env.INGEST_URL.replace(/\/api\/public\/.*$/, '');
  try {
    const resp = await fetch(`${baseUrl}/api/public/send-reminder-emails`, {
      method: 'POST',
      headers: { 'x-ingest-token': env.INGEST_TOKEN },
    });
    const corpo = await resp.json().catch(() => null);
    return { enviado: resp.ok, http: resp.status, resultado: corpo };
  } catch (e) {
    return { enviado: false, motivo: e.message };
  }
}

// Traduz o erro cru do scraper pro codigo de motivo que a aba Historico →
// Verificacoes do Boleto Flow sabe explicar pro cliente (src/lib/sync-reasons.ts).
function classificarErro(erro) {
  const msg = String(erro || '');
  if (/error status for invoice listing/i.test(msg)) return 'portal_nao_encontrou';
  if (msg === 'cnpj_invalido_e_sem_senha_legado') return 'falta_senha_portal_antigo';
  if (msg === 'faltam_credenciais') return 'faltam_dados_acesso';
  if (msg === 'login_falhou') return 'login_recusado';
  if (msg === 'api_nao_capturada' || /timeout|net::|navigation|reading 'fill'|Target (page|closed)/i.test(msg)) return 'portal_instavel';
  return 'nao_verificado';
}

// POST /api/public/report-sync: 1 relatorio por rodada, com os totais e so as
// pendencias (o que deu certo ja aparece nas faturas, nao precisa listar).
async function enviarRelatorio(env, relatorio, fatalError) {
  if (!env.INGEST_URL || !env.INGEST_TOKEN) return { enviado: false, motivo: 'INGEST_URL/INGEST_TOKEN nao configurados' };
  const baseUrl = env.INGEST_URL.replace(/\/api\/public\/.*$/, '');
  const todos = [...relatorio.empresas, ...relatorio.clientes];
  const payload = {
    startedAt: relatorio.iniciadoEm,
    finishedAt: new Date().toISOString(),
    fatalError: fatalError || null,
    totals: {
      companiesChecked: relatorio.empresas.length,
      clientsChecked: relatorio.clientes.length,
      ok: todos.filter(r => r.ok).length,
      newInvoices: todos.reduce((soma, r) => soma + ((r.newInvoices ?? r.envio?.resultado?.newInvoices) || 0), 0),
    },
    items: todos.filter(r => !r.ok).map(r => ({
      targetType: r.targetType,
      targetId: r.targetId || null,
      reasonCode: r.motivo,
      detail: String(r.erro || '').slice(0, 5000),
    })),
  };
  try {
    const resp = await fetch(`${baseUrl}/api/public/report-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ingest-token': env.INGEST_TOKEN },
      body: JSON.stringify(payload),
    });
    const corpo = await resp.json().catch(() => null);
    return { enviado: resp.ok, http: resp.status, resultado: corpo };
  } catch (e) {
    return { enviado: false, motivo: e.message };
  }
}

// Registra o resultado de 1 empresa/cliente no relatorio. Erro do portal ou
// falha ao gravar no ingest viram pendencia (ok: false) com codigo de motivo.
function registrar(lista, base, { erro, faturas, envio }) {
  if (erro) {
    lista.push({ ...base, ok: false, erro, motivo: classificarErro(erro) });
  } else if (envio && !envio.enviado && base.targetId) {
    lista.push({ ...base, ok: false, faturas, envio, erro: envio.motivo, motivo: 'erro_ao_salvar' });
  } else {
    lista.push({ ...base, ok: true, faturas, envio });
  }
}

// Grava o relatorio parcial em disco depois de cada verificacao. Se o GitHub cortar a
// parte no tempo limite, o job de finalizar ainda aproveita o que ja foi feito.
function salvarParcial(arquivo, relatorio) {
  if (!arquivo) return;
  const enxuto = {
    ...relatorio,
    empresas: relatorio.empresas.map(({ faturas, envio, ...r }) => ({ ...r, newInvoices: envio?.resultado?.newInvoices || 0 })),
    clientes: relatorio.clientes.map(({ faturas, envio, ...r }) => ({ ...r, newInvoices: envio?.resultado?.newInvoices || 0 })),
  };
  fs.writeFileSync(arquivo, JSON.stringify(enxuto));
}

const BARRADO_PELO_PORTAL = /muitas tentativas/i;
const ESPERA_APOS_BLOQUEIO_MS = 20000;
const ESPERA_REPASSADA_MS = 60000;
const esperar = ms => new Promise(r => setTimeout(r, ms));

function falhaPassageira(lista, targetId) {
  const r = lista.find(x => x.targetId === targetId);
  return !!r && !r.ok && (r.motivo === 'portal_instavel' || r.motivo === 'erro_ao_salvar'
    || BARRADO_PELO_PORTAL.test(r.erro) || /indispon/i.test(r.erro));
}

async function sincronizarTudo(nomeArquivoEnv, opcoes = {}) {
  const { parte = null, semFinal = false, arquivoRelatorio = null } = opcoes;
  const env = carregarEnv(nomeArquivoEnv);
  const relatorio = { empresas: [], clientes: [], pulados: {}, iniciadoEm: new Date().toISOString() };

  let carteira;
  try {
    carteira = await carregarCarteira(env);
  } catch (e) {
    // Sem carteira nao da pra verificar ninguem — avisa o painel que a rodada falhou inteira.
    relatorio.erroCarteira = e.message;
    salvarParcial(arquivoRelatorio, relatorio);
    if (!semFinal) relatorio.relatorioPainel = await enviarRelatorio(env, relatorio, e.message);
    throw e;
  }

  const empresasDaParte = filtrarParte(carteira.empresas || [], parte);
  const clientesDaParte = filtrarParte(carteira.clientes || [], parte, (carteira.empresas || []).length);
  relatorio.carteiraTotal = empresasDaParte.length + clientesDaParte.length;
  const pular = alvo => {
    const motivo = motivoParaPular(alvo);
    if (motivo) relatorio.pulados[motivo] = (relatorio.pulados[motivo] || 0) + 1;
    return !!motivo;
  };
  const empresas = empresasDaParte.filter(e => !pular(e));
  const clientes = clientesDaParte.filter(c => !pular(c));
  console.log(`Carteira${parte ? ` (parte ${parte.numero}/${parte.total})` : ''}: ${empresas.length} empresas e ${clientes.length} clientes pra verificar hoje; pulados: ${JSON.stringify(relatorio.pulados)}`);
  salvarParcial(arquivoRelatorio, relatorio);

  const verificar = async (tipo, alvo) => {
    const pj = tipo === 'PJ';
    const lista = pj ? relatorio.empresas : relatorio.clientes;
    const nome = pj ? alvo.codigo : alvo.cpf;
    const targetType = pj ? 'company' : 'client';
    const base = pj
      ? { codigo: alvo.codigo, targetType, targetId: alvo.dashboardId }
      : { cpf: alvo.cpf, targetType, targetId: alvo.dashboardId };
    salvarParcial(arquivoRelatorio, relatorio);
    console.log(`[${tipo}] verificando ${nome}...`);
    try {
      const resultado = pj ? await buscarFaturasEmpresa(alvo) : await buscarFaturasPF(alvo);
      if (!resultado.ok) {
        console.log(`[${tipo}] ${nome}: erro — ${resultado.erro}`);
        registrar(lista, base, { erro: resultado.erro });
        // "Muitas tentativas" = o portal esta barrando por excesso de acesso: respira antes do proximo
        if (BARRADO_PELO_PORTAL.test(resultado.erro)) await esperar(ESPERA_APOS_BLOQUEIO_MS);
        return;
      }
      console.log(`[${tipo}] ${nome}: ${resultado.faturas.length} fatura(s)`);
      const envio = await enviarParaIngest({ env, targetType, targetId: alvo.dashboardId, faturas: resultado.faturas });
      registrar(lista, base, { faturas: resultado.faturas.length, envio });
    } catch (e) {
      console.log(`[${tipo}] ${nome}: excecao — ${e.message}`);
      registrar(lista, base, { erro: e.message });
    }
  };

  for (const empresa of empresas) await verificar('PJ', empresa);
  for (const cliente of clientes) await verificar('PF', cliente);

  // Repassada: o que falhou por instabilidade (portal fora, "Muitas tentativas", gravacao
  // que deu 500) ganha mais uma chance depois de uma pausa. Em 02/12/2026 as 3 carteiras
  // rodando juntas fizeram o portal barrar dezenas de consultas e todas viraram falha.
  const repassar = [
    ...empresas.filter(e => falhaPassageira(relatorio.empresas, e.dashboardId)).map(e => ['PJ', e]),
    ...clientes.filter(c => falhaPassageira(relatorio.clientes, c.dashboardId)).map(c => ['PF', c]),
  ];
  if (repassar.length) {
    console.log(`\nRepassada: ${repassar.length} verificacao(oes) com falha passageira, tentando de novo em ${ESPERA_REPASSADA_MS / 1000}s...`);
    await esperar(ESPERA_REPASSADA_MS);
    for (const [tipo, alvo] of repassar) {
      const lista = tipo === 'PJ' ? relatorio.empresas : relatorio.clientes;
      lista.splice(lista.findIndex(r => r.targetId === alvo.dashboardId), 1);
      await verificar(tipo, alvo);
    }
  }

  relatorio.finalizadoEm = new Date().toISOString();
  salvarParcial(arquivoRelatorio, relatorio);
  // Rodada dividida em partes: lembretes e relatorio saem uma vez so, no finalizar.js.
  if (semFinal) return relatorio;
  return finalizarRodada(env, relatorio);
}

async function finalizarRodada(env, relatorio) {
  console.log('\nDisparando lembretes de pagamento...');
  relatorio.lembretes = await dispararLembretes(env);
  console.log('Lembretes:', JSON.stringify(relatorio.lembretes));

  console.log('\nEnviando relatorio da verificacao pro painel...');
  relatorio.relatorioPainel = await enviarRelatorio(env, relatorio);
  console.log('Relatorio:', JSON.stringify(relatorio.relatorioPainel));
  return relatorio;
}

// Rodada que "termina" mas veio estranha tambem tem que avisar: lembretes que
// nao sairam, painel sem relatorio, carteira vazia ou muita falha de uma vez.
const LIMITE_FALHAS = 0.2;

function problemasDaRodada(relatorio, { semFinal = false } = {}) {
  const problemas = [];
  const todos = [...relatorio.empresas, ...relatorio.clientes];
  const falhas = todos.filter(r => !r.ok).length;
  // Carteira com gente mas todo mundo pulado (ninguem pra ver hoje) nao e problema.
  if (!relatorio.carteiraTotal) problemas.push('a carteira veio vazia (nenhuma empresa ou cliente pra verificar)');
  if (todos.length >= 10 && falhas / todos.length > LIMITE_FALHAS) {
    problemas.push(`${falhas} de ${todos.length} verificacoes falharam (acima de ${LIMITE_FALHAS * 100}%)`);
  }
  if (semFinal) return problemas;
  if (!relatorio.lembretes?.enviado) {
    problemas.push(`os lembretes de pagamento nao foram disparados (${relatorio.lembretes?.http || relatorio.lembretes?.motivo || 'sem resposta'})`);
  }
  if (!relatorio.relatorioPainel?.enviado) {
    problemas.push(`o relatorio nao chegou no painel (${relatorio.relatorioPainel?.http || relatorio.relatorioPainel?.motivo || 'sem resposta'})`);
  }
  return problemas;
}

// No GitHub Actions, o motivo vira output do job e entra no e-mail de alerta.
function registrarMotivoNoActions(motivo) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `motivo=${motivo.replace(/\r?\n/g, ' ')}\n`);
}

if (require.main === module) {
  // Uso: node servidor/sincronizar.js [.env.joao] [--parte=1/3 --sem-final --relatorio=arquivo.json]
  const args = process.argv.slice(2);
  const nomeArquivoEnv = args.find(a => !a.startsWith('--'));
  const valor = nome => args.find(a => a.startsWith(`--${nome}=`))?.split('=')[1];
  const [numero, total] = (valor('parte') || '').split('/').map(Number);
  const parte = numero && total ? { numero, total } : null;
  const semFinal = args.includes('--sem-final');
  sincronizarTudo(nomeArquivoEnv, { parte, semFinal, arquivoRelatorio: valor('relatorio') })
    .then(relatorio => {
      console.log('\n--- Relatorio ---');
      console.log(JSON.stringify(relatorio, (k, v) => (k === 'pdfBuffer' ? undefined : v), 2));
      const problemas = problemasDaRodada(relatorio, { semFinal });
      if (problemas.length) {
        console.error('\nRodada com problema:\n- ' + problemas.join('\n- '));
        registrarMotivoNoActions(problemas.join('; '));
        process.exit(1);
      }
    })
    .catch(e => {
      console.error('Falha na sincronizacao:', e);
      registrarMotivoNoActions(`a rodada parou no meio: ${e.message}`);
      process.exit(1);
    });
}

module.exports = { sincronizarTudo, finalizarRodada, problemasDaRodada, registrarMotivoNoActions, carregarEnv, motivoParaPular };
