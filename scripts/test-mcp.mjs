/* Teste local do MCP com um "banco" em memória: node scripts/test-mcp.mjs */
import assert from "node:assert/strict";

process.env.MCP_SECRET = "segredo-de-teste-com-mais-de-24-caracteres";
let versao = 1;
let blob = {
  version: 2, settings: { emergencyGoal: 10000, reservaAncora: { emergencia: { valor: 8882.32, data: "2026-10-01" }, pessoal: { valor: 0, data: null } } },
  accounts: [
    { id: "c6", nome: "C6", temCartao: true, fechamento: 4, vencimento: 10, limite: 1150, saldoInicial: 1000, ancoraData: "2026-10-01" },
    { id: "nu", nome: "Nubank", temCartao: true, fechamento: 4, vencimento: 10, limite: 1200, saldoInicial: 0, ancoraData: "2026-10-01" },
    { id: "pt", nome: "Porto", temCartao: true, fechamento: 30, vencimento: 5, limite: 4000, saldoInicial: 0 },
  ],
  cats: [{ id: "al", nome: "Alimentação", icon: "🍔" }, { id: "ga", nome: "Gasolina", icon: "⛽" }, { id: "ou", nome: "Outros", icon: "📌" }],
  months: {}, dividas: [],
};
globalThis.__FINTRACK_TEST_STORE = {
  async load() { return { value: JSON.parse(JSON.stringify(blob)), updatedAt: String(versao) }; },
  async save(v, prev) { if (prev !== String(versao)) return false; blob = JSON.parse(JSON.stringify(v)); versao++; return true; },
};
const { default: handler } = await import("../api/mcp.js");

const r2 = (v) => Math.round(v * 100) / 100;
const chamar = async (corpo, k = process.env.MCP_SECRET, via = "query") => {
  const r = { code: 0, body: undefined, headers: {} };
  const res = { setHeader(n, v) { r.headers[n] = v; }, status(c) { r.code = c; return res; }, json(b) { r.body = b; return res; }, end() { return res; } };
  const req = via === "header" ? { method: "POST", query: {}, headers: { authorization: `Bearer ${k}` }, body: corpo } : { method: "POST", query: { k }, headers: {}, body: corpo };
  await handler(req, res);
  return r;
};
const tool = async (name, args) => {
  const r = await chamar({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const out = r.body.result; return { erro: !!out.isError, texto: out.content[0].text };
};

// protocolo
assert.equal((await chamar({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).body.result.protocolVersion, "2025-06-18");
assert.equal((await chamar({ jsonrpc: "2.0", method: "notifications/initialized" })).code, 202);
assert.equal((await chamar({ jsonrpc: "2.0", id: 2, method: "tools/list" })).body.result.tools.length, 22);
// autenticação
assert.equal((await chamar({ jsonrpc: "2.0", id: 1, method: "ping" }, "errado")).code, 401);
assert.equal((await chamar({ jsonrpc: "2.0", id: 1, method: "ping" }, process.env.MCP_SECRET, "header")).code, 200);
assert.equal((await chamar({ jsonrpc: "2.0", id: 1, method: "ping" }, "errado", "header")).code, 401);

// confirmação obrigatória
let t = await tool("fintrack_lancar_gasto", { descricao: "Cortineiro", valor: 20, categoria: "outros", conta: "c6" });
assert.ok(t.erro && /confirmação/.test(t.texto));
assert.equal(versao, 1);

// gasto débito
t = await tool("fintrack_lancar_gasto", { descricao: "Mercado", valor: 85.01, categoria: "alimentacao", conta: "C6", data: "2026-10-12", confirmado: true });
assert.ok(!t.erro, t.texto);
assert.equal(JSON.parse(t.texto).saldo_da_conta_agora, 914.99);
// duplicado
t = await tool("fintrack_lancar_gasto", { descricao: "Mercado", valor: 85.01, categoria: "alimentacao", conta: "C6", data: "2026-10-12", confirmado: true });
assert.ok(t.erro && /igual/.test(t.texto));
// nomes inexistentes
t = await tool("fintrack_lancar_gasto", { descricao: "x", valor: 1, categoria: "xyz", conta: "C6", confirmado: true });
assert.ok(t.erro && /Opções/.test(t.texto));

// crédito: fechamento dia 4; compra dia 18/10 no Santander-like (C6) cai na fatura de novembro; 2x
t = await tool("fintrack_lancar_credito", { descricao: "Ingresso", valor: 462.46, categoria: "outros", cartao: "Nubank", parcelas: 2, data: "2026-10-18", confirmado: true });
assert.ok(!t.erro, t.texto);
let j = JSON.parse(t.texto);
assert.equal(j.lancado.cai_na_fatura_de, "Novembro 2026");
assert.equal(blob.months["2026-11"].gastos[0].valor + blob.months["2026-12"].gastos[0].valor, 462.46);
// Porto fecha dia 30: compra dia 31 vai para o mês seguinte
t = await tool("fintrack_lancar_credito", { descricao: "Tênis", valor: 239, categoria: "outros", cartao: "Porto", data: "2026-10-31", confirmado: true });
assert.equal(JSON.parse(t.texto).lancado.cai_na_fatura_de, "Novembro 2026");

// entrada e transferência
t = await tool("fintrack_lancar_entrada", { fonte: "Alex", valor: 500, conta: "Nubank", data: "2026-10-31", confirmado: true });
assert.equal(JSON.parse(t.texto).saldo_da_conta_agora, 500);
t = await tool("fintrack_transferir", { de: "Nubank", para: "C6", valor: 500, data: "2026-10-31", confirmado: true });
j = JSON.parse(t.texto); assert.equal(j.saldo_origem_agora, 0); assert.equal(j.saldo_destino_agora, 1414.99);

// leitura
t = await tool("fintrack_resumo", { mes: "2026-10" });
j = JSON.parse(t.texto); assert.equal(j.entradas, 500); assert.equal(j.total_nas_contas, 1414.99);
t = await tool("fintrack_extrato", { mes: "2026-10", tipo: "gastos" });
assert.equal(JSON.parse(t.texto).gastos.length, 2);

// conflito de versão: outro escritor muda o bloco no meio → tenta de novo e conclui
const store = globalThis.__FINTRACK_TEST_STORE; const orig = store.load; let primeira = true;
store.load = async function () { const r = await orig(); if (primeira) { primeira = false; versao++; } return r; };
t = await tool("fintrack_lancar_entrada", { fonte: "Teste", valor: 10, conta: "C6", data: "2026-10-31", confirmado: true });
assert.ok(!t.erro, t.texto);
// ─── editar e apagar ───
const saldoC6 = async () => JSON.parse((await tool("fintrack_resumo", { mes: "2026-10" })).texto).contas.find((c) => c.nome === "C6").saldo;
t = await tool("fintrack_extrato", { mes: "2026-10", tipo: "gastos" });
const gMercado = JSON.parse(t.texto).gastos.find((g) => g.descricao === "Mercado");
assert.ok(gMercado.id);
// sem confirmação / sem campos / id inexistente
assert.ok((await tool("fintrack_editar_lancamento", { id: gMercado.id, valor: 90 })).texto.includes("confirmação"));
assert.ok((await tool("fintrack_editar_lancamento", { id: gMercado.id, confirmado: true })).texto.includes("Informe o que mudar"));
assert.ok((await tool("fintrack_editar_lancamento", { id: "nao-existe", valor: 1, confirmado: true })).texto.includes("Não achei"));
// editar valor e categoria
let s0 = await saldoC6();
t = await tool("fintrack_editar_lancamento", { id: gMercado.id, valor: 90.01, categoria: "gasolina", confirmado: true });
assert.ok(!t.erro, t.texto); j = JSON.parse(t.texto);
assert.equal(j.antes.valor, 85.01); assert.equal(j.depois.valor, 90.01); assert.equal(j.depois.categoria, "Gasolina");
assert.equal(r2(s0 - (await saldoC6())), 5);
// mesma coisa de novo: nada mudou
assert.ok((await tool("fintrack_editar_lancamento", { id: gMercado.id, valor: 90.01, confirmado: true })).texto.includes("Nada mudou"));
// mudar a data para outro mês move o lançamento
t = await tool("fintrack_editar_lancamento", { id: gMercado.id, data: "2026-11-02", confirmado: true });
j = JSON.parse(t.texto); assert.ok(j.movido_para.includes("Novembro"));
assert.ok(blob.months["2026-11"].gastos.some((g) => g.id === gMercado.id));
assert.ok(!blob.months["2026-10"].gastos.some((g) => g.id === gMercado.id));
// crédito: cartão não muda; fatura_mes move
t = await tool("fintrack_extrato", { mes: "2026-11", tipo: "credito" });
const cred = JSON.parse(t.texto).credito;
const tenis = cred.find((g) => g.descricao === "Tênis");
assert.ok((await tool("fintrack_editar_lancamento", { id: tenis.id, conta: "C6", confirmado: true })).texto.includes("cartão"));
t = await tool("fintrack_editar_lancamento", { id: tenis.id, fatura_mes: "2026-12", valor: 249, confirmado: true });
assert.ok(!t.erro, t.texto);
assert.ok(blob.months["2026-12"].gastos.some((g) => g.id === tenis.id && g.valor === 249));
// apagar sem confirmação; apagar uma parcela; apagar o grupo
assert.ok((await tool("fintrack_apagar_lancamento", { id: tenis.id })).texto.includes("confirmação"));
const ing = cred.find((g) => g.descricao.startsWith("Ingresso (1/2)"));
t = await tool("fintrack_apagar_lancamento", { id: ing.id, confirmado: true });
j = JSON.parse(t.texto); assert.equal(j.apagado.length, 1); assert.ok(j.aviso.includes("parcelada"));
t = await tool("fintrack_extrato", { mes: "2026-12", tipo: "credito" });
const ing2 = JSON.parse(t.texto).credito.find((g) => g.descricao.startsWith("Ingresso (2/2)"));
assert.ok(ing2);
t = await tool("fintrack_apagar_lancamento", { id: ing2.id, grupo: true, confirmado: true });
assert.equal(JSON.parse(t.texto).apagado.length, 1);
// apagar o tênis
t = await tool("fintrack_apagar_lancamento", { id: tenis.id, confirmado: true });
assert.ok(!t.erro); assert.ok(!Object.values(blob.months).some((mm) => mm.gastos.some((g) => g.id === tenis.id)));
// vínculos: parcela de dívida desmarca, fixa volta a pendente, antecipação e dívida no cartão são bloqueadas
blob.dividas = [{ id: "dv1", nome: "Carro", parcelas: 48, valorParcela: 100, total: 4800, inicioMes: "2026-01", pagos: ["2026-11"], quitada: false }];
const m11 = blob.months["2026-11"];
m11.fixas = [{ id: "f1", nome: "Luz", valor: 350, pago: true, gastoId: "gfix" }];
m11.gastos.unshift({ id: "gdv", catId: "ou", descricao: "Parcela Carro", valor: 100, forma: "pix", accId: "c6", data: "2026-11-01", dividaId: "dv1", ts: 1 });
m11.gastos.unshift({ id: "gfix", catId: "ou", descricao: "Luz", valor: 350, forma: "pix", accId: "c6", data: "2026-11-06", fixaId: "f1", ts: 1 });
m11.gastos.unshift({ id: "gdc", catId: "ou", descricao: "Carro no cartão", valor: 100, forma: "credito", accId: "nu", data: "", dividaId: "dv1", ts: 1 });
m11.gastos.unshift({ id: "gan", catId: "ou", descricao: "Antecipação", valor: 500, forma: "pix", accId: "c6", data: "2026-11-02", dividaId: "dv1", antecip: true, ts: 1 });
assert.ok((await tool("fintrack_apagar_lancamento", { id: "gdc", confirmado: true })).texto.includes("Dívidas"));
assert.ok((await tool("fintrack_editar_lancamento", { id: "gan", valor: 1, confirmado: true })).texto.includes("antecipação"));
t = await tool("fintrack_apagar_lancamento", { id: "gdv", confirmado: true });
assert.ok(JSON.parse(t.texto).aviso.includes("dívida")); assert.deepEqual(blob.dividas[0].pagos, []);
t = await tool("fintrack_apagar_lancamento", { id: "gfix", confirmado: true });
assert.equal(blob.months["2026-11"].fixas[0].pago, false);
// entrada: editar e apagar
t = await tool("fintrack_extrato", { mes: "2026-10", tipo: "entradas" });
const ent = JSON.parse(t.texto).entradas.find((e) => e.fonte === "Teste");
t = await tool("fintrack_editar_lancamento", { id: ent.id, fonte: "Teste 2", valor: 12, confirmado: true });
assert.equal(JSON.parse(t.texto).depois.fonte, "Teste 2");
t = await tool("fintrack_apagar_lancamento", { id: ent.id, confirmado: true });
assert.equal(JSON.parse(t.texto).apagado[0].fonte, "Teste 2");
// ─── a pagar / marcar como pago ───
t = await tool("fintrack_a_pagar", { mes: "2026-11" }); j = JSON.parse(t.texto);
const fNu = j.faturas.find((f) => f.cartao === "Nubank");
assert.equal(fNu.paga, false); assert.equal(fNu.vence_em, "10/11"); assert.equal(j.fixas[0].paga, false); assert.equal(j.dividas[0].parcela, "11/48");
const marcar = (args) => tool("fintrack_marcar_pago", { confirmado: true, ...args });
assert.ok((await tool("fintrack_marcar_pago", { tipo: "fatura", item: "Nubank", mes: "2026-11", conta: "C6" })).texto.includes("confirmação"));
const saldoGeral = async () => JSON.parse((await tool("fintrack_resumo", { mes: "2026-11" })).texto).contas.find((c) => c.nome === "C6").saldo;
let sa = await saldoGeral();
t = await marcar({ tipo: "fatura", item: "Nubank", mes: "2026-11", conta: "C6" });
assert.ok(!t.erro, t.texto); assert.equal(r2(sa - (await saldoGeral())), fNu.valor);
assert.equal(blob.months["2026-11"].faturasPagas.nu.data, "2026-11-10");
assert.ok((await marcar({ tipo: "fatura", item: "Nubank", mes: "2026-11", conta: "C6" })).texto.includes("já está"));
t = await marcar({ tipo: "fatura", item: "Nubank", mes: "2026-11", desfazer: true });
assert.ok(!t.erro, t.texto); assert.equal(blob.months["2026-11"].faturasPagas.nu, undefined);
assert.ok((await marcar({ tipo: "fatura", item: "Nubank", mes: "2026-11", desfazer: true })).texto.includes("não está marcada"));
// fatura do Porto (fecha 30, vence 5): vence no mês seguinte
assert.ok((await marcar({ tipo: "fatura", item: "Porto", mes: "2026-11", conta: "C6" })).texto.includes("Não há fatura"));
await tool("fintrack_lancar_credito", { descricao: "Gasolina Porto", valor: 100, categoria: "Gasolina", cartao: "Porto", data: "2026-11-02", confirmado: true });
t = await marcar({ tipo: "fatura", item: "Porto", mes: "2026-11", conta: "C6" });
assert.equal(blob.months["2026-11"].faturasPagas.pt.data, "2026-12-05");
// fixa
sa = await saldoGeral();
t = await marcar({ tipo: "fixa", item: "luz", mes: "2026-11", conta: "C6" });
assert.ok(!t.erro, t.texto); assert.equal(r2(sa - (await saldoGeral())), 350);
assert.equal(blob.months["2026-11"].fixas[0].pago, true);
assert.ok((await marcar({ tipo: "fixa", item: "luz", mes: "2026-11", conta: "C6" })).texto.includes("já está"));
t = await marcar({ tipo: "fixa", item: "luz", mes: "2026-11", desfazer: true });
assert.equal(blob.months["2026-11"].fixas[0].pago, false); assert.equal(r2(await saldoGeral()), sa);
assert.ok((await marcar({ tipo: "fixa", item: "xyz", mes: "2026-11", conta: "C6" })).texto.includes("Opções"));
// dívida na conta, quitação e dívida no cartão
blob.dividas.push({ id: "dv3", nome: "Celular", catId: "ou", parcelas: 1, valorParcela: 50, total: 50, inicioMes: "2026-11", pagos: [], quitada: false });
blob.dividas.push({ id: "dv2", nome: "Viagem cartão", catId: "ou", parcelas: 2, valorParcela: 80, total: 160, inicioMes: "2026-11", pagos: [], quitada: false, cartaoId: "nu" });
t = await marcar({ tipo: "divida", item: "Carro", mes: "2026-11", conta: "C6" });
assert.ok(!t.erro, t.texto); assert.ok(blob.dividas[0].pagos.includes("2026-11"));
assert.ok(blob.months["2026-11"].gastos.some((g) => g.dividaId === "dv1" && g.descricao === "Parcela: Carro (11/48)" && g.forma === "pix"));
assert.ok((await marcar({ tipo: "divida", item: "Carro", mes: "2026-11", conta: "C6" })).texto.includes("já está"));
assert.ok((await marcar({ tipo: "divida", item: "Viagem", mes: "2026-11", conta: "C6" })).texto.includes("fatura"));
t = await marcar({ tipo: "divida", item: "Celular", mes: "2026-11", conta: "C6" });
assert.equal(JSON.parse(t.texto).paga["dívida_quitada"], true); assert.equal(blob.dividas.find((x) => x.id === "dv3").quitada, true);
t = await marcar({ tipo: "divida", item: "Celular", mes: "2026-11", desfazer: true });
assert.equal(blob.dividas.find((x) => x.id === "dv3").quitada, false);
t = await marcar({ tipo: "divida", item: "Carro", mes: "2026-11", desfazer: true });
assert.deepEqual(blob.dividas[0].pagos, []);
// ─── assinaturas recorrentes ───
const brt = () => new Date(Date.now() - 3 * 3600e3);
const mkSoma = (n) => { const x = brt(); const dt = new Date(x.getUTCFullYear(), x.getUTCMonth() + n, 1); return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`; };
const ass = (args) => tool("fintrack_criar_assinatura", { confirmado: true, ...args });
assert.ok((await tool("fintrack_criar_assinatura", { nome: "apple", valor: 19.9, cartao: "Nubank", dia: 11 })).texto.includes("confirmação"));
t = await ass({ nome: "apple", valor: 19.9, cartao: "Nubank", dia: 11, primeira_fatura: mkSoma(1) });
assert.ok(!t.erro, t.texto); j = JSON.parse(t.texto);
assert.equal(j.criada.categoria, "Outros");                                  // sem 'Assinaturas' na base de teste: usa a última categoria
assert.equal(j.cobrancas_geradas.length, 3);                                 // da 1ª fatura até 3 meses à frente
const entradasAss = () => Object.entries(blob.months).flatMap(([mk, m]) => m.gastos.filter((g) => g.assinaturaId).map((g) => ({ mk, g })));
assert.equal(entradasAss().length, 3);
assert.ok(entradasAss().every(({ g }) => g.forma === "credito" && g.accId === "nu" && g.valor === 19.9));
assert.ok((await ass({ nome: "Apple", valor: 20, cartao: "Nubank", dia: 11 })).texto.includes("Já existe"));
assert.ok((await ass({ nome: "x", valor: 1, cartao: "Nubank", dia: 40 })).texto.includes("dia"));
// leitura aplica sem gravar; não duplica ao mutar
t = await tool("fintrack_assinaturas", {}); j = JSON.parse(t.texto);
assert.equal(j.assinaturas.length, 1); assert.equal(j.total_mensal_ativas, 19.9);
await tool("fintrack_lancar_entrada", { fonte: "t", valor: 1, conta: "C6", confirmado: true });
assert.equal(entradasAss().length, 3);
// editar valor: só cobranças futuras de fatura não paga
t = await tool("fintrack_editar_assinatura", { nome: "apple", valor: 21.9, confirmado: true });
assert.ok(!t.erro, t.texto); assert.equal(JSON.parse(t.texto).editada.depois.valor, 21.9);
assert.ok(entradasAss().filter(({ g }) => g.data > brt().toISOString().slice(0, 10)).every(({ g }) => g.valor === 21.9));
assert.ok((await tool("fintrack_editar_assinatura", { nome: "apple", confirmado: true })).texto.includes("Informe o que mudar"));
// apagar uma ocorrência: não volta; as outras ficam
const um = entradasAss().sort((x, y) => x.mk.localeCompare(y.mk))[1];
t = await tool("fintrack_apagar_lancamento", { id: um.g.id, confirmado: true });
assert.ok(JSON.parse(t.texto).aviso.includes("assinatura"));
await tool("fintrack_lancar_entrada", { fonte: "t2", valor: 1, conta: "C6", confirmado: true });
assert.equal(entradasAss().length, 2); assert.ok(!entradasAss().some(({ g }) => g.id === um.g.id));
// pausar remove futuras; reativar volta (a partir da próxima cobrança)
t = await tool("fintrack_editar_assinatura", { nome: "apple", pausar: true, confirmado: true });
assert.ok(!t.erro, t.texto); assert.equal(blob.assinaturas[0].ativa, false);
assert.ok(entradasAss().every(({ g }) => g.data <= brt().toISOString().slice(0, 10)));
t = await tool("fintrack_editar_assinatura", { nome: "apple", pausar: false, confirmado: true });
assert.equal(blob.assinaturas[0].ativa, true);
assert.ok(entradasAss().length >= 1);
// fatura paga não ganha cobrança nova
await ass({ nome: "spotify", valor: 23.9, cartao: "Nubank", dia: 29, primeira_fatura: mkSoma(1) });
const mkPaga = mkSoma(2); blob.months[mkPaga] = blob.months[mkPaga] || { entradas: [], gastos: [], fixas: [], reservas: [], faturasPagas: {}, notes: "" };
blob.months[mkPaga].faturasPagas.nu = { contaId: "c6", data: mkPaga + "-10", ts: 1 };
blob.months[mkPaga].gastos = blob.months[mkPaga].gastos.filter((g) => g.assinaturaId !== blob.assinaturas[1].id);
await tool("fintrack_lancar_entrada", { fonte: "t3", valor: 1, conta: "C6", confirmado: true });
assert.ok(!blob.months[mkPaga].gastos.some((g) => g.assinaturaId === blob.assinaturas[1].id));
// apagar assinatura
t = await tool("fintrack_apagar_assinatura", { nome: "spotify", confirmado: true });
assert.ok(!t.erro, t.texto); assert.equal(blob.assinaturas.length, 1);
assert.ok((await tool("fintrack_apagar_assinatura", { nome: "spotify", confirmado: true })).texto.includes("Opções"));
// ── fixas: listar, criar, editar, apagar ──
const fx = (mk) => blob.months[mk].fixas;
blob.months["2030-01"] = { entradas: [], gastos: [], fixas: [{ id: "a1", serie: "s-cel", nome: "internet celular", valor: 90.19, dia: null, catId: "ou", recorrente: true, pago: false, gastoId: null },
  { id: "a2", serie: "s-cel2", nome: "celular", valor: 54.05, dia: 10, catId: "ou", recorrente: true, pago: false, gastoId: null }], reservas: [], faturasPagas: {}, notes: "" };
blob.months["2030-02"] = { entradas: [], gastos: [], fixas: [{ id: "b1", serie: "s-cel", nome: "internet celular", valor: 90.19, dia: null, catId: "ou", recorrente: true, pago: true, gastoId: "gx" }], reservas: [], faturasPagas: {}, notes: "" };
blob.months["2030-03"] = { entradas: [], gastos: [], fixas: [{ id: "c1", serie: "s-cel", nome: "internet celular", valor: 90.19, dia: null, catId: "ou", recorrente: true, pago: false, gastoId: null }], reservas: [], faturasPagas: {}, notes: "" };
t = await tool("fintrack_fixas", { mes: "2030-01" }); j = JSON.parse(t.texto);
assert.equal(j.fixas.length, 2); assert.equal(j.total, r2(90.19 + 54.05));
assert.ok((await tool("fintrack_editar_fixa", { nome: "celular", mes: "2030-01", valor: 64.89 })).texto.includes("confirm"));
// editar propaga para meses seguintes não pagos e preserva os pagos
t = await tool("fintrack_editar_fixa", { nome: "internet celular", mes: "2030-01", valor: 64.89, novo_nome: "celular (único)", confirmado: true });
assert.ok(!t.erro, t.texto); j = JSON.parse(t.texto);
assert.equal(fx("2030-01").find((f) => f.id === "a1").valor, 64.89); assert.equal(fx("2030-03")[0].nome, "celular (único)");
assert.equal(fx("2030-02")[0].valor, 90.19); assert.equal(j.meses_pagos_nao_alterados.length, 1);
assert.ok((await tool("fintrack_editar_fixa", { nome: "celular (único)", mes: "2030-01", confirmado: true })).texto.includes("Informe o que mudar"));
// criar: mês + seguintes já criados; duplicado barrado
t = await tool("fintrack_criar_fixa", { nome: "corte de cabelo", valor: 175, mes: "2030-01", dia: 12, confirmado: true });
assert.ok(!t.erro, t.texto); assert.equal(JSON.parse(t.texto).meses.length, 3);
assert.ok(fx("2030-03").some((f) => f.nome === "corte de cabelo" && f.valor === 175 && f.serie === fx("2030-01").find((x) => x.nome === "corte de cabelo").serie));
assert.ok((await tool("fintrack_criar_fixa", { nome: "Corte de cabelo", valor: 1, mes: "2030-01", confirmado: true })).texto.includes("Já existe"));
// apagar: some do mês e dos seguintes não pagos; paga é barrada
t = await tool("fintrack_apagar_fixa", { nome: "internet celular", mes: "2030-02", confirmado: true });
assert.ok(t.texto.includes("já está paga"));
t = await tool("fintrack_apagar_fixa", { nome: "celular (único)", mes: "2030-01", confirmado: true });
assert.ok(!t.erro, t.texto); assert.ok(!fx("2030-01").some((f) => f.id === "a1")); assert.ok(!fx("2030-03").some((f) => f.id === "c1")); assert.ok(fx("2030-02").some((f) => f.id === "b1"));
assert.ok(blob.months["2030-01"].fixasOcultas.includes("s-cel"));
// reservas: aporte da conta, retirada, duplicado, apagar
let antes = JSON.parse((await tool("fintrack_reservas", { mes: "2031-01" })).texto);
assert.equal(antes.pessoal.saldo, 0); assert.equal(antes.lancamentos.length, 0);
let rr = await tool("fintrack_guardar_reserva", { reserva: "pessoal", valor: 2830.25, conta: "Nubank", data: "2031-01-10" });
assert.ok(rr.erro && /confirmação/.test(rr.texto));
rr = await tool("fintrack_guardar_reserva", { reserva: "xyz", valor: 10, conta: "Nubank", data: "2031-01-10", confirmado: true });
assert.ok(rr.erro && /Reserva não encontrada/.test(rr.texto));
rr = await tool("fintrack_guardar_reserva", { reserva: "pessoal", valor: 2830.25, conta: "Nubank", nome: "Caixinha carro", data: "2031-01-10", confirmado: true });
assert.ok(!rr.erro, rr.texto);
let jr = JSON.parse(rr.texto); const saldoNuDepois = jr.saldo_da_conta_agora;
assert.equal(jr.saldo_da_reserva_agora, 2830.25);
rr = await tool("fintrack_guardar_reserva", { reserva: "pessoal", valor: 2830.25, conta: "Nubank", nome: "Caixinha carro", data: "2031-01-10", confirmado: true });
assert.ok(rr.erro && /igual/.test(rr.texto));
rr = await tool("fintrack_guardar_reserva", { reserva: "pessoal", valor: 830.25, conta: "Nubank", retirada: true, data: "2031-01-11", confirmado: true });
jr = JSON.parse(rr.texto); assert.equal(jr.saldo_da_reserva_agora, 2000); assert.equal(r2(jr.saldo_da_conta_agora - saldoNuDepois), 830.25);
antes = JSON.parse((await tool("fintrack_reservas", { mes: "2031-01" })).texto);
assert.equal(antes.pessoal.saldo, 2000); assert.equal(antes.lancamentos.length, 2);
assert.ok(antes.lancamentos.some((l) => l.tipo === "aporte" && l.valor === 2830.25) && antes.lancamentos.some((l) => l.tipo === "retirada"));
rr = await tool("fintrack_apagar_reserva", { id: antes.lancamentos.find((l) => l.tipo === "retirada").id, confirmado: true });
assert.ok(!rr.erro, rr.texto); assert.equal(JSON.parse(rr.texto).saldo_da_reserva_agora, 2830.25);
assert.ok((await tool("fintrack_apagar_reserva", { id: "nao-existe", confirmado: true })).texto.includes("não encontrado"));
assert.equal(JSON.parse((await tool("fintrack_reservas", { mes: "2031-01" })).texto).emergencia.saldo, 8882.32);
// reserva "outro": aparece com o nome certo, não vira emergência, sai da conta
rr = await tool("fintrack_guardar_reserva", { reserva: "outro", valor: 500, conta: "Nubank", nome: "Reserva carro", data: "2031-02-10", confirmado: true });
assert.ok(!rr.erro, rr.texto); jr = JSON.parse(rr.texto); assert.equal(jr.lancado.reserva, "outro investimento"); assert.equal(jr.saldo_da_reserva_agora, 500);
antes = JSON.parse((await tool("fintrack_reservas", { mes: "2031-02" })).texto);
assert.equal(antes.lancamentos[0].reserva, "outro investimento"); assert.equal(antes.outro_investimento.saldo, 500);
assert.equal(antes.emergencia.saldo, 8882.32); assert.equal(antes.pessoal.saldo, 2830.25);
console.log("OK: todos os testes passaram");
