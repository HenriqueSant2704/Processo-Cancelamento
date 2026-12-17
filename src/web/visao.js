// Monta os dados já "mastigados" para a tela: o que fazer hoje, atrasados,
// decisões pendentes, próximos dias e o resumo de cada cliente.
const { diasEntre, adicionarDiasUteis, proximoDiaUtil, ehDiaUtil } = require('../utils/datas');
const { obterEtapa, obterFluxo } = require('../cronograma/motor');
const { bloqueada, vistoPor, NOMES: NOMES_AUTORIZACAO } = require('../processos/autorizacao');
const { adicionarDias } = require('../utils/datas');

const porData = (a, b) => a.data.localeCompare(b.data) || a.id.localeCompare(b.id, undefined, { numeric: true });

// Passos de cada etapa, para a tela "Etapas" (ex.: "2ª mensagem", "Regularizou?").
function passosDaEtapa(etapa) {
  const r = etapa.rotulos || {};
  if (etapa.tipo === 'contatos') {
    return [
      ...Array.from({ length: etapa.tentativas }, (_, i) => ({ id: `msg-${i + 1}`, nome: `${i + 1}ª ${r.tentativa || 'mensagem'}` })),
      { id: 'retorno', nome: 'Aguardando retorno' },
      ...(r.semPromessa ? [] : [{ id: 'promessa', nome: 'Promessa de pagamento' }]),
      { id: 'decisao', nome: r.decisao || 'Regularizou?' },
    ];
  }
  if (etapa.tipo === 'aguardo') return [{ id: 'espera', nome: 'Em espera' }, { id: 'decisao', nome: r.decisao || 'Regularizou?' }];
  return [{ id: 'acoes', nome: 'Ações no SGP' }];
}

function mapaEtapas(cronograma) {
  return cronograma.etapas
    .filter((e) => e.tipo !== 'final')
    .map((e) => ({ id: e.id, nome: e.nome, fase: e.fase, faseIndice: cronograma.fases.indexOf(e.fase), passos: passosDaEtapa(e), responsavel: e.responsavel ? e.responsavel.nome : null }));
}

// Em que passo da etapa atual o processo está.
function passoAtual(processo, etapa, hoje) {
  if (!etapa) return null;
  const daEtapa = processo.tarefas.filter((t) => t.etapa === etapa.id && t.status !== 'cancelada');
  const passos = passosDaEtapa(etapa);
  const pega = (id) => passos.find((p) => p.id === id);
  if (etapa.tipo === 'contatos') {
    const promessa = daEtapa.find((t) => t.promessa && t.status === 'pendente');
    if (promessa) return { ...pega('promessa'), ate: promessa.data };
    const contatos = daEtapa.filter((t) => t.tipo === 'contato');
    const proximo = contatos.findIndex((t) => t.status === 'pendente');
    // Aviso já enviado, esperando o cliente responder.
    if (proximo >= 0 && contatos[proximo].retorno && contatos[proximo].retorno.enviadoEm) return { ...pega('retorno'), aviso: proximo + 1, proximaChecagem: contatos[proximo].retorno.proximaChecagem };
    return proximo >= 0 ? pega(`msg-${proximo + 1}`) : pega('decisao');
  }
  if (etapa.tipo === 'aguardo') {
    const decisao = daEtapa.find((t) => t.tipo === 'decisao' && t.status === 'pendente');
    return decisao && decisao.data <= hoje ? pega('decisao') : { ...pega('espera'), ate: decisao ? decisao.data : null };
  }
  return pega('acoes');
}

// Tarefa de uma etapa de outra pessoa (ex.: "Passo do Miguel" nas tentativas de retirada).
function responsavelDa(cronograma, t) {
  const e = cronograma.etapas.find((x) => x.id === t.etapa);
  return e && e.responsavel ? { responsavel: e.responsavel.nome } : {};
}

// O aviso "sua vez" é desta pessoa? Compara o usuário do SGP ligado ao login e, sem ele, o nome.
// Sem login (modo demonstração) aparece para todos.
function ehDoResponsavel(aviso, quem, sgpLogin) {
  if (!quem && !sgpLogin) return true;
  if (sgpLogin && aviso.sgp) return String(sgpLogin).toLowerCase() === String(aviso.sgp).toLowerCase();
  const primeiro = (t) => String(t || '').trim().split(/\s+/)[0].normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  return Boolean(aviso.nome) && primeiro(quem) === primeiro(aviso.nome);
}

function visaoProcesso(processo, hoje, cronograma) {
  const etapa = processo.etapaAtual ? obterEtapa(cronograma, processo.etapaAtual) : null;
  // Esperando o supervisor: nada da próxima etapa aparece para fazer.
  const parado = processo.status === 'ativo' && bloqueada(processo);
  const pendentes = parado ? [] : processo.tarefas.filter((t) => t.status === 'pendente').sort(porData);
  const aut = processo.autorizacao || null;
  const contatos = processo.tarefas.filter((t) => t.etapa === processo.etapaAtual && t.tipo === 'contato');

  return {
    id: processo.id,
    fluxo: processo.fluxo || 'principal',
    ocorrencia: processo.ocorrencia || null,
    cliente: processo.cliente,
    bloqueadoEm: processo.bloqueadoEm,
    diasBloqueado: diasEntre(processo.bloqueadoEm, hoje),
    iniciadoEm: processo.iniciadoEm,
    status: processo.status,
    resultado: processo.resultado,
    finalizadoEm: processo.finalizadoEm || null,
    financeiro: processo.financeiro || null,
    etapa: etapa ? { id: etapa.id, nome: etapa.nome, fase: etapa.fase, tipo: etapa.tipo, responsavel: etapa.responsavel ? etapa.responsavel.nome : null, rotulos: etapa.rotulos || null } : null,
    faseIndice: etapa ? cronograma.fases.indexOf(etapa.fase) : -1,
    passo: parado ? { id: `aut-${aut.status}`, nome: NOMES_AUTORIZACAO[aut.status] } : passoAtual(processo, etapa, hoje),
    // Último comentário do supervisor lido na ocorrência (sem a lista interna de lidos).
    supervisor: processo.supervisor && processo.supervisor.ultimo ? { ultimo: processo.supervisor.ultimo, avisadoEm: processo.supervisor.avisadoEm || null, vistoPor: processo.supervisor.vistoPor || [] } : null,
    autorizacao: aut ? { ...aut, etapaNome: aut.etapa ? (cronograma.etapas.find((e) => e.id === aut.etapa) || {}).nome || aut.etapa : null, etapaAnteriorNome: aut.etapaAnterior ? (cronograma.etapas.find((e) => e.id === aut.etapaAnterior) || {}).nome || aut.etapaAnterior : null } : null,
    parado,
    contatos: {
      feitos: contatos.filter((t) => t.status === 'concluida').length,
      total: contatos.filter((t) => t.status !== 'cancelada').length,
    },
    paraHoje: pendentes.filter((t) => t.data <= hoje).map((t) => ({ ...t, atrasada: t.data < hoje, ...responsavelDa(cronograma, t) })),
    proxima: pendentes.find((t) => t.data > hoje) || null,
  };
}

// Ordem de prioridade na tela: quem tem atrasadas, depois quem tem decisão, depois o resto.
function prioridade(v) {
  if (v.paraHoje.some((t) => t.atrasada)) return 0;
  if (v.paraHoje.some((t) => t.tipo === 'decisao')) return 1;
  return 2;
}

// quem: nome de quem está vendo (cada pessoa tem o seu sino); sgpLogin: usuário do SGP ligado ao login.
function painel(processos, hoje, cronograma, quem = '', sgpLogin = '') {
  const feriados = cronograma.feriados || [];
  const ativos = processos.filter((p) => p.status === 'ativo');
  const visoes = ativos.map((p) => visaoProcesso(p, hoje, cronograma));
  const tarefas = visoes.flatMap((v) => v.paraHoje);

  const proximosDias = [];
  let dia = hoje;
  for (let i = 0; i < 10; i++) {
    dia = adicionarDiasUteis(dia, 1, feriados);
    const doDia = ativos.filter((p) => !bloqueada(p)).flatMap((p) => p.tarefas.filter((t) => t.status === 'pendente' && t.data === dia));
    proximosDias.push({
      data: dia,
      total: doDia.length,
      contatos: doDia.filter((t) => t.tipo === 'contato').length,
      decisoes: doDia.filter((t) => t.tipo === 'decisao').length,
      clientes: new Set(doDia.map((t) => t.id.split('.')[0])).size,
    });
  }

  return {
    hoje,
    fases: cronograma.fases,
    // Quantos processos ativos estão em cada fase (para o funil da tela).
    funil: cronograma.fases.map((fase) => ({ fase, total: visoes.filter((v) => v.etapa && v.etapa.fase === fase).length })),
    resumo: {
      paraHoje: tarefas.filter((t) => !t.atrasada).length,
      atrasadas: tarefas.filter((t) => t.atrasada).length,
      decisoes: tarefas.filter((t) => t.tipo === 'decisao').length,
      clientesHoje: visoes.filter((v) => v.paraHoje.length).length,
      ativos: ativos.length,
      regularizados: processos.filter((p) => p.resultado === 'regularizado').length,
      aguardandoAutorizacao: ativos.filter((p) => bloqueada(p)).length,
      // Autorizados que ainda não começaram a etapa liberada.
      autorizados: ativos.filter((p) => p.autorizacao && p.autorizacao.status === 'autorizado' && !p.tarefas.some((t) => t.etapa === p.autorizacao.etapa && t.status === 'concluida')).length,
      valorAberto: Math.round(ativos.reduce((s, p) => s + ((p.financeiro && p.financeiro.valorAberto) || 0), 0) * 100) / 100,
      cancelados: processos.filter((p) => p.resultado === 'cancelado').length,
    },
    clientes: visoes
      .filter((v) => v.paraHoje.length || v.parado)
      .sort((a, b) => prioridade(a) - prioridade(b) || a.cliente.nome.localeCompare(b.cliente.nome)),
    proximosDias,
    // Sino: respostas e comentários do supervisor que esta pessoa ainda não viu (últimos 7 dias).
    // Abrir no usuário do Miguel não apaga o aviso da Jéssica: cada um marca o seu.
    notificacoes: [
      ...ativos
        .filter((p) => p.autorizacao && p.autorizacao.visto === false && !vistoPor(p.autorizacao, quem) && String(p.autorizacao.decididoEm || hoje) >= adicionarDias(hoje, -7))
        .map((p) => ({ id: p.id, tipo: 'autorizacao', cliente: p.cliente.nome, contrato: p.cliente.contrato, status: p.autorizacao.status, nome: NOMES_AUTORIZACAO[p.autorizacao.status], resposta: p.autorizacao.resposta || null, em: p.autorizacao.decididoEm || null })),
      ...ativos
        .filter((p) => p.supervisor && p.supervisor.ultimo && !vistoPor(p.supervisor, quem) && String(p.supervisor.avisadoEm || '') >= adicionarDias(hoje, -7))
        .map((p) => ({ id: p.id, tipo: 'comentario', cliente: p.cliente.nome, contrato: p.cliente.contrato, status: 'comentou', nome: 'Lucas comentou', resposta: p.supervisor.ultimo, em: p.supervisor.avisadoEm })),
      // Etapa de outra pessoa que começou (ex.: tentativas de retirada do Miguel): aparece só no sino dela.
      ...ativos
        .filter((p) => p.avisoResponsavel && p.avisoResponsavel.etapa === p.etapaAtual && !bloqueada(p) && !vistoPor(p.avisoResponsavel, quem) && ehDoResponsavel(p.avisoResponsavel, quem, sgpLogin))
        .map((p) => {
          const etapa = obterEtapa(cronograma, p.etapaAtual);
          return { id: p.id, tipo: 'responsavel', cliente: p.cliente.nome, contrato: p.cliente.contrato, status: 'sua-vez', nome: 'Sua vez', resposta: { texto: `Chegou na etapa "${etapa.nome}". ${etapa.tipo === 'contatos' ? `Faça as ${etapa.tentativas} tentativas de contato.` : ''}`.trim() }, em: p.avisoResponsavel.em };
        }),
    ]
      .sort((a, b) => String(b.em).localeCompare(String(a.em))),
  };
}

// Agenda de um dia (futuro ou hoje): clientes com tarefas marcadas para aquele dia.
// Usa o mesmo formato da fila ("paraHoje" = tarefas daquele dia).
function agendaDoDia(processos, dia, hoje, cronograma) {
  return processos
    .filter((p) => p.status === 'ativo' && !bloqueada(p))
    .map((p) => {
      const v = visaoProcesso(p, hoje, cronograma);
      const doDia = p.tarefas.filter((t) => t.status === 'pendente' && t.data === dia).map((t) => ({ ...t, atrasada: false }));
      return { ...v, paraHoje: doDia };
    })
    .filter((v) => v.paraHoje.length);
}

function listaProcessos(processos, hoje, cronograma) {
  return processos
    .map((p) => visaoProcesso(p, hoje, cronograma))
    .sort((a, b) => (a.status === b.status ? a.cliente.nome.localeCompare(b.cliente.nome) : a.status === 'ativo' ? -1 : 1));
}

function detalheProcesso(processo, hoje, cronograma) {
  const nomes = Object.fromEntries(cronograma.etapas.map((e) => [e.id, e.nome]));
  // Tarefas que podem criar ocorrência no SGP (botão "Criar no SGP").
  const criaOcorrencia = (t) => {
    const e = cronograma.etapas.find((x) => x.id === t.etapa);
    return e && e.ocorrenciaSgp && e.ocorrenciaSgp.acao === t.descricao ? e.ocorrenciaSgp.tipo : null;
  };
  // Aviso atrasado: mostra como ficam os próximos se ele for feito HOJE (é assim que o sistema recalcula
  // quando ela marca). Só para exibir; as datas gravadas mudam quando o aviso é feito.
  const projetadas = new Map();
  const etapaAtual = processo.etapaAtual ? cronograma.etapas.find((e) => e.id === processo.etapaAtual) : null;
  if (etapaAtual && etapaAtual.tipo === 'contatos' && processo.status === 'ativo') {
    const feriados = cronograma.feriados || [];
    const pend = processo.tarefas.filter((t) => t.etapa === etapaAtual.id && t.status === 'pendente' && t.tipo === 'contato').sort(porData);
    if (pend.length && pend[0].data < hoje) {
      let dia = ehDiaUtil(hoje, feriados) ? hoje : proximoDiaUtil(hoje, feriados);
      let ultimo = dia;
      for (const [i, t] of pend.entries()) {
        if (i > 0) projetadas.set(t.id, dia);
        ultimo = dia;
        dia = adicionarDiasUteis(dia, etapaAtual.intervaloDiasUteis, feriados);
      }
      const pergunta = processo.tarefas.find((t) => t.etapa === etapaAtual.id && t.status === 'pendente' && t.tipo === 'decisao' && !t.promessa);
      if (pergunta) projetadas.set(pergunta.id, adicionarDiasUteis(ultimo, (etapaAtual.decisao && etapaAtual.decisao.diasUteisAposUltimoContato) || 0, feriados));
    }
  }
  const v0 = visaoProcesso(processo, hoje, cronograma);
  const exigeAnexo = (t) => { const e = cronograma.etapas.find((x) => x.id === t.etapa); return Boolean(e && (e.anexoObrigatorio || []).includes(t.descricao)); };
  const v = { ...v0, paraHoje: v0.paraHoje.map((t) => ({ ...t, ocorrenciaTipo: criaOcorrencia(t), anexoObrigatorio: exigeAnexo(t) })) };
  // Na ficha, mostra só as fases e etapas do fluxo deste processo.
  const fluxo = obterFluxo(cronograma, v.fluxo);
  const doFluxo = (e) => fluxo.fases.includes(e.fase);
  return {
    ...v,
    fases: fluxo.fases,
    faseIndice: v.etapa ? fluxo.fases.indexOf(v.etapa.fase) : -1,
    etapasAjustaveis: cronograma.etapas.filter((e) => doFluxo(e) && ['contatos', 'aguardo', 'acao'].includes(e.tipo)).map((e) => ({ id: e.id, nome: e.nome, tipo: e.tipo, tentativas: e.tentativas || 0 })),
    tarefas: [...processo.tarefas].sort(porData).map((t) => ({ ...t, etapaNome: nomes[t.etapa] || t.etapa, ...(projetadas.has(t.id) && projetadas.get(t.id) !== t.data ? { dataProjetada: projetadas.get(t.id) } : {}) })),
    historico: [...processo.historico].reverse(),
  };
}

module.exports = { ehDoResponsavel, mapaEtapas, painel, agendaDoDia, listaProcessos, detalheProcesso, visaoProcesso };
