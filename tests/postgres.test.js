// Testa o banco de verdade (Postgres) usando o PGlite, um Postgres que roda em memória.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { PGlite } = require('@electric-sql/pglite');
const { criarBancoPglite, migrar } = require('../src/banco/conexao');
const { RepositorioPostgres } = require('../src/processos/repositorioPostgres');
const { Usuarios } = require('../src/auth/usuarios');
const { carregarCronograma } = require('../src/config');
const { criarProcesso, concluirTarefa } = require('../src/cronograma/motor');
const { sincronizar } = require('../src/processos/servico');
const { criarFonteExemplo } = require('../src/integracoes/sgp/exemplo');
const { criarApp } = require('../src/web/app');

const cronograma = carregarCronograma();

async function novoBanco(t) {
  const banco = criarBancoPglite(new PGlite());
  await migrar(banco);
  await migrar(banco); // rodar duas vezes não pode dar erro
  t.after(() => banco.fechar());
  return banco;
}

test('repositório Postgres: salva, lê e avança o processo', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const id = await repo.proximoId();
  const p = criarProcesso({ id, cliente: { id: '55', nome: 'Cliente Teste', contrato: 'C-55' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  await repo.salvarProcesso(p);

  assert.ok(await repo.processoAtivoDoCliente('55'));
  const lido = await repo.obter(id);
  assert.strictEqual(lido.cliente.nome, 'Cliente Teste');
  assert.deepStrictEqual(lido.tarefas.map((t) => t.data), p.tarefas.map((t) => t.data));
  assert.strictEqual(lido.historico.length, 2);

  const decisao = lido.tarefas.find((t) => t.tipo === 'decisao');
  concluirTarefa(lido, decisao.id, { por: 'Jessica', data: '2026-11-23', resposta: 'nao', observacao: 'Não atendeu' }, cronograma);
  await repo.salvarProcesso(lido);

  const depois = await repo.obter(id);
  assert.strictEqual(depois.etapaAtual, 'negativacao');
  assert.strictEqual(depois.tarefas.find((t) => t.id === decisao.id).resposta, 'nao');
  assert.ok(depois.tarefas.some((t) => t.descricao === 'Negativar o cliente' && t.status === 'pendente'));
  assert.strictEqual((await repo.listar()).length, 1);
});

test('repositório Postgres: duas pessoas salvando o mesmo cliente ao mesmo tempo', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const p = criarProcesso({ id: await repo.proximoId(), cliente: { id: '1', nome: 'A', contrato: 'C-1' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  await repo.salvarProcesso(p);

  const daJessica = await repo.obter(p.id);
  const doRafael = await repo.obter(p.id);
  concluirTarefa(daJessica, daJessica.tarefas[0].id, { por: 'Jessica', data: '2026-11-16' }, cronograma);
  await repo.salvarProcesso(daJessica);
  concluirTarefa(doRafael, doRafael.tarefas[1].id, { por: 'Rafael', data: '2026-11-16' }, cronograma);
  await assert.rejects(repo.salvarProcesso(doRafael), /Outra pessoa atualizou/);
});

test('sincronizar com Postgres não duplica clientes', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const hoje = '2026-11-17';
  assert.strictEqual((await sincronizar({ sgp: criarFonteExemplo(hoje), repositorio: repo, cronograma, hoje })).novos.length, 2);
  assert.strictEqual((await sincronizar({ sgp: criarFonteExemplo(hoje), repositorio: repo, cronograma, hoje })).novos.length, 0);
});

test('login: usuário, senha, sessão e proteção da tela', async (t) => {
  const banco = await novoBanco(t);
  const usuarios = new Usuarios(banco);
  const { senha } = await usuarios.criar({ login: 'jessica', nome: 'Jessica Silva' });
  assert.ok(senha.length >= 10);
  await assert.rejects(usuarios.criar({ login: 'jessica', nome: 'Outra' }), /Já existe/);
  assert.strictEqual(await usuarios.autenticar('jessica', 'errada'), null);
  assert.strictEqual((await usuarios.autenticar('JESSICA', senha)).nome, 'Jessica Silva');

  const app = criarApp({ repositorio: new RepositorioPostgres(banco), usuarios, cronograma, criarSgp: criarFonteExemplo });
  const servidor = http.createServer(app).listen(0);
  t.after(() => servidor.close());
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const json = { 'Content-Type': 'application/json' };

  // Sem login: tela redireciona e API recusa.
  const tela = await fetch(base + '/', { redirect: 'manual' });
  assert.strictEqual(tela.status, 302);
  assert.strictEqual(tela.headers.get('location'), '/login.html');
  assert.strictEqual((await fetch(base + '/api/painel')).status, 401);
  assert.strictEqual((await fetch(base + '/login.html')).status, 200);

  const errado = await fetch(base + '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ login: 'jessica', senha: 'x' }) });
  assert.strictEqual(errado.status, 401);

  const certo = await fetch(base + '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ login: 'jessica', senha }) });
  assert.strictEqual(certo.status, 200);
  const cookieBruto = certo.headers.get('set-cookie');
  assert.match(cookieBruto, /HttpOnly/);
  const cookie = cookieBruto.split(';')[0];

  assert.strictEqual((await (await fetch(base + '/api/eu', { headers: { Cookie: cookie } })).json()).nome, 'Jessica Silva');
  await fetch(base + '/api/sincronizar', { method: 'POST', headers: { ...json, Cookie: cookie }, body: '{}' });
  for (let s = { emAndamento: true }; s.emAndamento; ) s = await (await fetch(base + '/api/sincronizacao', { headers: { Cookie: cookie } })).json();
  const painel = await (await fetch(base + '/api/painel', { headers: { Cookie: cookie } })).json();
  const tarefa = painel.clientes[0].paraHoje[0];

  // O nome registrado vem da sessão, não do que o navegador manda.
  const r = await fetch(`${base}/api/tarefas/${tarefa.id}/concluir`, { method: 'POST', headers: { ...json, Cookie: cookie }, body: JSON.stringify({ por: 'Outra Pessoa' }) });
  const detalhe = await r.json();
  assert.strictEqual(detalhe.tarefas.find((x) => x.id === tarefa.id).concluidaPor, 'Jessica Silva');

  // Trocar senha e sair.
  const troca = await fetch(base + '/api/senha', { method: 'POST', headers: { ...json, Cookie: cookie }, body: JSON.stringify({ senhaAtual: senha, novaSenha: 'nova-senha-123' }) });
  assert.strictEqual(troca.status, 200);
  await fetch(base + '/api/sair', { method: 'POST', headers: { ...json, Cookie: cookie }, body: '{}' });
  assert.strictEqual((await fetch(base + '/api/painel', { headers: { Cookie: cookie } })).status, 401);
  assert.ok(await usuarios.autenticar('jessica', 'nova-senha-123'));

  // Usuário desativado não entra mais.
  await usuarios.desativar('jessica');
  assert.strictEqual(await usuarios.autenticar('jessica', 'nova-senha-123'), null);
});

test('Postgres: anota o 1º dia em que cada contrato foi visto suspenso', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  let vistos = await repo.registrarSuspensos(['11', '12'], '2026-11-16', 1);
  assert.strictEqual(vistos.get('11'), '2026-11-15'); // 1ª vez: já conta como suspenso há 1 dia
  vistos = await repo.registrarSuspensos(['11', '13'], '2026-11-17', 1);
  assert.strictEqual(vistos.get('11'), '2026-11-15'); // mantém a data
  assert.strictEqual(vistos.get('13'), '2026-11-17'); // novo conta a partir de hoje
  assert.strictEqual(vistos.has('12'), false); // deixou de estar suspenso
});

test('usuário ligado ao username do SGP aparece na sessão', async (t) => {
  const usuarios = new Usuarios(await novoBanco(t));
  const { senha } = await usuarios.criar({ login: 'jessica', nome: 'Jessica' });
  await usuarios.definirSgp('jessica', 'jessica_rasteiro');
  const u = await usuarios.autenticar('jessica', senha);
  const { token } = await usuarios.criarSessao(u.id);
  assert.strictEqual((await usuarios.usuarioDaSessao(token)).sgpLogin, 'jessica_rasteiro');
  await assert.rejects(usuarios.definirSgp('jessica', 'nome com espaço'), /inválido/);
});

test('Postgres: guarda e atualiza a ficha do cliente por contrato', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  assert.strictEqual(await repo.obterFicha('C-1'), null);
  await repo.salvarFichas(new Map([['C-1', { plano: 'A', telefones: ['1'] }], ['C-2', { plano: 'B' }]]), '2026-11-18');
  await repo.salvarFichas(new Map([['C-1', { plano: 'C', telefones: [] }]]), '2026-11-19');
  assert.deepStrictEqual(await repo.obterFicha('C-1'), { plano: 'C', telefones: [], em: '2026-11-19' });
  assert.deepStrictEqual(await repo.obterFicha('C-2'), { plano: 'B', em: '2026-11-18' });
});

test('Postgres: data remarcada de uma tarefa existente fica gravada (aviso atrasado e feriado)', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const id = await repo.proximoId();
  const p = criarProcesso({ id, cliente: { id: '77', nome: 'Cliente', contrato: 'C-77' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  await repo.salvarProcesso(p);
  const salvo = await repo.obter(id);
  const primeiro = salvo.tarefas.find((x) => x.tipo === 'contato');
  concluirTarefa(salvo, primeiro.id, { por: 'Jessica', data: '2026-11-17' }, cronograma); // um dia atrasado
  await repo.salvarProcesso(salvo);
  const relido = await repo.obter(id);
  const datas = relido.tarefas.filter((x) => x.status === 'pendente' && x.tipo === 'contato').map((x) => x.data);
  assert.deepStrictEqual(datas, ['2026-11-19', '2026-11-23']);
  // Dia escolhido à mão também fica gravado.
  const { mudarDiaAviso } = require('../src/cronograma/motor');
  const segundo = relido.tarefas.filter((x) => x.tipo === 'contato')[1];
  mudarDiaAviso(relido, segundo.id, { novaData: '2026-11-18', por: 'Jessica', data: '2026-11-17' }, cronograma);
  await repo.salvarProcesso(relido);
  const doisAvisos = (await repo.obter(id)).tarefas.filter((x) => x.status === 'pendente' && x.tipo === 'contato');
  assert.deepStrictEqual(doisAvisos.map((x) => [x.data, Boolean(x.diaEscolhido)]), [['2026-11-18', true], ['2026-11-20', false]]);
});

test('Postgres: guarda a autorização do supervisor', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const id = await repo.proximoId();
  const p = criarProcesso({ id, cliente: { id: '88', nome: 'Cliente', contrato: 'C-88' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.autorizacao = { status: 'aguardando', etapa: 'negativacao', pedidoEm: '2026-11-23', visto: true };
  await repo.salvarProcesso(p);
  const lido = await repo.obter(id);
  assert.deepStrictEqual(lido.autorizacao, p.autorizacao);
  lido.autorizacao.status = 'autorizado';
  await repo.salvarProcesso(lido);
  assert.strictEqual((await repo.obter(id)).autorizacao.status, 'autorizado');
  assert.strictEqual((await repo.listar())[0].autorizacao.status, 'autorizado');
});

test('repositório Postgres: prints dos avisos (anexos)', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const dados = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const id = await repo.salvarAnexo({ processoId: '7', tarefaId: '7.2', nome: 'p.png', tipo: 'image/png', dados, em: '2026-11-19', por: 'Jessica' });
  const lista = await repo.listarAnexos('7');
  assert.deepStrictEqual(lista, [{ id, tarefaId: '7.2', nome: 'p.png', tipo: 'image/png', tamanho: 7, em: '2026-11-19', por: 'Jessica', enviadoSgpEm: null }]);
  assert.ok((await repo.obterAnexo(id)).dados.equals(dados));
  await repo.marcarAnexoEnviado(id, '2026-11-20');
  assert.strictEqual((await repo.listarAnexos('7'))[0].enviadoSgpEm, '2026-11-20');
  assert.strictEqual(await repo.obterAnexo('x'), null);
});

test('repositório Postgres: fila de envios ao SGP (comentários e arquivos pendentes)', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const p = criarProcesso({ id: 29, cliente: { id: '9', nome: 'C', contrato: '9' }, bloqueadoEm: '2026-11-01', inicio: '2026-11-02', cronograma });
  p.ocorrencia = { numero: '555' };
  await repo.salvarProcesso(p);
  const c1 = await repo.salvarComentarioSgp({ processoId: '29', numero: '555', html: '<p>a</p>', texto: 'a', marcar: ['admin'] });
  const dados = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const a1 = await repo.salvarAnexo({ processoId: '29', tarefaId: p.tarefas[1].id, nome: 'p.png', tipo: 'image/png', dados, em: '2026-12-09', por: 'Jessica' });
  assert.deepStrictEqual(await repo.contarPendentesSgp(), { comentarios: 1, arquivos: 1 });
  const [c] = await repo.comentariosSgpPendentes();
  assert.deepStrictEqual([c.id, c.numero, c.marcar], [c1, '555', ['admin']]);
  const [a] = await repo.anexosSgpPendentes();
  assert.strictEqual(a.numero, '555');
  assert.match(a.descricao, /^Print: /);
  assert.ok(a.dados.equals(dados));
  await repo.marcarComentarioSgp(c1, { erro: 'captcha', contaTentativa: false });
  await repo.marcarAnexoErro(a1, 'captcha');
  assert.deepStrictEqual(await repo.contarPendentesSgp(), { comentarios: 1, arquivos: 1 });
  await repo.marcarComentarioSgp(c1, { enviadoEm: new Date().toISOString() });
  await repo.marcarAnexoEnviado(a1, '2026-12-10');
  assert.deepStrictEqual(await repo.contarPendentesSgp(), { comentarios: 0, arquivos: 0 });
  assert.deepStrictEqual((await repo.comentariosSgpDoProcesso('29')).map((x) => x.enviado), [true]);
});

test('repositório Postgres: comentário de processo ainda sem ocorrência espera e sai quando ela é ligada', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const p = criarProcesso({ id: 30, cliente: { id: '10', nome: 'C', contrato: '10' }, bloqueadoEm: '2026-11-01', inicio: '2026-11-02', cronograma });
  await repo.salvarProcesso(p);
  await repo.salvarComentarioSgp({ processoId: '30', numero: '', html: '<p>x</p>', texto: 'x', marcar: [] });
  assert.deepStrictEqual(await repo.comentariosSgpPendentes(), []);
  assert.strictEqual((await repo.contarPendentesSgp()).comentarios, 0);
  await repo.atualizarOcorrencia('30', '777');
  const [c] = await repo.comentariosSgpPendentes();
  assert.strictEqual(c.numero, '777');
  assert.strictEqual((await repo.contarPendentesSgp()).comentarios, 1);
});

test('repositório Postgres: número da ocorrência criada pelo sistema fica gravado', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const p = criarProcesso({ id: 1, cliente: { id: '9', nome: 'C', contrato: '9' }, bloqueadoEm: '2026-11-01', inicio: '2026-11-02', cronograma });
  await repo.salvarProcesso(p);
  const lido = await repo.obter('1');
  lido.ocorrencia = { numero: '261119134800' };
  await repo.salvarProcesso(lido);
  assert.strictEqual((await repo.obter('1')).ocorrencia.numero, '261119134800');
});

test('repositório Postgres: guarda os comentários lidos do Lucas (supervisor)', async (t) => {
  const repo = new RepositorioPostgres(await novoBanco(t));
  const p = criarProcesso({ id: '1', cliente: { id: '9', nome: 'Gleice', contrato: '9' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '777' };
  await repo.salvarProcesso(p);
  const { lerAutorizacoes } = require('../src/processos/servico');
  const sgp = { comentariosDaOcorrencia: async () => [{ usuario: 'admin', comentario: 'Autorizado', data_cadastro: '2026-11-20 19:00' }] };
  const r = await lerAutorizacoes({ sgp, repositorio: repo, cronograma, hoje: '2026-11-20', supervisor: 'admin', usuarioSistema: 'temis_integracao' });
  assert.strictEqual(r.comentarios.length, 1);
  const lido = await repo.obter('1');
  assert.strictEqual(lido.supervisor.ultimo.texto, 'Autorizado');
  assert.strictEqual((await repo.listar())[0].supervisor.lidos.length, 1);
  assert.strictEqual((await lerAutorizacoes({ sgp, repositorio: repo, cronograma, hoje: '2026-11-20', supervisor: 'admin', usuarioSistema: 'temis_integracao' })).comentarios.length, 0);
});

test('Postgres: ação que virou aviso ao cliente (notificação de cancelamento) fica gravada como aviso', async (t) => {
  const { posicionar } = require('../src/cronograma/motor');
  const { reajustarAgenda } = require('../src/processos/servico');
  const repo = new RepositorioPostgres(await novoBanco(t));
  const id = await repo.proximoId();
  const p = criarProcesso({ id, cliente: { id: '88', nome: 'Cliente', contrato: 'C-88' }, bloqueadoEm: '2026-10-01', inicio: '2026-10-02', cronograma });
  posicionar(p, { etapaId: 'cancelamento', por: 'J', data: '2026-12-14' }, cronograma);
  const aviso = p.tarefas.find((x) => x.status === 'pendente' && x.tipo === 'contato');
  aviso.tipo = 'acao'; // como estava gravado antes
  await repo.salvarProcesso(p);
  await reajustarAgenda({ repositorio: repo, cronograma, hoje: '2026-12-17' });
  assert.strictEqual((await repo.obter(id)).tarefas.find((x) => x.id === aviso.id).tipo, 'contato');
});
