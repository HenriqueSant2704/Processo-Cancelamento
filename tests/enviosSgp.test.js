const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { carregarCronograma } = require('../src/config');
const { criarApp } = require('../src/web/app');
const { RepositorioJson } = require('../src/processos/repositorio');
const { criarFonteExemplo } = require('../src/integracoes/sgp/exemplo');
const { criarProcesso } = require('../src/cronograma/motor');
const { criarEnviosSgp, recuperarRegistrosPerdidos } = require('../src/processos/enviosSgp');
const { criarSessaoWeb } = require('../src/integracoes/sgp/sessaoWeb');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const print = { nome: 'conversa.png', tipo: 'image/png', base64: `data:image/png;base64,${PNG.toString('base64')}` };
const silencio = { error: () => {}, log: () => {} };

function subir(t, opcoes) {
  const servidor = http.createServer(criarApp({ cronograma: carregarCronograma(), criarSgp: criarFonteExemplo, modoDemo: true, ...opcoes })).listen(0);
  t.after(() => servidor.close());
  const base = `http://127.0.0.1:${servidor.address().port}`;
  return async (caminho, corpo) => {
    const r = await fetch(base + caminho, { method: corpo ? 'POST' : 'GET', body: corpo ? JSON.stringify(corpo) : undefined, headers: corpo ? { 'Content-Type': 'application/json' } : {} });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
}

test('SGP recusando o login: registro e prints ficam guardados, aviso aparece e tudo sai quando o acesso volta', async (t) => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '29', cliente: { id: '11403', nome: 'Cliente', contrato: '11403' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '261118131700' };
  await repositorio.salvarProcesso(p);
  let travado = true;
  const comentados = [];
  const anexados = [];
  const negar = () => { throw new Error('O SGP passou a pedir a verificação anti-robô (captcha) no login, e o usuário da integração não consegue entrar.'); };
  const comentar = async (c) => { if (travado) negar(); comentados.push(c); };
  const anexar = async (a) => { if (travado) negar(); anexados.push(a); };
  const enviosSgp = criarEnviosSgp({ repositorio, comentar, anexar, log: silencio });
  const chamar = subir(t, { repositorio, comentarOcorrenciaSgp: comentar, anexarOcorrenciaSgp: anexar, enviosSgp });
  const d = '?data=2026-11-16';
  const aviso = p.tarefas.find((x) => x.tipo === 'contato');

  const r = await chamar(`/api/tarefas/${aviso.id}/concluir${d}`, { por: 'Jessica', observacao: 'REGISTRO DE TENTATIVAS DE CONTATO\n\nLigação realizada às 11h07.', registro: true, prints: [print, print] });
  assert.strictEqual(r.status, 200); // a tela não quebra
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 0);
  const painel = (await chamar(`/api/painel${d}`)).json;
  assert.strictEqual(painel.envioSgp.ok, false);
  assert.match(painel.envioSgp.erro, /captcha/);
  assert.deepStrictEqual(painel.envioSgp.pendentes, { comentarios: 1, arquivos: 2 });

  travado = false;
  const depois = (await chamar(`/api/sgp/reenviar${d}`, {})).json;
  assert.strictEqual(depois.ok, true);
  assert.deepStrictEqual(depois.pendentes, { comentarios: 0, arquivos: 0 });
  assert.strictEqual(comentados.length, 1);
  assert.strictEqual(comentados[0].numero, '261118131700');
  assert.match(comentados[0].texto, /Registro: .*Ligação realizada às 11h07/s);
  assert.strictEqual(anexados.length, 2);
  assert.match(anexados[0].descricao, /^Print: /);
  assert.ok((await repositorio.listarAnexos('29')).every((a) => a.enviadoSgpEm));
  // Rodar de novo não repete nada.
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 1);
  assert.strictEqual(anexados.length, 2);
});

test('comentário que falha numa ocorrência segura os seguintes dela, mas não os das outras', async () => {
  const repositorio = new RepositorioJson(null);
  const enviados = [];
  const comentar = async (c) => { if (c.numero === 'A' && c.texto === 'a1') throw new Error('HTTP 500'); enviados.push(c.texto); };
  const envios = criarEnviosSgp({ repositorio, comentar, log: silencio });
  await repositorio.salvarComentarioSgp({ processoId: '1', numero: 'A', texto: 'a1' });
  await repositorio.salvarComentarioSgp({ processoId: '1', numero: 'A', texto: 'a2' });
  await repositorio.salvarComentarioSgp({ processoId: '2', numero: 'B', texto: 'b1' });
  const e = await envios.processar();
  assert.deepStrictEqual(enviados, ['b1']);
  assert.strictEqual(e.ok, false);
  assert.strictEqual(e.pendentes.comentarios, 2);
});

test('recuperar registros perdidos: põe na fila só o que não está no SGP nem na fila', async () => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '29', cliente: { id: '11403', nome: 'Cliente', contrato: '11403' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '261118131700' };
  const [a1, a2, a3] = p.tarefas.filter((x) => x.tipo === 'contato');
  Object.assign(a1, { status: 'concluida', concluidaEm: '2026-11-18', concluidaPor: 'Jessica', observacao: 'REGISTRO DE TENTATIVAS DE CONTATO\n\nLigação antiga feita antes do corte.' });
  Object.assign(a2, { status: 'concluida', concluidaEm: '2026-11-25', concluidaPor: 'Jessica', observacao: 'REGISTRO DE TENTATIVAS DE CONTATO\n\nLigação realizada às 10h00 para 1799999. Chamou.' });
  Object.assign(a3, { status: 'concluida', concluidaEm: '2026-12-09', concluidaPor: 'Jessica', observacao: 'REGISTRO DE TENTATIVAS DE CONTATO\n\nLigação realizada às 11h07 para 17991394152. O telefone chamou.' });
  await repositorio.salvarProcesso(p);
  // a2 já está no SGP (escrito com HTML e &nbsp;, como o SGP devolve).
  const comentariosPorContrato = new Map([['11403', [{ numero: '1', comentarios: [{ comentario: '<p>REGISTRO DE TENTATIVAS DE CONTATO</p><p>Ligação&nbsp;realizada às 10h00 para 1799999. Chamou.</p>' }] }]]]);
  const fila = [];
  const args = {
    processos: [p], repositorio, comentariosPorContrato, desde: '2026-11-19',
    htmlRegistro: (proc, t) => ({ html: `<p>Registro: ${t.descricao}</p>`, texto: `Registro: ${t.descricao}\n${t.observacao}` }),
    enfileirar: async (c) => { fila.push(c); await repositorio.salvarComentarioSgp(c); },
  };
  const r = await recuperarRegistrosPerdidos(args);
  assert.deepStrictEqual(r.map((x) => x.tarefaId), [a3.id]);
  assert.strictEqual(fila[0].numero, '261118131700');
  // Segunda vez (ex.: servidor reiniciou): já está na fila, não repete.
  assert.strictEqual((await recuperarRegistrosPerdidos(args)).length, 0);
});

test('login do SGP com captcha: mensagem clara para pedir liberação ao suporte', async () => {
  const buscar = async (url, op = {}) => {
    const cab = new Headers();
    cab.append('set-cookie', 'csrftoken=abc; Path=/');
    if (!op.method) return new Response('<form><script src="/static/all/js/altcha/altcha_form.js"></script></form>', { status: 200, headers: cab });
    return new Response('<ul class="errorlist"><li>Este campo é obrigatório.</li></ul>', { status: 200, headers: cab });
  };
  const sessao = criarSessaoWeb({ origem: 'https://sgp.exemplo', usuario: 'u', senha: 's', buscar });
  await assert.rejects(sessao.entrar(), /captcha.*suporte do SGP/s);
});

test('ocorrência criada pelo sistema: o comentário de abertura vai pela fila e sai quando o SGP aceita', async (t) => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '31', cliente: { id: '500', nome: 'Cliente', contrato: '500' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  await repositorio.salvarProcesso(p);
  const etapa = cronograma.etapas.find((e) => e.ocorrenciaSgp && p.tarefas.some((x) => x.etapa === e.id && x.descricao === e.ocorrenciaSgp.acao));
  const tarefa = p.tarefas.find((x) => x.etapa === etapa.id && x.descricao === etapa.ocorrenciaSgp.acao);
  let travado = true;
  const comentados = [];
  const comentar = async (c) => { if (travado) throw new Error('O SGP passou a pedir a verificação anti-robô (captcha) no login.'); comentados.push(c); };
  const enviosSgp = criarEnviosSgp({ repositorio, comentar, log: silencio });
  const chamar = subir(t, { repositorio, comentarOcorrenciaSgp: comentar, enviosSgp, criarOcorrenciaSgp: async (d) => ({ protocolo: '888', tipo: d.tipoNome }) });
  const r = await chamar(`/api/tarefas/${tarefa.id}/ocorrencia?data=2026-11-16`, { por: 'Jessica', conteudo: 'Abrindo a negativação.' });
  assert.strictEqual(r.status, 200);
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 0);
  assert.strictEqual((await repositorio.contarPendentesSgp()).comentarios, 1); // guardado, não perdido
  travado = false;
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 1);
  assert.strictEqual(comentados[0].numero, '888');
  assert.match(comentados[0].texto, /aberta pelo sistema/i);
});

test('promessa: o marcador {dataPromessa} vira a data escolhida no comentário', async (t) => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '32', cliente: { id: '501', nome: 'Cliente', contrato: '501' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  p.ocorrencia = { numero: '999' };
  await repositorio.salvarProcesso(p);
  const comentados = [];
  const comentar = async (c) => { comentados.push(c); };
  const enviosSgp = criarEnviosSgp({ repositorio, comentar, log: silencio });
  const chamar = subir(t, { repositorio, comentarOcorrenciaSgp: comentar, enviosSgp });
  const r = await chamar('/api/processos/32/promessa?data=2026-11-16', { por: 'Jessica', dataPromessa: '2026-11-25', mensagem: 'O cliente prometeu regularizar até {dataPromessa}.' });
  assert.strictEqual(r.status, 200);
  await enviosSgp.processar();
  const texto = comentados.map((c) => c.texto + c.html).join(' ');
  assert.match(texto, /25\/11\/2026/);
  assert.doesNotMatch(texto, /\{dataPromessa\}/);
});

test('ação em cliente ainda sem ocorrência: o comentário fica guardado e sai quando a ocorrência é ligada', async (t) => {
  const cronograma = carregarCronograma();
  const repositorio = new RepositorioJson(null);
  const p = criarProcesso({ id: '33', cliente: { id: '502', nome: 'Cliente', contrato: '502' }, bloqueadoEm: '2026-11-15', inicio: '2026-11-16', cronograma });
  await repositorio.salvarProcesso(p);
  const comentados = [];
  const comentar = async (c) => { comentados.push(c); };
  const enviosSgp = criarEnviosSgp({ repositorio, comentar, log: silencio });
  const chamar = subir(t, { repositorio, comentarOcorrenciaSgp: comentar, enviosSgp });
  const r = await chamar('/api/processos/33/promessa?data=2026-11-16', { por: 'Jessica', dataPromessa: '2026-11-25', mensagem: 'Prometeu pagar.' });
  assert.strictEqual(r.status, 200);
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 0);
  await repositorio.atualizarOcorrencia('33', '1234');
  await enviosSgp.processar();
  assert.strictEqual(comentados.length, 1);
  assert.strictEqual(comentados[0].numero, '1234');
});

// Sessão web: o SGP responde 307 ao comentário.
function sgpFalso(respostaComentario) {
  const chamadas = [];
  const buscar = async (url, op = {}) => {
    chamadas.push({ url, metodo: op.method || 'GET' });
    const cab = new Headers();
    if (url.endsWith('/accounts/login/')) {
      cab.append('set-cookie', 'csrftoken=abc; Path=/');
      if (op.method === 'POST') { cab.append('set-cookie', 'sessionid=s1; Path=/'); cab.set('location', '/admin/'); return new Response(null, { status: 302, headers: cab }); }
      return new Response('<form></form>', { status: 200, headers: cab });
    }
    return respostaComentario(url, chamadas);
  };
  return { buscar, chamadas };
}

test('comentário: 307 para outro caminho do SGP repete o POST lá', async () => {
  const { buscar, chamadas } = sgpFalso((url) => {
    if (url.includes('/crm/atendimento/')) return new Response(null, { status: 307, headers: { location: '/novo/ocorrencia/9/comentario/' } });
    return new Response(JSON.stringify({ id: 77 }), { status: 200 });
  });
  const sessao = criarSessaoWeb({ origem: 'https://sgp.exemplo', usuario: 'u', senha: 's', buscar });
  const r = await sessao.comentar({ ocorrenciaId: 9, texto: 'oi' });
  assert.strictEqual(r.comentarioId, 77);
  assert.strictEqual(chamadas.filter((c) => c.metodo === 'POST' && c.url.includes('/novo/')).length, 1);
});

test('comentário: 307 para o login entra de novo e, se insistir, diz para onde o SGP mandou', async () => {
  const { buscar, chamadas } = sgpFalso(() => new Response(null, { status: 307, headers: { location: '/accounts/login/?next=/crm/' } }));
  const sessao = criarSessaoWeb({ origem: 'https://sgp.exemplo', usuario: 'u', senha: 's', buscar });
  await assert.rejects(sessao.comentar({ ocorrenciaId: 9, texto: 'oi' }), /HTTP 307, mandou para \/accounts\/login\//);
  assert.strictEqual(chamadas.filter((c) => c.metodo === 'POST' && c.url.endsWith('/accounts/login/')).length, 2);
});
