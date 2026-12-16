/* FinTrack MCP — deixa o Claude ler e lançar no FinTrack.
   Servidor MCP "Streamable HTTP" sem estado, numa função serverless da Vercel.

   Variáveis de ambiente (Vercel → Settings → Environment Variables):
     MCP_SECRET                 texto longo e aleatório; vai na URL (?k=...)
     SUPABASE_URL               mesma URL do app
     SUPABASE_SERVICE_ROLE_KEY  chave service_role do Supabase (NUNCA no código)
     FINTRACK_USER_ID           uuid do seu usuário no Supabase (Authentication → Users)

   Escrita: lê o bloco, altera, e só salva se o bloco não mudou desde a leitura
   (checagem por updated_at). Se mudou, tenta de novo. */

import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";

const DATA_KEY = "fintrack:v2:data";
const FORMAS_DEBITO = ["pix", "debito", "dinheiro", "boleto"];
const MESES = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

/* ─── Helpers (mesmos do app) ─────────────────────────────────────────────── */
const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
const r2 = (v) => Math.round(v * 100) / 100;
const pad = (n) => String(n).padStart(2, "0");
const fmt = (v) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number.isFinite(v) ? v : 0);
const hoje = () => { const t = new Date(Date.now() - 3 * 3600e3); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const keyOf = (dt) => `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
const shiftKey = (mk, delta) => { const [y, m] = mk.split("-").map(Number); return keyOf(new Date(y, m - 1 + delta, 1)); };
const labelKey = (mk) => { const [y, m] = mk.split("-"); return `${MESES[Number(m) - 1]} ${y}`; };
const dmy = (iso) => (iso ? iso.slice(5).split("-").reverse().join("/") : "");
const parseVal = (s) => {
  if (typeof s === "number") return Math.abs(s);
  const t = String(s || "").replace(/R\$\s*/gi, "").replace(/\s/g, "").trim();
  if (/^-?\d{1,3}(\.\d{3})*,\d{1,2}$/.test(t)) return Math.abs(parseFloat(t.replace(/\./g, "").replace(",", ".")));
  if (/^-?\d{1,3}(,\d{3})*\.\d{1,2}$/.test(t)) return Math.abs(parseFloat(t.replace(/,/g, "")));
  return Math.abs(parseFloat(t.replace(",", ".")) || 0);
};
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const novoMes = () => ({ entradas: [], gastos: [], fixas: [], reservas: [], faturasPagas: {}, notes: "" });
function ensureMonth(d, mk) {
  if (!d.months) d.months = {};
  if (!d.months[mk]) d.months[mk] = novoMes();
  const m = d.months[mk];
  if (!m.entradas) m.entradas = []; if (!m.gastos) m.gastos = []; if (!m.fixas) m.fixas = [];
  if (!m.reservas) m.reservas = []; if (!m.faturasPagas) m.faturasPagas = {};
  return m;
}
const contaById = (d, id) => (d.accounts || []).find((a) => a.id === id);
const catById = (d, id) => (d.cats || []).find((c) => c.id === id) || { nome: "—", icon: "📌" };

function faturaDe(d, mk, cardId) {
  const m = d.months?.[mk]; if (!m) return 0;
  return (m.gastos || []).filter((g) => g.forma === "credito" && g.accId === cardId).reduce((s, g) => s + g.valor, 0);
}
function dataVencimento(acc, mk) {
  const venc = acc?.vencimento || 15, fech = acc?.fechamento || 1;
  let [y, m] = mk.split("-").map(Number);
  if (venc < fech) { m++; if (m > 12) { m = 1; y++; } }
  return `${y}-${pad(m)}-${pad(Math.min(venc, 28))}`;
}
function mesFaturaDe(dataCompra, fechamento) {
  const dt = new Date((dataCompra || hoje()) + "T12:00");
  let m = dt.getMonth(), y = dt.getFullYear();
  if (fechamento > 1 && dt.getDate() >= fechamento) { m++; if (m > 11) { m = 0; y++; } }
  return `${y}-${pad(m + 1)}`;
}
function saldoConta(d, accId) {
  const acc = contaById(d, accId); if (!acc) return 0;
  const anc = acc.ancoraData || null;
  const conta = (dt, ts) => {
    if (!anc) return true;
    if (!dt) return true;
    if (dt > anc) return true;
    if (dt < anc) return false;
    if (!acc.ancoraTs) return true;
    return (ts || 0) > acc.ancoraTs;
  };
  let s = acc.saldoInicial || 0;
  Object.entries(d.months || {}).forEach(([mk, m]) => {
    (m.entradas || []).forEach((e) => { if (e.accId === accId && conta(e.data, e.ts)) s += e.valor; });
    (m.gastos || []).forEach((g) => {
      if (g.forma === "credito") return;
      if (!conta(g.data, g.ts)) return;
      if (g.transferParaId) { if (g.accId === accId) s -= g.valor; if (g.transferParaId === accId) s += g.valor; return; }
      if (g.accId === accId) s -= g.valor;
    });
    (m.reservas || []).forEach((r) => {
      if (r.rend) return;
      if (r.accId !== accId || !conta(r.data, r.ts)) return;
      s += r.retirada ? r.valor : -r.valor;
    });
    Object.entries(m.faturasPagas || {}).forEach(([cardId, fp]) => {
      if (fp && fp.contaId === accId && conta(fp.data, fp.ts)) s -= faturaDe(d, mk, cardId);
    });
  });
  return r2(s);
}
function metricsMes(d, mk) {
  const m = d.months?.[mk];
  if (!m) return { entradas: 0, gastosDeb: 0, faturasPagas: 0, aportes: 0, saidas: 0, sobra: 0, comprometido: 0, gastoCredito: 0 };
  const entradas = (m.entradas || []).reduce((s, e) => s + e.valor, 0);
  const gastosDeb = (m.gastos || []).filter((g) => g.forma !== "credito" && !g.transferParaId).reduce((s, g) => s + g.valor, 0);
  const gastoCredito = (m.gastos || []).filter((g) => g.forma === "credito").reduce((s, g) => s + g.valor, 0);
  let faturasPagas = 0, comprometido = 0;
  (d.accounts || []).filter((a) => a.temCartao).forEach((a) => {
    const fv = faturaDe(d, mk, a.id);
    if (!fv) return;
    if (m.faturasPagas && m.faturasPagas[a.id]) faturasPagas += fv; else comprometido += fv;
  });
  const aportes = (m.reservas || []).filter((r) => !r.retirada && !r.rend).reduce((s, r) => s + r.valor, 0);
  const saidas = gastosDeb + faturasPagas + aportes;
  return { entradas, gastosDeb, faturasPagas, aportes, saidas, sobra: entradas - saidas, comprometido, gastoCredito };
}
function reservaTotais(d) {
  const anc = d.settings?.reservaAncora || {};
  const calc = (tipo) => {
    const a = anc[tipo] || { valor: 0, data: null };
    let t = a.valor || 0;
    Object.values(d.months || {}).forEach((m) => (m.reservas || []).forEach((r) => {
      if (r.tipo !== tipo) return;
      if (a.data && r.data && r.data < a.data) return;
      t += r.retirada ? -r.valor : r.valor;
    }));
    return r2(t);
  };
  return { emergencia: calc("emergencia"), pessoal: calc("pessoal") };
}
/* Reserva "outro" (💡 Outro investimento no app): não entra nas metas de emergência/pessoal, mas sai da conta como aporte. */
const nomeReserva = (d, tipo) => tipo === "pessoal" ? (d.settings?.personalGoalName || "Meta pessoal") : tipo === "outro" ? "outro investimento" : "emergência";
const saldoReservaTipo = (d, tipo) => {
  if (tipo !== "outro") { const rt = reservaTotais(d); return tipo === "pessoal" ? rt.pessoal : rt.emergencia; }
  let t = 0;
  Object.values(d.months || {}).forEach((m) => (m.reservas || []).forEach((r) => { if (r.tipo === "outro" && !r.rend) t += r.retirada ? -r.valor : r.valor; }));
  return r2(t);
};
const idxParcela = (dv, mk) => {
  const [y, m] = mk.split("-").map(Number); const [iy, im] = dv.inicioMes.split("-").map(Number);
  return (y * 12 + m) - (iy * 12 + im);
};
const mesesDivida = (dv) => {
  const [iy, im] = dv.inicioMes.split("-").map(Number);
  return Array.from({ length: dv.parcelas }, (_, i) => { const t = iy * 12 + (im - 1) + i; return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`; });
};
const pagasDivida = (d, dv) => {
  const set = new Set(dv.pagos || []);
  if (dv.cartaoId) mesesDivida(dv).forEach((k) => { const m = d.months?.[k]; if (m?.faturasPagas?.[dv.cartaoId]) set.add(k); });
  return [...set];
};

/* ─── Assinaturas recorrentes no crédito (mesma lógica do app) ───────────────
   d.assinaturas: [{id,nome,valor,cartaoId,dia,catId,ativa,inicio:"AAAA-MM"}]  (inicio = 1ª fatura)
   Cada mês de fatura (de `inicio` até 3 meses à frente) ganha a compra: gasto forma:"credito" com assinaturaId. */
const mesAtualKey = () => hoje().slice(0, 7);
const diasNoMes = (y, m) => new Date(y, m, 0).getDate();
function dataCompraAssinatura(a, card, mk) {
  const fech = card?.fechamento || 1, dia = Math.max(1, Math.min(a.dia || 1, 31));
  let [y, m] = mk.split("-").map(Number);
  if (fech > 1 && dia >= fech) { m--; if (m < 1) { m = 12; y--; } }
  return `${y}-${pad(m)}-${pad(Math.min(dia, diasNoMes(y, m)))}`;
}
function primeiraFaturaAssinatura(card, dia) {
  let [y, m, dd] = hoje().split("-").map(Number);
  if (Math.min(dia, diasNoMes(y, m)) < dd) { m++; if (m > 12) { m = 1; y++; } }
  return mesFaturaDe(`${y}-${pad(m)}-${pad(Math.min(dia, diasNoMes(y, m)))}`, card?.fechamento || 1);
}
function aplicarAssinaturas(d) {
  if (!Array.isArray(d.assinaturas) || !d.assinaturas.length) return;
  const fim = shiftKey(mesAtualKey(), 3);
  d.assinaturas.forEach((a) => {
    if (a.ativa === false || !/^\d{4}-\d{2}$/.test(a.inicio || "")) return;
    const card = (d.accounts || []).find((x) => x.id === a.cartaoId); if (!card) return;
    let mk = a.inicio;
    for (let n = 0; mk <= fim && n < 60; n++, mk = shiftKey(mk, 1)) {
      const m = ensureMonth(d, mk);
      if (m.faturasPagas[a.cartaoId]) continue;
      if (m.gastos.some((g) => g.assinaturaId === a.id) || (m.assinaturasPuladas || []).includes(a.id)) continue;
      m.gastos.unshift({ id: uid(), ts: Date.now(), catId: a.catId, descricao: a.nome, valor: a.valor, forma: "credito",
        accId: a.cartaoId, data: dataCompraAssinatura(a, card, mk), parcela: null, assinaturaId: a.id });
    }
  });
}
function sincronizarAssinatura(d, a) {
  const card = (d.accounts || []).find((x) => x.id === a.cartaoId);
  Object.entries(d.months || {}).forEach(([mk, m]) => (m.gastos || []).forEach((g) => {
    if (g.assinaturaId !== a.id || m.faturasPagas?.[g.accId] || (g.data || "") <= hoje()) return;
    g.valor = a.valor; g.descricao = a.nome; g.catId = a.catId; g.data = dataCompraAssinatura(a, card, mk);
  }));
}
function removerOcorrenciasFuturas(d, id) {
  let n = 0;
  Object.values(d.months || {}).forEach((m) => {
    m.gastos = (m.gastos || []).filter((g) => {
      if (g.assinaturaId === id && !m.faturasPagas?.[g.accId] && (g.data || "") > hoje()) { n++; return false; }
      return true;
    });
  });
  return n;
}

/* ─── Persistência (checagem de versão) ───────────────────────────────────── */
function getStore() {
  if (globalThis.__FINTRACK_TEST_STORE) return globalThis.__FINTRACK_TEST_STORE;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const user = process.env.FINTRACK_USER_ID;
  if (!url || !key || !user) throw new Error("Servidor sem SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY ou FINTRACK_USER_ID.");
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    async load() {
      const { data, error } = await db.from("user_data").select("value,updated_at")
        .eq("user_id", user).eq("key", DATA_KEY).maybeSingle();
      if (error) throw new Error(error.message);
      if (!data?.value) throw new Error("Nenhum dado do FinTrack encontrado para esse usuário.");
      return { value: data.value, updatedAt: data.updated_at };
    },
    async save(value, prevUpdatedAt) {
      const { data, error } = await db.from("user_data")
        .update({ value, updated_at: new Date().toISOString() })
        .eq("user_id", user).eq("key", DATA_KEY).eq("updated_at", prevUpdatedAt).select("updated_at");
      if (error) throw new Error(error.message);
      return Array.isArray(data) && data.length === 1;
    },
  };
}
async function ler() { const d = JSON.parse(JSON.stringify((await getStore().load()).value)); aplicarAssinaturas(d); return d; }
async function mutar(fn) {
  const store = getStore();
  for (let t = 0; t < 4; t++) {
    const { value, updatedAt } = await store.load();
    const d = JSON.parse(JSON.stringify(value));
    aplicarAssinaturas(d);
    const out = fn(d);                       /* pode lançar erro de validação: nada é salvo */
    if (await store.save(d, updatedAt)) return out;
  }
  throw new Error("Os dados mudaram várias vezes durante a gravação. Tente de novo.");
}

/* ─── Resolução de nomes ──────────────────────────────────────────────────── */
function achar(lista, nome, rotulo) {
  const n = norm(nome);
  if (!n) throw new Error(`Informe ${rotulo}.`);
  let hit = lista.filter((x) => norm(x.nome) === n);
  if (!hit.length) hit = lista.filter((x) => norm(x.nome).includes(n) || n.includes(norm(x.nome)));
  if (hit.length === 1) return hit[0];
  const opcoes = lista.map((x) => x.nome).join(", ");
  throw new Error(hit.length ? `"${nome}" bate com mais de um (${hit.map((x) => x.nome).join(", ")}). Seja mais específico.` : `Não achei ${rotulo} "${nome}". Opções: ${opcoes}.`);
}
function dataValida(s) {
  const v = s || hoje();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(v + "T12:00").getTime())) throw new Error("Data inválida. Use AAAA-MM-DD.");
  return v;
}
function exigirConfirmacao(a) {
  if (a.confirmado !== true) throw new Error("Falta confirmação. Mostre a tabelinha ao Erick, pergunte \"posso gravar assim?\" e só chame de novo com confirmado=true depois do \"pode lançar\" dele.");
}
function valorValido(v) {
  const n = r2(parseVal(v));
  if (!(n > 0) || n > 1e6) throw new Error("Valor inválido.");
  return n;
}
function duplicado(m, g) {
  return (m.gastos || []).some((x) => x.data === g.data && x.valor === g.valor && x.accId === g.accId
    && x.forma === g.forma && norm(x.descricao) === norm(g.descricao) && !x.parcela);
}

/* ─── Ferramentas ─────────────────────────────────────────────────────────── */
const T_LEITURA = { readOnlyHint: true };
const MES_PROP = { type: "string", description: "Mês no formato AAAA-MM. Padrão: mês atual." };
const CONF = { type: "boolean", description: "Só true depois que o Erick confirmou a tabelinha." };
const FORCAR = { type: "boolean", description: "true para lançar mesmo parecendo duplicado." };

const TOOLS = [
  { name: "fintrack_cadastros", description: "Lista as contas, os cartões (fechamento, vencimento, limite) e as categorias do FinTrack. Use antes de lançar, para usar os nomes exatos.",
    inputSchema: { type: "object", properties: {} }, annotations: T_LEITURA },
  { name: "fintrack_resumo", description: "Resumo do mês: saldo por conta, entradas, saídas, sobra, faturas de cada cartão, reservas e dívidas ativas.",
    inputSchema: { type: "object", properties: { mes: MES_PROP } }, annotations: T_LEITURA },
  { name: "fintrack_extrato", description: "Lançamentos de um mês (gastos, crédito, entradas ou tudo).",
    inputSchema: { type: "object", properties: { mes: MES_PROP, tipo: { type: "string", enum: ["todos", "gastos", "credito", "entradas"] } } }, annotations: T_LEITURA },
  { name: "fintrack_lancar_gasto", description: "Lança um gasto no débito, Pix, dinheiro ou boleto. SEMPRE mostre a tabelinha (data, descrição, valor, categoria, forma, conta) e espere o Erick confirmar antes de chamar com confirmado=true.",
    inputSchema: { type: "object", required: ["descricao", "valor", "categoria", "conta", "confirmado"], properties: {
      descricao: { type: "string" }, valor: { type: "number", description: "Em reais, positivo." }, categoria: { type: "string" },
      conta: { type: "string", description: "Conta de onde saiu." }, forma: { type: "string", enum: FORMAS_DEBITO, description: "Padrão: pix." },
      data: { type: "string", description: "AAAA-MM-DD. Padrão: hoje." }, confirmado: CONF, forcar: FORCAR } } },
  { name: "fintrack_lancar_credito", description: "Lança uma compra no cartão de crédito (cai na fatura certa pelo fechamento; aceita parcelas). SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["descricao", "valor", "categoria", "cartao", "confirmado"], properties: {
      descricao: { type: "string" }, valor: { type: "number", description: "Valor TOTAL da compra." }, categoria: { type: "string" },
      cartao: { type: "string" }, parcelas: { type: "integer", minimum: 1, maximum: 48 },
      data: { type: "string", description: "Data da compra, AAAA-MM-DD. Padrão: hoje." },
      fatura_mes: { type: "string", description: "AAAA-MM da fatura, se quiser forçar. Padrão: calculado pelo fechamento." },
      confirmado: CONF, forcar: FORCAR } } },
  { name: "fintrack_lancar_entrada", description: "Lança uma entrada (salário, freela, reembolso). SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["fonte", "valor", "conta", "confirmado"], properties: {
      fonte: { type: "string" }, valor: { type: "number" }, conta: { type: "string", description: "Conta onde caiu." },
      data: { type: "string" }, confirmado: CONF } } },
  { name: "fintrack_transferir", description: "Transferência entre contas do próprio Erick (não conta como gasto). SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["de", "para", "valor", "confirmado"], properties: {
      de: { type: "string" }, para: { type: "string" }, valor: { type: "number" }, data: { type: "string" }, confirmado: CONF } } },
  { name: "fintrack_reservas", description: "Lista as reservas (emergência e pessoal/caixinha): saldo, meta e os lançamentos de reserva de um mês (aportes, retiradas, rendimentos), com id.",
    inputSchema: { type: "object", properties: { mes: MES_PROP } }, annotations: T_LEITURA },
  { name: "fintrack_guardar_reserva", description: "Guarda dinheiro numa reserva (aporte, sai da conta escolhida) ou tira (retirada, volta para a conta). Reservas: emergencia, pessoal (meta pessoal) ou outro (Outro investimento, caixinha à parte, ex.: carro). SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["reserva", "valor", "conta", "confirmado"], properties: {
      reserva: { type: "string", description: "emergencia, pessoal (ou o nome da meta pessoal) ou outro (Outro investimento)." }, valor: { type: "number", description: "Em reais, positivo." },
      conta: { type: "string", description: "Conta de onde sai o aporte (ou para onde volta a retirada)." },
      retirada: { type: "boolean", description: "true para retirar da reserva. Padrão: aporte." },
      nome: { type: "string", description: "Descrição do lançamento (ex.: Caixinha carro)." }, data: { type: "string", description: "AAAA-MM-DD. Padrão: hoje." },
      confirmado: CONF, forcar: FORCAR } } },
  { name: "fintrack_apagar_reserva", description: "Apaga um lançamento de reserva (aporte, retirada ou rendimento). Pegue o id em fintrack_reservas. SEMPRE mostre o que vai sair e espere confirmação.",
    inputSchema: { type: "object", required: ["id", "confirmado"], properties: { id: { type: "string" }, confirmado: CONF } } },
  { name: "fintrack_editar_lancamento", description: "Edita um lançamento que já existe (gasto, compra no crédito, transferência ou entrada). Pegue o id em fintrack_extrato. Só muda os campos informados. SEMPRE mostre o antes e o depois ao Erick e espere confirmação.",
    inputSchema: { type: "object", required: ["id", "confirmado"], properties: {
      id: { type: "string", description: "id do lançamento, vindo de fintrack_extrato." },
      descricao: { type: "string" }, fonte: { type: "string", description: "Só para entradas." }, valor: { type: "number", description: "Em reais. Numa compra parcelada vale só para aquela parcela." },
      categoria: { type: "string" }, conta: { type: "string", description: "Conta de débito, entrada ou origem da transferência. O cartão de uma compra no crédito não muda." },
      para: { type: "string", description: "Só para transferência: conta de destino." }, forma: { type: "string", enum: FORMAS_DEBITO, description: "Só para gasto de débito." },
      data: { type: "string", description: "AAAA-MM-DD." }, fatura_mes: { type: "string", description: "AAAA-MM. Só para compra no crédito: muda a fatura em que ela cai." },
      confirmado: CONF } } },
  { name: "fintrack_apagar_lancamento", description: "Apaga um lançamento (gasto, crédito, transferência ou entrada). Pegue o id em fintrack_extrato. SEMPRE mostre exatamente o que vai sair e espere confirmação. Parcela de dívida e antecipação não podem ser apagadas por aqui.",
    inputSchema: { type: "object", required: ["id", "confirmado"], properties: {
      id: { type: "string" }, grupo: { type: "boolean", description: "true para apagar todas as parcelas da mesma compra parcelada." }, confirmado: CONF } } },
  { name: "fintrack_a_pagar", description: "O que está a pagar (e o que já foi pago) num mês: faturas de cartão, despesas fixas e parcelas de dívida. É a aba A pagar do app.",
    inputSchema: { type: "object", properties: { mes: MES_PROP } }, annotations: T_LEITURA },
  { name: "fintrack_marcar_pago", description: "Marca como paga (ou desfaz) uma fatura de cartão, uma despesa fixa ou uma parcela de dívida, como o botão da aba A pagar. Para marcar é preciso dizer a conta que pagou. Para fatura, mes é o mês da fatura. Parcela de dívida que está no cartão não se marca: marque a fatura. SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["tipo", "item", "confirmado"], properties: {
      tipo: { type: "string", enum: ["fatura", "fixa", "divida"] },
      item: { type: "string", description: "Nome do cartão (fatura), da despesa fixa ou da dívida." },
      mes: MES_PROP, conta: { type: "string", description: "Conta que pagou (obrigatória para marcar como paga)." },
      forma: { type: "string", enum: FORMAS_DEBITO, description: "Fixa e dívida. Padrão: pix." },
      valor: { type: "number", description: "Fixa e dívida: só se o valor pago for diferente do cadastrado." },
      data: { type: "string", description: "AAAA-MM-DD do pagamento, se diferente do padrão." },
      desfazer: { type: "boolean", description: "true para desmarcar um pagamento." }, confirmado: CONF } } },
  { name: "fintrack_assinaturas", description: "Lista as assinaturas recorrentes no cartão de crédito (Apple, Prime, Spotify...). Elas entram sozinhas, todo mês, na fatura certa.",
    inputSchema: { type: "object", properties: {} }, annotations: T_LEITURA },
  { name: "fintrack_criar_assinatura", description: "Cria uma assinatura recorrente no cartão: a cobrança passa a entrar sozinha todo mês na fatura certa (3 meses à frente). A 1ª fatura é a da próxima cobrança, a menos que primeira_fatura seja informada. SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "valor", "cartao", "dia", "confirmado"], properties: {
      nome: { type: "string" }, valor: { type: "number", description: "Valor mensal em reais." }, cartao: { type: "string" },
      dia: { type: "integer", minimum: 1, maximum: 31, description: "Dia do mês da cobrança." }, categoria: { type: "string", description: "Padrão: Assinaturas." },
      primeira_fatura: { type: "string", description: "AAAA-MM da primeira fatura, se quiser forçar (ex.: incluir a deste mês)." }, confirmado: CONF } } },
  { name: "fintrack_editar_assinatura", description: "Edita uma assinatura recorrente (valor, dia, categoria, nome) ou a pausa/reativa. Mudanças valem só para cobranças futuras de faturas ainda não pagas. SEMPRE mostre o antes e o depois e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "confirmado"], properties: {
      nome: { type: "string", description: "Nome da assinatura a editar." }, novo_nome: { type: "string" }, valor: { type: "number" },
      dia: { type: "integer", minimum: 1, maximum: 31 }, categoria: { type: "string" },
      pausar: { type: "boolean", description: "true pausa (remove cobranças futuras); false reativa." }, confirmado: CONF } } },
  { name: "fintrack_apagar_assinatura", description: "Apaga uma assinatura recorrente e as cobranças futuras de faturas ainda não pagas (o histórico fica). SEMPRE mostre o que vai sair e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "confirmado"], properties: { nome: { type: "string" }, confirmado: CONF } } },
  { name: "fintrack_fixas", description: "Lista as despesas fixas (DAS, luz, celular, corte de cabelo...) de um mês, com valor, dia e se já foram pagas.",
    inputSchema: { type: "object", properties: { mes: MES_PROP } }, annotations: T_LEITURA },
  { name: "fintrack_criar_fixa", description: "Cadastra uma despesa fixa no mês (e nos meses seguintes já criados, se for recorrente). Meses novos copiam as fixas do mês anterior sozinhos. SEMPRE mostre a tabelinha e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "valor", "confirmado"], properties: {
      nome: { type: "string" }, valor: { type: "number", description: "Valor mensal em reais." }, mes: MES_PROP,
      dia: { type: "integer", minimum: 1, maximum: 31, description: "Dia de vencimento, se houver." }, categoria: { type: "string", description: "Padrão: Outros." },
      recorrente: { type: "boolean", description: "Padrão: true (repete todo mês)." }, confirmado: CONF } } },
  { name: "fintrack_editar_fixa", description: "Edita uma despesa fixa (valor, dia, categoria, nome, recorrência) no mês e nos meses seguintes já criados que ainda não foram pagos. Meses pagos não mudam. SEMPRE mostre o antes e o depois e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "confirmado"], properties: {
      nome: { type: "string", description: "Nome da fixa a editar." }, mes: MES_PROP, novo_nome: { type: "string" }, valor: { type: "number" },
      dia: { type: "integer", minimum: 0, maximum: 31, description: "0 tira o dia." }, categoria: { type: "string" }, recorrente: { type: "boolean" }, confirmado: CONF } } },
  { name: "fintrack_apagar_fixa", description: "Remove uma despesa fixa do mês e dos meses seguintes já criados que ainda não foram pagos (o histórico pago fica). Fixa já paga: desfaça o pagamento antes. SEMPRE mostre o que vai sair e espere confirmação.",
    inputSchema: { type: "object", required: ["nome", "confirmado"], properties: { nome: { type: "string" }, mes: MES_PROP, confirmado: CONF } } },
];

/* Mesma fixa em outro mês: pela série (ou, se faltar, pelo nome). Congela nome/série na criação do filtro. */
function mesmaFixa(f0) { const serie = f0.serie, nome = norm(f0.nome); return (x) => (serie && x.serie === serie) || norm(x.nome) === nome; }
function mesArg(a) { const mk = a.mes || hoje().slice(0, 7); if (!/^\d{4}-\d{2}$/.test(mk)) throw new Error("Mês inválido. Use AAAA-MM."); return mk; }

/* ─── Editar / apagar ─────────────────────────────────────────────────────── */
function acharLancamento(d, id) {
  if (!id) throw new Error("Informe o id do lançamento (veja fintrack_extrato).");
  for (const [mk, m] of Object.entries(d.months || {})) {
    let i = (m.gastos || []).findIndex((g) => g.id === id);
    if (i >= 0) return { mk, m, tipo: "gasto", arr: m.gastos, i, item: m.gastos[i] };
    i = (m.entradas || []).findIndex((e) => e.id === id);
    if (i >= 0) return { mk, m, tipo: "entrada", arr: m.entradas, i, item: m.entradas[i] };
  }
  throw new Error(`Não achei nenhum lançamento com id "${id}". Use fintrack_extrato para ver os ids.`);
}
function bloqueado(item) {
  if (item.antecip) return "É uma antecipação de dívida. Desfaça pela aba Dívidas do app.";
  if (item.dividaId && item.forma === "credito") return "Essa parcela é gerenciada pela dívida no cartão. Ajuste pela aba Dívidas do app.";
  return null;
}
function descreverLancamento(d, tipo, it) {
  const conta = contaById(d, it.accId)?.nome;
  if (tipo === "entrada") return { fonte: it.fonte, valor: it.valor, conta, data: dmy(it.data) };
  return { descricao: it.descricao, valor: it.valor, categoria: catById(d, it.catId).nome, conta, forma: it.forma, data: dmy(it.data),
    parcela: it.parcela ? `${it.parcela.i}/${it.parcela.n}` : undefined, transferencia_para: it.transferParaId ? contaById(d, it.transferParaId)?.nome : undefined };
}
const CAMPOS_EDITAVEIS = ["valor", "data", "descricao", "fonte", "categoria", "conta", "para", "forma", "fatura_mes"];

const HANDLERS = {
  async fintrack_cadastros() {
    const d = await ler();
    return {
      contas: d.accounts.map((a) => ({ nome: a.nome, cartao: !!a.temCartao, fechamento: a.temCartao ? a.fechamento : undefined, vencimento: a.temCartao ? a.vencimento : undefined, limite: a.temCartao ? a.limite : undefined })),
      categorias: d.cats.map((c) => `${c.icon} ${c.nome}`),
      formas_debito: FORMAS_DEBITO,
    };
  },

  async fintrack_resumo(a) {
    const d = await ler(); const mk = mesArg(a);
    const met = metricsMes(d, mk); const rt = reservaTotais(d); const m = d.months?.[mk] || novoMes();
    const contas = d.accounts.map((c) => ({ nome: c.nome, saldo: saldoConta(d, c.id) }));
    return {
      mes: labelKey(mk),
      total_nas_contas: r2(contas.reduce((s, c) => s + c.saldo, 0)), contas,
      entradas: r2(met.entradas), saidas: r2(met.saidas), sobra: r2(met.sobra),
      debito_pix: r2(met.gastosDeb), faturas_pagas: r2(met.faturasPagas), aportes: r2(met.aportes), credito_no_mes: r2(met.gastoCredito),
      faturas: d.accounts.filter((c) => c.temCartao).map((c) => {
        const v = faturaDe(d, mk, c.id);
        return { cartao: c.nome, fatura: r2(v), paga: !!m.faturasPagas?.[c.id], fecha_dia: c.fechamento, vence_dia: c.vencimento,
          limite: c.limite || undefined, disponivel: c.limite ? r2(Math.max(c.limite - v, 0)) : undefined, proxima_fatura: r2(faturaDe(d, shiftKey(mk, 1), c.id)) };
      }).filter((f) => f.fatura > 0 || f.proxima_fatura > 0),
      reservas: { emergencia: rt.emergencia, meta_emergencia: d.settings?.emergencyGoal, pessoal: rt.pessoal },
      fixas_pendentes: (m.fixas || []).filter((f) => !f.pago).map((f) => ({ nome: f.nome, valor: f.valor, dia: f.dia })),
      dividas: (d.dividas || []).filter((x) => !x.quitada).map((dv) => {
        const pagas = pagasDivida(d, dv).length;
        return { nome: dv.nome, parcelas: dv.parcelas, valor_parcela: dv.valorParcela, pagas, restante: r2(Math.max(dv.total - pagas * dv.valorParcela, 0)), no_cartao: dv.cartaoId ? contaById(d, dv.cartaoId)?.nome : undefined };
      }),
    };
  },

  async fintrack_extrato(a) {
    const d = await ler(); const mk = mesArg(a); const m = d.months?.[mk] || novoMes(); const tipo = a.tipo || "todos";
    const nomeConta = (id) => contaById(d, id)?.nome || "—";
    const gasto = (g) => ({ id: g.id, data: dmy(g.data), descricao: g.descricao, valor: g.valor, categoria: catById(d, g.catId).nome, conta: nomeConta(g.accId), forma: g.forma, parcela: g.parcela ? `${g.parcela.i}/${g.parcela.n}` : undefined, transferencia_para: g.transferParaId ? nomeConta(g.transferParaId) : undefined });
    const out = { mes: labelKey(mk) };
    if (tipo === "todos" || tipo === "gastos") out.gastos = (m.gastos || []).filter((g) => g.forma !== "credito").map(gasto);
    if (tipo === "todos" || tipo === "credito") out.credito = (m.gastos || []).filter((g) => g.forma === "credito").map(gasto);
    if (tipo === "todos" || tipo === "entradas") out.entradas = (m.entradas || []).map((e) => ({ id: e.id, data: dmy(e.data), fonte: e.fonte, valor: e.valor, conta: nomeConta(e.accId) }));
    return out;
  },

  async fintrack_lancar_gasto(a) {
    exigirConfirmacao(a);
    const valor = valorValido(a.valor); const data = dataValida(a.data);
    const forma = a.forma || "pix"; if (!FORMAS_DEBITO.includes(forma)) throw new Error(`Forma inválida. Use: ${FORMAS_DEBITO.join(", ")}. Para cartão de crédito use fintrack_lancar_credito.`);
    return mutar((d) => {
      const conta = achar(d.accounts, a.conta, "a conta"); const cat = achar(d.cats, a.categoria, "a categoria");
      const mm = ensureMonth(d, data.slice(0, 7));
      const g = { id: uid(), catId: cat.id, descricao: String(a.descricao || "").trim() || cat.nome, valor, data, ts: Date.now(), forma, accId: conta.id, parcela: null };
      if (!a.forcar && duplicado(mm, g)) throw new Error("Já existe um lançamento igual (mesma data, valor, descrição e conta). Se for outro mesmo, chame com forcar=true.");
      mm.gastos.unshift(g);
      return { lancado: { data: dmy(data), descricao: g.descricao, valor, categoria: cat.nome, forma, conta: conta.nome }, saldo_da_conta_agora: saldoConta(d, conta.id) };
    });
  },

  async fintrack_lancar_credito(a) {
    exigirConfirmacao(a);
    const total = valorValido(a.valor); const data = dataValida(a.data);
    const np = Math.max(1, Math.min(48, parseInt(a.parcelas) || 1));
    return mutar((d) => {
      const card = achar(d.accounts.filter((c) => c.temCartao), a.cartao, "o cartão"); const cat = achar(d.cats, a.categoria, "a categoria");
      const faturaMes = a.fatura_mes || mesFaturaDe(data, card.fechamento);
      if (!/^\d{4}-\d{2}$/.test(faturaMes)) throw new Error("fatura_mes inválido. Use AAAA-MM.");
      const desc = String(a.descricao || "").trim() || cat.nome; const grupo = np > 1 ? uid() : null; const base = r2(total / np);
      if (!a.forcar && np === 1 && duplicado(ensureMonth(d, faturaMes), { data, valor: total, accId: card.id, forma: "credito", descricao: desc })) throw new Error("Já existe uma compra igual nessa fatura. Se for outra mesmo, chame com forcar=true.");
      for (let i = 0; i < np; i++) {
        const mm = ensureMonth(d, shiftKey(faturaMes, i));
        const v = i === np - 1 ? r2(total - base * (np - 1)) : base;
        mm.gastos.unshift({ id: uid(), ts: Date.now(), catId: cat.id, descricao: desc + (np > 1 ? ` (${i + 1}/${np})` : ""), valor: v, forma: "credito", accId: card.id, data: i === 0 ? data : "", parcela: np > 1 ? { i: i + 1, n: np, grupo } : null });
      }
      return { lancado: { data: dmy(data), descricao: desc, valor_total: total, parcelas: np, valor_parcela: base, categoria: cat.nome, cartao: card.nome, cai_na_fatura_de: labelKey(faturaMes) },
        fatura_do_mes_agora: r2(faturaDe(d, faturaMes, card.id)), limite_disponivel: card.limite ? r2(Math.max(card.limite - faturaDe(d, faturaMes, card.id), 0)) : undefined };
    });
  },

  async fintrack_lancar_entrada(a) {
    exigirConfirmacao(a);
    const valor = valorValido(a.valor); const data = dataValida(a.data);
    return mutar((d) => {
      const conta = achar(d.accounts, a.conta, "a conta"); const mm = ensureMonth(d, data.slice(0, 7));
      const e = { id: uid(), fonte: String(a.fonte || "").trim() || "Entrada", valor, data, accId: conta.id, ts: Date.now() };
      mm.entradas.unshift(e);
      return { lancado: { data: dmy(data), fonte: e.fonte, valor, conta: conta.nome }, saldo_da_conta_agora: saldoConta(d, conta.id) };
    });
  },

  async fintrack_editar_lancamento(a) {
    exigirConfirmacao(a);
    if (!CAMPOS_EDITAVEIS.some((k) => a[k] !== undefined)) throw new Error("Informe o que mudar (valor, data, descricao, categoria, conta, forma...).");
    return mutar((d) => {
      const { mk, tipo, arr, i, item } = acharLancamento(d, a.id);
      const bl = bloqueado(item); if (bl) throw new Error(bl);
      const credito = tipo === "gasto" && item.forma === "credito";
      const transf = tipo === "gasto" && !!item.transferParaId;
      const antes = descreverLancamento(d, tipo, item);
      const novo = { ...item };
      if (a.valor !== undefined) novo.valor = valorValido(a.valor);
      if (a.data !== undefined) novo.data = dataValida(a.data);
      if (a.descricao !== undefined) { if (tipo === "entrada") throw new Error("Para entrada use o campo fonte."); novo.descricao = String(a.descricao).trim() || item.descricao; }
      if (a.fonte !== undefined) { if (tipo !== "entrada") throw new Error("fonte só vale para entrada. Use descricao."); novo.fonte = String(a.fonte).trim() || item.fonte; }
      if (a.categoria !== undefined) { if (tipo === "entrada") throw new Error("Entrada não tem categoria."); novo.catId = achar(d.cats, a.categoria, "a categoria").id; }
      if (a.conta !== undefined) {
        if (credito) throw new Error("O cartão de uma compra no crédito não muda. Apague e lance de novo no cartão certo.");
        novo.accId = achar(d.accounts, a.conta, "a conta").id;
      }
      if (a.para !== undefined) { if (!transf) throw new Error("para só vale para transferência."); novo.transferParaId = achar(d.accounts, a.para, "a conta de destino").id; }
      if (a.forma !== undefined) {
        if (tipo === "entrada" || credito || transf) throw new Error("forma só vale para gasto de débito.");
        if (!FORMAS_DEBITO.includes(a.forma)) throw new Error(`Forma inválida. Use: ${FORMAS_DEBITO.join(", ")}.`);
        novo.forma = a.forma;
      }
      if (a.fatura_mes !== undefined && !credito) throw new Error("fatura_mes só vale para compra no crédito.");
      if (transf && novo.transferParaId === novo.accId) throw new Error("Origem e destino são a mesma conta.");

      let destino = mk;
      if (credito && a.fatura_mes !== undefined) {
        if (!/^\d{4}-\d{2}$/.test(a.fatura_mes)) throw new Error("fatura_mes inválido. Use AAAA-MM.");
        destino = a.fatura_mes;
      } else if (!credito && a.data !== undefined && novo.data.slice(0, 7) !== mk) destino = novo.data.slice(0, 7);

      if (destino === mk) arr[i] = novo;
      else { arr.splice(i, 1); const mm = ensureMonth(d, destino); (tipo === "entrada" ? mm.entradas : mm.gastos).unshift(novo); }

      const depois = descreverLancamento(d, tipo, novo);
      if (JSON.stringify(antes) === JSON.stringify(depois) && destino === mk) throw new Error("Nada mudou: os valores informados são iguais aos atuais.");
      const out = { editado: a.id, antes, depois };
      if (destino !== mk) out.movido_para = credito ? `fatura de ${labelKey(destino)}` : labelKey(destino);
      if (credito) out.fatura_do_mes_agora = r2(faturaDe(d, destino, novo.accId));
      else { out.saldo_da_conta_agora = saldoConta(d, novo.accId); if (transf) out.saldo_destino_agora = saldoConta(d, novo.transferParaId); }
      return out;
    });
  },

  async fintrack_apagar_lancamento(a) {
    exigirConfirmacao(a);
    return mutar((d) => {
      const { mk, m, tipo, arr, i, item } = acharLancamento(d, a.id);
      const bl = bloqueado(item); if (bl) throw new Error(bl);
      const credito = tipo === "gasto" && item.forma === "credito";
      const removidos = [];
      const grupo = item.parcela?.grupo;
      if (tipo === "gasto" && a.grupo && grupo) {
        Object.values(d.months || {}).forEach((mm) => {
          mm.gastos = (mm.gastos || []).filter((g) => {
            if (g.parcela?.grupo === grupo && g.accId === item.accId) { removidos.push(g); return false; }
            return true;
          });
        });
      } else {
        arr.splice(i, 1); removidos.push(item);
        if (tipo === "gasto" && item.fixaId) { const f = (m.fixas || []).find((x) => x.id === item.fixaId); if (f) { f.pago = false; f.gastoId = null; } }
        if (tipo === "gasto" && item.dividaId) { const dv = (d.dividas || []).find((x) => x.id === item.dividaId); if (dv) { dv.pagos = (dv.pagos || []).filter((k) => k !== mk); dv.quitada = false; } }
        if (tipo === "gasto" && item.assinaturaId) m.assinaturasPuladas = [...(m.assinaturasPuladas || []), item.assinaturaId];
      }
      const out = { apagado: removidos.map((r) => ({ id: r.id, ...descreverLancamento(d, tipo, r) })) };
      if (credito) out.fatura_do_mes_agora = r2(faturaDe(d, mk, item.accId));
      else out.saldo_da_conta_agora = saldoConta(d, item.accId);
      if (tipo === "gasto" && grupo && !a.grupo) out.aviso = "Essa compra é parcelada e as outras parcelas continuam lançadas. Use grupo=true para apagar todas.";
      if (tipo === "gasto" && item.fixaId) out.aviso = "A despesa fixa ligada a esse pagamento voltou para pendente.";
      if (tipo === "gasto" && item.dividaId) out.aviso = "A parcela da dívida voltou para em aberto.";
      if (tipo === "gasto" && item.assinaturaId) out.aviso = "Só essa cobrança da assinatura foi apagada; as próximas continuam. Para parar, pause ou apague a assinatura.";
      return out;
    });
  },

  async fintrack_a_pagar(a) {
    const d = await ler(); const mk = mesArg(a); const m = d.months?.[mk] || novoMes();
    const nomeConta = (id) => contaById(d, id)?.nome;
    return {
      mes: labelKey(mk),
      faturas: d.accounts.filter((c) => c.temCartao).map((c) => {
        const fp = m.faturasPagas?.[c.id];
        return { cartao: c.nome, valor: r2(faturaDe(d, mk, c.id)), vence_em: dmy(dataVencimento(c, mk)), paga: fp ? { conta: nomeConta(fp.contaId), data: dmy(fp.data) } : false };
      }).filter((f) => f.valor > 0),
      fixas: (m.fixas || []).map((f) => ({ nome: f.nome, valor: f.valor, dia: f.dia || undefined, paga: !!f.pago })),
      dividas: (d.dividas || []).filter((x) => !x.quitada).map((dv) => {
        const idx = idxParcela(dv, mk); if (idx < 0 || idx >= dv.parcelas) return null;
        return { nome: dv.nome, parcela: `${idx + 1}/${dv.parcelas}`, valor: dv.valorParcela, paga: pagasDivida(d, dv).includes(mk), no_cartao: dv.cartaoId ? nomeConta(dv.cartaoId) : undefined };
      }).filter(Boolean),
    };
  },

  async fintrack_marcar_pago(a) {
    exigirConfirmacao(a);
    if (!["fatura", "fixa", "divida"].includes(a.tipo)) throw new Error("tipo deve ser fatura, fixa ou divida.");
    const mk = mesArg(a); const desfazer = a.desfazer === true;
    const forma = a.forma || "pix"; if (!FORMAS_DEBITO.includes(forma)) throw new Error(`Forma inválida. Use: ${FORMAS_DEBITO.join(", ")}.`);
    const valorOpc = a.valor !== undefined ? valorValido(a.valor) : null;
    const dataOpc = a.data !== undefined ? dataValida(a.data) : null;
    return mutar((d) => {
      const mm = ensureMonth(d, mk);
      const nomeConta = (id) => contaById(d, id)?.nome;

      if (a.tipo === "fatura") {
        const card = achar(d.accounts.filter((c) => c.temCartao), a.item, "o cartão");
        const fp = mm.faturasPagas[card.id]; const valor = r2(faturaDe(d, mk, card.id));
        if (desfazer) {
          if (!fp) throw new Error("Essa fatura não está marcada como paga.");
          delete mm.faturasPagas[card.id];
          return { desmarcada: { cartao: card.nome, fatura: labelKey(mk), valor }, saldo_da_conta_agora: saldoConta(d, fp.contaId) };
        }
        if (!(valor > 0)) throw new Error(`Não há fatura do ${card.nome} em ${labelKey(mk)}.`);
        if (fp) throw new Error("Essa fatura já está marcada como paga.");
        const conta = achar(d.accounts, a.conta, "a conta que pagou");
        const data = dataOpc || dataVencimento(card, mk);
        mm.faturasPagas[card.id] = { contaId: conta.id, data, ts: Date.now() };
        return { paga: { cartao: card.nome, fatura: labelKey(mk), valor, conta: conta.nome, data: dmy(data) }, saldo_da_conta_agora: saldoConta(d, conta.id) };
      }

      if (a.tipo === "fixa") {
        const f = achar(mm.fixas || [], a.item, "a despesa fixa");
        if (desfazer) {
          if (!f.pago) throw new Error("Essa fixa não está marcada como paga.");
          const contaId = mm.gastos.find((g) => g.id === f.gastoId)?.accId;
          mm.gastos = mm.gastos.filter((g) => g.id !== f.gastoId); f.pago = false; f.gastoId = null;
          return { desmarcada: { fixa: f.nome, mes: labelKey(mk) }, saldo_da_conta_agora: contaId ? saldoConta(d, contaId) : undefined };
        }
        if (f.pago) throw new Error("Essa fixa já está marcada como paga.");
        const conta = achar(d.accounts, a.conta, "a conta que pagou");
        const valor = valorOpc ?? f.valor; if (!(valor > 0)) throw new Error("Essa fixa não tem valor cadastrado. Informe o valor.");
        const data = dataOpc || `${mk}-${pad(Math.min(f.dia || 15, 28))}`; const gid = uid();
        mm.gastos.unshift({ id: gid, ts: Date.now(), catId: f.catId || d.cats[d.cats.length - 1].id, descricao: f.nome, valor, forma, accId: conta.id, data, parcela: null, fixaId: f.id });
        f.pago = true; f.gastoId = gid;
        return { paga: { fixa: f.nome, valor, conta: conta.nome, forma, data: dmy(data) }, saldo_da_conta_agora: saldoConta(d, conta.id) };
      }

      const dv = achar(desfazer ? d.dividas : d.dividas.filter((x) => !x.quitada), a.item, "a dívida");
      const idx = idxParcela(dv, mk);
      if (idx < 0 || idx >= dv.parcelas) throw new Error(`${dv.nome} não tem parcela em ${labelKey(mk)}.`);
      if (dv.cartaoId) throw new Error(`${dv.nome} está no cartão ${nomeConta(dv.cartaoId)}: a parcela já entra na fatura. Marque a fatura como paga (tipo=fatura).`);
      if (desfazer) {
        if (!(dv.pagos || []).includes(mk)) throw new Error("Essa parcela não está marcada como paga.");
        const contaId = mm.gastos.find((g) => g.dividaId === dv.id && !g.antecip)?.accId;
        dv.pagos = dv.pagos.filter((k) => k !== mk); dv.quitada = false;
        mm.gastos = mm.gastos.filter((g) => g.dividaId !== dv.id || g.antecip);
        return { desmarcada: { divida: dv.nome, parcela: `${idx + 1}/${dv.parcelas}`, mes: labelKey(mk) }, saldo_da_conta_agora: contaId ? saldoConta(d, contaId) : undefined };
      }
      if ((dv.pagos || []).includes(mk)) throw new Error("Essa parcela já está marcada como paga.");
      const conta = achar(d.accounts, a.conta, "a conta que pagou");
      const valor = valorOpc ?? dv.valorParcela; const data = dataOpc || `${mk}-15`;
      mm.gastos.unshift({ id: uid(), ts: Date.now(), catId: dv.catId, descricao: `Parcela: ${dv.nome} (${idx + 1}/${dv.parcelas})`, valor, forma, accId: conta.id, data, parcela: null, dividaId: dv.id });
      dv.pagos = [...(dv.pagos || []), mk]; if (dv.pagos.length >= dv.parcelas) dv.quitada = true;
      return { paga: { divida: dv.nome, parcela: `${idx + 1}/${dv.parcelas}`, valor, conta: conta.nome, forma, data: dmy(data), dívida_quitada: dv.quitada || undefined }, saldo_da_conta_agora: saldoConta(d, conta.id) };
    });
  },

  async fintrack_assinaturas() {
    const d = await ler();
    const lista = d.assinaturas || [];
    return {
      assinaturas: lista.map((a) => ({ nome: a.nome, valor: a.valor, cartao: contaById(d, a.cartaoId)?.nome, dia: a.dia,
        categoria: catById(d, a.catId).nome, ativa: a.ativa !== false, desde_a_fatura: a.inicio ? labelKey(a.inicio) : undefined })),
      total_mensal_ativas: r2(lista.filter((a) => a.ativa !== false).reduce((s, a) => s + a.valor, 0)),
    };
  },

  async fintrack_criar_assinatura(a) {
    exigirConfirmacao(a);
    const nome = String(a.nome || "").trim(); if (!nome) throw new Error("Informe o nome da assinatura.");
    const valor = valorValido(a.valor); const dia = parseInt(a.dia);
    if (!(dia >= 1 && dia <= 31)) throw new Error("dia deve ser de 1 a 31.");
    if (a.primeira_fatura !== undefined && !/^\d{4}-\d{2}$/.test(a.primeira_fatura)) throw new Error("primeira_fatura inválida. Use AAAA-MM.");
    return mutar((d) => {
      const card = achar(d.accounts.filter((c) => c.temCartao), a.cartao, "o cartão");
      const cat = a.categoria ? achar(d.cats, a.categoria, "a categoria") : (d.cats.find((c) => norm(c.nome) === "assinaturas") || d.cats[d.cats.length - 1]);
      if (!Array.isArray(d.assinaturas)) d.assinaturas = [];
      if (d.assinaturas.some((x) => norm(x.nome) === norm(nome) && x.cartaoId === card.id)) throw new Error(`Já existe a assinatura "${nome}" no ${card.nome}. Use editar.`);
      const sub = { id: uid(), nome, valor, cartaoId: card.id, dia, catId: cat.id, ativa: true, inicio: a.primeira_fatura || primeiraFaturaAssinatura(card, dia) };
      d.assinaturas.push(sub); aplicarAssinaturas(d);
      const geradas = Object.entries(d.months).filter(([, m]) => m.gastos.some((g) => g.assinaturaId === sub.id)).map(([mk]) => mk).sort()
        .map((mk) => ({ fatura: labelKey(mk), data_da_cobranca: dmy(d.months[mk].gastos.find((g) => g.assinaturaId === sub.id).data) }));
      return { criada: { nome, valor, cartao: card.nome, dia, categoria: cat.nome, primeira_fatura: labelKey(sub.inicio) }, cobrancas_geradas: geradas };
    });
  },

  async fintrack_editar_assinatura(a) {
    exigirConfirmacao(a);
    if (!["novo_nome", "valor", "dia", "categoria", "pausar"].some((k) => a[k] !== undefined)) throw new Error("Informe o que mudar (valor, dia, categoria, novo_nome ou pausar).");
    return mutar((d) => {
      const sub = achar(d.assinaturas || [], a.nome, "a assinatura");
      const card = contaById(d, sub.cartaoId);
      const antes = { nome: sub.nome, valor: sub.valor, dia: sub.dia, categoria: catById(d, sub.catId).nome, ativa: sub.ativa !== false };
      if (a.novo_nome !== undefined) sub.nome = String(a.novo_nome).trim() || sub.nome;
      if (a.valor !== undefined) sub.valor = valorValido(a.valor);
      if (a.dia !== undefined) { const dia = parseInt(a.dia); if (!(dia >= 1 && dia <= 31)) throw new Error("dia deve ser de 1 a 31."); sub.dia = dia; }
      if (a.categoria !== undefined) sub.catId = achar(d.cats, a.categoria, "a categoria").id;
      if (a.pausar === true && sub.ativa !== false) { sub.ativa = false; removerOcorrenciasFuturas(d, sub.id); }
      else if (a.pausar === false && sub.ativa === false) { sub.ativa = true; sub.inicio = primeiraFaturaAssinatura(card, sub.dia); }
      sincronizarAssinatura(d, sub); aplicarAssinaturas(d);
      return { editada: { antes, depois: { nome: sub.nome, valor: sub.valor, dia: sub.dia, categoria: catById(d, sub.catId).nome, ativa: sub.ativa !== false } } };
    });
  },

  async fintrack_apagar_assinatura(a) {
    exigirConfirmacao(a);
    return mutar((d) => {
      const sub = achar(d.assinaturas || [], a.nome, "a assinatura");
      const removidas = removerOcorrenciasFuturas(d, sub.id);
      d.assinaturas = d.assinaturas.filter((x) => x.id !== sub.id);
      return { apagada: { nome: sub.nome, valor: sub.valor, cartao: contaById(d, sub.cartaoId)?.nome }, cobrancas_futuras_removidas: removidas };
    });
  },

  /* ─── Fixas ─── */
  async fintrack_fixas(a) {
    const d = await ler(); const mk = mesArg(a); const m = d.months?.[mk];
    const fixas = (m?.fixas || []).map((f) => ({ nome: f.nome, valor: f.valor, dia: f.dia || undefined, categoria: catById(d, f.catId).nome, recorrente: f.recorrente !== false, paga: !!f.pago }));
    return { mes: labelKey(mk), fixas, total: r2(fixas.reduce((s, f) => s + (f.valor || 0), 0)), total_pendente: r2(fixas.filter((f) => !f.paga).reduce((s, f) => s + (f.valor || 0), 0)) };
  },

  async fintrack_criar_fixa(a) {
    exigirConfirmacao(a);
    const nome = String(a.nome || "").trim(); if (!nome) throw new Error("Informe o nome da fixa.");
    const valor = valorValido(a.valor); const mk = mesArg(a);
    const dia = a.dia !== undefined ? parseInt(a.dia) : null;
    if (dia !== null && !(dia >= 1 && dia <= 31)) throw new Error("dia deve ser de 1 a 31.");
    const recorrente = a.recorrente !== false;
    return mutar((d) => {
      const cat = a.categoria ? achar(d.cats, a.categoria, "a categoria") : (d.cats.find((c) => norm(c.nome) === "outros") || d.cats[d.cats.length - 1]);
      const mm = ensureMonth(d, mk);
      if (mm.fixas.some((f) => norm(f.nome) === norm(nome))) throw new Error(`Já existe a fixa "${nome}" em ${labelKey(mk)}. Use editar.`);
      const serie = uid(); const meses = [mk];
      mm.fixas.push({ id: uid(), serie, nome, valor, dia, catId: cat.id, recorrente, pago: false, gastoId: null });
      if (recorrente) for (const k of Object.keys(d.months).filter((x) => x > mk).sort()) {
        const m2 = ensureMonth(d, k);
        if (m2.fixas.some((f) => norm(f.nome) === norm(nome))) continue;
        m2.fixas.push({ id: uid(), serie, nome, valor, dia, catId: cat.id, recorrente, pago: false, gastoId: null }); meses.push(k);
      }
      return { criada: { nome, valor, dia: dia || undefined, categoria: cat.nome, recorrente }, meses: meses.map(labelKey) };
    });
  },

  async fintrack_editar_fixa(a) {
    exigirConfirmacao(a);
    if (!["novo_nome", "valor", "dia", "categoria", "recorrente"].some((k) => a[k] !== undefined)) throw new Error("Informe o que mudar (valor, dia, categoria, novo_nome ou recorrente).");
    const mk = mesArg(a);
    const valor = a.valor !== undefined ? valorValido(a.valor) : undefined;
    const dia = a.dia !== undefined ? parseInt(a.dia) : undefined;
    if (dia !== undefined && !(dia >= 0 && dia <= 31)) throw new Error("dia deve ser de 0 a 31.");
    return mutar((d) => {
      const mm = d.months?.[mk]; if (!mm) throw new Error(`Não há fixas em ${labelKey(mk)}.`);
      const f0 = achar(mm.fixas || [], a.nome, "a despesa fixa");
      const cat = a.categoria !== undefined ? achar(d.cats, a.categoria, "a categoria") : null;
      const novoNome = a.novo_nome !== undefined ? (String(a.novo_nome).trim() || f0.nome) : undefined;
      const resumo = (f) => ({ nome: f.nome, valor: f.valor, dia: f.dia || undefined, categoria: catById(d, f.catId).nome, recorrente: f.recorrente !== false });
      const antes = resumo(f0); const alterados = []; const pagos = []; const mesma = mesmaFixa(f0);
      const aplicar = (k, f) => {
        if (novoNome !== undefined) f.nome = novoNome;
        if (valor !== undefined) f.valor = valor;
        if (dia !== undefined) f.dia = dia || null;
        if (cat) f.catId = cat.id;
        if (a.recorrente !== undefined) f.recorrente = a.recorrente;
        const g = f.gastoId && d.months[k].gastos.find((x) => x.id === f.gastoId);
        if (g) { g.descricao = f.nome; if (valor !== undefined) g.valor = valor; }
        alterados.push(labelKey(k));
      };
      aplicar(mk, f0);
      for (const k of Object.keys(d.months).filter((x) => x > mk).sort()) {
        const f = (d.months[k].fixas || []).find(mesma);
        if (!f) continue;
        if (f.pago) { pagos.push(labelKey(k)); continue; }
        aplicar(k, f);
      }
      return { editada: { antes, depois: resumo(f0) }, meses_alterados: alterados, meses_pagos_nao_alterados: pagos.length ? pagos : undefined };
    });
  },

  async fintrack_apagar_fixa(a) {
    exigirConfirmacao(a);
    const mk = mesArg(a);
    return mutar((d) => {
      const mm = d.months?.[mk]; if (!mm) throw new Error(`Não há fixas em ${labelKey(mk)}.`);
      const f0 = achar(mm.fixas || [], a.nome, "a despesa fixa");
      if (f0.pago) throw new Error(`"${f0.nome}" já está paga em ${labelKey(mk)}. Desfaça o pagamento antes (fintrack_marcar_pago com desfazer=true).`);
      const removidos = [];
      const tirar = (k, f) => {
        const m2 = d.months[k];
        if (f.recorrente !== false && f.serie) m2.fixasOcultas = [...new Set([...(m2.fixasOcultas || []), f.serie])];
        m2.fixas = m2.fixas.filter((x) => x.id !== f.id); removidos.push(labelKey(k));
      };
      const mesma = mesmaFixa(f0); const pagos = [];
      tirar(mk, f0);
      for (const k of Object.keys(d.months).filter((x) => x > mk).sort()) {
        const f = (d.months[k].fixas || []).find(mesma);
        if (!f) continue;
        if (f.pago) { pagos.push(labelKey(k)); continue; }
        tirar(k, f);
      }
      return { apagada: { nome: f0.nome, valor: f0.valor }, meses_removidos: removidos, meses_pagos_mantidos: pagos.length ? pagos : undefined };
    });
  },

  async fintrack_transferir(a) {
    exigirConfirmacao(a);
    const valor = valorValido(a.valor); const data = dataValida(a.data);
    return mutar((d) => {
      const de = achar(d.accounts, a.de, "a conta de origem"); const para = achar(d.accounts, a.para, "a conta de destino");
      if (de.id === para.id) throw new Error("Origem e destino são a mesma conta.");
      const cat = d.cats.find((c) => norm(c.nome) === "outros") || d.cats[d.cats.length - 1];
      const mm = ensureMonth(d, data.slice(0, 7));
      mm.gastos.unshift({ id: uid(), catId: cat.id, descricao: `Transferência ${de.nome} → ${para.nome}`, valor, data, ts: Date.now(), forma: "pix", accId: de.id, parcela: null, transferParaId: para.id });
      return { lancado: { data: dmy(data), de: de.nome, para: para.nome, valor }, saldo_origem_agora: saldoConta(d, de.id), saldo_destino_agora: saldoConta(d, para.id) };
    });
  },

  async fintrack_reservas(a) {
    const d = await ler(); const mk = mesArg(a); const rt = reservaTotais(d); const m = d.months?.[mk] || novoMes();
    const nomePessoal = d.settings?.personalGoalName || "Meta pessoal";
    return {
      mes: labelKey(mk),
      emergencia: { saldo: rt.emergencia, meta: d.settings?.emergencyGoal },
      pessoal: { nome: nomePessoal, saldo: rt.pessoal, meta: d.settings?.personalGoalValue },
      outro_investimento: { saldo: saldoReservaTipo(d, "outro"), obs: "caixinhas lançadas como Outro investimento; não entram nas metas acima" },
      lancamentos: (m.reservas || []).map((r) => ({
        id: r.id, data: dmy(r.data), reserva: nomeReserva(d, r.tipo), nome: r.nome, valor: r.valor,
        tipo: r.rend ? (r.retirada ? "ajuste (perda/taxa)" : "rendimento") : r.retirada ? "retirada" : "aporte",
        conta: r.accId ? contaById(d, r.accId)?.nome : undefined,
      })),
    };
  },

  async fintrack_guardar_reserva(a) {
    exigirConfirmacao(a);
    const valor = valorValido(a.valor); const data = dataValida(a.data);
    return mutar((d) => {
      const nomePessoal = d.settings?.personalGoalName || "Meta pessoal"; const n = norm(a.reserva);
      const tipo = n.startsWith("emerg") ? "emergencia" : (n === "pessoal" || n === norm(nomePessoal)) ? "pessoal" : n.startsWith("outro") ? "outro" : null;
      if (!tipo) throw new Error(`Reserva não encontrada. Opções: emergencia, pessoal (${nomePessoal}) ou outro (outro investimento).`);
      const conta = achar(d.accounts, a.conta, "a conta"); const retirada = !!a.retirada;
      const mm = ensureMonth(d, data.slice(0, 7));
      const igual = (mm.reservas || []).find((r) => !r.rend && r.tipo === tipo && r.valor === valor && r.data === data && r.accId === conta.id && !!r.retirada === retirada);
      if (igual && !a.forcar) throw new Error("Já existe um lançamento de reserva igual neste dia. Use forcar=true se for outro.");
      const nome = String(a.nome || "").trim() || (retirada ? "Retirada" : "Aporte");
      mm.reservas.unshift({ id: uid(), tipo, nome, valor, data, accId: conta.id, retirada, ts: Date.now() });
      return { lancado: { data: dmy(data), reserva: nomeReserva(d, tipo), tipo: retirada ? "retirada" : "aporte", valor, conta: conta.nome, nome },
        saldo_da_conta_agora: saldoConta(d, conta.id), saldo_da_reserva_agora: saldoReservaTipo(d, tipo) };
    });
  },

  async fintrack_apagar_reserva(a) {
    exigirConfirmacao(a);
    return mutar((d) => {
      for (const [mk, m] of Object.entries(d.months || {})) {
        const i = (m.reservas || []).findIndex((r) => r.id === a.id);
        if (i < 0) continue;
        const r = m.reservas[i]; m.reservas.splice(i, 1);
        return { apagado: { data: dmy(r.data), reserva: nomeReserva(d, r.tipo), nome: r.nome, valor: r.valor, tipo: r.rend ? "rendimento" : r.retirada ? "retirada" : "aporte" },
          saldo_da_reserva_agora: saldoReservaTipo(d, r.tipo), saldo_da_conta_agora: r.accId && contaById(d, r.accId) ? saldoConta(d, r.accId) : undefined };
      }
      throw new Error("Lançamento de reserva não encontrado. Pegue o id em fintrack_reservas.");
    });
  },
};

/* ─── Protocolo MCP (JSON-RPC sobre HTTP, sem estado) ─────────────────────── */
const PROTOCOLOS = ["2025-06-18", "2025-03-26", "2024-11-05"];

async function tratar(msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: "2.0", id, result });
  const erro = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (id === undefined) return null;                                   /* notificação */
  if (method === "initialize") {
    const pedido = params?.protocolVersion;
    return ok({ protocolVersion: PROTOCOLOS.includes(pedido) ? pedido : PROTOCOLOS[0], capabilities: { tools: {} },
      serverInfo: { name: "fintrack", version: "1.0.0" },
      instructions: "Antes de qualquer lançamento, edição ou exclusão, mostre uma tabela (Campo | Valor) e pergunte \"posso gravar assim?\". Só grave com confirmado=true depois do \"pode lançar\"." });
  }
  if (method === "ping") return ok({});
  if (method === "tools/list") return ok({ tools: TOOLS });
  if (method === "tools/call") {
    const h = HANDLERS[params?.name];
    if (!h) return erro(-32602, `Ferramenta desconhecida: ${params?.name}`);
    try {
      const out = await h(params.arguments || {});
      return ok({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return ok({ isError: true, content: [{ type: "text", text: e.message || "Erro" }] });
    }
  }
  return erro(-32601, `Método não suportado: ${method}`);
}

function segredoOk(recebido) {
  const esperado = process.env.MCP_SECRET || "";
  if (esperado.length < 24) return null;                               /* servidor mal configurado */
  const a = Buffer.from(String(recebido || "")); const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" || req.method === "DELETE") return res.status(405).json({ error: "Method not allowed" });
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  /* Aceita Authorization: Bearer <segredo> (preferido: não aparece em URL/logs) ou ?k=<segredo>
     (necessário no conector do claude.ai, que não envia cabeçalho fixo). */
  const bearer = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "");
  const auth = segredoOk(bearer || req.query?.k);
  if (auth === null) return res.status(500).json({ error: "MCP_SECRET não configurado (mínimo 24 caracteres)." });
  if (!auth) return res.status(401).json({ error: "Não autorizado" });

  const corpo = req.body;
  if (!corpo || (typeof corpo !== "object")) return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } });
  if (Array.isArray(corpo)) {
    const resp = (await Promise.all(corpo.map(tratar))).filter(Boolean);
    return resp.length ? res.status(200).json(resp) : res.status(202).end();
  }
  const resp = await tratar(corpo);
  return resp ? res.status(200).json(resp) : res.status(202).end();
}
