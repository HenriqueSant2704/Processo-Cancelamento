const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { carregarCronograma } = require('../src/config');
const { criarApp } = require('../src/web/app');
const { RepositorioJson } = require('../src/processos/repositorio');
const { criarFonteExemplo } = require('../src/integracoes/sgp/exemplo');

function subir(t, opcoes) {
  const servidor = http.createServer(criarApp({ cronograma: carregarCronograma(), criarSgp: criarFonteExemplo, ...opcoes })).listen(0);
  t.after(() => servidor.close());
  const base = `http://127.0.0.1:${servidor.address().port}`;
  let cookie = '';
  const chamar = async (caminho, corpo) => {
    const r = await fetch(base + caminho, {
      method: corpo ? 'POST' : 'GET',
      body: corpo ? JSON.stringify(corpo) : undefined,
      headers: { ...(corpo ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      redirect: 'manual',
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* html */ }
    return { status: r.status, json, texto, headers: r.headers };
  };
  return { base, chamar };
}

test('API da tela (modo demonstração, sem login): sincronizar, painel, concluir e decidir', async (t) => {
  const { base, chamar } = subir(t, { repositorio: new RepositorioJson(null), modoDemo: true });
  const d = '?data=2026-11-16';

  const disparo = await chamar('/api/sincronizar' + d, {});
  assert.strictEqual(disparo.status, 202); // roda em segundo plano
  let status = disparo.json;
  while (status.emAndamento) status = (await chamar('/api/sincronizacao')).json;
  assert.strictEqual(status.ultima.ok, true);
  assert.strictEqual(status.ultima.novos.length, 3); // 2 suspensos + 1 pós-cancelamento

  const painel = (await chamar('/api/painel' + d)).json;
  assert.strictEqual(painel.resumo.clientesHoje, 3);
  assert.strictEqual(painel.resumo.paraHoje, 5); // 2 suspensos x (abrir ocorrência + 1º aviso) + 1º aviso do pós-cancelamento
  assert.strictEqual(painel.proximosDias.length, 10);

  const tarefa = painel.clientes[0].paraHoje[0];
  const feito = await chamar(`/api/tarefas/${tarefa.id}/concluir${d}`, { por: 'Jessica' });
  assert.strictEqual(feito.status, 200);
  assert.strictEqual(feito.json.tarefas.find((x) => x.id === tarefa.id).status, 'concluida');

  const decisao = feito.json.tarefas.find((x) => x.tipo === 'decisao');
  assert.strictEqual((await chamar(`/api/tarefas/${decisao.id}/concluir${d}`, { por: 'Jessica', resposta: 'sim' })).status, 400);
  const ok = await chamar(`/api/tarefas/${decisao.id}/concluir${d}`, { por: 'Jessica', resposta: 'sim', observacao: 'Pagou' });
  assert.strictEqual(ok.json.etapa.id, 'liberacao');

  assert.strictEqual((await chamar('/api/processos/999')).status, 404);
  assert.strictEqual((await fetch(base + '/%2e%2e/package.json')).status, 404);
  assert.match((await chamar('/')).texto, /Têmis/);
  assert.strictEqual((await chamar('/saude')).status, 200);

  // POST que não é JSON é recusado (proteção contra envios de outros sites).
  const form = await fetch(base + '/api/sincronizar', { method: 'POST', body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.strictEqual(form.status, 415);
});

test('fora do modo demonstração não dá para simular outro dia', async (t) => {
  const { chamar } = subir(t, { repositorio: new RepositorioJson(null) });
  const painel = (await chamar('/api/painel?data=2020-01-01')).json;
  assert.notStrictEqual(painel.hoje, '2020-01-01');
});

test('agenda de um dia futuro e ajuste de etapa pela API', async (t) => {
  const { chamar } = subir(t, { repositorio: new RepositorioJson(null), modoDemo: true });
  const d = '?data=2026-11-16';
  let s = (await chamar('/api/sincronizar' + d, {})).json;
  while (s.emAndamento) s = (await chamar('/api/sincronizacao')).json;

  const agenda = (await chamar('/api/agenda' + d + '&dia=2026-11-18')).json;
  assert.strictEqual(agenda.clientes.length, 3); // 2º aviso dos três clientes cai na quarta
  assert.ok(agenda.clientes.every((c) => c.paraHoje.every((x) => x.data === '2026-11-18')));
  assert.strictEqual((await chamar('/api/agenda' + d)).status, 400);

  const id = agenda.clientes.find((c) => c.fluxo === 'principal').id;
  const ajuste = await chamar(`/api/processos/${id}/ajustar${d}`, { por: 'Jessica', etapa: 'notificacao-negativacao', contatosFeitos: 1, dataReferencia: '2026-11-13' });
  assert.strictEqual(ajuste.status, 200);
  assert.ok(ajuste.json.etapasAjustaveis.length >= 4);
  const ruim = await chamar(`/api/processos/${id}/ajustar${d}`, { por: 'Jessica', etapa: 'aguardo-negativado' });
  assert.strictEqual(ruim.status, 400);
});

test('botão Criar no SGP: desligado por padrão; ligado cria, guarda o número e conclui a tarefa', async (t) => {
  const repositorio = new RepositorioJson(null);
  const desligado = subir(t, { repositorio, modoDemo: true });
  let s = (await desligado.chamar('/api/sincronizar?data=2026-11-16', {})).json;
  while (s.emAndamento) s = (await desligado.chamar('/api/sincronizacao')).json;
  const painel = (await desligado.chamar('/api/painel?data=2026-11-16')).json;
  const cliente = painel.clientes.find((c) => c.fluxo === 'principal');
  const detalhe = (await desligado.chamar(`/api/processos/${cliente.id}?data=2026-11-16`)).json;
  const tarefa = detalhe.paraHoje.find((x) => x.ocorrenciaTipo);
  assert.strictEqual(tarefa.ocorrenciaTipo, 'Financeiro - Negativação');
  assert.strictEqual((await desligado.chamar('/api/eu')).json.criarOcorrencia, false);
  assert.strictEqual((await desligado.chamar(`/api/tarefas/${tarefa.id}/ocorrencia`, { por: 'Jessica', conteudo: 'texto ok' })).status, 403);

  const pedidos = [];
  const ligado = subir(t, { repositorio, modoDemo: true, criarOcorrenciaSgp: async (p) => { pedidos.push(p); return { protocolo: '777', tipo: p.tipoNome }; } });
  const r = await ligado.chamar(`/api/tarefas/${tarefa.id}/ocorrencia`, { por: 'Jessica', conteudo: 'Cliente suspenso, abrindo negativação.' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.protocolo, '777');
  assert.strictEqual(pedidos[0].contrato, cliente.cliente.contrato);
  assert.strictEqual(r.json.detalhe.ocorrencia.numero, '777');
  assert.strictEqual(r.json.detalhe.tarefas.find((x) => x.id === tarefa.id).status, 'concluida');
  // Tarefa que não é de ocorrência é recusada
  const outra = r.json.detalhe.paraHoje.find((x) => !x.ocorrenciaTipo);
  assert.strictEqual((await ligado.chamar(`/api/tarefas/${outra.id}/ocorrencia`, { por: 'Jessica', conteudo: 'texto ok' })).status, 400);
});

test('promessa de pagamento pela API', async (t) => {
  const { chamar } = subir(t, { repositorio: new RepositorioJson(null), modoDemo: true });
  const d = '?data=2026-11-16';
  let s = (await chamar('/api/sincronizar' + d, {})).json;
  while (s.emAndamento) s = (await chamar('/api/sincronizacao')).json;
  const painel = (await chamar('/api/painel' + d)).json;
  const id = painel.clientes.find((c) => c.fluxo === 'principal').id;
  const r = await chamar(`/api/processos/${id}/promessa${d}`, { por: 'Jessica', dataPromessa: '2026-11-20', observacao: 'paga sexta' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.passo.id, 'promessa');
  assert.ok(r.json.tarefas.some((x) => x.promessa && x.data === '2026-11-20'));
  assert.strictEqual((await chamar(`/api/processos/${id}/promessa${d}`, { por: 'Jessica', dataPromessa: '2026-11-01' })).status, 400);
});

test('comentários automáticos na ocorrência a cada ação (quando ligado)', async (t) => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, responsavelSgp: 'jessica_rasteiro', comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const d = '?data=2026-11-16';
  const aviso = p.tarefas.find((x) => x.tipo === 'contato');
  await chamar(`/api/tarefas/${aviso.id}/concluir${d}`, { por: 'Jessica' });
  await chamar(`/api/processos/1/promessa${d}`, { por: 'Jessica', dataPromessa: '2026-11-20', observacao: 'paga sexta' });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(comentarios.length, 2);
  assert.strictEqual(comentarios[0].numero, '999');
  assert.match(comentarios[0].texto, /Notificação enviada ao cliente/);
  assert.match(comentarios[0].texto, /1ª de 3/);
  assert.match(comentarios[0].texto, /Jessica/);
  assert.match(comentarios[0].html, /<b>/);
  assert.deepStrictEqual(comentarios[0].marcar, []); // ninguém é marcado sozinho
  assert.match(comentarios[1].texto, /Promessa de pagamento registrada/);
  assert.match(comentarios[1].texto, /20\/11\/2026/);
});

test('fim de etapa e início da próxima: só marca quem a pessoa escolheu', async (t) => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, responsavelSgp: 'jessica_rasteiro', supervisorSgp: 'lucas_sgp', comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const decisao = p.tarefas.find((x) => x.tipo === 'decisao');
  await chamar(`/api/tarefas/${decisao.id}/concluir?data=2026-11-23`, { por: 'Jessica', resposta: 'nao', observacao: 'Sem retorno nas 3 tentativas', marcar: ['lucas_sgp', 'intruso'] });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(comentarios.length, 2);
  assert.deepStrictEqual(comentarios[0].marcar, ['lucas_sgp']); // só quem foi escolhido (e existe na lista)
  assert.match(comentarios[0].texto, /não regularizou/);
  assert.match(comentarios[0].texto, /Posso dar continuidade\?/);
  assert.deepStrictEqual(comentarios[1].marcar, []);
  assert.match(comentarios[1].texto, /Nova etapa: Negativar e avisar o cliente/);
  assert.match(comentarios[1].texto, /Negativar o cliente/);
});

test('mensagem própria da Jéssica substitui o texto automático no comentário', async (t) => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, responsavelSgp: 'jessica_rasteiro', supervisorSgp: 'admin', nomes: { admin: 'Lucas' }, comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const decisao = p.tarefas.find((x) => x.tipo === 'decisao');
  await chamar(`/api/tarefas/${decisao.id}/concluir?data=2026-11-17`, { por: 'Jessica', resposta: 'sim', observacao: 'Pagou', mensagem: 'Lucas, o cliente pagou com o desconto que você autorizou.' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(comentarios[0].marcar, []); // sem escolher ninguém, ninguém é marcado
  assert.match(comentarios[0].texto, /o cliente pagou com o desconto que você autorizou/);
  assert.doesNotMatch(comentarios[0].texto, /Resultado:/);
});

test('ficha do processo traz os dados do cliente do SGP depois da sincronização', async (t) => {
  const { chamar } = subir(t, { repositorio: new RepositorioJson(null), modoDemo: true });
  const d = '?data=2026-11-16';
  let status = (await chamar('/api/sincronizar' + d, {})).json;
  while (status.emAndamento) status = (await chamar('/api/sincronizacao')).json;
  const [primeiro] = (await chamar('/api/processos' + d)).json.processos;
  const ficha = (await chamar(`/api/processos/${primeiro.id}${d}`)).json;
  assert.strictEqual(ficha.dadosCliente.plano, 'Plano Exemplo 300 MB');
  assert.strictEqual(ficha.dadosCliente.frequencia.faturas, 3);
});

test('registro de tentativas no aviso e anotação livre: ficam no sistema e vão para a ocorrência sem marcar ninguém', async (t) => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, responsavelSgp: 'jessica_rasteiro', comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const d = '?data=2026-11-16';
  const texto = 'REGISTRO DE TENTATIVAS DE CONTATO\n\nLigação realizada às 12h28. O telefone chamou até a ligação ser encerrada.\n\nNo momento, não há disponibilidade para envio de SMS.';
  const aviso = p.tarefas.find((x) => x.tipo === 'contato');
  const r = await chamar(`/api/tarefas/${aviso.id}/concluir${d}`, { por: 'Jessica', observacao: texto, registro: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.tarefas.find((x) => x.id === aviso.id).observacao, texto); // detalhe do passo visível no sistema
  const nota = await chamar(`/api/processos/1/registro${d}`, { por: 'Jessica', texto: 'Cliente pediu para ligar depois das 18h.' });
  assert.strictEqual(nota.status, 200);
  assert.ok(nota.json.historico.some((h) => h.evento === 'registro' && /18h/.test(h.detalhes)));
  assert.strictEqual((await chamar(`/api/processos/1/registro${d}`, { por: 'Jessica', texto: '' })).status, 400);
  await new Promise((r2) => setTimeout(r2, 20));
  assert.strictEqual(comentarios.length, 2);
  assert.deepStrictEqual(comentarios.map((c) => c.marcar), [[], []]);
  assert.match(comentarios[0].texto, /Ligação realizada às 12h28/);
  assert.match(comentarios[0].html, /12h28[^<]*<br>/); // quebras de linha preservadas
  assert.match(comentarios[1].texto, /Registro do financeiro/);
});

test('scripts da tela não têm erro de sintaxe', () => {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  for (const arquivo of ['app.js', 'login.js']) execFileSync(process.execPath, ['--check', path.join(__dirname, '..', 'src', 'web', 'publico', arquivo)]);
});

test('mensagens prontas: cada passo vem com o texto padrão e quem pode ser marcado', async (t) => {
  const { criarProcesso, concluirTarefa } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  for (const x of p.tarefas.filter((y) => y.tipo !== 'decisao')) concluirTarefa(p, x.id, { por: 'Jessica', data: x.data }, cronograma);
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, supervisorSgp: 'admin', responsavelOsSgp: 'miguel_santana', nomes: { admin: 'Lucas', jessica_rasteiro: 'Jéssica', miguel_santana: 'Miguel' }, comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const eu = (await chamar('/api/eu')).json;
  assert.deepStrictEqual(eu.pessoas.map((x) => x.nome), ['Lucas', 'Jéssica', 'Miguel']);
  const d = '?data=2026-11-23';
  let ficha = (await chamar(`/api/processos/1${d}`)).json;
  const decisao = p.tarefas.find((x) => x.tipo === 'decisao');
  assert.match(ficha.modelos[decisao.id].nao, /negativação poderá ser realizada conforme previsto/);
  assert.match(ficha.modelos[decisao.id].sim, /regularizou/);
  ficha = (await chamar(`/api/tarefas/${decisao.id}/concluir${d}`, { por: 'Jessica', resposta: 'nao', observacao: 'Sem retorno', mensagem: ficha.modelos[decisao.id].nao, marcar: ['admin'] })).json;
  // Negativação: a última ação traz o texto "negativação realizada".
  const acoes = ficha.paraHoje.filter((x) => x.tipo === 'acao');
  assert.strictEqual(acoes.length, 2);
  assert.strictEqual(ficha.modelos[acoes[0].id], 'Negativar o cliente: feito.');
  const png = { nome: 'p.png', tipo: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };
  assert.strictEqual((await chamar(`/api/tarefas/${acoes[0].id}/concluir${d}`, { por: 'Jessica', print: png })).status, 200); // negativar exige arquivo
  ficha = (await chamar(`/api/processos/1${d}`)).json;
  assert.match(ficha.modelos[acoes[1].id], /a negativação foi devidamente realizada/);
  comentarios.length = 0;
  await chamar(`/api/tarefas/${acoes[1].id}/concluir${d}`, { por: 'Jessica', mensagem: ficha.modelos[acoes[1].id], marcar: ['admin'] });
  await new Promise((r) => setTimeout(r, 30));
  // Uma mensagem só no fim da etapa (a escrita), marcando quem foi escolhido; o início da próxima não marca ninguém.
  assert.strictEqual(comentarios.length, 2);
  assert.match(comentarios[0].texto, /negativação foi devidamente realizada/);
  assert.deepStrictEqual(comentarios[0].marcar, ['admin']);
  assert.deepStrictEqual(comentarios[1].marcar, []);
});

test('botão "Comentar na ocorrência": comentário com o nome de quem escreveu e só marca quem foi escolhido', async (t) => {
  const { criarProcesso } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, responsavelSgp: 'jessica_rasteiro', supervisorSgp: 'admin', nomes: { admin: 'Lucas', jessica_rasteiro: 'Jéssica' }, comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const d = '?data=2026-11-16';
  const r = await chamar(`/api/processos/1/registro${d}`, { por: 'Jéssica', texto: 'Lucas, o cliente pediu mais 5 dias. Posso esperar?', comentario: true, marcar: ['admin', 'intruso'] });
  assert.strictEqual(r.status, 200);
  await new Promise((r2) => setTimeout(r2, 20));
  assert.strictEqual(comentarios.length, 1);
  assert.strictEqual(comentarios[0].numero, '999');
  assert.deepStrictEqual(comentarios[0].marcar, ['admin']); // só quem existe na lista de pessoas
  assert.match(comentarios[0].texto, /Comentário de Jéssica/);
  assert.match(comentarios[0].texto, /mais 5 dias/);
});

test('retirada de equipamentos: passo do Miguel com 2 tentativas, aviso no sino dele e marcação no SGP', async (t) => {
  const { criarProcesso, posicionar } = require('../src/cronograma/motor');
  const repositorio = new RepositorioJson(null);
  const cronograma = carregarCronograma();
  const p = criarProcesso({ id: '1', cliente: { id: '50', nome: 'Cliente', contrato: '50' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  posicionar(p, { etapaId: 'cancelamento', por: 'Jessica', data: '2026-12-14' }, cronograma);
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentarios = [];
  const { chamar } = subir(t, { repositorio, modoDemo: true, supervisorSgp: 'admin', comentarOcorrenciaSgp: async (c) => { comentarios.push(c); } });
  const d = '?data=2026-12-14';

  // A Jéssica termina o cancelamento: o processo chega no passo do Miguel.
  let ficha;
  for (const tarefa of p.tarefas.filter((x) => x.etapa === 'cancelamento' && x.status === 'pendente')) {
    ficha = (await chamar(`/api/tarefas/${tarefa.id}/concluir${d}`, { por: 'Jessica' })).json;
  }
  assert.strictEqual(ficha.etapa.id, 'retirada-equipamentos');
  assert.strictEqual(ficha.etapa.responsavel, 'Miguel');
  const tentativas = ficha.tarefas.filter((x) => x.etapa === 'retirada-equipamentos' && x.status === 'pendente');
  assert.deepStrictEqual(tentativas.map((x) => [x.tipo, x.data]), [['contato', '2026-12-14'], ['contato', '2026-12-16'], ['decisao', '2026-12-17']]);
  assert.match(tentativas[0].descricao, /Tentativa de contato para retirar os equipamentos \(1ª de 2\)/);
  assert.strictEqual(ficha.paraHoje[0].responsavel, 'Miguel');

  // Comentário de início da etapa marca o Miguel no SGP.
  await new Promise((r) => setTimeout(r, 30));
  const inicio = comentarios.find((c) => /Nova etapa: Retirada de equipamentos/.test(c.texto));
  assert.ok(inicio, 'comentou o início da etapa');
  assert.deepStrictEqual(inicio.marcar, ['miguel_santana']);
  assert.match(inicio.texto, /Olá, Miguel!/);
  assert.match(inicio.texto, /1ª de 2/);

  // Sino: aparece para o Miguel, não para a Jéssica; some depois que ele abre.
  const sino = async (quem) => (await chamar(`/api/painel${d}&para=${encodeURIComponent(quem)}`)).json.notificacoes.filter((n) => n.tipo === 'responsavel');
  assert.strictEqual((await sino('Miguel Santana')).length, 1);
  assert.strictEqual((await sino('Jéssica')).length, 0);
  assert.strictEqual((await chamar(`/api/processos/1/autorizacao${d}`, { por: 'Miguel Santana', acao: 'visto' })).status, 200);
  assert.strictEqual((await sino('Miguel Santana')).length, 0);

  // Sem promessa de pagamento nesta etapa.
  assert.strictEqual((await chamar(`/api/processos/1/promessa${d}`, { por: 'Miguel', dataPromessa: '2026-12-20' })).status, 400);

  // As 2 tentativas e o "não foi retirado": comentários com o texto da retirada.
  comentarios.length = 0;
  await chamar(`/api/tarefas/${tentativas[0].id}/concluir${d}`, { por: 'Miguel' });
  await chamar(`/api/tarefas/${tentativas[1].id}/concluir?data=2026-12-16`, { por: 'Miguel' });
  const fim = (await chamar(`/api/tarefas/${tentativas[2].id}/concluir?data=2026-12-17`, { por: 'Miguel', resposta: 'nao', observacao: 'Não atendeu nas 2 tentativas', marcar: ['admin'] })).json;
  assert.strictEqual(fim.etapa.id, 'indenizacao');
  await new Promise((r) => setTimeout(r, 30));
  assert.match(comentarios[0].texto, /Tentativa de contato feita/);
  const encerrada = comentarios.find((c) => /Etapa encerrada: Retirada de equipamentos/.test(c.texto));
  assert.match(encerrada.texto, /Resultado: Não foi retirado/);
  assert.match(encerrada.texto, /2 tentativas de contato/);
  assert.deepStrictEqual(encerrada.marcar, ['admin']);
});

test('mudar o dia da mensagem pela API: simular não grava, confirmar traz para hoje', async (t) => {
  const { chamar } = subir(t, { repositorio: new RepositorioJson(null), modoDemo: true });
  const d = '?data=2026-11-16';
  let s = (await chamar('/api/sincronizar' + d, {})).json;
  while (s.emAndamento) s = (await chamar('/api/sincronizacao')).json;
  const cliente = (await chamar('/api/painel' + d)).json.clientes[0];
  const ficha = async () => (await chamar(`/api/processos/${cliente.id}${d}`)).json;
  const a2 = (await ficha()).tarefas.filter((x) => x.tipo === 'contato')[1];
  const previa = await chamar(`/api/tarefas/${a2.id}/dia${d}`, { por: 'Jessica', novaData: '2026-11-17', simular: true });
  assert.deepStrictEqual(previa.json.tarefas.map((x) => x.data).slice(1), ['2026-11-17', '2026-11-19', '2026-11-20']);
  assert.strictEqual((await ficha()).tarefas.find((x) => x.id === a2.id).data, '2026-11-18');
  const ok = await chamar(`/api/tarefas/${a2.id}/dia${d}`, { por: 'Jessica', novaData: '2026-11-16' });
  assert.strictEqual(ok.status, 200);
  assert.ok(ok.json.paraHoje.some((x) => x.id === a2.id));
  assert.strictEqual((await chamar(`/api/tarefas/${a2.id}/dia${d}`, { por: 'Jessica', novaData: '2026-11-15' })).status, 400);
});
