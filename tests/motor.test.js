const test = require('node:test');
const assert = require('node:assert');
const { carregarCronograma } = require('../src/config');
const { criarProcesso, concluirTarefa, agendaDoDia } = require('../src/cronograma/motor');

const cronograma = carregarCronograma();
const cliente = { id: '1', nome: 'Cliente Teste', contrato: 'C-1' };

function novo(inicio) {
  return criarProcesso({ id: '1', cliente, bloqueadoEm: '2026-11-15', inicio, cronograma });
}
const pendentes = (p, tipo) => p.tarefas.filter((t) => t.status === 'pendente' && (!tipo || t.tipo === tipo));
const datas = (p, tipo) => pendentes(p, tipo).map((t) => t.data);
function concluirTodas(p, tipo, data) {
  for (const t of pendentes(p, tipo)) concluirTarefa(p, t.id, { por: 'Jessica', data }, cronograma);
}
function decidir(p, resposta, data) {
  const [t] = pendentes(p, 'decisao');
  return concluirTarefa(p, t.id, { por: 'Jessica', data, resposta, observacao: 'teste' }, cronograma);
}

test('negativação: 3 contatos em dias úteis alternados (seg, qua, sex) e decisão no dia útil seguinte', () => {
  const p = novo('2026-11-16');
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-11-16', '2026-11-18', '2026-11-20']);
  assert.deepStrictEqual(datas(p, 'acao'), ['2026-11-16']); // abrir ocorrência
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-23']);
});

test('começando na terça, os contatos pulam o fim de semana (ter, qui, seg)', () => {
  const p = novo('2026-11-17');
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-11-17', '2026-11-19', '2026-11-23']);
});

test('cliente bloqueado no sábado começa na segunda', () => {
  assert.deepStrictEqual(datas(novo('2026-11-21'), 'contato'), ['2026-11-23', '2026-11-25', '2026-11-27']);
});

test('regularizou antes do fim: contatos restantes são cancelados e o serviço é liberado', () => {
  const p = novo('2026-11-16');
  decidir(p, 'sim', '2026-11-17');
  assert.strictEqual(p.etapaAtual, 'liberacao');
  assert.strictEqual(pendentes(p, 'contato').length, 0);
  concluirTodas(p, 'acao', '2026-11-17');
  assert.strictEqual(p.status, 'finalizado');
  assert.strictEqual(p.resultado, 'regularizado');
});

test('fluxo completo até o cancelamento', () => {
  const p = novo('2026-11-16');
  concluirTodas(p, 'acao', '2026-11-16');
  concluirTodas(p, 'contato', '2026-11-20');
  decidir(p, 'nao', '2026-11-23');

  assert.strictEqual(p.etapaAtual, 'negativacao');
  concluirTodas(p, 'acao', '2026-11-23');
  assert.strictEqual(p.etapaAtual, 'aguardo-negativado');
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-12-08']); // 10 dias úteis de espera, pergunta no 11º dia útil (terça 08/12)
  decidir(p, 'nao', '2026-12-08');

  assert.strictEqual(p.etapaAtual, 'aviso-cancelamento');
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-12-08', '2026-12-10']); // dia sim, dia não
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-12-11']); // dia útil seguinte ao último aviso
  decidir(p, 'nao', '2026-12-11');

  assert.strictEqual(p.etapaAtual, 'cancelamento');
  // A notificação de cancelamento é um aviso ao cliente (Enviei -> retorno -> Finalizar aviso com print).
  assert.deepStrictEqual(pendentes(p, 'contato').map((t) => t.descricao), ['Enviar notificação de cancelamento ao cliente']);
  concluirTodas(p, 'acao', '2026-12-11');
  assert.strictEqual(p.etapaAtual, 'cancelamento'); // falta o aviso
  concluirTodas(p, 'contato', '2026-12-11');
  assert.strictEqual(p.etapaAtual, 'retirada-equipamentos');
  // 2 tentativas de contato do Miguel para retirar (dia sim, dia não) e a pergunta "foi retirado?" no dia útil seguinte.
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-12-11', '2026-12-14']); // sexta -> segunda
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-12-15']);
  assert.deepStrictEqual(p.avisoResponsavel && [p.avisoResponsavel.etapa, p.avisoResponsavel.sgp], ['retirada-equipamentos', 'miguel_santana']);
  concluirTodas(p, 'contato', '2026-12-15');
  decidir(p, 'nao', '2027-01-11');

  assert.strictEqual(p.etapaAtual, 'indenizacao');
  concluirTodas(p, 'acao', '2027-01-11'); // indenização
  assert.strictEqual(p.etapaAtual, 'abertura-pos-cancelamento');
  concluirTodas(p, 'acao', '2027-01-11'); // abre a ocorrência de pós-cancelamento
  assert.strictEqual(p.etapaAtual, 'notificacao-pos-cancelamento');
  concluirTodas(p, 'contato', '2027-01-15');
  decidir(p, 'nao', '2027-01-18');
  assert.strictEqual(p.etapaAtual, 'negativacao-pos-cancelamento');
  concluirTodas(p, 'acao', '2027-01-18'); // negativa
  concluirTodas(p, 'contato', '2027-01-18'); // avisa o cliente no mesmo dia
  decidir(p, 'nao', '2027-02-02');
  assert.strictEqual(p.etapaAtual, 'encerramento-pos-cancelamento');
  concluirTodas(p, 'acao', '2027-02-02'); // encerra a ocorrência
  assert.strictEqual(p.status, 'finalizado');
  assert.strictEqual(p.resultado, 'negativado');
});

test('decisão exige resposta e observação', () => {
  const p = novo('2026-11-16');
  const [t] = pendentes(p, 'decisao');
  assert.throws(() => concluirTarefa(p, t.id, { por: 'Jessica', data: '2026-11-23', resposta: 'sim' }, cronograma), /observação/);
  assert.throws(() => concluirTarefa(p, t.id, { por: 'Jessica', data: '2026-11-23', observacao: 'x' }, cronograma), /sim/);
});

test('agenda do dia mostra só o que vence até hoje e marca atrasadas', () => {
  const p = novo('2026-11-16');
  const agenda = agendaDoDia([p], '2026-11-18');
  assert.deepStrictEqual(agenda.map((i) => [i.tarefa.data, i.atrasada]), [
    ['2026-11-16', true],
    ['2026-11-16', true],
    ['2026-11-18', false],
  ]);
});

test('ajustar etapa: cliente que já recebeu 2 avisos antes do sistema', () => {
  const { posicionar } = require('../src/cronograma/motor');
  const p = novo('2026-11-17'); // tudo começaria hoje
  posicionar(p, { etapaId: 'notificacao-negativacao', contatosFeitos: 2, dataReferencia: '2026-11-12', por: 'Jessica', data: '2026-11-17' }, cronograma);
  const contatos = p.tarefas.filter((t) => t.etapa === 'notificacao-negativacao' && t.tipo === 'contato' && t.status !== 'cancelada');
  // 1º aviso em 10/11 (2 dias úteis antes de 12/11), 2º em 12/11 (feitos); 3º em 14/11 -> cai em 16/11 (seg)
  assert.deepStrictEqual(contatos.map((t) => [t.data, t.status]), [['2026-11-10', 'concluida'], ['2026-11-12', 'concluida'], ['2026-11-16', 'pendente']]);
  // O 3º aviso já passou: aparece como atrasado hoje
  assert.ok(agendaDoDia([p], '2026-11-17').some((i) => i.tarefa.data === '2026-11-16' && i.atrasada));
  assert.ok(p.historico.some((h) => h.evento === 'etapa-ajustada'));
});

test('espera da negativação: 10 dias úteis, pula feriado, pergunta no 11º dia útil', () => {
  const { dataDecisaoAguardo, obterEtapa } = require('../src/cronograma/motor');
  const etapa = obterEtapa(cronograma, 'aguardo-negativado');
  assert.strictEqual(dataDecisaoAguardo(etapa, '2026-11-23'), '2026-12-08');
  // Natal (25/12) e Ano-Novo (01/01) como feriados: não contam.
  assert.strictEqual(dataDecisaoAguardo(etapa, '2026-12-21', ['2026-12-25', '2027-01-01']), '2027-01-07');
  // Negativou numa sexta: o 1º dia de espera é a segunda.
  assert.strictEqual(dataDecisaoAguardo(etapa, '2026-11-20'), '2026-12-07');
});

test('ajustar etapa: cliente já negativado, espera conta da data real', () => {
  const { posicionar } = require('../src/cronograma/motor');
  const p = novo('2026-11-17');
  posicionar(p, { etapaId: 'aguardo-negativado', dataReferencia: '2026-11-05', por: 'Jessica', data: '2026-11-17' }, cronograma);
  assert.strictEqual(p.etapaAtual, 'aguardo-negativado');
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-20']); // 05/11 (qui) + 10 dias úteis = 19/11; pergunta no 11º dia útil (sex 20/11)
  assert.strictEqual(datas(p, 'contato').length, 0); // avisos antigos cancelados
});

test('ajustar etapa: validações', () => {
  const { posicionar } = require('../src/cronograma/motor');
  const p = novo('2026-11-17');
  const base = { por: 'Jessica', data: '2026-11-17' };
  assert.throws(() => posicionar(p, { ...base, etapaId: 'notificacao-negativacao', contatosFeitos: 4, dataReferencia: '2026-11-10' }, cronograma), /de 0 a 3/);
  assert.throws(() => posicionar(p, { ...base, etapaId: 'notificacao-negativacao', contatosFeitos: 1 }, cronograma), /data do último aviso/);
  assert.throws(() => posicionar(p, { ...base, etapaId: 'aguardo-negativado', dataReferencia: '2026-12-01' }, cronograma), /futuro/);
  assert.throws(() => posicionar(p, { ...base, etapaId: 'liberacao' }, cronograma), /Escolha uma etapa/);
});

test('promessa de pagamento: pausa os avisos e, se não pagar, retoma no dia', () => {
  const { registrarPromessa } = require('../src/cronograma/motor');
  const p = novo('2026-11-16'); // avisos 16, 18, 20
  concluirTodas(p, 'acao', '2026-11-16');
  concluirTarefa(p, pendentes(p, 'contato')[0].id, { por: 'Jessica', data: '2026-11-16' }, cronograma);
  registrarPromessa(p, { dataPromessa: '2026-11-25', por: 'Jessica', data: '2026-11-17', observacao: 'Vai pagar dia 25' }, cronograma);
  assert.strictEqual(pendentes(p, 'contato').length, 0); // pausados
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-25']);
  assert.strictEqual(agendaDoDia([p], '2026-11-24').length, 0); // some da agenda até lá
  decidir(p, 'nao', '2026-11-25');
  // 2º aviso no próprio dia 25 (qua), 3º em 27 (sex), "regularizou?" em 30 (seg)
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-11-25', '2026-11-27']);
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-30']);
  assert.ok(pendentes(p, 'contato')[0].descricao.includes('2ª de 3'));
  assert.strictEqual(p.etapaAtual, 'notificacao-negativacao');
});

test('promessa depois da última mensagem: pausa a pergunta e, se não pagar, volta a perguntar sem reenviar mensagens', () => {
  const { registrarPromessa } = require('../src/cronograma/motor');
  const p = novo('2026-11-16'); // avisos 16, 18, 20
  concluirTodas(p, 'acao', '2026-11-16');
  for (const dia of ['2026-11-16', '2026-11-18', '2026-11-20']) concluirTarefa(p, pendentes(p, 'contato')[0].id, { por: 'Jessica', data: dia }, cronograma);
  registrarPromessa(p, { dataPromessa: '2026-11-27', por: 'Jessica', data: '2026-11-20' }, cronograma);
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-27']);
  assert.strictEqual(agendaDoDia([p], '2026-11-23').length, 0);
  decidir(p, 'nao', '2026-11-27');
  assert.strictEqual(p.etapaAtual, 'notificacao-negativacao');
  assert.strictEqual(pendentes(p, 'contato').length, 0);
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-27']); // "regularizou?" de novo, no mesmo dia
  decidir(p, 'nao', '2026-11-27');
  assert.strictEqual(p.etapaAtual, 'negativacao');
});

test('promessa cumprida vai para a liberação; data no passado é recusada', () => {
  const { registrarPromessa } = require('../src/cronograma/motor');
  const p = novo('2026-11-16');
  assert.throws(() => registrarPromessa(p, { dataPromessa: '2026-11-10', por: 'J', data: '2026-11-17' }, cronograma), /passado/);
  registrarPromessa(p, { dataPromessa: '2026-11-20', por: 'J', data: '2026-11-17' }, cronograma);
  decidir(p, 'sim', '2026-11-20');
  assert.strictEqual(p.etapaAtual, 'liberacao');
});

test('depois da retirada de equipamentos o processo segue para a negativação pós-cancelamento', () => {
  const { posicionar } = require('../src/cronograma/motor');
  for (const resposta of ['sim', 'nao']) {
    const p = novo('2026-11-16');
    posicionar(p, { etapaId: 'retirada-equipamentos', dataReferencia: '2026-11-10', por: 'J', data: '2026-11-18' }, cronograma);
    decidir(p, resposta, '2026-11-18');
    if (resposta === 'nao') {
      assert.strictEqual(p.etapaAtual, 'indenizacao');
      concluirTodas(p, 'acao', '2026-11-18');
    }
    assert.strictEqual(p.etapaAtual, 'abertura-pos-cancelamento');
    assert.ok(pendentes(p, 'acao').some((t) => t.descricao === 'Abrir ocorrência de negativação pós-cancelamento no SGP'));
    concluirTodas(p, 'acao', '2026-11-18');
    assert.strictEqual(p.etapaAtual, 'notificacao-pos-cancelamento');
    assert.deepStrictEqual(datas(p, 'contato'), ['2026-11-18', '2026-11-20', '2026-11-23']); // sexta -> segunda
  }
});

test('aviso feito atrasado: os próximos são recalculados a partir do dia real', () => {
  const p = novo('2026-11-16'); // avisos 16, 18, 20; pergunta 23
  concluirTodas(p, 'acao', '2026-11-16');
  const primeiro = pendentes(p, 'contato')[0];
  concluirTarefa(p, primeiro.id, { por: 'Jessica', data: '2026-11-17' }, cronograma); // fez um dia depois
  assert.deepStrictEqual(datas(p, 'contato'), ['2026-11-19', '2026-11-23']); // 17 + 2 úteis = 19; 19 + 2 úteis = 23
  assert.deepStrictEqual(datas(p, 'decisao'), ['2026-11-24']);
});

test('ajustar etapa de novo não conta avisos em dobro (o que estava feito na etapa é desfeito)', () => {
  const { criarProcesso, concluirTarefa, posicionar } = require('../src/cronograma/motor');
  const { visaoProcesso } = require('../src/web/visao');
  const cronograma = require('../src/config').carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '1', nome: 'C', contrato: '1' }, bloqueadoEm: '2026-11-10', inicio: '2026-11-17', cronograma });
  for (const t of p.tarefas.filter((x) => x.tipo !== 'decisao').slice(0, 2)) concluirTarefa(p, t.id, { por: 'J', data: '2026-11-19' }, cronograma);
  posicionar(p, { etapaId: 'notificacao-negativacao', contatosFeitos: 0, por: 'J', data: '2026-11-19' }, cronograma);
  posicionar(p, { etapaId: 'notificacao-negativacao', contatosFeitos: 1, dataReferencia: '2026-11-19', por: 'J', data: '2026-11-19' }, cronograma);
  posicionar(p, { etapaId: 'notificacao-negativacao', contatosFeitos: 1, dataReferencia: '2026-11-19', por: 'J', data: '2026-11-19' }, cronograma);
  const v = visaoProcesso(p, '2026-11-19', cronograma);
  assert.deepStrictEqual(v.contatos, { feitos: 1, total: 3 });
  assert.strictEqual(v.passo.id, 'msg-2');
  assert.strictEqual(p.tarefas.filter((t) => t.status === 'concluida' && t.tipo === 'contato').length, 1);
});

test('mudar o dia da mensagem: adianta o 2º aviso e reconta os seguintes', () => {
  const { mudarDiaAviso } = require('../src/cronograma/motor');
  const c = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '1', nome: 'A', contrato: '1' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma: c });
  const [a1, a2, a3] = p.tarefas.filter((t) => t.tipo === 'contato');
  const pergunta = p.tarefas.find((t) => t.tipo === 'decisao');
  // Atrasada: hoje é qui 19/11 e o 1º aviso ainda não saiu. Ela escolhe mandar o 2º amanhã (sex 20/11).
  mudarDiaAviso(p, a2.id, { novaData: '2026-11-20', por: 'Jéssica', data: '2026-11-19' }, c);
  assert.deepStrictEqual([a2.data, a3.data, pergunta.data], ['2026-11-20', '2026-11-23', '2026-11-24']);
  // Fazer o 1º atrasado não desfaz o dia que ela escolheu.
  concluirTarefa(p, a1.id, { por: 'Jéssica', data: '2026-11-19' }, c);
  assert.deepStrictEqual([a2.data, a3.data, pergunta.data], ['2026-11-20', '2026-11-23', '2026-11-24']);
  // Se o 2º também atrasar, o 3º volta a contar do dia real.
  concluirTarefa(p, a2.id, { por: 'Jéssica', data: '2026-11-23' }, c);
  assert.deepStrictEqual([a3.data, pergunta.data], ['2026-11-25', '2026-11-26']);
  assert.match(p.historico.find((h) => h.evento === 'dia-alterado').detalhes, /de 18\/11\/2026 para 20\/11\/2026/);
});

test('mudar o dia da mensagem: dias recusados', () => {
  const { mudarDiaAviso } = require('../src/cronograma/motor');
  const c = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '1', nome: 'A', contrato: '1' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma: c });
  const [a1, a2, a3] = p.tarefas.filter((t) => t.tipo === 'contato');
  const pergunta = p.tarefas.find((t) => t.tipo === 'decisao');
  const mudar = (t, novaData) => () => mudarDiaAviso(p, t.id, { novaData, por: 'J', data: '2026-11-16' }, c);
  assert.throws(mudar(a2, '2026-11-13'), /passado/);
  assert.throws(mudar(a2, '2026-11-21'), /dia útil/);
  assert.throws(mudar(a2, '2026-02-31'), /Escolha/);
  assert.throws(mudar(a3, '2026-11-17'), /anterior/);
  assert.throws(mudar(pergunta, '2026-11-17'), /mensagens/);
  a1.retorno = { enviadoEm: '2026-11-16T12:00:00Z' };
  assert.throws(mudar(a1, '2026-11-17'), /já foi enviada/);
});

test('processos em andamento são refeitos pela regra nova da folga (ex.: enviou quinta 19, sexta feriado -> segunda 23)', () => {
  const { realinharAvisos } = require('../src/cronograma/motor');
  const cron = JSON.parse(JSON.stringify(cronograma));
  cron.feriados = ['2026-11-20'];
  const p = novo('2026-11-17'); // avisos 17 (ter), 19 (qui), 23 (seg)
  const contatos = () => p.tarefas.filter((t) => t.tipo === 'contato');
  for (const t of p.tarefas.filter((t) => t.tipo === 'acao' || t.data <= '2026-11-19')) {
    if (t.tipo !== 'decisao') Object.assign(t, { status: 'concluida', concluidaEm: t.data });
  }
  // como a regra antiga tinha deixado: 3º aviso na terça 24 e a pergunta na quarta 25
  contatos()[2].data = '2026-11-24';
  p.tarefas.find((t) => t.tipo === 'decisao').data = '2026-11-25';
  assert.strictEqual(realinharAvisos(p, cron, '2026-11-23'), true);
  assert.strictEqual(contatos()[2].data, '2026-11-23');
  assert.strictEqual(p.tarefas.find((t) => t.tipo === 'decisao').data, '2026-11-24');
  assert.strictEqual(realinharAvisos(p, cron, '2026-11-23'), false); // rodar de novo não muda nada

  // data ajustada à mão (não bate com a regra antiga) fica como está
  contatos()[2].data = '2026-11-26';
  assert.strictEqual(realinharAvisos(p, cron, '2026-11-23'), false);
  assert.strictEqual(contatos()[2].data, '2026-11-26');
});

test('regra nova não joga aviso para antes de hoje', () => {
  const { realinharAvisos } = require('../src/cronograma/motor');
  const cron = JSON.parse(JSON.stringify(cronograma));
  cron.feriados = ['2026-11-20'];
  const p = novo('2026-11-17');
  for (const t of p.tarefas.filter((t) => t.tipo === 'acao' || t.data <= '2026-11-19')) {
    if (t.tipo !== 'decisao') Object.assign(t, { status: 'concluida', concluidaEm: t.data });
  }
  p.tarefas.filter((t) => t.tipo === 'contato')[2].data = '2026-11-24';
  assert.strictEqual(realinharAvisos(p, cron, '2026-11-24'), false); // hoje já é 24: fica 24
});

test('dia escolhido à mão não é desfeito pelo reajuste diário (manda hoje e amanhã)', async () => {
  const { mudarDiaAviso } = require('../src/cronograma/motor');
  const { reajustarAgenda } = require('../src/processos/servico');
  const { RepositorioJson } = require('../src/processos/repositorio');
  const repositorio = new RepositorioJson(null);
  const p = novo('2026-11-16');
  const [, a2] = p.tarefas.filter((t) => t.tipo === 'contato');
  mudarDiaAviso(p, a2.id, { novaData: '2026-11-17', por: 'Jéssica', data: '2026-11-16' }, cronograma);
  await repositorio.salvarProcesso(p);
  await reajustarAgenda({ repositorio, cronograma, hoje: '2026-11-17' });
  assert.deepStrictEqual(datas(await repositorio.obter('1'), 'contato'), ['2026-11-16', '2026-11-17', '2026-11-19']);
});

test('dia escolhido que bate com a regra antiga (sexta -> terça) também fica', () => {
  const { mudarDiaAviso, realinharAvisos } = require('../src/cronograma/motor');
  const p = novo('2026-11-20');
  const [, a2] = p.tarefas.filter((t) => t.tipo === 'contato');
  assert.strictEqual(a2.data, '2026-11-23');
  mudarDiaAviso(p, a2.id, { novaData: '2026-11-24', por: 'Jéssica', data: '2026-11-20' }, cronograma);
  assert.strictEqual(realinharAvisos(p, cronograma, '2026-11-20'), false);
  assert.strictEqual(a2.data, '2026-11-24');
});
