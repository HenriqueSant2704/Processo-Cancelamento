// Inicia a tela no navegador: npm run web
//   Local (sem DATABASE_URL): dados no arquivo data/processos.json, sem login, só neste computador.
//   Render (com DATABASE_URL): dados no Neon, com login dos funcionários.
const http = require('node:http');
const config = require('../config');
const { criarApp } = require('./app');
const { criarFonteSgp } = require('../integracoes/sgp');
const { criarArmazenamento } = require('../armazenamento');
const { criarSincronizador } = require('../processos/sincronizador');
const servico = require('../processos/servico');
const { hojeISO } = require('../utils/datas');

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);

async function iniciarServidor({ arquivoDados, modoDemo = false } = {}) {
  const armazenamento = await criarArmazenamento({ arquivoDados, forcarArquivo: modoDemo });
  const { host, porta } = config.web;

  // Segurança (LGPD): nunca abrir para a rede sem login.
  if (!armazenamento.usuarios && !LOCAL.has(host)) {
    throw new Error(`Recusado: HOST=${host} deixaria a tela aberta na rede sem login. Configure DATABASE_URL (Neon) para ter login.`);
  }

  const producao = config.ambiente === 'production';
  const cronograma = config.carregarCronograma();
  const criarSgp = (hoje) => criarFonteSgp(config, hoje, { bancoReal: armazenamento.tipo === 'postgres' });
  const sincronizador = criarSincronizador({
    executar: async (dia) => {
      const r = await servico.sincronizarTudo({ sgp: criarSgp(dia), repositorio: armazenamento.repositorio, cronograma, hoje: dia });
      await avisosPendentes(dia);
      // Avança quem a Jéssica já tocou no SGP (lido nos comentários das ocorrências). Só avança, nunca volta.
      if (!modoDemo && config.sgp.modo === 'api' && config.sgp.posicionarAutomatico) {
        try {
          const lista = await servico.posicionarPeloSgp({ sgp: criarSgp(dia), repositorio: armazenamento.repositorio, cronograma, hoje: dia, aplicar: true });
          const n = lista.filter((x) => x.aplicado).length;
          if (n) console.log(`Clientes avançados pela leitura das ocorrências: ${n}`);
        } catch (erro) {
          console.error(`Leitura das ocorrências para posicionar falhou: ${erro.message}`);
        }
      }
      return r;
    },
    hoje: hojeISO,
    horaInicio: config.sgp.horaSincronizacao,
  });

  // Quem grava comentários nas ocorrências: com o usuário da integração (rota da tela, marca de verdade)
  // ou, sem ele, pela API via OS da ocorrência.
  const comentador = !modoDemo && config.sgp.modo === 'api'
    ? require('../integracoes/sgp/comentador').criarComentador({
      origem: new URL(config.sgp.uraClientesUrl).origin, app: config.sgp.app, token: config.sgp.token,
      usuarioIntegracao: config.sgp.usuarioIntegracao, senhaIntegracao: config.sgp.senhaIntegracao,
    })
    : null;

  // Botão "Criar no SGP": no modo demonstração usa um SGP de mentira; no real, só com SGP_CRIAR_OCORRENCIA=sim.
  let criarOcorrenciaSgp = null;
  if (modoDemo) {
    criarOcorrenciaSgp = async ({ tipoNome }) => ({ protocolo: `DEMO-${Date.now().toString().slice(-6)}`, tipo: tipoNome });
  } else if (config.sgp.modo === 'api' && config.sgp.criarOcorrencia) {
    const { criarApiOcorrencias } = require('../integracoes/sgp/ocorrencias');
    const oc = criarApiOcorrencias({ origem: new URL(config.sgp.uraClientesUrl).origin, app: config.sgp.app, token: config.sgp.token });
    criarOcorrenciaSgp = async ({ contrato, tipoNome, conteudo, usuarioSgp, por }) => {
      const responsavel = config.sgp.responsavelOcorrencia;
      const criada = await oc.criarOcorrencia({
        contrato, tipoNome, conteudo, responsavel,
        metodo: config.sgp.metodoOcorrencia, usuario: usuarioSgp || config.sgp.usuarioOcorrencia, abrirOs: config.sgp.abrirOsJunto,
      });
      try {
        const { htmlComentario } = require('../processos/comentarios');
        const nome = '';
        await comentador.comentar({
          numero: criada.protocolo,
          html: htmlComentario({ tipo: 'aviso', titulo: `Ocorrência aberta pelo sistema (${tipoNome})`, texto: `Esta ocorrência foi aberta pelo sistema de cobrança. Os próximos passos e as notificações ao cliente serão registrados aqui.`, por: por || 'usuário do sistema', data: new Date().toISOString().slice(0, 10) }, { nomeDestinatario: nome }),
          texto: `[Têmis] Ocorrência criada pelo sistema de cobrança por ${por || 'usuário do sistema'}.`,
          marcar: [], // o sistema não marca ninguém sozinho (regra do Miguel)
        });
      } catch (erro) {
        criada.aviso = `A ocorrência foi criada, mas o comentário não: ${erro.message}`;
        console.error(criada.aviso);
      }
      return criada;
    };
    console.log('Criar ocorrência no SGP pelo sistema: LIGADO.');
  }

  // Comentários automáticos na ocorrência do contrato (GRAVA no SGP): SGP_COMENTAR_OCORRENCIA=sim.
  let comentarOcorrenciaSgp = null;
  if (!modoDemo && config.sgp.modo === 'api' && config.sgp.comentarOcorrencia) {
    comentarOcorrenciaSgp = (dados) => comentador.comentar(dados);
    console.log(`Comentários automáticos nas ocorrências do SGP: LIGADO (${comentador.usaLogin ? 'usuário da integração' : 'API, só ocorrências com OS'}).`);
  }

  // Print do aviso anexado na ocorrência (GRAVA no SGP): SGP_ENVIAR_PRINT=sim.
  let anexarOcorrenciaSgp = null;
  if (!modoDemo && config.sgp.modo === 'api' && config.sgp.enviarPrint && comentador.usaLogin) {
    anexarOcorrenciaSgp = (dados) => comentador.anexar({ ...dados, campos: config.sgp.camposAnexo });
    console.log('Print dos avisos anexado nas ocorrências do SGP: LIGADO.');
  }

  // Fila de envios ao SGP: comentários e arquivos ficam guardados no banco e o sistema tenta de novo
  // sozinho a cada 10 minutos (e logo depois de cada ação na tela) até o SGP aceitar.
  const { criarEnviosSgp } = require('../processos/enviosSgp');
  const enviosSgp = criarEnviosSgp({ repositorio: armazenamento.repositorio, comentar: comentarOcorrenciaSgp, anexar: anexarOcorrenciaSgp });
  if (enviosSgp.guarda && (comentarOcorrenciaSgp || anexarOcorrenciaSgp)) {
    setTimeout(() => enviosSgp.processar(), 30 * 1000).unref();
    setInterval(() => enviosSgp.processar(), 10 * 60 * 1000).unref();
    console.log('Envios ao SGP guardados no banco: o que falhar é reenviado sozinho a cada 10 minutos.');
  }
  // Registros de tentativas que se perderam antes da fila existir (SGP recusou o login desde ~27/11/2026):
  // confere uma vez ao iniciar e põe na fila só o que não está em nenhuma ocorrência do contrato.
  const recuperarDesde = (process.env.SGP_RECUPERAR_REGISTROS_DESDE || '2026-11-19').trim();
  if (enviosSgp.guarda && comentarOcorrenciaSgp && /^\d{4}-\d{2}-\d{2}$/.test(recuperarDesde)) {
    setTimeout(async () => {
      try {
        const { recuperarRegistrosPerdidos } = require('../processos/enviosSgp');
        const { htmlComentario, textoComentario } = require('../processos/comentarios');
        const r = await recuperarRegistrosPerdidos({
          processos: await armazenamento.repositorio.listar(),
          repositorio: armazenamento.repositorio,
          comentariosPorContrato: await criarSgp(hojeISO()).ocorrenciasComComentarios(),
          desde: recuperarDesde,
          htmlRegistro: (processo, t) => {
            const evento = { tipo: 'registro', titulo: `Registro: ${t.descricao}`, texto: t.observacao, por: t.concluidaPor || 'sistema', data: String(t.concluidaEm).slice(0, 10) };
            const contexto = { processo, hoje: hojeISO() };
            return { html: htmlComentario(evento, contexto), texto: textoComentario(evento, contexto) };
          },
          enfileirar: (dados) => enviosSgp.comentario(dados),
        });
        if (r.length) console.log(`Registros de tentativas que não tinham chegado ao SGP, colocados na fila: ${r.length} (${r.map((x) => x.tarefaId).join(', ')}).`);
      } catch (erro) {
        console.error(`Recuperação dos registros perdidos falhou (tenta de novo no próximo início): ${erro.message}`);
      }
    }, 90 * 1000).unref();
  }

  // Avisos pendentes na ocorrência (ex.: marcar quem abre a OS de retirada). Só com comentários ligados.
  // Desligado por padrão: o sistema não marca ninguém sozinho (SGP_AVISOS_AUTOMATICOS=sim religa).
  async function avisosPendentes(dia) {
    if (!comentarOcorrenciaSgp || !config.sgp.avisosAutomaticos) return;
    try {
      const n = await servico.enviarAvisosPendentes({
        repositorio: armazenamento.repositorio, cronograma, hoje: dia, comentar: comentarOcorrenciaSgp, destinatarios: { os: config.sgp.responsavelOs }, nomes: config.sgp.nomes,
      });
      if (n) console.log(`Avisos enviados nas ocorrências: ${n}`);
    } catch (erro) {
      console.error(`Avisos nas ocorrências falharam: ${erro.message}`);
    }
  }

  // Feriados do SGP já ao iniciar (a sincronização diária atualiza de novo).
  if (!modoDemo && config.sgp.modo === 'api') {
    Promise.resolve(criarSgp(hojeISO()).listarFeriados())
      .then((datas) => { servico.atualizarFeriados(cronograma, datas); console.log(`Feriados do SGP carregados: ${datas.length}.`); })
      .catch((erro) => console.error(`Não consegui ler os feriados do SGP: ${erro.message}`));
  }

  // Com o SGP real, sincroniza sozinho uma vez por dia (a partir de SGP_HORA_SINCRONIZACAO, padrão 7h).
  if (!modoDemo && config.sgp.modo === 'api' && config.sgp.sincronizacaoAutomatica) {
    sincronizador.iniciarAgenda();
    console.log(`Sincronização automática com o SGP: todo dia a partir das ${config.sgp.horaSincronizacao}h.`);
  }

  // Autorização do supervisor: só faz sentido com comentários ligados (é por eles que o Lucas é perguntado).
  const exigirAutorizacao = Boolean(comentarOcorrenciaSgp && config.sgp.supervisor && config.sgp.exigirAutorizacao);
  // Leitura dos comentários do Lucas nas ocorrências: com o SGP real, sempre (sem SGP_SUPERVISOR, usa "admin").
  const supervisorLeitura = config.sgp.supervisor || 'admin';
  const lerLucas = !modoDemo && config.sgp.modo === 'api';
  let aoAutorizar = null; // definido pela tela (comenta o início da etapa liberada)
  let leituraLucas = { ultima: null, emAndamento: false, ultimaCompleta: 0 };
  let leituraAtual = null;
  async function lerAutorizacoes({ todos = true } = {}) {
    if (leituraAtual) return leituraAtual;
    leituraLucas.emAndamento = true;
    leituraAtual = (async () => {
      try {
        const mudaram = await servico.lerAutorizacoes({
          sgp: criarSgp(hojeISO()), repositorio: armazenamento.repositorio, cronograma, hoje: hojeISO(),
          supervisor: supervisorLeitura, usuarioSistema: config.sgp.usuarioIntegracao, todos,
        });
        if (mudaram.length) console.log(`Respostas de autorização do Lucas lidas no SGP: ${mudaram.length}`);
        if (mudaram.comentarios.length) console.log(`Comentários novos do Lucas: ${mudaram.comentarios.length}`);
        if (mudaram.erros.length) console.error(`Leitura do Lucas: ${mudaram.erros.length} ocorrência(s) com erro. ${mudaram.erros[0]}`);
        if (aoAutorizar) for (const p of mudaram) aoAutorizar(p);
        if (todos) leituraLucas.ultimaCompleta = Date.now();
        leituraLucas.ultima = { em: new Date().toISOString(), ok: true, todos, lidas: mudaram.lidos, respostas: mudaram.length, comentarios: mudaram.comentarios.length, erros: mudaram.erros.length };
      } catch (erro) {
        console.error(`Leitura das autorizações falhou: ${erro.message}`);
        leituraLucas.ultima = { em: new Date().toISOString(), ok: false, todos, erro: erro.message };
      } finally {
        leituraLucas.emAndamento = false;
        leituraAtual = null;
      }
      return leituraLucas.ultima;
    })();
    return leituraAtual;
  }
  if (lerLucas) {
    // A cada 5 minutos lê quem está parado esperando o Lucas; a cada 15, todos os clientes ativos.
    setInterval(() => lerAutorizacoes({ todos: Date.now() - leituraLucas.ultimaCompleta >= 15 * 60 * 1000 }), 5 * 60 * 1000).unref();
    setTimeout(() => lerAutorizacoes({ todos: true }), 60 * 1000).unref();
    console.log(`Comentários do Lucas (${supervisorLeitura}) nas ocorrências: lidos a cada 5 minutos (parados) e 15 minutos (todos).${exigirAutorizacao ? ' Autorização entre etapas: LIGADA.' : ''}`);
  }

  // Regra do Pendente: só com o SGP real (é lá que a Jéssica muda o status da ocorrência).
  const statusOcorrenciaSgp = !modoDemo && config.sgp.modo === 'api' && config.sgp.exigirPendente
    ? (numero) => criarSgp(hojeISO()).statusDaOcorrencia(numero)
    : null;
  if (statusOcorrenciaSgp) console.log('Regra do Pendente: LIGADA (para encerrar a negativação e o cancelamento, a ocorrência precisa estar Pendente).');

  const app = criarApp({
    exigirAutorizacao,
    statusOcorrenciaSgp,
    anexarOcorrenciaSgp,
    enviosSgp,
    printObrigatorio: config.printObrigatorio,
    lerAutorizacoes: lerLucas ? lerAutorizacoes : null,
    statusLeituraLucas: lerLucas ? () => ({ ...leituraLucas }) : null,
    registrarAoAutorizar: (fn) => { aoAutorizar = fn; },
    aposAcao: () => avisosPendentes(hojeISO()),
    criarOcorrenciaSgp,
    comentarOcorrenciaSgp,
    responsavelSgp: config.sgp.responsavelOcorrencia,
    supervisorSgp: config.sgp.supervisor,
    responsavelOsSgp: config.sgp.responsavelOs,
    nomes: config.sgp.nomes,
    repositorio: armazenamento.repositorio,
    usuarios: armazenamento.usuarios,
    cronograma,
    criarSgp,
    sincronizador,
    modoDemo,
    cookieSeguro: producao,
    atrasDeProxy: producao,
  });

  const servidor = http.createServer(app);
  servidor.listen(porta, host, () => {
    const extra = modoDemo ? '  (modo demonstração)' : armazenamento.usuarios ? '  (banco Neon, com login)' : '  (arquivo local, sem login)';
    console.log(`Tela do financeiro: http://localhost:${porta}${extra}`);
  });
  servidor.on('close', () => armazenamento.fechar());
  return servidor;
}

if (require.main === module) {
  iniciarServidor().catch((erro) => {
    console.error(`Erro ao iniciar: ${erro.message}`);
    process.exit(1);
  });
}

module.exports = { iniciarServidor };
