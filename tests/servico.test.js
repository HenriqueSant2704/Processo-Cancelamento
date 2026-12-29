const test = require('node:test');
const assert = require('node:assert');
const { carregarCronograma } = require('../src/config');
const { RepositorioJson } = require('../src/processos/repositorio');
const { sincronizar } = require('../src/processos/servico');
const { criarFonteExemplo } = require('../src/integracoes/sgp/exemplo');

test('sincronizar abre processo só para bloqueados há 1 dia ou mais, sem duplicar', async () => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const hoje = '2026-11-17';
  const sgp = criarFonteExemplo(hoje);

  const primeira = await sincronizar({ sgp, repositorio, cronograma, hoje });
  assert.strictEqual(primeira.totalBloqueados, 3);
  assert.deepStrictEqual(primeira.novos.map((p) => p.cliente.nome), ['Cliente Exemplo B', 'Cliente Exemplo C']);

  const segunda = await sincronizar({ sgp, repositorio, cronograma, hoje });
  assert.strictEqual(segunda.novos.length, 0);
});

test('sincronização grava a ficha do cliente e a API devolve junto com o processo', async () => {
  const { sincronizarTudo } = require('../src/processos/servico');
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const hoje = '2026-11-17';
  await sincronizarTudo({ sgp: criarFonteExemplo(hoje), repositorio, cronograma, hoje });
  const [p] = (await repositorio.listar()).filter((x) => x.cliente.contrato === 'C-9002');
  const ficha = await repositorio.obterFicha(p.cliente.contrato);
  assert.strictEqual(ficha.plano, 'Plano Exemplo 300 MB');
  assert.strictEqual(ficha.em, hoje);
});

test('sai do processo quem não está mais suspenso e não tem ocorrência aberta', async () => {
  const { carregarCronograma } = require('../src/config');
  const { criarProcesso, posicionar } = require('../src/cronograma/motor');
  const { RepositorioJson } = require('../src/processos/repositorio');
  const { sincronizarTudo } = require('../src/processos/servico');
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const novo = (id, contrato) => criarProcesso({ id, cliente: { id: contrato, nome: `C${id}`, contrato }, bloqueadoEm: '2026-11-01', inicio: '2026-11-02', cronograma });
  const suspenso = novo('1', '100');
  const pagouSemOcorrencia = novo('2', '200');
  const promessaComOcorrencia = novo('3', '300');
  const jaCancelado = novo('4', '400');
  posicionar(jaCancelado, { etapaId: 'cancelamento', por: 'J', data: '2026-11-10' }, cronograma);
  for (const p of [suspenso, pagouSemOcorrencia, promessaComOcorrencia, jaCancelado]) await repositorio.salvarProcesso(p);
  repositorio.dados.ultimoId = 4;
  const sgp = {
    listarClientesBloqueados: async () => [{ id: '100', nome: 'C1', contrato: '100', bloqueadoEm: '2026-11-01' }],
    listarOcorrenciasDoFluxoPrincipal: async () => new Map([['300', { numero: 'X', abertaEm: '2026-11-05' }]]),
  };
  const r = await sincronizarTudo({ sgp, repositorio, cronograma, hoje: '2026-11-19' });
  assert.strictEqual(r.retirados, 1);
  assert.strictEqual((await repositorio.obter('2')).resultado, 'saiu-da-suspensao');
  assert.ok((await repositorio.obter('2')).tarefas.every((t) => t.status !== 'pendente'));
  for (const id of ['1', '3', '4']) assert.strictEqual((await repositorio.obter(id)).status, 'ativo');
  // Falha na leitura das ocorrências: ninguém sai.
  const r2 = await sincronizarTudo({ sgp: { ...sgp, listarOcorrenciasDoFluxoPrincipal: async () => { throw new Error('fora'); } }, repositorio, cronograma, hoje: '2026-11-19' }).catch((e) => e.resultadoParcial);
  assert.strictEqual(r2.retirados, 0);
});

test('quem já estava na espera de 30 dias da retirada ganha as 2 tentativas do Miguel a partir de hoje', async () => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const { reajustarAgenda } = require('../src/processos/servico');
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '7', cliente: { id: '7', nome: 'Antigo', contrato: '7' }, bloqueadoEm: '2026-10-01', inicio: '2026-10-02', cronograma });
  // Como ficava antes (etapa de espera): só a pergunta, 30 dias depois do cancelamento.
  for (const t of p.tarefas) Object.assign(t, { status: 'concluida', concluidaEm: '2026-12-01', concluidaPor: 'Jessica' });
  p.etapaAtual = 'retirada-equipamentos';
  p.tarefas.push({ id: '7.99', etapa: 'retirada-equipamentos', tipo: 'decisao', descricao: 'Os equipamentos foram devolvidos ou retirados?', data: '2027-01-04', status: 'pendente' });
  await repositorio.salvarProcesso(p);

  await reajustarAgenda({ repositorio, cronograma, hoje: '2026-12-17' });
  const depois = await repositorio.obter('7');
  const pend = depois.tarefas.filter((t) => t.etapa === 'retirada-equipamentos' && t.status === 'pendente');
  assert.deepStrictEqual(pend.map((t) => [t.tipo, t.data]), [['contato', '2026-12-17'], ['contato', '2026-12-21'], ['decisao', '2026-12-22']]);
  assert.strictEqual(depois.tarefas.find((t) => t.id === '7.99').status, 'cancelada');
  assert.strictEqual(depois.avisoResponsavel.sgp, 'miguel_santana');

  // Rodar de novo não refaz.
  await reajustarAgenda({ repositorio, cronograma, hoje: '2026-12-18' });
  assert.strictEqual((await repositorio.obter('7')).tarefas.filter((t) => t.status === 'pendente').length, 3);
});

test('quem já estava no cancelamento com a notificação pendente ganha o "Enviei" e o print', async () => {
  const { criarProcesso, posicionar } = require('../src/cronograma/motor');
  const { reajustarAgenda } = require('../src/processos/servico');
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '8', cliente: { id: '8', nome: 'Antigo', contrato: '8' }, bloqueadoEm: '2026-10-01', inicio: '2026-10-02', cronograma });
  posicionar(p, { etapaId: 'cancelamento', por: 'J', data: '2026-12-14' }, cronograma);
  // Como ficava antes: a notificação era uma ação comum ("Feito").
  const aviso = p.tarefas.find((t) => t.descricao === 'Enviar notificação de cancelamento ao cliente' && t.status === 'pendente');
  aviso.tipo = 'acao';
  await repositorio.salvarProcesso(p);
  await reajustarAgenda({ repositorio, cronograma, hoje: '2026-12-17' });
  const depois = await repositorio.obter('8');
  const t = depois.tarefas.find((x) => x.id === aviso.id);
  assert.strictEqual(t.tipo, 'contato');
  assert.strictEqual(t.status, 'pendente');
  assert.ok(depois.tarefas.filter((x) => x.etapa === 'cancelamento' && x.status === 'pendente' && x.id !== t.id).every((x) => x.tipo === 'acao'));
});
