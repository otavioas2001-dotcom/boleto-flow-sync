const fs = require('fs');
const { finalizarRodada, problemasDaRodada, registrarMotivoNoActions, carregarEnv } = require('./sincronizar');

// Junta os relatorios das partes paralelas (sincronizar.js --parte=N/M --sem-final),
// dispara os lembretes UMA vez e manda um relatorio unico pro painel.
// Roda mesmo se alguma parte estourou o tempo: aproveita o que ela gravou ate parar.
// Uso: node servidor/finalizar.js .env.joao <total de partes> relatorio-1.json relatorio-2.json ...
async function main() {
  const [nomeArquivoEnv, totalTxt, ...arquivos] = process.argv.slice(2);
  const totalPartes = Number(totalTxt);
  const env = carregarEnv(nomeArquivoEnv);

  const partes = arquivos.filter(a => fs.existsSync(a)).map(a => JSON.parse(fs.readFileSync(a, 'utf8')));
  const relatorio = {
    empresas: partes.flatMap(p => p.empresas || []),
    clientes: partes.flatMap(p => p.clientes || []),
    iniciadoEm: partes.map(p => p.iniciadoEm).sort()[0] || new Date().toISOString(),
    carteiraTotal: partes.reduce((s, p) => s + (p.carteiraTotal || 0), 0),
    pulados: {},
  };
  for (const p of partes) {
    for (const [motivo, n] of Object.entries(p.pulados || {})) relatorio.pulados[motivo] = (relatorio.pulados[motivo] || 0) + n;
  }

  const incompletas = partes.filter(p => !p.finalizadoEm).length + Math.max(0, totalPartes - partes.length);
  const erroCarteira = partes.find(p => p.erroCarteira)?.erroCarteira;
  console.log(`Partes recebidas: ${partes.length}/${totalPartes} (${incompletas} incompleta(s)); verificados: ${relatorio.empresas.length} empresas + ${relatorio.clientes.length} clientes; pulados: ${JSON.stringify(relatorio.pulados)}`);

  // Os lembretes saem mesmo com parte incompleta: melhor avisar quem ja foi verificado
  // do que ficar dias sem lembrete nenhum (foi o que aconteceu de 19 a 23/11/2026).
  await finalizarRodada(env, relatorio);

  const problemas = problemasDaRodada(relatorio);
  if (erroCarteira) problemas.unshift(`nao conseguiu baixar a carteira: ${erroCarteira}`);
  if (incompletas) problemas.push(`${incompletas} de ${totalPartes} parte(s) nao terminaram (tempo limite ou erro) — o resto da carteira foi verificado e os lembretes sairam`);
  if (problemas.length) {
    console.error('\nRodada com problema:\n- ' + problemas.join('\n- '));
    registrarMotivoNoActions(problemas.join('; '));
    process.exit(1);
  }
}

main().catch(e => {
  console.error('Falha ao finalizar:', e);
  registrarMotivoNoActions(`o fechamento da rodada falhou: ${e.message}`);
  process.exit(1);
});
