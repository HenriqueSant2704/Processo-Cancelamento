// Negativação pós-cancelamento: 3 avisos -> Lucas autoriza negativar -> negativa e avisa no mesmo dia
// -> no dia útil seguinte: regularizou? -> Lucas autoriza encerrar.
const test = require('node:test');
const assert = require('node:assert');
const { carregarCronograma } = require('../src/config');
const { criarProcesso, concluirTarefa, registrarPromessa, posicionar } = require('../src/cronograma/motor');
const { marcarEnviado } = require('../src/processos/retorno');
const { modelosDoProcesso } = require('../src/processos/mensagens');
const { acharResposta } = require('../src/processos/autorizacao');

const cronograma = { ...carregarCronograma(), feriados: [] };
const pend = (p, tipo) => p.tarefas.filter((t) => t.status === 'pendente' && t.tipo === tipo);
const fazer = (p, tipo, data, extra = {}) => { for (const t of pend(p, tipo)) concluirTarefa(p, t.id, { por: 'Jessica', data, ...extra }, cronograma); };
const decidir = (p, resposta, data) => fazer(p, 'decisao', data, { resposta, observacao: 'teste' });
const mensagem = (p, r, hoje) => modelosDoProcesso(p, { cronograma, hoje })[pend(p, 'decisao')[0].id][r];

function ateNegativar() {
  const p = criarProcesso({ id: '1', fluxo: 'pos-cancelamento', cliente: { id: 'pos-7', nome: 'Teste', contrato: '7' }, bloqueadoEm: '2026-11-16', ocorrencia: { numero: '55' }, inicio: '2026-11-16', cronograma });
  fazer(p, 'contato', '2026-11-20');
  assert.match(mensagem(p, 'nao', '2026-11-23'), /Posso negativar esse cliente\?/);
  assert.doesNotMatch(mensagem(p, 'nao', '2026-11-23'), /encerrar/);
  decidir(p, 'nao', '2026-11-23');
  assert.strictEqual(p.etapaAtual, 'negativacao-pos-cancelamento');
  return p;
}

test('não regularizou: negativa e avisa no mesmo dia, pergunta no dia útil seguinte e encerra', () => {
  const p = ateNegativar();
  assert.deepStrictEqual(pend(p, 'acao').map((t) => t.data), ['2026-11-23']);
  assert.deepStrictEqual(pend(p, 'contato').map((t) => [t.data, t.descricao]), [['2026-11-23', 'Enviar notificação informando que o cliente foi negativado']]);
  assert.strictEqual(pend(p, 'decisao')[0].data, '2026-11-24');
  fazer(p, 'acao', '2026-11-23');
  fazer(p, 'contato', '2026-11-24'); // atrasou um dia: a espera conta do dia real
  assert.strictEqual(pend(p, 'decisao')[0].data, '2026-11-25');
  assert.match(mensagem(p, 'nao', '2026-11-25'), /encerrar a ocorrência\?/);
  decidir(p, 'nao', '2026-11-25');
  assert.strictEqual(p.etapaAtual, 'encerramento-pos-cancelamento');
  fazer(p, 'acao', '2026-11-25');
  assert.strictEqual(p.resultado, 'negativado');
});

test('regularizou depois de negativado: conta ao Lucas e pede para encerrar', () => {
  const p = ateNegativar();
  fazer(p, 'acao', '2026-11-23');
  assert.match(mensagem(p, 'sim', '2026-11-24'), /O que foi regularizado:[\s\S]*encerrar a ocorrência\?/);
  decidir(p, 'sim', '2026-11-24');
  assert.strictEqual(p.etapaAtual, 'regularizado-pos-cancelamento');
});

test('promessa depois do aviso da negativação: não reenvia o aviso, pergunta de novo se regularizou', () => {
  const p = ateNegativar();
  fazer(p, 'acao', '2026-11-23');
  marcarEnviado(p, pend(p, 'contato')[0].id, { por: 'J', agora: '2026-11-23T14:00:00Z', data: '2026-11-23' }, cronograma);
  registrarPromessa(p, { dataPromessa: '2026-11-27', por: 'J', data: '2026-11-23' }, cronograma);
  assert.deepStrictEqual(p.tarefas.filter((t) => t.status === 'pendente').map((t) => t.data), ['2026-11-27']);
  decidir(p, 'nao', '2026-11-27');
  assert.strictEqual(pend(p, 'contato').length, 0);
  assert.strictEqual(pend(p, 'decisao')[0].data, '2026-11-27');
  decidir(p, 'nao', '2026-11-27');
  assert.strictEqual(p.etapaAtual, 'encerramento-pos-cancelamento');
});

test('promessa antes de negativar: se não pagar, negativar e avisar continuam na lista', () => {
  const p = ateNegativar();
  registrarPromessa(p, { dataPromessa: '2026-11-27', por: 'J', data: '2026-11-23' }, cronograma);
  decidir(p, 'nao', '2026-11-27');
  assert.strictEqual(pend(p, 'acao').length, 1);
  assert.deepStrictEqual(pend(p, 'contato').map((t) => t.data), ['2026-11-27']);
});

test('ajuste manual coloca um cliente antigo na negativação pós-cancelamento', () => {
  const p = ateNegativar();
  decidir(p, 'nao', '2026-11-23');
  assert.strictEqual(p.etapaAtual, 'encerramento-pos-cancelamento');
  posicionar(p, { etapaId: 'negativacao-pos-cancelamento', por: 'J', data: '2026-11-24' }, cronograma);
  assert.strictEqual(pend(p, 'acao')[0].descricao, 'Negativar o cliente (pós-cancelamento)');
});

test('a resposta do Lucas é procurada depois da pergunta "Posso negativar esse cliente?"', () => {
  const c = (id, usuario, comentario) => ({ id, usuario, comentario, data_cadastro: '2026-11-23 10:00' });
  const lista = [c(1, 'temis', 'Notificação enviada'), c(2, 'admin', 'ok'), c(3, 'temis', 'Posso negativar esse cliente?')];
  const args = { supervisor: 'admin', usuarioSistema: 'temis', pedidoEm: '2026-11-23' };
  assert.strictEqual(acharResposta(lista, args), null);
  assert.strictEqual(acharResposta([...lista, c(4, 'admin', 'pode negativar')], args).texto, 'pode negativar');
});
