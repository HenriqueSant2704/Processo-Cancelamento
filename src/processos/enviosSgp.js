// Fila de envios para o SGP (comentários e arquivos nas ocorrências).
// Tudo o que vai para o SGP fica GUARDADO no banco antes de sair. Se o SGP recusar (login travado,
// SGP fora do ar...), nada se perde: o item continua pendente e o sistema tenta de novo sozinho
// (a cada poucos minutos e depois de cada ação na tela). A tela mostra um aviso enquanto houver falha.
//
// Ordem: comentários na ordem em que foram feitos; depois os arquivos. Se um comentário de uma
// ocorrência falhar, os seguintes da MESMA ocorrência esperam (para não sair fora de ordem).
// Erro de acesso (login, captcha, permissão) para a rodada inteira: os outros dariam o mesmo erro.

const ERRO_DE_ACESSO = /login|captcha|anti-rob|senha|permiss|usu[aá]rio da integra|conectar ao SGP/i;
const LIMITE_POR_RODADA = 40;
// Erro que não é de acesso (ex.: ocorrência apagada no SGP) desiste depois de tantas tentativas.
const MAX_TENTATIVAS = 20;

function criarEnviosSgp({ repositorio, comentar = null, anexar = null, agora = () => new Date().toISOString(), log = console }) {
  const guarda = typeof repositorio.salvarComentarioSgp === 'function';
  const estado = { ok: null, erro: null, em: null, ultimoSucesso: null, emAndamento: false, pendentes: { comentarios: 0, arquivos: 0 } };
  let corrente = Promise.resolve();

  async function contar() {
    if (!guarda) return;
    const n = await repositorio.contarPendentesSgp({ comentarios: Boolean(comentar), arquivos: Boolean(anexar) });
    estado.pendentes = n;
  }

  async function rodar() {
    if (!guarda || (!comentar && !anexar)) return estado;
    estado.emAndamento = true;
    let falha = null;
    let enviados = 0;
    try {
      const travadas = new Set(); // ocorrências com comentário que falhou nesta rodada
      if (comentar) {
        for (const c of await repositorio.comentariosSgpPendentes(LIMITE_POR_RODADA)) {
          if (travadas.has(c.numero)) continue;
          try {
            await comentar({ numero: c.numero, html: c.html, texto: c.texto, marcar: c.marcar || [] });
            await repositorio.marcarComentarioSgp(c.id, { enviadoEm: agora() });
            enviados++;
          } catch (erro) {
            falha = erro;
            travadas.add(c.numero);
            await repositorio.marcarComentarioSgp(c.id, { erro: erro.message, contaTentativa: !ERRO_DE_ACESSO.test(erro.message) });
            log.error(`Comentário na ocorrência ${c.numero} falhou (fica guardado para reenviar): ${erro.message}`);
            if (ERRO_DE_ACESSO.test(erro.message)) break;
          }
        }
      }
      if (anexar && !(falha && ERRO_DE_ACESSO.test(falha.message))) {
        for (const a of await repositorio.anexosSgpPendentes(LIMITE_POR_RODADA)) {
          if (travadas.has(a.numero)) continue;
          try {
            await anexar({ numero: a.numero, nome: a.nome, tipo: a.tipo, dados: a.dados, descricao: a.descricao });
            await repositorio.marcarAnexoEnviado(a.id, agora().slice(0, 10));
            enviados++;
          } catch (erro) {
            falha = erro;
            if (typeof repositorio.marcarAnexoErro === 'function') await repositorio.marcarAnexoErro(a.id, erro.message, !ERRO_DE_ACESSO.test(erro.message));
            log.error(`Arquivo na ocorrência ${a.numero} falhou (fica guardado para reenviar): ${erro.message}`);
            if (ERRO_DE_ACESSO.test(erro.message)) break;
          }
        }
      }
    } catch (erro) {
      falha = erro; // erro do próprio banco
      log.error(`Fila de envios ao SGP: ${erro.message}`);
    } finally {
      estado.emAndamento = false;
    }
    estado.em = agora();
    if (falha) { estado.ok = false; estado.erro = falha.message; } else { estado.ok = true; estado.erro = null; }
    if (enviados) estado.ultimoSucesso = agora();
    await contar().catch(() => {});
    if (!falha && (estado.pendentes.comentarios || estado.pendentes.arquivos) && enviados) return rodar(); // ainda tem (passou do limite)
    return estado;
  }

  // Roda a fila (uma rodada por vez; chamadas seguidas entram na fila).
  function processar() {
    corrente = corrente.then(rodar, rodar).catch((erro) => { log.error(`Fila de envios ao SGP: ${erro.message}`); return estado; });
    return corrente;
  }

  // Guarda o comentário e tenta enviar. Sem banco que guarde (versões antigas), envia direto.
  async function comentario({ processoId, numero, html, texto, marcar = [] }) {
    if (!comentar) return null;
    if (!guarda) {
      if (!numero) return null; // sem banco que guarde, não há como esperar a ocorrência
      corrente = corrente.then(() => comentar({ numero, html, texto, marcar }))
        .catch((erro) => log.error(`Comentário na ocorrência ${numero} falhou: ${erro.message}`));
      return corrente;
    }
    await repositorio.salvarComentarioSgp({ processoId: String(processoId), numero: numero ? String(numero) : '', html, texto, marcar, em: agora() });
    return processar();
  }

  return { comentario, processar, status: () => ({ ...estado, pendentes: { ...estado.pendentes } }), contar, guarda };
}

// ---- Recuperação dos registros de tentativas que nunca chegaram ao SGP ----
// Antes da fila (até 09/12/2026) um comentário recusado pelo SGP se perdia. Aqui, para cada aviso
// concluído desde "desde" com registro escrito, confere se o texto está em alguma ocorrência do
// contrato no SGP (ou já está na fila). Se não estiver, põe na fila como "Registro: <aviso>".
const simples = (t) => String(t || '')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

// Pedaço do registro que identifica o texto (a primeira linha depois do título).
function marcaDoRegistro(observacao) {
  const linhas = String(observacao || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const util = linhas.find((l) => !/^registro de tentativas/i.test(l)) || linhas[0] || '';
  return simples(util).slice(0, 50);
}

// processos: lista de processos; comentariosPorContrato: Map contrato -> [{ comentarios: [{ comentario }] }]
// htmlRegistro(processo, tarefa) -> { html, texto }. Devolve o que foi (ou seria) colocado na fila.
async function recuperarRegistrosPerdidos({ processos, repositorio, comentariosPorContrato, desde, htmlRegistro, enfileirar }) {
  const recuperados = [];
  for (const p of processos) {
    if (!p.ocorrencia || !p.ocorrencia.numero) continue;
    const tarefas = p.tarefas.filter((t) => t.tipo === 'contato' && t.status === 'concluida' && t.observacao && String(t.concluidaEm || '').slice(0, 10) >= desde);
    if (!tarefas.length) continue;
    const noSgp = (comentariosPorContrato.get(String(p.cliente.contrato)) || []).flatMap((o) => (o.comentarios || []).map((c) => simples(c.comentario)));
    const naFila = (await repositorio.comentariosSgpDoProcesso(p.id)).map((c) => simples(c.texto));
    for (const t of tarefas) {
      const marca = marcaDoRegistro(t.observacao);
      const titulo = simples(`Registro: ${t.descricao}`);
      const jaFoi = (texto) => texto.includes(titulo) || (marca.length >= 15 && texto.includes(marca));
      if (noSgp.some(jaFoi) || naFila.some(jaFoi)) continue;
      const { html, texto } = htmlRegistro(p, t);
      recuperados.push({ processoId: p.id, tarefaId: t.id, numero: p.ocorrencia.numero });
      if (enfileirar) await enfileirar({ processoId: p.id, numero: p.ocorrencia.numero, html, texto, marcar: [] });
    }
  }
  return recuperados;
}

module.exports = { criarEnviosSgp, recuperarRegistrosPerdidos, ERRO_DE_ACESSO, MAX_TENTATIVAS };
