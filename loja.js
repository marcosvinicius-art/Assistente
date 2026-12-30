/* Wonner Loja (base: CelGestor) — gestão de loja de celulares.
   Login e dados no servidor do Wonner Sols: /api/auth e /api/data/{estoque,vendas,caixa,loja}.
   Só entra quem tem a loja liberada pelo admin; quem barra de verdade é o servidor (403). */
'use strict';

const TERMOS_PADRAO = 'A garantia cobre defeitos de funcionamento do aparelho pelo prazo indicado neste recibo. ' +
  'Não cobre: quedas, trincas, contato com líquidos, oxidação, mau uso, aparelho aberto ou consertado por terceiros, ' +
  'nem acessórios. Para acionar a garantia, apresente este recibo e o aparelho com o mesmo IMEI.';

const DEFAULT_CONFIG = {
  loja: 'Minha Loja',
  documento: '',
  telefone: '',
  endereco: '',
  garantiaDias: 90,
  termos: TERMOS_PADRAO,
  diasAlerta: 30,
  // Taxas de exemplo (%) — ajuste para a sua maquininha em Configurações
  taxas: {
    pix: 0,
    dinheiro: 0,
    debito: 1.37,
    credito: [3.15, 5.39, 6.12, 6.85, 7.57, 8.28, 8.99, 9.69, 10.38, 11.06, 11.74, 12.4]
  }
};

const FORMAS = {
  pix: { nome: 'Pix', badge: 'b-green' },
  dinheiro: { nome: 'Dinheiro', badge: 'b-gray' },
  debito: { nome: 'Débito', badge: 'b-blue' },
  credito: { nome: 'Crédito', badge: 'b-purple' },
  boleto: { nome: 'Boleto', badge: 'b-red' },
  misto: { nome: 'Misto', badge: 'b-amber' }
};

// Boleto não tem taxa de maquininha nem garantia de recebimento — por isso cada
// parcela nasce com "pago: false" e o lojista marca ele mesmo na aba Boletos.
const BOLETO_PARCELAS_MAX = 24;

const PLATAFORMAS = ['OLX', 'Mercado Livre', 'Instagram', 'Facebook', 'WhatsApp', 'Indicação', 'Loja física'];

const CATEGORIAS_CAIXA = {
  entrada: ['Aporte', 'Outras entradas'],
  saida: ['Despesa', 'Insumos', 'Brindes', 'Retirada (pró-labore)', 'Outras saídas']
};

/* ---------- Estado ---------- */
const TABELAS = ['aparelhos', 'vendas', 'caixa'];
// Nome de cada tabela na API do Wonner Sols (/api/data/<recurso>).
const RECURSO = { aparelhos: 'estoque', vendas: 'vendas', caixa: 'caixa' };

let state = normalize(null);
let usuario = null;

function normalize(s) {
  s = s || {};
  const config = { ...structuredClone(DEFAULT_CONFIG), ...s.config };
  config.taxas = { ...DEFAULT_CONFIG.taxas, ...(s.config || {}).taxas };
  return { aparelhos: [], vendas: [], caixa: [], ...s, config };
}

function save() {
  return nuvem.enviar();
}

function api(method, path, body) {
  const opts = { method, credentials: 'include', headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  return fetch(path, opts).then(r => r.json().catch(() => null).then(d => {
    if (!r.ok) {
      const e = new Error((d && d.message) || 'Erro do servidor.');
      e.status = r.status; e.code = d && d.error;
      throw e;
    }
    return d;
  }));
}

/* ---------- Registros da primeira versão da Wonner Loja ---------- */
// Antes desta tela, a loja (e a aba Vendas do app) gravava com outros nomes de
// campo. Convertidos só na leitura: o banco fica como está até o registro ser editado.
const capitalizar = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;

function migrarAparelho(a) {
  if (a.dataCompra) return a;
  return {
    ...a, marca: a.marca || '', dataCompra: a.entradaEm || todayISO(),
    status: a.status === 'vendido' ? 'vendido' : 'estoque',
    precoVenda: a.precoVenda ?? a.precoSugerido ?? 0, condicao: capitalizar(a.condicao)
  };
}

function migrarVenda(v) {
  if (v.cobrado != null) return v;
  const qtd = Math.max(1, Number(v.qtd) || 1);
  const cobrado = round2(qtd * (Number(v.preco) || 0));
  const taxaValor = Number(v.taxas) || 0;
  const custo = round2(qtd * (Number(v.custo) || 0));
  const parcelas = Math.max(1, Number(v.parcelas) || 1);
  const cli = v.cliente && typeof v.cliente === 'object' ? v.cliente : { nome: v.cliente };
  return {
    ...v, descricao: (v.produto || '') + (qtd > 1 ? ' ×' + qtd : ''),
    cliente: cli.nome || '', telefone: cli.telefone || v.telefone || '', cpf: cli.cpf || v.cpf || '',
    forma: FORMAS[v.pagamento] ? v.pagamento : parcelas > 1 ? 'credito' : 'pix', parcelas,
    preco: cobrado, cobrado, liquido: round2(cobrado - taxaValor), taxaValor, taxaPct: 0, jurosCliente: 0,
    parcelaValor: round2(cobrado / parcelas), custo, lucro: round2(cobrado - taxaValor - custo)
  };
}

/* ---------- Nuvem (servidor do Wonner Sols) ---------- */
// Mantém uma cópia do que já está no servidor e envia só o que mudou.
const nuvem = {
  enviado: {},
  fila: Promise.resolve(),
  status: 'salvo',
  lojaId: null,

  async baixar() {
    const [aparelhos, vendas, caixa, loja] = await Promise.all(
      ['estoque', 'vendas', 'caixa', 'loja'].map(r => api('GET', '/api/data/' + r)));
    const perfil = loja[0] || null;
    this.lojaId = perfil ? perfil.id : null;
    // A primeira versão guardava os dados do recibo soltos no registro, sem "config".
    const config = perfil && (perfil.config || {
      loja: perfil.nome, documento: perfil.documento, telefone: perfil.telefone,
      endereco: perfil.endereco, garantiaDias: perfil.garantiaDias, termos: perfil.termos
    });
    if (config) Object.keys(config).forEach(k => config[k] == null && delete config[k]);
    // A aba Vendas do app de finanças grava no mesmo recurso, mas aquelas vendas
    // não passaram pelo estoque nem pelo caixa da loja: ficam só lá. Como não
    // entram em "enviado", a loja também nunca as apaga.
    const daLoja = v => v.cobrado != null || v.aparelhoId || v.pagamento;
    state = normalize({ config, aparelhos: aparelhos.map(migrarAparelho), vendas: vendas.filter(daLoja).map(migrarVenda), caixa });
    this.marcarEnviado();
    if (migrarBoletosCaixa()) this.enviar();
  },

  marcarEnviado() {
    this.enviado = { config: JSON.stringify(state.config) };
    TABELAS.forEach(t => (this.enviado[t] = new Map(state[t].map(r => [r.id, JSON.stringify(r)]))));
  },

  enviar() {
    this.setStatus('salvando');
    this.fila = this.fila.then(() => this.enviarAgora()).then(
      () => this.setStatus('salvo'),
      e => {
        console.error(e);
        this.setStatus('erro');
        if (e && e.status === 402) toast('Seu período grátis acabou. Assine pela página inicial do Wonner Sols para continuar salvando.', 8000);
        else if (e && e.status === 403) toast('A Wonner Loja não está liberada para esta conta.', 8000);
        else toast('Erro ao salvar. Verifique a internet — tentaremos de novo na próxima alteração.');
      }
    );
    return this.fila;
  },

  async enviarAgora() {
    const cfg = JSON.stringify(state.config);
    if (cfg !== this.enviado.config) {
      if (this.lojaId) await api('PATCH', '/api/data/loja?id=' + this.lojaId, { config: state.config });
      else this.lojaId = (await api('POST', '/api/data/loja', { config: state.config })).id;
      this.enviado.config = cfg;
    }
    for (const t of TABELAS) {
      const url = '/api/data/' + RECURSO[t];
      const antes = this.enviado[t];
      // Cada registro confirmado entra logo em "antes": se a rede cair no meio,
      // a próxima alteração reenvia só o que faltou.
      for (const r of state[t]) {
        const json = JSON.stringify(r);
        if (antes.get(r.id) === json) continue;
        if (antes.has(r.id)) {
          const { id, ...dados } = r;
          await api('PATCH', url + '?id=' + encodeURIComponent(id), dados);
        } else {
          await api('POST', url, r);
        }
        antes.set(r.id, json);
      }
      const ids = new Set(state[t].map(r => r.id));
      for (const id of [...antes.keys()]) {
        if (ids.has(id)) continue;
        await api('DELETE', url + '?id=' + encodeURIComponent(id));
        antes.delete(id);
      }
    }
  },

  setStatus(s) {
    this.status = s;
    const el = $('#syncStatus');
    if (el) {
      el.className = 'sync ' + s;
      el.textContent = { salvando: 'Salvando…', salvo: 'Salvo na sua conta', erro: 'Erro ao salvar' }[s];
    }
  }
};

window.addEventListener('beforeunload', e => {
  if (nuvem.status !== 'salvo') { e.preventDefault(); e.returnValue = ''; }
});

// A internet voltou: reenvia o que não tinha sido salvo.
window.addEventListener('online', () => { if (usuario && nuvem.status === 'erro') nuvem.enviar(); });

/* ---------- Utilitários ---------- */
const $ = (sel, el = document) => el.querySelector(sel);
// UUID: é o único formato de id que o servidor aceita vindo do navegador.
const uid = () => crypto.randomUUID();
const brlFmt = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const brl = v => brlFmt.format(v || 0);
const pct = v => (isFinite(v) ? v : 0).toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + '%';
const round2 = v => Math.round(v * 100) / 100;
const todayISO = () => new Date().toLocaleDateString('sv-SE');
const monthOf = iso => (iso || '').slice(0, 7);
const currentMonth = () => todayISO().slice(0, 7);
const fmtDate = iso => iso ? iso.split('-').reverse().join('/') : '—';
const num = v => parseFloat(String(v).replace(',', '.')) || 0;
// Campos de dinheiro: o lojista digita como escreve — "10000", "10.000",
// "10.000,50" ou "R$ 1.234,56". O campo numérico do navegador recusava o ponto
// de milhar, e o caixa inicial de "10.000" não entrava.
const dinheiro = v => {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').replace(/[^\d,.-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if ((s.match(/\./g) || []).length > 1 || /\.\d{3}$/.test(s)) s = s.replace(/\./g, '');
  return round2(parseFloat(s) || 0);
};
// Valor já salvo, mostrado de volta no campo no mesmo formato ("2.100,00").
const campoDinheiro = v => (v || v === 0) && v !== '' ? Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
const ATTR_DINHEIRO = 'type="text" inputmode="decimal" placeholder="0,00" autocomplete="off"';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function daysBetween(fromISO, toISO = todayISO()) {
  const a = new Date(fromISO + 'T00:00:00');
  const b = new Date(toISO + 'T00:00:00');
  return Math.max(0, Math.round((b - a) / 86400000));
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'short', year: '2-digit' }).replace('.', '');
}

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function nomeAparelho(a) {
  return [a.marca, a.modelo, a.armazenamento].filter(Boolean).join(' ');
}

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

const digitos = s => String(s || '').replace(/\D/g, '');

// IMEI tem dígito verificador (Luhn): pega erro de digitação na hora.
function imeiValido(s) {
  if (!/^\d{15}$/.test(s)) return false;
  let soma = 0;
  for (let i = 0; i < 15; i++) {
    let d = Number(s[i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    soma += d;
  }
  return soma % 10 === 0;
}

function avisoImei(imei, ignorarId) {
  const s = digitos(imei);
  if (!s) return '';
  if (s.length !== 15) return `IMEI tem 15 dígitos (este tem ${s.length}).`;
  if (!imeiValido(s)) return 'Esse IMEI não confere — verifique se digitou certo.';
  if (state.aparelhos.some(a => digitos(a.imei) === s && a.id !== ignorarId && a.status === 'estoque')) return 'Já existe um aparelho com esse IMEI no estoque.';
  return '';
}

function somaDias(iso, dias) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + (Number(dias) || 0));
  return d.toLocaleDateString('sv-SE');
}

function somaMeses(iso, meses) {
  const d = new Date(iso + 'T12:00:00');
  d.setMonth(d.getMonth() + (Number(meses) || 0));
  return d.toLocaleDateString('sv-SE');
}

// 1ª parcela do boleto vence um mês depois da venda — sem maquininha garantindo
// o recebimento, é o lojista quem confere e marca cada uma como paga.
// A última parcela leva a sobra dos centavos, para a soma dar o total exato.
function gerarBoletos(dataVenda, parcelas, parcelaValor, total) {
  return Array.from({ length: parcelas }, (_, i) => ({
    n: i + 1, vencimento: somaMeses(dataVenda, i + 1), pago: false,
    valor: i === parcelas - 1 ? round2(total - parcelaValor * (parcelas - 1)) : parcelaValor
  }));
}

// Boleto não é dinheiro na conta: a parte em boleto da venda só entra no caixa
// quando o lojista marca a parcela como recebida (um lançamento por parcela).
const CAT_BOLETO = 'Boleto recebido';
const totalBoletos = v => round2((v.boletos || []).reduce((t, b) => t + b.valor, 0));
const refBoleto = v => 'boleto:' + v.id;

function sincronizarBoletos(v) {
  (v.boletos || []).forEach(b => {
    const l = state.caixa.find(x => x.ref === refBoleto(v) && x.parcela === b.n);
    if (!b.pago) { if (l) state.caixa = state.caixa.filter(x => x !== l); return; }
    const dados = {
      data: b.dataPagamento || todayISO(), tipo: 'entrada', categoria: CAT_BOLETO, valor: b.valor,
      descricao: `Boleto ${b.n}/${v.boletos.length} — ${v.descricao}${v.cliente ? ' — ' + v.cliente : ''}`
    };
    if (l) Object.assign(l, dados);
    else state.caixa.push({ id: uid(), ...dados, ref: refBoleto(v), parcela: b.n });
  });
}

// Vendas lançadas antes desta regra puseram o boleto inteiro no caixa no dia da
// venda. Tira essa parte da entrada da venda e lança as parcelas já pagas. Roda
// uma vez por loja (marca na config).
function migrarBoletosCaixa() {
  if (state.config.boletoNoRecebimento) return false;
  state.vendas.forEach(v => {
    if (!totalBoletos(v)) return;
    const l = state.caixa.find(x => x.ref === 'venda:' + v.id);
    const antigo = round2(v.liquido - (v.troca ? v.troca.valor : 0) - (v.sinal || 0));
    if (l && Math.abs(l.valor - antigo) < 0.02) {
      const novo = round2(antigo - totalBoletos(v));
      if (novo > 0.01) l.valor = novo; else state.caixa = state.caixa.filter(x => x !== l);
    }
    sincronizarBoletos(v);
  });
  state.config.boletoNoRecebimento = true;
  return true;
}

function garantiaAte(v) {
  return v.garantiaDias ? somaDias(v.data, v.garantiaDias) : null;
}

function paradoBadge(dias) {
  const alerta = state.config.diasAlerta;
  const cls = dias >= alerta * 2 ? 'b-red' : dias >= alerta ? 'b-amber' : 'b-green';
  return `<span class="badge ${cls}">${dias} ${dias === 1 ? 'dia' : 'dias'}</span>`;
}

function formaBadge(v) {
  if (v.pagamentos && v.pagamentos.length > 1) return v.pagamentos.map(formaBadge).join(' ');
  const f = FORMAS[v.forma] || { nome: v.forma, badge: 'b-gray' };
  const extra = (v.forma === 'credito' || v.forma === 'boleto') ? ` ${v.parcelas}x` : '';
  return `<span class="badge ${f.badge}">${f.nome}${extra}</span>`;
}

// Vendas salvas antes de existir pagamento dividido não têm v.pagamentos —
// aqui elas viram uma "lista de um pagamento só" com os campos de sempre,
// pra todo relatório poder olhar só pra pagamentosDe(v) sem casos especiais.
function pagamentosDe(v) {
  return v.pagamentos && v.pagamentos.length ? v.pagamentos
    : [{ forma: v.forma, parcelas: v.parcelas, repassar: v.repassar, taxaPct: v.taxaPct, taxaValor: v.taxaValor, jurosCliente: v.jurosCliente, cobrado: v.cobrado, liquido: v.liquido, parcelaValor: v.parcelaValor, valor: v.preco }];
}

function pagamentoLabel(v) {
  if (v.pagamentos && v.pagamentos.length > 1) {
    return v.pagamentos.map(p => (FORMAS[p.forma] || { nome: p.forma }).nome + ((p.forma === 'credito' || p.forma === 'boleto') && p.parcelas > 1 ? ` ${p.parcelas}x` : '')).join(' + ');
  }
  return (FORMAS[v.forma] || { nome: v.forma }).nome + ((v.forma === 'credito' || v.forma === 'boleto') && v.parcelas > 1 ? ` em ${v.parcelas}x de ${brl(v.parcelaValor)}` : '');
}

/* ---------- Cálculos ---------- */
function taxaPara(forma, parcelas = 1) {
  const t = state.config.taxas;
  if (forma === 'credito') return num(t.credito[parcelas - 1] ?? t.credito[t.credito.length - 1]);
  if (forma === 'boleto') return 0;
  return num(t[forma]);
}

function parcelasPara(form, forma) {
  if (forma === 'credito') return Number(form.parcelas.value);
  if (forma === 'boleto') return Number(form.parcelasBoleto.value);
  return 1;
}

// preco = valor à vista combinado. Se repassar, o cliente paga a taxa e você recebe o preço cheio.
function calcVenda({ preco, forma, parcelas = 1, repassar }) {
  const taxaPct = taxaPara(forma, parcelas);
  let cobrado, liquido;
  if (repassar && taxaPct > 0) {
    cobrado = preco / (1 - taxaPct / 100);
    liquido = preco;
  } else {
    cobrado = preco;
    liquido = preco * (1 - taxaPct / 100);
  }
  cobrado = round2(cobrado);
  liquido = round2(liquido);
  return {
    taxaPct,
    cobrado,
    liquido,
    taxaValor: round2(cobrado - liquido),
    jurosCliente: round2(cobrado - preco),
    parcelaValor: round2(cobrado / ((forma === 'credito' || forma === 'boleto') ? parcelas : 1))
  };
}

// Valor com sinal: + entrada, − saída. Arredonda a soma para não acumular
// frações de centavo.
const valorCaixa = l => (l.tipo === 'entrada' ? 1 : -1) * (Number(l.valor) || 0);
function saldoCaixa() {
  return round2(state.caixa.reduce((s, l) => s + valorCaixa(l), 0));
}

// Travas dos formulários que mexem no caixa. Data no futuro mudaria o saldo de
// hoje com dinheiro que ainda não entrou nem saiu.
function dataValida(data) {
  if (data && data <= todayISO()) return true;
  toast(data ? 'A data não pode ser no futuro: o caixa só conta o que já aconteceu.' : 'Informe a data.');
  return false;
}
// Mesmo valor, mesmo tipo e poucos dias de diferença costuma ser lançamento repetido.
function confirmaRepetido(tipo, valor, data, ignorarId) {
  const igual = state.caixa.find(l => l.id !== ignorarId && l.tipo === tipo && Math.abs(l.valor - valor) < 0.01 && daysBetween(l.data, data) + daysBetween(data, l.data) <= 3);
  return !igual || confirm(`Já existe ${tipo === 'entrada' ? 'uma entrada' : 'uma saída'} de ${brl(valor)} em ${fmtDate(igual.data)}:\n\n${igual.descricao || igual.categoria}\n\nCompras e vendas de aparelho entram sozinhas no caixa. Lançar mesmo assim?`);
}

function emEstoque() {
  return state.aparelhos.filter(a => a.status === 'estoque');
}

// Em manutenção o aparelho continua sendo da loja (conta no estoque e no
// patrimônio), mas não está na mão para vender.
function disponiveis() {
  return emEstoque().filter(a => !a.manutencao);
}

function resumoMes(ym) {
  const vendas = state.vendas.filter(v => monthOf(v.data) === ym);
  const fat = vendas.reduce((s, v) => s + v.cobrado, 0);
  const liquido = vendas.reduce((s, v) => s + v.liquido, 0);
  const cmv = vendas.reduce((s, v) => s + v.custo, 0);
  const lucro = vendas.reduce((s, v) => s + v.lucro, 0);
  const taxas = vendas.reduce((s, v) => s + v.taxaValor, 0);
  const juros = vendas.reduce((s, v) => s + v.jurosCliente, 0);
  const despesas = state.caixa
    .filter(l => l.tipo === 'saida' && (l.categoria === 'Despesa' || l.categoria === 'Insumos') && monthOf(l.data) === ym)
    .reduce((s, l) => s + l.valor, 0);
  const compras = state.aparelhos
    .filter(a => monthOf(a.dataCompra) === ym)
    .reduce((s, a) => s + a.custo, 0);
  return { vendas, fat, liquido, cmv, lucro, taxas, juros, despesas, compras, lucroLiquido: lucro - despesas };
}

/* ---------- Roteamento ---------- */
const ROUTES = {
  dashboard: { title: 'Dashboard', render: renderDashboard },
  estoque: { title: 'Estoque', render: renderEstoque },
  vendas: { title: 'Vendas', render: renderVendas },
  garantias: { title: 'Garantias', render: renderGarantias },
  radar: { title: 'Radar de iPhones', render: renderRadar },
  caixa: { title: 'Caixa', render: renderCaixa },
  simulador: { title: 'Simular margem', render: renderSimulador },
  parcelamento: { title: 'Parcelamento & Juros', render: renderParcelamento },
  config: { title: 'Configurações', render: renderConfig },
  plataformas: { title: 'Plataformas', render: renderPlataformas },
  insumos: { title: 'Insumos', render: renderInsumos },
  boletos: { title: 'Boletos', render: renderBoletos },
  cfo: { title: 'Agente CFO', render: renderCFO }
};

const ui = {
  mes: currentMonth(),
  estoqueFiltro: 'estoque',
  estoqueBusca: '',
  estoqueVisao: 'itens',
  boletoFiltro: 'mes',
  garantiaFiltro: 'ativas',
  garantiaBusca: '',
  cfoBanco: '',
  cfoGaveta: '',
  cfoFiltro: 'todos',
  cfoAba: 'visao',
  cfoCompraCusto: '',
  cfoCompraVenda: '',
  cfoCompraModelo: '',
  boletoBusca: '',
  estoqueCondicao: '',
  estoqueMarca: '',
  estoqueOrigem: '',
  estoquePend: '',
  estoqueOrdem: 'entrada',
  estoqueDir: 'asc',
  vendaForma: '',
  vendaPlataforma: '',
  vendaBusca: '',
  simValor: 3000,
  // Simular margem (antes de comprar)
  simCompra: '',
  simVenda: '',
  simExtras: '',
  simForma: 'pix',
  simParcelas: '1',
  simRepassar: 'sim',
  simMeta: '25'
};

function route() {
  const key = location.hash.slice(1) || 'dashboard';
  const r = ROUTES[key] || ROUTES.dashboard;
  document.querySelectorAll('.sidebar nav a').forEach(a => a.classList.toggle('active', a.dataset.route === key));
  // O grupo Financeiro abre sozinho quando a tela atual é uma das dele,
  // e senão fica como o lojista deixou da última vez.
  const grupo = $('#grupoFinanceiro');
  const dentro = !!grupo.querySelector(`a[data-route="${key}"]`);
  grupo.classList.toggle('tem-ativo', dentro);
  if (dentro) grupo.open = true;
  else if (localStorage.getItem('lojaFinanceiroAberto') !== null) grupo.open = localStorage.getItem('lojaFinanceiroAberto') === '1';
  $('#pageTitle').textContent = r.title;
  $('#brandName').textContent = state.config.loja || 'Wonner Loja';
  $('#sidebarFoot').innerHTML = usuario
    ? `<div class="user-box"><span class="sync" id="syncStatus">Salvo na sua conta</span><b>${esc(usuario.email)}</b><a class="btn sm" href="/">App de finanças</a><button class="btn sm" data-action="sair">Sair</button></div>`
    : '';
  nuvem.setStatus(nuvem.status);
  $('#view').innerHTML = r.render();
  $('#sidebar').classList.remove('open');
}

function rerender() { route(); }

function monthPicker() {
  return `<input type="month" data-bind="mes" value="${ui.mes}">`;
}

/* ---------- Dashboard ---------- */
function renderDashboard() {
  const r = resumoMes(ui.mes);
  const est = emEstoque();
  const investido = est.reduce((s, a) => s + a.custo, 0);
  const previsto = est.reduce((s, a) => s + (a.precoVenda || 0), 0);
  const lucroPrevisto = est.reduce((s, a) => s + (a.precoVenda ? a.precoVenda - a.custo : 0), 0);
  const saldo = saldoCaixa();
  const margem = r.fat ? (r.lucro / r.fat) * 100 : 0;
  const ticket = r.vendas.length ? r.fat / r.vendas.length : 0;
  const alerta = state.config.diasAlerta;
  const parados = est.filter(a => daysBetween(a.dataCompra) >= alerta);

  const vendidos = state.vendas.filter(v => v.dataCompra);
  const giro = vendidos.length ? vendidos.reduce((s, v) => s + daysBetween(v.dataCompra, v.data), 0) / vendidos.length : 0;

  const vazio = !state.aparelhos.length && !state.caixa.length;

  return `
    ${vazio ? `
    <div class="card" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap">
      <div>
        <h3 style="font-size:16px">Bem-vindo! 👋</h3>
        <p class="hint">Comece lançando o dinheiro que você tem em caixa e cadastrando os aparelhos do estoque. Ou carregue dados de exemplo para conhecer o sistema.</p>
      </div>
      <div class="toolbar">
        <button class="btn" data-action="exemplo">Carregar exemplo</button>
        <button class="btn primary" data-action="novo-lancamento">Lançar caixa inicial</button>
      </div>
    </div>` : ''}

    <div class="toolbar">${monthPicker()}<span class="muted">Indicadores de vendas referentes ao mês selecionado</span></div>

    <div class="grid kpis">
      <div class="card kpi accent">
        <div class="label">🏦 Caixa disponível</div>
        <div class="value">${brl(saldo)}</div>
        <div class="sub">Disponível para comprar aparelhos</div>
      </div>
      <div class="card kpi">
        <div class="label">📦 Estoque (custo)</div>
        <div class="value">${brl(investido)}</div>
        <div class="sub">${est.length} aparelho(s) · venda prevista ${brl(previsto)}</div>
      </div>
      <div class="card kpi">
        <div class="label">📈 Lucro previsto do estoque</div>
        <div class="value ${lucroPrevisto >= 0 ? 'pos' : 'neg'}">${brl(lucroPrevisto)}</div>
        <div class="sub">Se vender tudo no preço cadastrado</div>
      </div>
      <div class="card kpi">
        <div class="label">💼 Patrimônio</div>
        <div class="value">${brl(saldo + investido)}</div>
        <div class="sub">Caixa + estoque a preço de custo</div>
      </div>
    </div>

    <div class="grid kpis">
      <div class="card kpi">
        <div class="label">Faturamento</div>
        <div class="value">${brl(r.fat)}</div>
        <div class="sub">${r.vendas.length} venda(s) · ticket ${brl(ticket)}</div>
      </div>
      <div class="card kpi">
        <div class="label">CMV (custo do que vendeu)</div>
        <div class="value">${brl(r.cmv)}</div>
        <div class="sub">${r.fat ? pct((r.cmv / r.fat) * 100) + ' do faturamento' : '—'}</div>
      </div>
      <div class="card kpi">
        <div class="label">Taxas de cartão</div>
        <div class="value neg">${brl(r.taxas)}</div>
        <div class="sub">Juros pagos pelos clientes: ${brl(r.juros)}</div>
      </div>
      <div class="card kpi">
        <div class="label">Lucro bruto</div>
        <div class="value ${r.lucro >= 0 ? 'pos' : 'neg'}">${brl(r.lucro)}</div>
        <div class="sub">Margem ${pct(margem)}</div>
      </div>
      <div class="card kpi">
        <div class="label">Lucro líquido</div>
        <div class="value ${r.lucroLiquido >= 0 ? 'pos' : 'neg'}">${brl(r.lucroLiquido)}</div>
        <div class="sub">Após despesas de ${brl(r.despesas)}</div>
      </div>
    </div>

    <div class="grid cols-3-1">
      <div class="card">
        <div class="card-head">
          <div><h3>Faturamento x Lucro</h3><p>Últimos 6 meses</p></div>
          <div class="legend"><span><i style="background:#52525b"></i>Faturamento</span><span><i style="background:var(--primary)"></i>Lucro</span></div>
        </div>
        ${chart6m()}
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Formas de pagamento</h3><p>${monthLabel(ui.mes)}</p></div></div>
        ${formasBreakdown(r.vendas)}
      </div>
    </div>

    <div class="grid cols-2">
      <div class="card">
        <div class="card-head">
          <div><h3>Aparelhos parados</h3><p>${parados.length} acima de ${alerta} dias · giro médio ${Math.round(giro)} dias até vender</p></div>
          <a class="btn sm" href="#estoque">Ver estoque</a>
        </div>
        ${faixasParado(est)}
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Mais tempo em estoque</h3><p>Priorize a venda destes</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Aparelho</th><th>Parado</th><th class="num">Custo</th></tr></thead>
          <tbody>
            ${est.length ? [...est].sort((a, b) => a.dataCompra.localeCompare(b.dataCompra)).slice(0, 6).map(a => `
              <tr>
                <td><div class="cell-title">${esc(nomeAparelho(a))}</div><div class="cell-sub">${esc(a.cor || '')} ${a.condicao ? '· ' + esc(a.condicao) : ''}</div></td>
                <td>${paradoBadge(daysBetween(a.dataCompra))}</td>
                <td class="num">${brl(a.custo)}</td>
              </tr>`).join('') : `<tr><td colspan="3" class="empty">Nenhum aparelho em estoque.</td></tr>`}
          </tbody>
        </table></div>
      </div>
    </div>
  `;
}

/* ---------- Plataformas (onde o produto foi anunciado) ---------- */
// Identidade de cada canal: ícone e cor fixos, para o lojista bater o olho e reconhecer.
const CANAIS = {
  'OLX': { ic: '🛒', cor: '#a78bfa' }, 'Mercado Livre': { ic: '🤝', cor: '#fbbf24' }, 'Instagram': { ic: '📸', cor: '#f472b6' },
  'Facebook': { ic: '👥', cor: '#60a5fa' }, 'WhatsApp': { ic: '💬', cor: '#4ade80' }, 'Indicação': { ic: '🗣️', cor: '#2dd4bf' },
  'Loja física': { ic: '🏪', cor: '#fb923c' }
};
const CORES_EXTRA = ['#e879f9', '#38bdf8', '#a3e635', '#f87171', '#d4d4d8'];
function canal(p) {
  if (CANAIS[p]) return CANAIS[p];
  const h = [...String(p)].reduce((s, c) => s + c.charCodeAt(0), 0);
  return { ic: '📣', cor: CORES_EXTRA[h % CORES_EXTRA.length] };
}
function selo(p, tam = 32) {
  const c = canal(p);
  return `<span class="pf-selo" style="--c:${c.cor};width:${tam}px;height:${tam}px">${c.ic}</span>`;
}

// Números de cada canal num mês: vendas, faturamento, lucro, ticket e dias até vender.
function canaisDoMes(ym) {
  const grupos = {};
  state.vendas.filter(v => monthOf(v.data) === ym).forEach(v => {
    const p = v.plataforma || '';
    const g = grupos[p] || (grupos[p] = { nome: p, vendas: 0, fat: 0, lucro: 0, dias: [] });
    g.vendas++; g.fat += v.cobrado; g.lucro += v.lucro;
    if (v.dataCompra) g.dias.push(daysBetween(v.dataCompra, v.data));
  });
  return grupos;
}

function renderPlataformas() {
  const atual = canaisDoMes(ui.mes), antes = canaisDoMes(shiftMonth(ui.mes, -1));
  const lista = Object.values(atual).sort((a, b) => b.fat - a.fat);
  const com = lista.filter(g => g.nome);
  const soma = (l, k) => l.reduce((s, g) => s + g[k], 0);
  const fat = soma(lista, 'fat'), lucro = soma(lista, 'lucro'), qtd = soma(lista, 'vendas');
  const fatAntes = soma(Object.values(antes), 'fat');
  const delta = fatAntes ? ((fat - fatAntes) / fatAntes) * 100 : null;
  const melhor = com[0];
  const melhorMargem = [...com].filter(g => g.fat).sort((a, b) => b.lucro / b.fat - a.lucro / a.fat)[0];
  const maisRapido = [...com].filter(g => g.dias.length).sort((a, b) => media(a.dias) - media(b.dias))[0];
  const disp = disponiveis();
  const semAnuncio = disp.filter(a => !(a.anuncios && a.anuncios.length));
  const cobertura = disp.length ? ((disp.length - semAnuncio.length) / disp.length) * 100 : 0;
  const semPlataforma = atual[''] ? atual[''].vendas : 0;
  const stat = (ic, cor, rot, val, sub) => `<div class="card sk-stat">
      <div class="sk-ic" style="--c:var(--${cor});--cs:var(--${cor}-soft)">${ic}</div>
      <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div>
    </div>`;
  const insights = [
    melhor && `<b>${esc(melhor.nome)}</b> é o canal que mais vende este mês: ${pct(fat ? (melhor.fat / fat) * 100 : 0)} do faturamento.`,
    melhorMargem && com.length > 1 && `<b>${esc(melhorMargem.nome)}</b> tem a melhor margem: ${pct((melhorMargem.lucro / melhorMargem.fat) * 100)}.`,
    maisRapido && com.length > 1 && `No <b>${esc(maisRapido.nome)}</b> o aparelho vende mais rápido: ${Math.round(media(maisRapido.dias))} dias em média.`,
    semAnuncio.length && `<b>${semAnuncio.length} aparelho(s)</b> disponível(is) sem nenhum anúncio — dinheiro parado que ninguém está vendo.`,
    semPlataforma && `${semPlataforma} venda(s) do mês sem canal registrado. Preencha "Onde anunciou" na venda para o relatório ficar completo.`
  ].filter(Boolean);

  return `
    <div class="pf-topo">
      <div><h2>Canais de venda</h2><p>Onde seus aparelhos estão anunciados e de onde vêm as vendas</p></div>
      <div class="toolbar">${monthPicker()}</div>
    </div>
    <div class="sk-stats">
      ${stat('💵', 'green', 'Faturamento do mês', brl(fat), delta === null ? 'Sem vendas no mês anterior' : `<span class="${delta >= 0 ? 'pos' : 'neg'}">${delta >= 0 ? '▲' : '▼'} ${pct(Math.abs(delta))}</span> vs. mês anterior`)}
      ${stat('🧾', 'blue', 'Vendas', qtd, `Ticket médio ${brl(qtd ? fat / qtd : 0)}`)}
      ${stat('📈', 'green', 'Lucro', `<span class="${lucro >= 0 ? 'pos' : 'neg'}">${brl(lucro)}</span>`, `Margem de ${pct(fat ? (lucro / fat) * 100 : 0)}`)}
      ${stat('🏆', 'amber', 'Melhor canal', melhor ? `<span class="pf-melhor">${canal(melhor.nome).ic} ${esc(melhor.nome)}</span>` : '—', melhor ? `${brl(melhor.fat)} em ${melhor.vendas} venda(s)` : 'Nenhuma venda com canal')}
      ${stat('📣', semAnuncio.length ? 'red' : 'green', 'Cobertura de anúncios', pct(cobertura), `<div class="sk-meter"><i style="width:${cobertura}%"></i></div>${disp.length - semAnuncio.length} de ${disp.length} anunciado(s)`)}
    </div>

    ${insights.length ? `<div class="card pf-insights"><div class="pf-insights-tit">✨ O que os números dizem</div><ul>${insights.map(t => `<li>${t}</li>`).join('')}</ul></div>` : ''}

    <div class="grid cols-3-1 pf-grade">
      <div class="card">
        <div class="card-head"><div><h3>Ranking de canais</h3><p>${monthLabel(ui.mes)} · comparado com o mês anterior</p></div></div>
        ${lista.length ? `<div class="table-wrap"><table class="erp-tabela pf-tabela">
          <thead><tr><th>Canal</th><th class="num">Vendas</th><th class="num">Faturamento</th><th>Participação</th><th class="num">Lucro</th><th class="num">Margem</th><th class="num">Ticket</th><th class="num">Vende em</th><th class="num">vs. mês ant.</th></tr></thead>
          <tbody>${lista.map(g => {
            const ant = antes[g.nome];
            const var_ = ant && ant.fat ? ((g.fat - ant.fat) / ant.fat) * 100 : null;
            const share = fat ? (g.fat / fat) * 100 : 0;
            return `<tr class="${g.nome ? '' : 'pf-sem'}">
              <td><div class="pf-canal">${g.nome ? selo(g.nome, 28) : '<span class="pf-selo" style="--c:#71717a;width:28px;height:28px">?</span>'}<b>${g.nome ? esc(g.nome) : 'Sem canal informado'}</b></div></td>
              <td class="num">${g.vendas}</td>
              <td class="num"><b>${brl(g.fat)}</b></td>
              <td><div class="pf-share"><div class="sk-meter"><i style="width:${share}%;background:${g.nome ? canal(g.nome).cor : '#71717a'}"></i></div>${pct(share)}</div></td>
              <td class="num ${g.lucro >= 0 ? 'pos' : 'neg'}">${brl(g.lucro)}</td>
              <td class="num">${pct(g.fat ? (g.lucro / g.fat) * 100 : 0)}</td>
              <td class="num">${brl(g.fat / g.vendas)}</td>
              <td class="num">${g.dias.length ? Math.round(media(g.dias)) + ' dias' : '—'}</td>
              <td class="num">${var_ === null ? '<span class="sk-pill sk-blue">novo</span>' : `<span class="pf-var ${var_ >= 0 ? 'pos' : 'neg'}">${var_ >= 0 ? '▲' : '▼'} ${pct(Math.abs(var_))}</span>`}</td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>` : `<div class="sk-vazio"><div>📭</div><b>Nenhuma venda em ${monthLabel(ui.mes)}</b><p>Quando registrar vendas com "Onde anunciou", o ranking aparece aqui.</p></div>`}
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Últimos 6 meses</h3><p>Faturamento por canal</p></div></div>
        ${tendenciaCanais()}
      </div>
    </div>

    <div class="card">
      <div class="card-head"><div><h3>Vitrine agora</h3><p>Aparelhos disponíveis anunciados em cada canal (um aparelho pode estar em vários)</p></div><a class="btn sm" href="#estoque">Ver estoque</a></div>
      ${vitrineCanais(disp, semAnuncio)}
    </div>`;
}

function media(l) { return l.reduce((s, x) => s + x, 0) / l.length; }

// Barras empilhadas: cada mês dividido pelos canais (os 4 maiores do período + "Outros").
function tendenciaCanais() {
  const meses = Array.from({ length: 6 }, (_, i) => shiftMonth(ui.mes, i - 5));
  const porMes = meses.map(m => canaisDoMes(m));
  const totais = {};
  porMes.forEach(g => Object.values(g).forEach(c => { totais[c.nome] = (totais[c.nome] || 0) + c.fat; }));
  const top = Object.keys(totais).filter(Boolean).sort((a, b) => totais[b] - totais[a]).slice(0, 4);
  if (totais['']) top.push('');
  const max = Math.max(1, ...porMes.map(g => Object.values(g).reduce((s, c) => s + c.fat, 0)));
  if (!Object.keys(totais).length) return '<p class="hint">Sem vendas nos últimos 6 meses.</p>';
  const cor = n => n === 'Outros' ? '#52525b' : n === '' ? '#3f3f46' : canal(n).cor;
  const nomeSerie = n => n === '' ? 'Sem canal' : n;
  return `<div class="pf-barras">${meses.map((m, i) => {
      const g = porMes[i];
      const partes = top.map(n => [n, g[n] ? g[n].fat : 0]);
      const outros = Object.values(g).filter(c => !top.includes(c.nome)).reduce((s, c) => s + c.fat, 0);
      if (outros) partes.push(['Outros', outros]);
      const tot = partes.reduce((s, [, v]) => s + v, 0);
      return `<div class="pf-col" title="${monthLabel(m)}: ${brl(tot)}">
        <div class="pf-pilha" style="height:${(tot / max) * 100}%">${partes.filter(([, v]) => v).map(([n, v]) => `<i style="flex:${v};background:${cor(n)}" title="${esc(nomeSerie(n))}: ${brl(v)}"></i>`).join('')}</div>
        <span>${monthLabel(m).split(' ')[0]}</span>
      </div>`;
    }).join('')}</div>
    <div class="cx-legenda">${[...top, ...(Object.keys(totais).some(n => !top.includes(n)) ? ['Outros'] : [])].map(n => `<span><i style="background:${cor(n)}"></i>${esc(nomeSerie(n))}</span>`).join('')}</div>`;
}

function vitrineCanais(disp, semAnuncio) {
  const grupos = {};
  disp.forEach(a => (a.anuncios || []).forEach(p => (grupos[p] = grupos[p] || []).push(a)));
  const ordem = [...new Set([...PLATAFORMAS, ...Object.keys(grupos)])].sort((x, y) => (grupos[y] || []).length - (grupos[x] || []).length);
  const cartao = (p, itens) => {
    const valor = itens.reduce((s, a) => s + (a.precoVenda || 0), 0);
    return `<div class="pf-vitrine ${itens.length ? '' : 'vazio'}" style="--c:${canal(p).cor}">
      <div class="pf-vitrine-head">${selo(p)}<div><b>${esc(p)}</b><span>${itens.length ? `${itens.length} aparelho(s) · ${brl(valor)}` : 'Nada anunciado'}</span></div></div>
      ${itens.length ? `<div class="pf-chips">${itens.slice(0, 4).map(a => `<span title="${esc(codigoAparelho(a))}">${esc(nomeAparelho(a))}</span>`).join('')}${itens.length > 4 ? `<span class="mais">+${itens.length - 4}</span>` : ''}</div>` : ''}
    </div>`;
  };
  return `<div class="pf-vitrines">
    ${ordem.map(p => cartao(p, grupos[p] || [])).join('')}
    ${semAnuncio.length ? `<div class="pf-vitrine alerta">
      <div class="pf-vitrine-head"><span class="pf-selo" style="--c:var(--red);width:32px;height:32px">⚠️</span><div><b>Sem anúncio</b><span>${semAnuncio.length} aparelho(s) · ${brl(semAnuncio.reduce((s, a) => s + (a.precoVenda || 0), 0))}</span></div></div>
      <div class="pf-chips">${semAnuncio.slice(0, 6).map(a => `<button data-action="editar-aparelho" data-id="${a.id}" title="Marcar onde anunciar">${esc(nomeAparelho(a))} ✎</button>`).join('')}${semAnuncio.length > 6 ? `<span class="mais">+${semAnuncio.length - 6}</span>` : ''}</div>
    </div>` : ''}
  </div>`;
}

function chart6m() {
  const meses = Array.from({ length: 6 }, (_, i) => shiftMonth(ui.mes, i - 5));
  const dados = meses.map(m => ({ m, ...resumoMes(m) }));
  const max = Math.max(1, ...dados.map(d => Math.max(d.fat, Math.abs(d.lucro))));
  return `<div class="chart">${dados.map(d => `
    <div class="col" title="${monthLabel(d.m)} — Faturamento ${brl(d.fat)} · Lucro ${brl(d.lucro)}">
      <div class="bars">
        <div class="bar fat" style="height:${(d.fat / max) * 100}%"></div>
        <div class="bar luc ${d.lucro < 0 ? 'neg' : ''}" style="height:${(Math.abs(d.lucro) / max) * 100}%"></div>
      </div>
      <div class="lbl">${monthLabel(d.m)}</div>
    </div>`).join('')}</div>`;
}

// Soma por forma de pagamento, não por venda: uma venda dividida entre Pix e
// Crédito entra com o valor de cada parte na forma certa (nunca em "Misto"),
// senão o total das barras não bateria com o faturamento do mês.
function formasBreakdown(vendas) {
  if (!vendas.length) return `<p class="hint">Sem vendas neste mês.</p>`;
  const linhas = vendas.flatMap(pagamentosDe);
  const total = linhas.reduce((s, p) => s + p.cobrado, 0);
  const cores = { pix: 'var(--green)', dinheiro: '#a1a1aa', debito: 'var(--blue)', credito: 'var(--primary)' };
  const chaves = [...new Set(linhas.map(p => p.forma))];
  return `<div class="plist">${chaves.map(f => {
    const ps = linhas.filter(p => p.forma === f);
    const val = ps.reduce((s, p) => s + p.cobrado, 0);
    return `<div class="row">
      <div class="row-top"><span><b>${(FORMAS[f] || { nome: f }).nome}</b> <span class="muted">· ${ps.length} venda(s)</span></span><span>${brl(val)} <span class="muted">${pct(total ? (val / total) * 100 : 0)}</span></span></div>
      <div class="track"><div style="width:${total ? (val / total) * 100 : 0}%;background:${cores[f] || 'var(--amber)'}"></div></div>
    </div>`;
  }).join('')}</div>`;
}

function faixasParado(est) {
  const a = state.config.diasAlerta;
  const faixas = [
    { nome: `Até ${Math.round(a / 2)} dias`, min: 0, max: Math.round(a / 2), cor: 'var(--green)' },
    { nome: `${Math.round(a / 2) + 1} a ${a - 1} dias`, min: Math.round(a / 2) + 1, max: a - 1, cor: '#84cc16' },
    { nome: `${a} a ${a * 2 - 1} dias`, min: a, max: a * 2 - 1, cor: 'var(--amber)' },
    { nome: `${a * 2}+ dias`, min: a * 2, max: Infinity, cor: 'var(--red)' }
  ];
  const total = est.length || 1;
  return `<div class="plist">${faixas.map(f => {
    const itens = est.filter(x => { const d = daysBetween(x.dataCompra); return d >= f.min && d <= f.max; });
    const valor = itens.reduce((s, x) => s + x.custo, 0);
    return `<div class="row">
      <div class="row-top"><span><b>${f.nome}</b> <span class="muted">· ${itens.length} un.</span></span><span>${brl(valor)}</span></div>
      <div class="track"><div style="width:${(itens.length / total) * 100}%;background:${f.cor}"></div></div>
    </div>`;
  }).join('')}</div>`;
}

/* ---------- Estoque ---------- */
// Código interno curto e estável, tirado do id (o id não muda nunca).
function codigoAparelho(a) {
  return 'AP-' + String(a.id).replace(/-/g, '').slice(0, 6).toUpperCase();
}

// O que falta fazer em cada aparelho parado na loja. Cada item vira um botão que filtra a lista.
const PENDENCIAS = {
  preco: { ic: '🏷️', tom: 'red', nome: 'Sem preço', dica: 'Sem preço você não sabe o lucro', teste: a => !a.precoVenda },
  margem: { ic: '📉', tom: 'red', nome: 'Margem baixa', dica: 'Abaixo da margem mínima das regras do CFO', teste: (a, m) => a.precoVenda && a.precoVenda < precoParaMargem(a.custo, m, 0, false) - 0.01 },
  parado: { ic: '⏳', tom: 'amber', nome: 'Parado', dica: 'Passou do prazo: baixe o preço ou anuncie mais', teste: a => daysBetween(a.dataCompra) >= state.config.diasAlerta },
  conserto: { ic: '🔧', tom: 'amber', nome: 'Conserto atrasado', dica: 'Passou da previsão de volta', teste: a => a.manutencao && a.manutencao.previsao && a.manutencao.previsao < todayISO() },
  anuncio: { ic: '📣', tom: 'blue', nome: 'Sem anúncio', dica: 'Pronto para vender, mas não está anunciado', teste: a => !a.manutencao && !(a.anuncios || []).length },
  imei: { ic: '🔢', tom: 'blue', nome: 'Sem IMEI', dica: 'O IMEI vai no recibo e na garantia', teste: a => !a.imei }
};
const pendenciasDe = (a, margem) => a.status === 'estoque' ? Object.keys(PENDENCIAS).filter(k => PENDENCIAS[k].teste(a, margem)) : [];

// Lista do estoque com os filtros da barra (situação, busca, condição, marca, origem).
function estoqueFiltrado(situacao = ui.estoqueFiltro) {
  const busca = ui.estoqueBusca.toLowerCase();
  const margem = ui.estoquePend ? politicaCFO().margem : 0;
  return state.aparelhos.filter(a =>
    (!ui.estoquePend || pendenciasDe(a, margem).includes(ui.estoquePend)) &&
    (situacao === 'todos' || (situacao === 'manutencao' ? a.status === 'estoque' && a.manutencao : a.status === situacao)) &&
    (!ui.estoqueCondicao || a.condicao === ui.estoqueCondicao) &&
    (!ui.estoqueMarca || (a.marca || 'Sem marca') === ui.estoqueMarca) &&
    (!ui.estoqueOrigem || (a.origem === 'troca' ? 'troca' : 'compra') === ui.estoqueOrigem) &&
    (!busca || [codigoAparelho(a), nomeAparelho(a), a.cor, a.imei, a.fornecedor].join(' ').toLowerCase().includes(busca)));
}

// Uma linha por aparelho, já com venda, preço, lucro e dias calculados — é o
// que a tabela, a ordenação e o CSV usam.
function linhaEstoque(a) {
  const venda = a.status === 'vendido' ? state.vendas.find(v => v.aparelhoId === a.id) : null;
  const preco = venda ? venda.cobrado : a.precoVenda || 0;
  // Sem preço ainda não há lucro para somar (antes contava como prejuízo do custo inteiro).
  const lucro = venda ? venda.lucro : preco ? round2(preco - a.custo) : 0;
  const dias = venda ? daysBetween(a.dataCompra, venda.data) : daysBetween(a.dataCompra);
  return { a, venda, codigo: codigoAparelho(a), produto: nomeAparelho(a), preco, lucro, dias, margem: preco ? (lucro / preco) * 100 : 0 };
}

const COLUNAS_ESTOQUE = {
  codigo: l => l.codigo, produto: l => l.produto.toLowerCase(), condicao: l => l.a.condicao || '',
  entrada: l => l.a.dataCompra, dias: l => l.dias, custo: l => l.a.custo, preco: l => l.preco,
  lucro: l => l.lucro, margem: l => l.margem
};

function renderEstoque() {
  const est = emEstoque();
  const custo = est.reduce((s, a) => s + a.custo, 0);
  const prev = est.reduce((s, a) => s + (a.precoVenda || 0), 0);
  const lucroPrev = est.reduce((s, a) => s + (a.precoVenda ? a.precoVenda - a.custo : 0), 0);
  const margem = prev ? (lucroPrev / prev) * 100 : 0;
  const margemMin = politicaCFO().margem;
  const pend = est.map(a => pendenciasDe(a, margemMin));
  const emDia = pend.filter(p => !p.length).length;
  const diasMedio = est.length ? est.reduce((s, a) => s + daysBetween(a.dataCompra), 0) / est.length : 0;
  const parados = est.filter(a => daysBetween(a.dataCompra) >= state.config.diasAlerta).length;
  const semPreco = est.filter(a => !a.precoVenda).length;
  const emManut = est.filter(a => a.manutencao).length;
  const visao = ui.estoqueVisao;
  const opcoes = (bind, todos, lista) => `<select class="sk-select ${ui[bind] ? 'on' : ''}" data-bind="${bind}"><option value="">${todos}</option>${lista.map(([v, n]) => `<option value="${esc(v)}" ${ui[bind] === v ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
  const marcas = [...new Set(state.aparelhos.map(a => a.marca || 'Sem marca'))].sort();
  const filtrando = ui.estoqueBusca || ui.estoqueCondicao || ui.estoqueMarca || ui.estoqueOrigem || ui.estoquePend;
  const stat = (ic, cor, rot, val, sub, extra = '') => `<div class="card sk-stat ${extra}">
      <div class="sk-ic" style="--c:var(--${cor});--cs:var(--${cor}-soft)">${ic}</div>
      <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div>
    </div>`;

  return `
    <div class="sk-stats">
      ${stat('📦', 'blue', 'Itens em estoque', est.length, emManut ? `<span style="color:var(--amber)">🔧 ${emManut} em manutenção</span> · ${Math.round(diasMedio)} dias em média` : `${Math.round(diasMedio)} dias parados em média`)}
      ${stat('💰', 'amber', 'Valor em custo', brl(custo), 'Dinheiro empatado no estoque')}
      ${stat('🏷️', 'blue', 'Valor de venda', brl(prev), semPreco ? `<span class="neg">${semPreco} item(ns) sem preço</span>` : 'Todos com preço')}
      ${stat('📈', 'green', 'Lucro previsto', `<span class="${lucroPrev >= 0 ? 'pos' : 'neg'}">${brl(lucroPrev)}</span>`,
        `<div class="sk-meter"><i style="width:${Math.max(0, Math.min(100, margem))}%"></i></div>Margem de ${pct(margem)}${semPreco ? ` · fora ${semPreco} sem preço` : ''}`)}
      <button class="card sk-stat sk-click ${parados ? 'alerta' : ''}" data-action="ver-parados" title="Ordenar pelos mais antigos">
        <div class="sk-ic" style="--c:var(--${parados ? 'red' : 'green'});--cs:var(--${parados ? 'red' : 'green'}-soft)">${parados ? '⏳' : '✅'}</div>
        <div class="sk-stat-txt"><div class="sk-rot">Parados há ${state.config.diasAlerta}+ dias</div><div class="sk-val">${parados}</div><div class="sk-sub">${parados ? 'Ver os mais antigos →' : 'Nenhum encalhado'}</div></div>
      </button>
    </div>
    ${est.length ? `<div class="card sk-pend">
      <div class="sk-pend-txt"><b>${emDia === est.length ? 'Estoque em dia' : 'O que falta arrumar'}</b><span>${emDia} de ${est.length} aparelho(s) sem pendência</span></div>
      <div class="sk-pend-lista">${Object.entries(PENDENCIAS).map(([k, p]) => {
        const n = pend.filter(l => l.includes(k)).length;
        return n || ui.estoquePend === k ? `<button class="sk-pend-b ${ui.estoquePend === k ? 'on' : ''}" style="--c:var(--${p.tom})" data-action="pendencia-estoque" data-v="${k}" title="${p.dica}">${p.ic} ${p.nome} <b>${n}</b></button>` : '';
      }).join('') || '<span class="hint">✅ Todos com preço, anúncio e IMEI.</span>'}</div>
    </div>` : ''}
    <div class="card sk-painel">
      <div class="sk-head">
        <div>
          <h3>Inventário <span class="sk-conta">${state.aparelhos.length}</span></h3>
          <p>Todos os aparelhos que passaram pela loja</p>
        </div>
        <div class="sk-acoes">
          <button class="btn sk-ghost" data-action="estoque-csv" title="Baixa uma planilha que abre no Excel">⬇ Exportar</button>
          <button class="btn" data-action="novo-brinde">+ Brindes</button>
          <button class="btn primary" data-action="nova-compra">+ Comprar aparelho</button>
        </div>
      </div>
      <nav class="sk-abas">
        ${[['itens', 'Itens'], ['modelos', 'Por modelo'], ['movimentos', 'Movimentações']].map(([k, n]) => `<button class="${visao === k ? 'on' : ''}" data-action="visao-estoque" data-v="${k}">${n}</button>`).join('')}
      </nav>
      <div class="sk-filtros">
        <label class="sk-busca"><span>🔍</span><input type="search" placeholder="Buscar por código, modelo, IMEI, cor ou fornecedor" data-bind="estoqueBusca" value="${esc(ui.estoqueBusca)}"></label>
        ${visao === 'itens' ? `<div class="tabs sk-seg">${[['estoque', 'Em estoque'], ['manutencao', `🔧 Manutenção${emManut ? ` <span class="sk-conta">${emManut}</span>` : ''}`], ['vendido', 'Vendidos'], ['todos', 'Todos']].map(([k, n]) => `<button class="${ui.estoqueFiltro === k ? 'on' : ''}" data-action="filtro-estoque" data-v="${k}">${n}</button>`).join('')}</div>` : ''}
        ${opcoes('estoqueCondicao', 'Condição', ['Novo', 'Seminovo', 'Usado', 'Vitrine', 'Recondicionado'].map(c => [c, c]))}
        ${opcoes('estoqueMarca', 'Marca', marcas.map(m => [m, m]))}
        ${opcoes('estoqueOrigem', 'Origem', [['compra', 'Compra'], ['troca', 'Troca']])}
        ${filtrando ? '<button class="sk-limpar" data-action="limpar-filtros-estoque">✕ Limpar</button>' : ''}
      </div>
      ${visao === 'modelos' ? tabelaPorModelo() : visao === 'movimentos' ? tabelaMovimentos() : tabelaItens()}
    </div>`;
}

// Quadradinho com a inicial da marca, sempre da mesma cor para a mesma marca.
function avatarMarca(a) {
  const m = (a.marca || a.modelo || '?').trim();
  const cores = ['#60a5fa', '#4ade80', '#fbbf24', '#f87171', '#a78bfa', '#2dd4bf', '#fb923c', '#e879f9'];
  const h = [...m.toLowerCase()].reduce((s, c) => s + c.charCodeAt(0), 0);
  return `<span class="sk-av" style="--c:${cores[h % cores.length]}">${esc(m[0].toUpperCase())}</span>`;
}

const COR_CONDICAO = { Novo: 'green', Seminovo: 'blue', Usado: 'gray', Vitrine: 'amber', Recondicionado: 'purple' };

function tabelaItens() {
  const { estoqueOrdem: col, estoqueDir: dir } = ui;
  const sit = ui.estoqueFiltro !== 'estoque';
  const linhas = estoqueFiltrado().map(linhaEstoque);
  const chave = COLUNAS_ESTOQUE[col] || COLUNAS_ESTOQUE.entrada;
  linhas.sort((x, y) => { const a = chave(x), b = chave(y); return (a < b ? -1 : a > b ? 1 : 0) * (dir === 'desc' ? -1 : 1); });
  const th = (k, nome, num) => `<th class="${num ? 'num ' : ''}ordena ${col === k ? 'on' : ''}" data-action="ordenar-estoque" data-v="${k}">${nome}<span>${col === k ? (dir === 'desc' ? '↓' : '↑') : '↕'}</span></th>`;
  const soma = f => linhas.reduce((s, l) => s + f(l), 0);
  const tCusto = soma(l => l.a.custo), tPreco = soma(l => l.preco), tLucro = soma(l => l.lucro);
  const alerta = state.config.diasAlerta;
  if (!linhas.length) return `<div class="sk-vazio"><div>📭</div><b>Nenhum aparelho encontrado</b><p>${ui.estoqueBusca || ui.estoqueCondicao || ui.estoqueMarca || ui.estoqueOrigem || ui.estoquePend ? 'Tente tirar algum filtro.' : 'Cadastre sua primeira compra para começar.'}</p></div>`;
  return `<div class="table-wrap"><table class="erp-tabela sk-tabela">
    <thead><tr>
      ${th('produto', 'Produto')}${th('condicao', 'Condição')}${th('entrada', 'Entrada')}${th('dias', 'Parado', true)}
      ${th('custo', 'Custo', true)}${th('preco', 'Preço', true)}${th('lucro', 'Lucro', true)}${th('margem', 'Margem', true)}${sit ? '<th>Situação</th>' : ''}<th class="erp-btns"></th>
    </tr></thead>
    <tbody>
      ${linhas.map(({ a, venda, codigo, produto, preco, lucro, dias, margem }) => {
        const nivel = venda ? 'cinza' : dias >= alerta * 2 ? 'vermelho' : dias >= alerta ? 'amarelo' : 'verde';
        return `<tr>
        <td><div class="sk-prod">${avatarMarca(a)}<div>
          <button class="sk-nome" data-action="ficha-aparelho" data-id="${a.id}" title="Abrir a ficha">${esc(produto)}</button>
          <div class="cell-sub"><span class="erp-cod">${codigo}</span>${a.cor ? ` · ${esc(a.cor)}` : ''}${a.bateria ? ` · 🔋 ${esc(a.bateria)}%` : ''}${a.anuncios && a.anuncios.length ? ` · 📣 ${a.anuncios.length}` : ''}</div>
          ${a.imei ? `<div class="cell-sub">IMEI ${esc(a.imei)}</div>` : ''}
        </div></div></td>
        <td data-l="Condição">${a.condicao ? `<span class="sk-pill sk-${COR_CONDICAO[a.condicao] || 'gray'}">${esc(a.condicao)}</span>` : ''}${a.origem === 'troca' ? ' <span class="sk-pill sk-amber">Troca</span>' : ''}${a.sinal && !venda ? ` <span class="sk-pill sk-blue" title="${esc(a.sinal.cliente || '')}">Sinal ${brl(a.sinal.valor)}</span>` : ''}${a.manutencao ? `<div class="sk-manut" title="${esc(a.manutencao.obs || '')}">🔧 ${esc(a.manutencao.motivo)}${a.manutencao.local ? ' · ' + esc(a.manutencao.local) : ''}<span>há ${daysBetween(a.manutencao.saida)} dia(s)${a.manutencao.previsao ? ` · volta ${fmtDate(a.manutencao.previsao)}` : ''}</span></div>` : ''}</td>
        <td data-l="Entrada">${fmtDate(a.dataCompra)}<div class="cell-sub">${esc(a.fornecedor || '')}</div></td>
        <td class="num" data-l="${venda ? 'Vendeu em' : 'Parado'}"><span class="sk-dias sk-${nivel}">${dias} ${dias === 1 ? 'dia' : 'dias'}</span></td>
        <td class="num" data-l="Custo">${brl(a.custo)}</td>
        <td class="num" data-l="Preço">${preco ? `<b>${brl(preco)}</b>` : `<button class="sk-pill sk-red sk-por" data-action="ficha-aparelho" data-id="${a.id}">colocar preço</button>`}</td>
        <td class="num ${lucro >= 0 ? 'pos' : 'neg'}" data-l="Lucro">${preco ? brl(lucro) : '—'}</td>
        <td class="num" data-l="Margem">${preco ? `<div class="sk-marg"><div class="sk-meter"><i class="${margem < 0 ? 'neg' : ''}" style="width:${Math.max(0, Math.min(100, margem * 2))}%"></i></div>${pct(margem)}</div>` : '—'}</td>
        ${sit ? `<td data-l="Situação">${venda ? `<span class="sk-pill sk-gray">Vendido ${fmtDate(venda.data)}</span>` : a.manutencao ? '<span class="sk-pill sk-amber">Em manutenção</span>' : '<span class="sk-pill sk-green">Disponível</span>'}</td>` : ''}
        <td class="num erp-btns">
          ${venda ? '' : a.manutencao ? `<button class="btn sm sk-voltou" data-action="retorno-manutencao" data-id="${a.id}">↩ Voltou</button>` : `<button class="btn sm primary" data-action="vender" data-id="${a.id}">Vender</button><button class="sk-icone" data-action="manutencao" data-id="${a.id}" title="Mandar para manutenção">🔧</button>`}
          <button class="sk-icone" data-action="editar-aparelho" data-id="${a.id}" title="Editar">✎</button>
          ${venda ? '' : `<button class="sk-icone perigo" data-action="excluir-aparelho" data-id="${a.id}" title="Excluir">🗑</button>`}
        </td>
      </tr>`;
      }).join('')}
    </tbody>
    <tfoot><tr>
      <td colspan="4"><b>${linhas.length} item(ns)</b> <span class="cell-sub">na seleção</span></td>
      <td class="num"><b>${brl(tCusto)}</b></td><td class="num"><b>${brl(tPreco)}</b></td>
      <td class="num ${tLucro >= 0 ? 'pos' : 'neg'}"><b>${brl(tLucro)}</b></td><td class="num"><b>${pct(tPreco ? (tLucro / tPreco) * 100 : 0)}</b></td><td colspan="${sit ? 2 : 1}"></td>
    </tr></tfoot>
  </table></div>`;
}

// Ficha do aparelho: de onde veio o custo, por quanto vender e tudo que aconteceu com ele.
function fichaAparelho(a) {
  const { venda, codigo, dias } = linhaEstoque(a);
  const conserto = a.custoManutencao || 0;
  const min = politicaCFO().margem;
  const linha = (n, v, cls = '') => `<div class="${cls}"><span>${n}</span><b>${v}</b></div>`;
  // Por quanto este mesmo modelo já saiu nesta loja.
  const iguais = state.vendas.filter(v => { const x = state.aparelhos.find(y => y.id === v.aparelhoId); return x && x.id !== a.id && x.modelo === a.modelo && x.armazenamento === a.armazenamento; });
  const sugestoes = [...new Set([min, min + 5, min + 10])].map(m => [m, precoParaMargem(a.custo, m, 0, false)]).filter(([, p]) => p > 0);
  const hist = [{ d: a.dataCompra, t: a.origem === 'troca' ? 'Entrou numa troca' : 'Comprado', s: a.fornecedor, v: round2(a.custo - conserto) }];
  [...(a.manutencoes || []), ...(a.manutencao ? [a.manutencao] : [])].forEach(m => {
    hist.push({ d: m.saida, t: 'Foi para manutenção', s: [m.motivo, m.local].filter(Boolean).join(' · ') });
    if (m.volta) hist.push({ d: m.volta, t: 'Voltou da manutenção', s: m.motivo, v: m.valor });
  });
  if (venda) hist.push({ d: venda.data, t: 'Vendido', s: venda.cliente, v: venda.cobrado });
  return `<div class="fc">
    <div class="fc-topo">${avatarMarca(a)}<div><b>${esc(nomeAparelho(a))}</b><span>${[codigo, a.cor, a.condicao, a.bateria ? '🔋 ' + a.bateria + '%' : '', a.imei ? 'IMEI ' + a.imei : 'sem IMEI'].filter(Boolean).map(esc).join(' · ')}</span></div></div>
    <div class="summary">
      ${linha(a.origem === 'troca' ? 'Valor na troca' : 'Pago na compra', brl(a.custo - conserto))}
      ${conserto ? linha('Gasto com conserto', '+ ' + brl(conserto)) : ''}
      ${linha('Custo total', brl(a.custo), 'total')}
      ${venda ? linha('Cliente pagou', brl(venda.cobrado)) + (venda.taxaValor ? linha('Taxa da maquininha', '- ' + brl(venda.taxaValor)) : '') + (venda.brindes ? linha('Brindes', '- ' + brl(venda.brindes)) : '') + linha(`Lucro (vendido em ${dias} dia(s))`, brl(venda.lucro), 'total') : ''}
    </div>
    ${venda ? '' : `<form data-form="preco" data-id="${a.id}" class="fc-preco">
      <label class="field">Preço de venda<input name="precoVenda" ${ATTR_DINHEIRO} value="${campoDinheiro(a.precoVenda || '')}"></label>
      <button class="btn primary">Salvar preço</button>
      <div class="fc-sug">${sugestoes.map(([m, p]) => `<button type="button" data-action="usar-preco" data-v="${p}"><span>${pct(m)} de margem${m === min ? ' (mínima)' : ''}</span><b>${brl(p)}</b></button>`).join('')}</div>
      <p class="hint">Valores para venda no Pix ou dinheiro. No cartão, some a taxa.${iguais.length ? ` Você já vendeu este modelo por ${brl(iguais.reduce((s, v) => s + v.preco, 0) / iguais.length)} em média (${iguais.length} venda(s)).` : ''}</p>
    </form>`}
    <div><h4>Histórico</h4><ol class="fc-hist">${hist.map(h => `<li><time>${fmtDate(h.d)}</time><div><b>${h.t}</b>${h.s ? `<span>${esc(h.s)}</span>` : ''}</div>${h.v ? `<em>${brl(h.v)}</em>` : ''}</li>`).join('')}</ol></div>
    ${a.obs ? `<p class="hint">${esc(a.obs)}</p>` : ''}
    <div class="form-actions"><button class="btn" data-action="editar-aparelho" data-id="${a.id}">Editar dados</button>${venda || a.manutencao ? '' : `<button class="btn primary" data-action="vender" data-id="${a.id}">Vender</button>`}</div>
  </div>`;
}

function salvarPreco(form) {
  const preco = dinheiro(form.precoVenda.value);
  const a = state.aparelhos.find(x => x.id === form.dataset.id);
  if (!(preco > 0)) return toast('Digite o preço de venda.');
  if (preco < a.custo && !confirm(`Esse preço dá prejuízo de ${brl(a.custo - preco)}. Salvar assim mesmo?`)) return;
  a.precoVenda = preco;
  save(); closeModal(); rerender(); toast(`Preço salvo: ${brl(preco)}.`);
}

// Posição de estoque: agrupa os disponíveis por marca + modelo + armazenamento.
function tabelaPorModelo() {
  const grupos = {};
  estoqueFiltrado('estoque').forEach(a => {
    const k = [a.marca, a.modelo, a.armazenamento].filter(Boolean).join(' ');
    const g = grupos[k] || (grupos[k] = { nome: k, qtd: 0, custo: 0, preco: 0, comPreco: 0, maisAntigo: 0 });
    g.qtd++; g.custo += a.custo;
    if (a.precoVenda) { g.preco += a.precoVenda; g.comPreco++; }
    g.maisAntigo = Math.max(g.maisAntigo, daysBetween(a.dataCompra));
  });
  const lista = Object.values(grupos).sort((a, b) => b.custo - a.custo);
  const total = lista.reduce((s, g) => s + g.custo, 0) || 1;
  return `<div class="table-wrap"><table class="erp-tabela">
    <thead><tr><th>Produto</th><th class="num">Qtd</th><th class="num">Custo total</th><th>% do estoque</th><th class="num">Custo médio</th><th class="num">Preço médio</th><th class="num">Mais antigo</th></tr></thead>
    <tbody>${lista.length ? lista.map(g => `<tr>
      <td class="cell-title">${esc(g.nome)}</td>
      <td class="num"><b>${g.qtd}</b></td>
      <td class="num">${brl(g.custo)}</td>
      <td><div class="erp-pct"><i style="width:${(g.custo / total) * 100}%"></i></div><span class="cell-sub">${pct((g.custo / total) * 100)}</span></td>
      <td class="num">${brl(g.custo / g.qtd)}</td>
      <td class="num">${g.comPreco ? brl(g.preco / g.comPreco) : '—'}</td>
      <td class="num">${paradoBadge(g.maisAntigo)}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhum aparelho disponível com esses filtros.</td></tr>'}</tbody>
  </table></div>`;
}

// Kardex simples: cada aparelho gera uma entrada (compra ou troca) e, se vendido, uma saída.
function tabelaMovimentos() {
  const movs = [];
  estoqueFiltrado('todos').forEach(a => {
    movs.push({ data: a.dataCompra, tipo: a.origem === 'troca' ? 'Entrada · troca' : 'Entrada · compra', cls: 'b-green', a, quem: a.fornecedor || '', valor: round2(a.custo - (a.custoManutencao || 0)) });
    const v = a.status === 'vendido' && state.vendas.find(x => x.aparelhoId === a.id);
    if (v) movs.push({ data: v.data, tipo: 'Saída · venda', cls: 'b-red', a, quem: v.cliente || '', valor: v.cobrado });
    [...(a.manutencoes || []), ...(a.manutencao ? [a.manutencao] : [])].forEach(m => {
      movs.push({ data: m.saida, tipo: 'Manutenção · saiu', cls: 'b-amber', a, quem: [m.motivo, m.local].filter(Boolean).join(' · '), valor: 0 });
      if (m.volta) movs.push({ data: m.volta, tipo: 'Manutenção · voltou', cls: 'b-blue', a, quem: [m.motivo, m.local].filter(Boolean).join(' · '), valor: m.valor });
    });
  });
  movs.forEach((m, i) => (m.i = i));
  movs.sort((x, y) => y.data.localeCompare(x.data) || y.i - x.i);
  return `<div class="table-wrap"><table class="erp-tabela">
    <thead><tr><th>Data</th><th>Movimento</th><th>Código</th><th>Produto</th><th>IMEI / Série</th><th>Fornecedor / Cliente</th><th class="num">Valor</th></tr></thead>
    <tbody>${movs.length ? movs.map(m => `<tr>
      <td>${fmtDate(m.data)}</td>
      <td><span class="badge ${m.cls}">${m.tipo}</span></td>
      <td><span class="erp-cod">${codigoAparelho(m.a)}</span></td>
      <td class="cell-title">${esc(nomeAparelho(m.a))}</td>
      <td class="erp-mono">${esc(m.a.imei || '—')}</td>
      <td>${esc(m.quem || '—')}</td>
      <td class="num">${m.valor ? brl(m.valor) : "—"}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhuma movimentação.</td></tr>'}</tbody>
  </table></div>`;
}

// Planilha com o que está na tela (filtros da aba Itens), em ; e vírgula decimal para o Excel brasileiro.
function exportarEstoqueCsv() {
  const n = v => String(round2(v)).replace('.', ',');
  const cel = v => /[;"\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
  const linhas = estoqueFiltrado().map(linhaEstoque).map(({ a, venda, codigo, produto, preco, lucro, dias, margem }) =>
    [codigo, produto, a.cor || '', a.imei || '', a.condicao || '', a.bateria || '', a.origem === 'troca' ? 'Troca' : 'Compra', a.fornecedor || '',
      fmtDate(a.dataCompra), dias, n(a.custo), preco ? n(preco) : '', preco ? n(lucro) : '', preco ? n(margem) : '', venda ? 'Vendido ' + fmtDate(venda.data) : a.manutencao ? 'Em manutenção' : 'Disponível'].map(cel).join(';'));
  const cab = 'Código;Produto;Cor;IMEI;Condição;Bateria %;Origem;Fornecedor;Entrada;Dias;Custo;Preço;Lucro;Margem %;Situação';
  const blob = new Blob(['﻿' + [cab, ...linhas].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `estoque-${todayISO()}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

// Sem id é compra nova; o simulador de margem chega aqui com custo e preço já preenchidos.
function formAparelho(a) {
  const ed = !!(a && a.id);
  a = ed ? a : { dataCompra: todayISO(), condicao: 'Seminovo', ...a };
  return `<form data-form="aparelho" data-id="${a.id || ''}">
    <div class="form-grid">
      <label class="field">Marca<input name="marca" value="${esc(a.marca)}" placeholder="Apple, Samsung, Xiaomi…" required list="marcas"></label>
      <label class="field">Modelo<input name="modelo" value="${esc(a.modelo)}" placeholder="iPhone 13" required></label>
      <label class="field">Armazenamento<input name="armazenamento" value="${esc(a.armazenamento)}" placeholder="128GB"></label>
      <label class="field">Cor<input name="cor" value="${esc(a.cor)}"></label>
      <label class="field">IMEI / Série<input name="imei" value="${esc(a.imei)}" inputmode="numeric" placeholder="*#06# no aparelho"><span class="aviso-imei" id="imeiAviso"></span></label>
      <label class="field">Condição<select name="condicao">${['Novo', 'Seminovo', 'Usado', 'Vitrine', 'Recondicionado'].map(c => `<option ${a.condicao === c ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <label class="field">Saúde da bateria (%)<input name="bateria" type="number" min="0" max="100" value="${esc(a.bateria)}"></label>
      <label class="field">Fornecedor<input name="fornecedor" value="${esc(a.fornecedor)}"></label>
      <label class="field">Data da compra<input name="dataCompra" type="date" value="${a.dataCompra}" required></label>
      <label class="field">Valor pago (custo)<input name="custo" ${ATTR_DINHEIRO} value="${campoDinheiro(a.custo)}" required>${a.custoManutencao ? `<span class="aviso-imei">Já inclui ${brl(a.custoManutencao)} de manutenção</span>` : ''}</label>
      <label class="field">Preço de venda previsto<input name="precoVenda" ${ATTR_DINHEIRO} value="${campoDinheiro(a.precoVenda)}"></label>
      <div class="field" style="justify-content:flex-end"><div class="summary" id="prevLucro"></div></div>
      <label class="field full">Observações<textarea name="obs" rows="2">${esc(a.obs)}</textarea></label>
      <div class="field full">Onde pode anunciar (marque quantas usar)
        <div class="check-group">
          ${PLATAFORMAS.map(p =>
            `<label class="check"><input type="checkbox" name="anuncios" value="${esc(p)}" ${(a.anuncios || []).includes(p) ? 'checked' : ''}> ${esc(p)}</label>`
          ).join('')}
        </div>
      </div>
      ${ed ? '' : `<label class="check full"><input type="checkbox" name="descontar" checked> Descontar o valor do caixa (saída "Compra de aparelho")</label>`}
      ${a.status === 'vendido' ? '' : `<label class="check full"><input type="checkbox" name="temSinal" ${a.sinal ? 'checked' : ''}> Cliente adiantou parte do dinheiro (encomenda)</label>
      <div class="full form-grid" id="sinalCampos" ${a.sinal ? '' : 'hidden'}>
        <label class="field">Valor adiantado<input name="sinalValor" ${ATTR_DINHEIRO} value="${campoDinheiro(a.sinal?.valor)}"></label>
        <label class="field">Cliente<input name="sinalCliente" value="${esc(a.sinal?.cliente)}"></label>
        <p class="hint full">O adiantamento entra no caixa e a compra sai inteira — o caixa só banca a diferença. Na venda, esse valor já aparece como pago.</p>
      </div>`}
    </div>
    <datalist id="marcas">${['Apple', 'Samsung', 'Xiaomi', 'Motorola', 'Realme', 'Poco', 'Google', 'Asus'].map(m => `<option value="${m}">`).join('')}</datalist>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">${ed ? 'Salvar' : 'Cadastrar compra'}</button></div>
  </form>`;
}

function updatePrevLucro(form) {
  if (form.temSinal) $('#sinalCampos').hidden = !form.temSinal.checked;
  $('#imeiAviso').textContent = avisoImei(form.imei.value, form.dataset.id);
  const c = dinheiro(form.custo.value), p = dinheiro(form.precoVenda.value);
  $('#prevLucro').innerHTML = `<div><span>Lucro previsto</span><b class="${p - c >= 0 ? 'pos' : 'neg'}">${brl(p - c)}</b></div><div><span>Margem</span><b>${pct(p ? ((p - c) / p) * 100 : 0)}</b></div>`;
}

function salvarAparelho(form) {
  const f = Object.fromEntries(new FormData(form));
  const id = form.dataset.id;
  const dados = {
    marca: f.marca.trim(), modelo: f.modelo.trim(), armazenamento: f.armazenamento.trim(), cor: f.cor.trim(),
    imei: f.imei.trim(), condicao: f.condicao, bateria: f.bateria, fornecedor: f.fornecedor.trim(),
    dataCompra: f.dataCompra, custo: dinheiro(f.custo), precoVenda: dinheiro(f.precoVenda), obs: f.obs.trim(),
    anuncios: new FormData(form).getAll('anuncios')
  };
  if (!dataValida(dados.dataCompra)) return;
  const pagoConserto = id ? state.aparelhos.find(x => x.id === id).custoManutencao || 0 : 0;
  if (dados.custo < pagoConserto) return toast(`O custo não pode ser menor que ${brl(pagoConserto)}, que já foi gasto em manutenção.`);
  if (dados.precoVenda < 0) return toast('O preço de venda não pode ser negativo.');
  if (!(dados.custo > 0) && !confirm('O custo está zerado. O lucro da venda vai sair maior do que é de verdade. Salvar assim mesmo?')) return;
  const aviso = avisoImei(dados.imei, id);
  if (/Já existe/.test(aviso)) return toast(aviso);
  if (aviso && !confirm(aviso + '\n\nSalvar assim mesmo?')) return;
  const sinalValor = f.temSinal ? dinheiro(f.sinalValor) : 0;
  if (f.temSinal && !(sinalValor > 0)) return toast('Digite o valor que o cliente adiantou.');
  if (form.temSinal) dados.sinal = sinalValor ? { valor: sinalValor, cliente: (f.sinalCliente || '').trim() } : null;
  if (id) {
    const a = state.aparelhos.find(x => x.id === id);
    Object.assign(a, dados);
    const l = state.caixa.find(x => x.ref === 'compra:' + id);
    // O custo do aparelho inclui o que já foi pago em manutenção, mas a saída
    // da compra no caixa é só o valor pago na compra.
    if (l) Object.assign(l, { valor: round2(a.custo - (a.custoManutencao || 0)), data: a.dataCompra, descricao: 'Compra ' + nomeAparelho(a) });
    if (form.temSinal) sincronizarSinal(a);
    const v = state.vendas.find(x => x.aparelhoId === id);
    if (v) Object.assign(v, { custo: a.custo, lucro: lucroDaVenda({ ...v, custo: a.custo }), dataCompra: a.dataCompra, descricao: nomeAparelho(a) });
    toast('Aparelho atualizado.');
  } else {
    const a = { id: uid(), status: 'estoque', ...dados };
    state.aparelhos.push(a);
    if (f.descontar) {
      state.caixa.push({ id: uid(), data: a.dataCompra, tipo: 'saida', categoria: 'Compra de aparelho', descricao: 'Compra ' + nomeAparelho(a), valor: a.custo, ref: 'compra:' + a.id });
    }
    sincronizarSinal(a);
    toast('Compra cadastrada.');
  }
  save(); closeModal(); rerender();
}

// Encomenda: o cliente adianta parte do dinheiro e a loja junta com o caixa
// para comprar o aparelho. O adiantamento é uma entrada própria no caixa
// (ref "sinal:"), e na venda é abatido do que o cliente ainda paga.
function sincronizarSinal(a) {
  const l = state.caixa.find(x => x.ref === 'sinal:' + a.id);
  if (!a.sinal) { if (l) state.caixa = state.caixa.filter(x => x !== l); return; }
  const dados = { valor: a.sinal.valor, data: l ? l.data : a.dataCompra, descricao: 'Sinal ' + nomeAparelho(a) + (a.sinal.cliente ? ' — ' + a.sinal.cliente : '') };
  if (l) Object.assign(l, dados);
  else state.caixa.push({ id: uid(), tipo: 'entrada', categoria: 'Sinal de cliente', ref: 'sinal:' + a.id, ...dados });
}

// Brindes (capinha, película, fone…) não entram no estoque como aparelho:
// é só uma saída de caixa na hora da compra, igual a compra de um aparelho.
function formBrinde() {
  return `<form data-form="brinde">
    <div class="form-grid">
      <label class="field">Data da compra<input name="data" type="date" value="${todayISO()}" required></label>
      <label class="field">Valor<input name="valor" ${ATTR_DINHEIRO} required></label>
      <div class="field full">Tipo (marque quantos comprou)
        <div class="check-group">
          ${['Capinha', 'Película', 'Carregador completo', 'Só a fonte'].map(t =>
            `<label class="check"><input type="checkbox" name="tipo" value="${t}"> ${t}</label>`
          ).join('')}
        </div>
      </div>
      <label class="field full">Descrição<input name="descricao" placeholder="Detalhe, se quiser"></label>
      <p class="hint full">O valor sai do caixa na hora, como quando você compra um aparelho.</p>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Registrar compra</button></div>
  </form>`;
}

function salvarBrinde(form) {
  const f = Object.fromEntries(new FormData(form));
  const valor = dinheiro(f.valor);
  if (!(valor > 0)) return toast('Digite um valor maior que zero.');
  if (!dataValida(f.data) || !confirmaRepetido('saida', valor, f.data)) return;
  const descricao = f.descricao.trim() || 'Compra de brindes';
  state.caixa.push({ id: uid(), data: f.data, tipo: 'saida', categoria: 'Brindes', descricao, valor });
  save(); closeModal(); rerender(); toast('Compra de brindes registrada.');
}

function excluirAparelho(id) {
  const a = state.aparelhos.find(x => x.id === id);
  if (!confirm(`Excluir ${nomeAparelho(a)}? O lançamento de compra${a.sinal ? ' e o sinal do cliente' : ''} no caixa também ${a.sinal ? 'serão removidos' : 'será removido'}.`)) return;
  state.aparelhos = state.aparelhos.filter(x => x.id !== id);
  state.caixa = state.caixa.filter(x => x.ref !== 'compra:' + id && x.ref !== 'sinal:' + id && x.ref !== 'manut:' + id);
  save(); rerender(); toast('Aparelho excluído.');
}

/* ---------- Manutenção ---------- */
// O aparelho sai para conserto e fica fora da venda até voltar. Na volta, o que
// foi pago entra no custo dele (o lucro da venda já desconta o conserto) e sai
// do caixa como "Manutenção". Cada ida fica no histórico (a.manutencoes).
const MOTIVOS_MANUTENCAO = ['Troca de tela', 'Troca de bateria', 'Placa', 'Câmera', 'Conector de carga', 'Desbloqueio / software', 'Limpeza / revisão', 'Outro'];

function formManutencao(a) {
  return `<form data-form="manutencao" data-id="${a.id}">
    <p class="hint" style="margin-bottom:12px"><b>${esc(nomeAparelho(a))}</b>${a.imei ? ' · IMEI ' + esc(a.imei) : ''} — enquanto estiver em manutenção, ele não aparece para venda.</p>
    <div class="form-grid">
      <label class="field">Motivo<select name="motivo">${MOTIVOS_MANUTENCAO.map(m => `<option>${m}</option>`).join('')}</select></label>
      <label class="field">Onde está (técnico / loja)<input name="local" placeholder="Ex.: Assistência do João"></label>
      <label class="field">Saiu em<input name="saida" type="date" value="${todayISO()}" required></label>
      <label class="field">Previsão de volta<input name="previsao" type="date"></label>
      <label class="field">Valor orçado<input name="orcado" ${ATTR_DINHEIRO} placeholder="Se já souber"></label>
      <label class="field full">Detalhes<input name="obs" placeholder="Ex.: tela trincada no canto, Face ID ok"></label>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Mandar para manutenção</button></div>
  </form>`;
}

function salvarManutencao(form) {
  const f = Object.fromEntries(new FormData(form));
  const a = state.aparelhos.find(x => x.id === form.dataset.id);
  a.manutencao = { motivo: f.motivo, local: f.local.trim(), saida: f.saida, previsao: f.previsao || '', orcado: dinheiro(f.orcado), obs: f.obs.trim() };
  save(); closeModal(); rerender(); toast(`${nomeAparelho(a)} foi para manutenção.`);
}

function formRetorno(a) {
  const m = a.manutencao;
  return `<form data-form="retorno" data-id="${a.id}">
    <div class="summary" style="margin-bottom:14px">
      <div><span>Aparelho</span><b>${esc(nomeAparelho(a))}</b></div>
      <div><span>Motivo</span><span>${esc(m.motivo)}${m.local ? ' · ' + esc(m.local) : ''}</span></div>
      <div><span>Saiu em</span><span>${fmtDate(m.saida)} (${daysBetween(m.saida)} dias atrás)</span></div>
      <div><span>Custo atual do aparelho</span><span>${brl(a.custo)}</span></div>
    </div>
    <div class="form-grid">
      <label class="field">Voltou em<input name="volta" type="date" value="${todayISO()}" required></label>
      <label class="field">Quanto pagou no conserto<input name="valor" ${ATTR_DINHEIRO} value="${campoDinheiro(m.orcado || '')}"></label>
      <label class="check full"><input type="checkbox" name="doCaixa" checked> Pago com dinheiro do caixa (lança a saída "Manutenção")</label>
      <label class="field">Bateria depois (%)<input name="bateria" type="number" min="0" max="100" value="${esc(a.bateria)}"></label>
      <label class="field">Condição depois<select name="condicao">${['Novo', 'Seminovo', 'Usado', 'Vitrine', 'Recondicionado'].map(c => `<option ${a.condicao === c ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <p class="hint full">O valor do conserto soma no custo do aparelho, então o lucro da venda já sai certo.</p>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Voltou para o estoque</button></div>
  </form>`;
}

function salvarRetorno(form) {
  const f = Object.fromEntries(new FormData(form));
  const a = state.aparelhos.find(x => x.id === form.dataset.id);
  const valor = dinheiro(f.valor);
  if (valor < 0) return toast('O valor não pode ser negativo.');
  if (!dataValida(f.volta)) return;
  if (f.volta < a.manutencao.saida) return toast('A volta não pode ser antes da saída para manutenção.');
  (a.manutencoes = a.manutencoes || []).push({ ...a.manutencao, volta: f.volta, valor });
  a.manutencao = null; // null, não delete: o servidor mescla o PATCH e manteria o campo antigo
  a.bateria = f.bateria;
  a.condicao = f.condicao;
  if (valor) {
    a.custo = round2(a.custo + valor);
    a.custoManutencao = round2((a.custoManutencao || 0) + valor);
    if (f.doCaixa) state.caixa.push({ id: uid(), data: f.volta, tipo: 'saida', categoria: 'Manutenção', descricao: 'Manutenção ' + nomeAparelho(a) + ' — ' + a.manutencoes.at(-1).motivo, valor, ref: 'manut:' + a.id });
  }
  save(); closeModal(); rerender(); toast(`${nomeAparelho(a)} voltou para o estoque${valor ? ` — custo agora ${brl(a.custo)}` : ''}.`);
}

/* ---------- Vendas ---------- */
function renderVendas() {
  // Buscando, procura em todos os meses: quem volta pela garantia nem sempre lembra quando comprou.
  const busca = ui.vendaBusca.trim().toLowerCase();
  let vendas = busca
    ? state.vendas.filter(v => [v.descricao, v.imei, v.cliente, v.telefone, v.cpf, v.plataforma].join(' ').toLowerCase().includes(busca))
    : state.vendas.filter(v => monthOf(v.data) === ui.mes);
  if (ui.vendaForma) {
    vendas = ui.vendaForma === 'misto'
      ? vendas.filter(v => v.pagamentos && v.pagamentos.length > 1)
      : vendas.filter(v => pagamentosDe(v).some(p => p.forma === ui.vendaForma));
  }
  if (ui.vendaPlataforma) vendas = vendas.filter(v => v.plataforma === ui.vendaPlataforma);
  vendas.sort((a, b) => b.data.localeCompare(a.data));
  const t = k => vendas.reduce((s, v) => s + v[k], 0);
  const fat = t('cobrado'), lucro = t('lucro');

  return `
    <div class="grid kpis">
      <div class="card kpi"><div class="label">Faturamento</div><div class="value">${brl(fat)}</div><div class="sub">${vendas.length} venda(s)</div></div>
      <div class="card kpi"><div class="label">Recebido líquido</div><div class="value">${brl(t('liquido'))}</div><div class="sub">Já descontadas as taxas</div></div>
      <div class="card kpi"><div class="label">CMV</div><div class="value">${brl(t('custo'))}</div><div class="sub">Custo dos aparelhos vendidos</div></div>
      <div class="card kpi"><div class="label">Lucro</div><div class="value ${lucro >= 0 ? 'pos' : 'neg'}">${brl(lucro)}</div><div class="sub">Margem ${pct(fat ? (lucro / fat) * 100 : 0)}</div></div>
    </div>
    <div class="card">
      <div class="card-head">
        <div class="toolbar">
          ${monthPicker()}
          <select data-bind="vendaForma"><option value="">Todas as formas</option>${Object.entries(FORMAS).map(([k, f]) => `<option value="${k}" ${ui.vendaForma === k ? 'selected' : ''}>${f.nome}</option>`).join('')}</select>
          <select data-bind="vendaPlataforma"><option value="">Todas as plataformas</option>${[...new Set(state.vendas.map(v => v.plataforma).filter(Boolean))].map(p => `<option value="${esc(p)}" ${ui.vendaPlataforma === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>
          <input type="search" placeholder="Cliente, IMEI, modelo (todos os meses)" data-bind="vendaBusca" value="${esc(ui.vendaBusca)}">
        </div>
        <button class="btn primary" data-action="nova-venda">+ Nova venda</button>
      </div>
      <div class="table-wrap"><table>
        <thead><tr>
          <th>Data</th><th>Aparelho</th><th>Cliente</th><th>Pagamento</th>
          <th class="num">Cobrado</th><th class="num">Taxa</th><th class="num">Líquido</th><th class="num">CMV</th><th class="num">Lucro</th><th></th>
        </tr></thead>
        <tbody>
          ${vendas.length ? vendas.map(v => `<tr>
            <td>${fmtDate(v.data)}</td>
            <td><div class="cell-title">${esc(v.descricao)}</div><div class="cell-sub">${v.imei ? 'IMEI ' + esc(v.imei) : ''}${v.troca ? `${v.imei ? ' · ' : ''}troca: ${esc(v.troca.modelo)} (${brl(v.troca.valor)})` : ''}</div>${garantiaBadge(v)}</td>
            <td>${esc(v.cliente || '—')}<div class="cell-sub">${esc(v.telefone || '')}${v.plataforma ? `${v.telefone ? ' · ' : ''}${esc(v.plataforma)}` : ''}</div></td>
            <td>${formaBadge(v)}${(() => {
              const cred = pagamentosDe(v).find(p => p.forma === 'credito');
              const credHtml = cred ? `<div class="cell-sub">${cred.parcelas}x ${brl(cred.parcelaValor)}${cred.repassar ? ' · juros repassado' : ''}</div>` : '';
              const pagas = v.boletos ? v.boletos.filter(b => b.pago).length : 0;
              const boletoHtml = v.boletos ? `<div class="cell-sub">${pagas}/${v.boletos.length} parcela(s) paga(s)</div>` : '';
              return credHtml + boletoHtml;
            })()}</td>
            <td class="num">${brl(v.cobrado)}</td>
            <td class="num neg">${v.taxaValor ? '-' + brl(v.taxaValor) : '—'}<div class="cell-sub">${v.taxaPct ? pct(v.taxaPct) : ''}</div></td>
            <td class="num">${brl(v.liquido)}</td>
            <td class="num">${brl(v.custo)}${v.brindes ? `<div class="cell-sub">+ brindes ${brl(v.brindes)}</div>` : ''}</td>
            <td class="num ${v.lucro >= 0 ? 'pos' : 'neg'}"><b>${brl(v.lucro)}</b><div class="cell-sub">${pct(v.cobrado ? (v.lucro / v.cobrado) * 100 : 0)}</div></td>
            <td class="num">
              <button class="btn sm" data-action="recibo" data-id="${v.id}">Recibo</button>
              ${digitos(v.telefone).length >= 10 ? `<button class="btn sm" data-action="whatsapp" data-id="${v.id}">WhatsApp</button>` : ''}
              <button class="btn sm danger" data-action="excluir-venda" data-id="${v.id}">Estornar</button>
            </td>
          </tr>`).join('') : `<tr><td colspan="10" class="empty">Nenhuma venda neste período.</td></tr>`}
        </tbody>
        ${vendas.length ? `<tfoot><tr>
          <td colspan="4"><b>Total</b></td>
          <td class="num"><b>${brl(fat)}</b></td><td class="num neg"><b>-${brl(t('taxaValor'))}</b></td>
          <td class="num"><b>${brl(t('liquido'))}</b></td><td class="num"><b>${brl(t('custo'))}</b></td>
          <td class="num ${lucro >= 0 ? 'pos' : 'neg'}"><b>${brl(lucro)}</b></td><td></td>
        </tr></tfoot>` : ''}
      </table></div>
    </div>`;
}

function formVenda(aparelhoId) {
  const est = disponiveis().sort((a, b) => nomeAparelho(a).localeCompare(nomeAparelho(b)));
  const fora = emEstoque().length - est.length;
  if (!est.length) return `<p class="hint">${fora ? `Os ${fora} aparelho(s) do estoque estão em manutenção. Marque a volta na tela de Estoque para poder vender.` : 'Não há aparelhos em estoque. Cadastre uma compra primeiro.'}</p>
    <div class="form-actions"><button class="btn primary" data-action="nova-compra">+ Comprar aparelho</button></div>`;
  const sel = est.find(a => a.id === aparelhoId) || est[0];
  const max = state.config.taxas.credito.length;
  return `<form data-form="venda">
    <div class="form-grid">
      <label class="field full">Aparelho<select name="aparelhoId" required>${est.map(a => `<option value="${a.id}" ${a.id === sel.id ? 'selected' : ''}>${esc(nomeAparelho(a))} ${a.cor ? '· ' + esc(a.cor) : ''} — custo ${brl(a.custo)}</option>`).join('')}</select></label>
      <label class="field">Data da venda<input name="data" type="date" value="${todayISO()}" required></label>
      <label class="field">Preço à vista<input name="preco" ${ATTR_DINHEIRO} value="${campoDinheiro(sel.precoVenda || '')}" required></label>
      <label class="field">Cliente<input name="cliente" value="${esc(sel.sinal?.cliente)}"></label>
      <label class="field">WhatsApp do cliente<input name="telefone" type="tel" placeholder="(11) 99999-9999"></label>
      <label class="field">CPF (opcional)<input name="cpf" inputmode="numeric"></label>
      <label class="field">Onde anunciou<input name="plataforma" list="plataformas" placeholder="Ex.: OLX, Instagram…"></label>
      <label class="field">Garantia (dias)<input name="garantiaDias" type="number" min="0" max="730" value="${num(state.config.garantiaDias)}"></label>
      <label class="field">Brindes dados ao cliente<input name="brindes" ${ATTR_DINHEIRO}></label>
      <label class="check full"><input type="checkbox" name="temTroca"> Cliente deu um aparelho na troca</label>
      <div class="full form-grid troca-campos" id="trocaCampos" hidden>
        <label class="field">Modelo do usado<input name="trocaModelo" placeholder="Ex.: iPhone 11" list="modelosTroca"></label>
        <label class="field">Armazenamento<input name="trocaArmazenamento" placeholder="64GB"></label>
        <label class="field">Cor<input name="trocaCor"></label>
        <label class="field">Bateria (%)<input name="trocaBateria" type="number" min="0" max="100"></label>
        <label class="field">IMEI do usado<input name="trocaImei" inputmode="numeric"><span class="aviso-imei" id="trocaImeiAviso"></span></label>
        <label class="field">Valor abatido<input name="trocaValor" ${ATTR_DINHEIRO}></label>
        <p class="hint full">O usado entra no estoque com esse valor como custo, e o cliente paga só a diferença.</p>
      </div>
      <div class="field full">Forma de pagamento (marque quantas usar)
        <div class="check-group">
          ${Object.entries(FORMAS).filter(([k]) => k !== 'misto').map(([k, f]) =>
            `<label class="check"><input type="checkbox" name="formas" value="${k}" ${k === 'pix' ? 'checked' : ''}> ${f.nome}</label>`
          ).join('')}
        </div>
      </div>
      <div class="full form-grid" id="splitCampos" hidden></div>
      <label class="field" id="parcelasField" hidden>Parcelas (no crédito)<select name="parcelas">${Array.from({ length: max }, (_, i) => `<option value="${i + 1}">${i + 1}x (taxa ${pct(num(state.config.taxas.credito[i]))})</option>`).join('')}</select></label>
      <label class="field" id="parcelasBoletoField" hidden>Parcelas (no boleto)<select name="parcelasBoleto">${Array.from({ length: BOLETO_PARCELAS_MAX }, (_, i) => `<option value="${i + 1}">${i + 1}x</option>`).join('')}</select></label>
      <label class="check full" id="repassarField"><input type="checkbox" name="repassar" checked> Repassar a taxa/juros da maquininha para o cliente</label>
      <div class="full summary" id="vendaResumo"></div>
      <datalist id="modelosTroca">${[...new Set(state.aparelhos.map(x => x.modelo).filter(Boolean))].map(m => `<option value="${esc(m)}">`).join('')}</datalist>
      <datalist id="plataformas">${[...new Set([...PLATAFORMAS, ...state.vendas.map(v => v.plataforma)].filter(Boolean))].map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Confirmar venda</button></div>
  </form>`;
}

function formasMarcadas(form) {
  return [...form.querySelectorAll('input[name="formas"]:checked')].map(i => i.value);
}

// Com troca, o usado paga parte do preço: a maquininha (e o juro) incide só
// sobre a diferença que o cliente paga em dinheiro ou cartão. Com mais de uma
// forma marcada, o valor restante é dividido entre elas (campos em #splitCampos)
// e a taxa é calculada em cima do pedaço de cada forma, não do total.
function calcVendaComTroca(form) {
  const preco = dinheiro(form.preco.value);
  const troca = form.temTroca.checked ? Math.min(dinheiro(form.trocaValor.value), preco) : 0;
  const sinal = sinalDaVenda(form, preco - troca);
  const restante = round2(preco - troca - sinal);
  const formas = formasMarcadas(form);
  const principal = formas[0] || 'pix';
  const parcelas = parcelasPara(form, principal);
  const repassar = form.repassar.checked;
  let pagamentos;
  if (formas.length <= 1) {
    const c0 = calcVenda({ preco: restante, forma: principal, parcelas, repassar });
    pagamentos = [{ forma: principal, valor: restante, parcelas, repassar: repassar && c0.taxaPct > 0, ...c0 }];
  } else {
    pagamentos = formas.map(f => {
      const campo = form[`valor_${f}`];
      const valor = campo ? dinheiro(campo.value) : 0;
      const p = parcelasPara(form, f);
      const c0 = calcVenda({ preco: valor, forma: f, parcelas: p, repassar });
      return { forma: f, valor, parcelas: p, repassar: repassar && c0.taxaPct > 0, ...c0 };
    });
  }
  const somaValores = round2(pagamentos.reduce((s, p) => s + p.valor, 0));
  const c = {
    taxaPct: restante ? round2((pagamentos.reduce((s, p) => s + p.taxaValor, 0) / restante) * 100) : 0,
    cobrado: round2(pagamentos.reduce((s, p) => s + p.cobrado, 0)),
    liquido: round2(pagamentos.reduce((s, p) => s + p.liquido, 0)),
    taxaValor: round2(pagamentos.reduce((s, p) => s + p.taxaValor, 0)),
    jurosCliente: round2(pagamentos.reduce((s, p) => s + p.jurosCliente, 0)),
    parcelaValor: (pagamentos.find(p => p.forma === 'credito' || p.forma === 'boleto') || {}).parcelaValor || 0
  };
  const forma = formas.length > 1 ? 'misto' : principal;
  return { preco, troca, sinal, restante, forma, formas, parcelas, pagamentos, somaValores, c };
}

function sinalDaVenda(form, teto) {
  const a = state.aparelhos.find(x => x.id === form.aparelhoId.value);
  return a && a.sinal ? round2(Math.max(0, Math.min(a.sinal.valor, teto))) : 0;
}

// Refaz os campos de valor por forma sempre que o conjunto de formas marcadas
// muda — divide o restante em partes iguais; o lojista ajusta cada uma à mão.
function updateFormasSplit(form) {
  const formas = formasMarcadas(form);
  const el = $('#splitCampos');
  if (formas.length <= 1) { el.hidden = true; el.innerHTML = ''; return; }
  const preco = dinheiro(form.preco.value);
  const troca = form.temTroca.checked ? Math.min(dinheiro(form.trocaValor.value), preco) : 0;
  const restante = round2(preco - troca - sinalDaVenda(form, preco - troca));
  const base = Math.floor((restante / formas.length) * 100) / 100;
  el.hidden = false;
  el.innerHTML = `<p class="hint full">Dividindo ${brl(restante)} entre as formas marcadas — ajuste o valor de cada uma, se precisar.</p>` +
    formas.map((f, i) => {
      const valor = i === formas.length - 1 ? round2(restante - base * (formas.length - 1)) : base;
      return `<label class="field">Valor no ${FORMAS[f].nome}<input name="valor_${f}" ${ATTR_DINHEIRO} value="${campoDinheiro(valor)}"></label>`;
    }).join('');
}

function updateVendaResumo(form, trocouAparelho) {
  const a = state.aparelhos.find(x => x.id === form.aparelhoId.value);
  if (trocouAparelho) {
    form.preco.value = campoDinheiro(a.precoVenda || '');
    if (a.sinal?.cliente && !form.cliente.value.trim()) form.cliente.value = a.sinal.cliente;
  }
  $('#trocaCampos').hidden = !form.temTroca.checked;
  $('#trocaImeiAviso').textContent = form.temTroca.checked ? avisoImei(form.trocaImei.value) : '';
  const { troca, sinal, formas, parcelas, pagamentos, somaValores, restante, c } = calcVendaComTroca(form);
  const brindes = dinheiro(form.brindes.value);
  $('#parcelasField').hidden = !formas.includes('credito');
  $('#parcelasBoletoField').hidden = !formas.includes('boleto');
  $('#repassarField').hidden = !pagamentos.some(p => p.taxaPct > 0);
  const custoTotal = a.custo + brindes;
  const lucro = c.liquido + troca + sinal - custoTotal;
  const total = c.cobrado + troca + sinal;
  const divergencia = formas.length > 1 ? round2(somaValores - restante) : 0;
  $('#vendaResumo').innerHTML = `
    ${troca ? `<div><span>Aparelho na troca</span><span>${brl(troca)}</span></div>` : ''}
    ${sinal ? `<div><span>Sinal já pago pelo cliente (já está no caixa)</span><span>${brl(sinal)}</span></div>` : ''}
    ${formas.length > 1 ? pagamentos.map(p => `<div><span>${FORMAS[p.forma].nome}${(p.forma === 'credito' || p.forma === 'boleto') ? ` ${p.parcelas}x de ${brl(p.parcelaValor)}` : ''}</span><b>${brl(p.cobrado)}</b></div>`).join('') : ''}
    ${divergencia ? `<div class="hint" style="color:var(--red)">A soma por forma ficou ${brl(Math.abs(divergencia))} ${divergencia > 0 ? 'acima' : 'abaixo'} do valor a pagar (${brl(restante)}).</div>` : ''}
    <div><span>Cliente paga${troca || sinal ? ' (diferença)' : ''}</span><b>${brl(c.cobrado)}${formas.length === 1 && (formas[0] === 'credito' || formas[0] === 'boleto') ? ` <span class="muted">(${parcelas}x de ${brl(c.parcelaValor)})</span>` : ''}</b></div>
    ${c.jurosCliente > 0 ? `<div><span>Juros cobrados do cliente</span><span>${brl(c.jurosCliente)}</span></div>` : ''}
    <div><span>Taxa da maquininha${formas.length === 1 ? ` (${pct(c.taxaPct)})` : ''}</span><span class="neg">${c.taxaValor ? '-' + brl(c.taxaValor) : '—'}</span></div>
    <div><span>Você recebe${troca ? ' em dinheiro' : ''}${sinal ? ' agora' : ''}</span><b>${brl(c.liquido)}</b></div>
    <div><span>Custo do aparelho (CMV)</span><span>-${brl(a.custo)}</span></div>
    ${brindes ? `<div><span>Brindes para o cliente</span><span>-${brl(brindes)}</span></div>
    <div><span>Valor total da compra (aparelho + brindes)</span><b>${brl(custoTotal)}</b></div>` : ''}
    <div class="total"><span>Lucro</span><span class="${lucro >= 0 ? 'pos' : 'neg'}">${brl(lucro)} · ${pct(total ? (lucro / total) * 100 : 0)}</span></div>`;
}

function salvarVenda(form) {
  const f = Object.fromEntries(new FormData(form));
  const a = state.aparelhos.find(x => x.id === f.aparelhoId);
  const { preco, troca, sinal, forma, formas, parcelas, pagamentos, somaValores, restante, c } = calcVendaComTroca(form);
  if (!a) return toast('Escolha o aparelho.');
  if (!dataValida(f.data)) return;
  if (!(preco > 0)) return toast('Digite o preço da venda.');
  if (!formas.length) return toast('Marque pelo menos uma forma de pagamento.');
  if (troca < 0 || dinheiro(f.brindes) < 0) return toast('Os valores não podem ser negativos.');
  if (formas.length > 1 && pagamentos.some(p => !(p.valor > 0))) return toast('Cada forma de pagamento marcada precisa de um valor.');
  if (f.data < a.dataCompra && !confirm(`A venda está com data antes da compra do aparelho (${fmtDate(a.dataCompra)}). Está certo?`)) return;
  if (formas.length > 1 && Math.abs(somaValores - restante) > 0.01) {
    return toast(`A soma dos valores por forma (${brl(somaValores)}) não bate com o valor a pagar (${brl(restante)}).`);
  }
  if (troca && !f.trocaModelo.trim()) return toast('Informe o modelo do aparelho da troca.');
  const imeiTroca = digitos(f.trocaImei);
  if (troca && imeiTroca && avisoImei(imeiTroca) && !confirm(avisoImei(imeiTroca) + '\n\nRegistrar a troca assim mesmo?')) return;
  const brindes = dinheiro(f.brindes);
  const v = {
    id: uid(), aparelhoId: a.id, descricao: nomeAparelho(a), imei: a.imei || '', condicao: a.condicao || '', dataCompra: a.dataCompra,
    data: f.data, cliente: f.cliente.trim(), telefone: f.telefone.trim(), cpf: f.cpf.trim(),
    plataforma: f.plataforma.trim(),
    garantiaDias: Math.max(0, parseInt(f.garantiaDias) || 0),
    forma, parcelas, repassar: !!f.repassar && pagamentos.some(p => p.taxaPct > 0), preco,
    pagamentos, ...c, custo: a.custo, brindes
  };
  const boletoPag = pagamentos.find(p => p.forma === 'boleto');
  if (boletoPag) v.boletos = gerarBoletos(v.data, boletoPag.parcelas, boletoPag.parcelaValor, boletoPag.cobrado);
  if (troca) {
    // O usado entra no estoque com o valor abatido como custo — sem saída no
    // caixa, porque foi pago com o próprio aparelho vendido.
    const usado = {
      id: uid(), status: 'estoque', origem: 'troca', marca: '', modelo: f.trocaModelo.trim(),
      armazenamento: f.trocaArmazenamento.trim(), cor: f.trocaCor.trim(), imei: imeiTroca, condicao: 'Usado',
      bateria: f.trocaBateria, fornecedor: 'Troca' + (v.cliente ? ' — ' + v.cliente : ''), dataCompra: f.data,
      custo: troca, precoVenda: 0, obs: 'Recebido na troca da venda de ' + v.descricao
    };
    state.aparelhos.push(usado);
    v.troca = { aparelhoId: usado.id, modelo: nomeAparelho(usado), cor: usado.cor, imei: usado.imei, valor: troca };
    v.pagoDinheiro = round2(c.cobrado + sinal);
    v.cobrado = round2(c.cobrado + troca);
    v.liquido = round2(c.liquido + troca);
  }
  if (sinal) {
    // O sinal já entrou no caixa na compra; aqui só conta como pago.
    v.sinal = sinal;
    v.cobrado = round2(v.cobrado + sinal);
    v.liquido = round2(v.liquido + sinal);
  }
  v.lucro = round2(v.liquido - a.custo - brindes);
  state.vendas.push(v);
  a.status = 'vendido';
  // A parte em boleto fica fora: entra parcela a parcela quando o cliente pagar.
  const naHora = round2(c.liquido - totalBoletos(v));
  if (naHora > 0.01) {
    state.caixa.push({ id: uid(), data: v.data, tipo: 'entrada', categoria: 'Venda', descricao: 'Venda ' + v.descricao + (v.cliente ? ' — ' + v.cliente : ''), valor: naHora, ref: 'venda:' + v.id });
  }
  save(); closeModal(); rerender();
  toast(`Venda registrada! Lucro de ${brl(v.lucro)}.`);
  setTimeout(() => { if (confirm('Venda registrada! Imprimir o recibo com garantia agora?')) imprimirRecibo(v.id); }, 50);
}

function excluirVenda(id) {
  const v = state.vendas.find(x => x.id === id);
  if (!confirm(`Estornar a venda de ${v.descricao}? O aparelho volta para o estoque e a entrada no caixa é removida.`)) return;
  const usado = v.troca && state.aparelhos.find(x => x.id === v.troca.aparelhoId && x.status === 'estoque');
  const tirarUsado = usado && confirm(`Tirar do estoque também o aparelho que entrou na troca (${nomeAparelho(usado)})?`);
  state.vendas = state.vendas.filter(x => x.id !== id);
  state.caixa = state.caixa.filter(x => x.ref !== 'venda:' + id && x.ref !== 'boleto:' + id);
  if (tirarUsado) state.aparelhos = state.aparelhos.filter(x => x.id !== usado.id);
  const a = state.aparelhos.find(x => x.id === v.aparelhoId);
  if (a) a.status = 'estoque';
  save(); rerender(); toast('Venda estornada.');
}

function garantiaBadge(v) {
  const ate = garantiaAte(v);
  if (!ate) return '';
  return ate >= todayISO()
    ? `<span class="badge b-green">garantia até ${fmtDate(ate)}</span>`
    : `<span class="badge b-gray">garantia venceu ${fmtDate(ate)}</span>`;
}

/* ---------- Garantias ---------- */
const GARANTIA_AVISO = 30; // dias antes do fim em que a garantia conta como "saindo"

// Dias que faltam: 0 = último dia (ainda vale), negativo = já venceu.
function garantiasVendidas() {
  const hoje = todayISO();
  return state.vendas.filter(garantiaAte).map(v => {
    const ate = garantiaAte(v);
    const falta = ate >= hoje ? daysBetween(hoje, ate) : -daysBetween(ate, hoje);
    return { v, ate, falta, tipo: falta < 0 ? 'vencidas' : falta <= GARANTIA_AVISO ? 'saindo' : 'tranquilas' };
  });
}

function pilulaGarantia(falta) {
  const dias = n => `${n} dia${n === 1 ? '' : 's'}`;
  const [cls, txt] = falta < 0 ? ['sk-gray', `Venceu há ${dias(-falta)}`]
    : falta === 0 ? ['sk-red', 'Último dia hoje']
    : [falta <= 7 ? 'sk-red' : falta <= GARANTIA_AVISO ? 'sk-amber' : 'sk-green', `${falta === 1 ? 'Falta' : 'Faltam'} ${dias(falta)}`];
  return `<span class="sk-pill ${cls}">${txt}</span>`;
}

function renderGarantias() {
  const todas = garantiasVendidas();
  const ativas = todas.filter(g => g.falta >= 0);
  const saindo = todas.filter(g => g.tipo === 'saindo');
  const vencidas = todas.filter(g => g.tipo === 'vencidas');
  const semGarantia = state.vendas.length - todas.length;
  const filtro = ui.garantiaFiltro;
  const busca = ui.garantiaBusca.trim().toLowerCase();
  // Buscando, procura em todas: o cliente chega com o aparelho e a dúvida é se ainda vale.
  const lista = (busca
    ? todas.filter(({ v }) => [v.descricao, v.imei, v.cliente, v.telefone, v.cpf].join(' ').toLowerCase().includes(busca))
    : { ativas, saindo, vencidas }[filtro])
    // Primeiro a que acaba antes; as vencidas vão para o fim, da mais recente para a mais antiga.
    .sort((a, b) => (a.falta < 0) - (b.falta < 0) || (a.falta < 0 ? b.falta - a.falta : a.falta - b.falta));
  const proxima = [...ativas].sort((a, b) => a.falta - b.falta)[0];
  const stat = (ic, cor, rot, val, sub, v) => `<button class="card sk-stat sk-click" data-action="filtro-garantia" data-v="${v}">
      <div class="sk-ic" style="--c:var(--${cor});--cs:var(--${cor}-soft)">${ic}</div>
      <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div>
    </button>`;
  const vazio = busca ? ['🔍', 'Nenhum aparelho encontrado', 'Confira o nome, o telefone ou o IMEI.']
    : { ativas: ['🛡️', 'Nenhum aparelho na garantia', 'Quando você vender com garantia, ele aparece aqui.'],
        saindo: ['👍', 'Nenhuma garantia acabando', `Nenhum aparelho sai da garantia nos próximos ${GARANTIA_AVISO} dias.`],
        vencidas: ['📭', 'Nenhuma garantia vencida', 'Todos os aparelhos vendidos com garantia ainda estão cobertos.'] }[filtro];

  return `
    <div class="pf-topo">
      <div><h2>Garantia dos aparelhos vendidos</h2><p>Quem ainda está coberto e quem está perto de sair</p></div>
    </div>
    <div class="sk-stats gar-stats">
      ${stat('🛡️', 'green', 'Na garantia', ativas.length, proxima ? `Próxima a acabar: ${fmtDate(proxima.ate)}` : 'Nenhuma no momento', 'ativas')}
      ${stat('⏳', 'amber', 'Saindo da garantia', saindo.length, `Acabam em até ${GARANTIA_AVISO} dias`, 'saindo')}
      ${stat('📁', 'blue', 'Já saíram', vencidas.length, 'Garantia vencida', 'vencidas')}
    </div>
    <div class="card sk-painel">
      <div class="sk-filtros" style="padding-top:0">
        <div class="tabs sk-seg">${[['ativas', 'Na garantia'], ['saindo', 'Saindo'], ['vencidas', 'Já saíram']].map(([k, n]) => `<button class="${!busca && filtro === k ? 'on' : ''}" data-action="filtro-garantia" data-v="${k}">${n}</button>`).join('')}</div>
        <label class="sk-busca"><span>🔍</span><input type="search" placeholder="Cliente, telefone, IMEI ou modelo" data-bind="garantiaBusca" value="${esc(ui.garantiaBusca)}"></label>
      </div>
      ${busca ? '<p class="hint" style="margin:-4px 0 10px">Buscando em todas as garantias, inclusive as vencidas.</p>' : ''}
      ${lista.length ? `<div class="table-wrap"><table class="erp-tabela sk-tabela">
        <thead><tr><th>Aparelho</th><th>Cliente</th><th>Vendido em</th><th>Garantia até</th><th>Situação</th><th class="erp-btns"></th></tr></thead>
        <tbody>${lista.map(({ v, ate, falta }) => {
          const tel = digitos(v.telefone);
          const usado = falta < 0 ? 100 : Math.min(100, (1 - falta / v.garantiaDias) * 100);
          const cor = falta < 0 ? 'muted' : falta <= 7 ? 'red' : falta <= GARANTIA_AVISO ? 'amber' : 'green';
          return `<tr>
            <td><div class="cell-title">${esc(v.descricao)}</div><div class="cell-sub">${v.imei ? 'IMEI ' + esc(v.imei) : 'sem IMEI'}</div></td>
            <td data-l="Cliente"><div class="cell-title">${esc(v.cliente || 'Sem nome')}</div><div class="cell-sub">${esc(v.telefone || 'sem telefone')}</div></td>
            <td data-l="Vendido em">${fmtDate(v.data)}</td>
            <td data-l="Garantia até"><div class="cell-title">${fmtDate(ate)}</div><div class="cell-sub">${v.garantiaDias} dias</div></td>
            <td data-l="Situação">${pilulaGarantia(falta)}<div class="sk-meter gar-meter"><i style="width:${usado}%;background:var(--${cor})"></i></div></td>
            <td class="num erp-btns"><button class="btn sm" data-action="recibo" data-id="${v.id}">Recibo</button>${tel.length >= 10 ? ` <a class="btn sm" href="https://wa.me/${tel.length <= 11 ? '55' + tel : tel}" target="_blank" rel="noopener">WhatsApp</a>` : ''}</td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>` : `<div class="sk-vazio"><div>${vazio[0]}</div><b>${vazio[1]}</b><p>${vazio[2]}</p></div>`}
      ${semGarantia ? `<p class="hint" style="margin-top:28px">${semGarantia} venda(s) registrada(s) sem garantia não aparecem aqui.</p>` : ''}
    </div>`;
}

/* ---------- Radar: iPhones mais procurados ---------- */
// Ninguém publica venda de iPhone por cidade. A região sai do que a própria loja
// enxerga (vendas e pedidos de clientes); o Brasil, destas pesquisas publicadas.
// Ao atualizar: trocar os números, as fontes e a data.
const MERCADO_BR = {
  data: 'pesquisado em 30/12/2026',
  fontes: [
    ['Mercado Phone', 'https://www.tecmundo.com.br/mercado/413979-brasileiros-trocam-celulares-novos-por-seminovos-premium-diz-relatorio.htm'],
    ['OLX', 'https://canaltech.com.br/smartphone/iphone-11-ainda-e-o-usado-mais-vendido-do-brasil-mesmo-apos-7-anos-do-lancamento/']
  ],
  // O que as pessoas pesquisam, na ordem de cada levantamento.
  buscas: [
    { ic: '🛒', nome: 'Procurando usado', onde: 'Buscas na OLX em 2025', url: 'https://macmagazine.com.br/post/2026/02/02/olx-iphone-13-liderou-entre-smartphones-mais-vendidos-procurados-e-anunciados-em-2025/',
      lista: [['iPhone 13', '1º'], ['iPhone 14 Pro Max', '2º'], ['iPhone 13 Pro Max', '3º'], ['iPhone 15 Pro Max', '4º']] },
    { ic: '🔎', nome: 'Pesquisando no Google', onde: 'Entre todos os produtos, jan–out/2026', url: 'https://www.correiobraziliense.com.br/economia/2026/12/7548662-confira-lista-com-os-100-produtos-mais-buscados-pelos-brasileiros-no-google.html',
      lista: [['iPhone 17', '4º'], ['iPhone 16', '5º'], ['iPhone 18', '22º']] }
  ],
  // forca: 0 a 4, puxada pelas buscas. preco: mediana dos anúncios de usados na OLX, jan–set/2026.
  modelos: {
    'iPhone 13': { forca: 4, nota: '1º nas buscas da OLX', preco: 2187 },
    'iPhone 14 Pro Max': { forca: 3, nota: '2º nas buscas da OLX' },
    'iPhone 13 Pro Max': { forca: 3, nota: '3º nas buscas da OLX' },
    'iPhone 15 Pro Max': { forca: 3, nota: '4º nas buscas da OLX' },
    'iPhone 17': { forca: 3, nota: 'iPhone mais buscado no Google' },
    'iPhone 16': { forca: 3, nota: '2º iPhone no Google', preco: 4841 },
    'iPhone 11': { forca: 2, nota: '1º em vendas na OLX', preco: 1001 },
    'iPhone 14': { forca: 2, nota: 'Vendas +49% na OLX', preco: 2876 },
    'iPhone 15': { forca: 2, nota: 'Vendas +68% na OLX', preco: 3839 },
    'iPhone 17 Pro Max': { forca: 2, nota: '3º em vendas nas lojas' },
    'iPhone 18': { forca: 1, nota: '3º iPhone no Google' },
    'iPhone 12': { forca: 1, nota: 'Vendas +19% na OLX', preco: 1501 }
  }
};
const RADAR_DIAS = 180;
const RADAR_MARGEM_MIN = 0.05; // abaixo disso vende, mas quase não deixa dinheiro na loja
const UF_DDDS = { SP: '11 12 13 14 15 16 17 18 19', RJ: '21 22 24', ES: '27 28', MG: '31 32 33 34 35 37 38', PR: '41 42 43 44 45 46', SC: '47 48 49', RS: '51 53 54 55', DF: '61', GO: '62 64', TO: '63', MT: '65 66', MS: '67', AC: '68', RO: '69', BA: '71 73 74 75 77', SE: '79', PE: '81 87', AL: '82', PB: '83', RN: '84', CE: '85 88', PI: '86 89', PA: '91 93 94', AM: '92 97', RR: '95', AP: '96', MA: '98 99' };
const ufDoDdd = ddd => Object.keys(UF_DDDS).find(uf => UF_DDDS[uf].split(' ').includes(ddd)) || '';

// A região é o DDD que mais aparece nos clientes; sem nenhum, o da própria loja.
function regiaoDaLoja() {
  const ddd = tel => { const d = digitos(tel).replace(/^55(?=\d{10,11}$)/, ''); return d.length === 10 || d.length === 11 ? d.slice(0, 2) : ''; };
  const conta = {};
  state.vendas.forEach(v => { const d = ddd(v.telefone); if (d) conta[d] = (conta[d] || 0) + 1; });
  const mais = Object.keys(conta).sort((a, b) => conta[b] - conta[a])[0] || ddd(state.config.telefone);
  return mais ? { ddd: mais, uf: ufDoDdd(mais) } : null;
}

// "Apple 15 Pro Max 256", "iphone 15 pro max" e "15 PRO MAX" são o mesmo modelo.
function modeloIphone(texto) {
  // Outras marcas também têm "14" e "15" (Xiaomi 14, Galaxy A15): só vale com Apple/iPhone ou começando pelo número.
  if (!/iphone|apple|^\s*\d/i.test(texto || '') || /watch|ipad|macbook|airpods/i.test(texto)) return '';
  const m = String(texto || '').toLowerCase().match(/(?:^|[^\da-z])(?:iphone\s*)?(1[1-9]|xs|xr|x|se|air|duo)(e)?(?![\da-z])\s*(pro\s*max|pro|plus|mini|max)?/);
  if (!m || (!/^\d/.test(m[1]) && !/iphone/i.test(texto))) return '';
  const base = /^\d/.test(m[1]) ? m[1] + (m[2] || '') : { xs: 'XS', xr: 'XR', x: 'X', se: 'SE', air: 'Air', duo: 'Duo' }[m[1]];
  const linha = (m[3] || '').replace(/\s+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).replace('Mini', 'mini').replace(/^Pro ?Max$/, 'Pro Max');
  return ['iPhone', base, linha].filter(Boolean).join(' ');
}

function radarModelos() {
  const desde = somaDias(todayISO(), -RADAR_DIAS);
  const r = {};
  const de = nome => r[nome] || (r[nome] = { nome, vendas: 0, fat: 0, lucro: 0, dias: [], pedidos: 0, estoque: 0, br: MERCADO_BR.modelos[nome] });
  Object.keys(MERCADO_BR.modelos).forEach(de);
  state.vendas.filter(v => v.data >= desde).forEach(v => {
    const nome = modeloIphone(v.descricao);
    if (!nome) return;
    const m = de(nome);
    m.vendas++; m.fat += v.cobrado; m.lucro += v.lucro;
    if (v.dataCompra) m.dias.push(daysBetween(v.dataCompra, v.data));
  });
  (state.config.procuras || []).filter(p => p.data >= desde).forEach(p => de(p.modelo).pedidos++);
  // Em manutenção também conta: já é da loja e vai voltar para a venda.
  emEstoque().forEach(a => { const nome = modeloIphone(nomeAparelho(a)); if (nome) de(nome).estoque++; });
  return Object.values(r).map(m => {
    // O que acontece na loja pesa mais que a pesquisa nacional: 1 venda = 3, 1 pedido = 2.
    m.regiao = m.vendas * 3 + m.pedidos * 2;
    m.pontos = m.regiao + (m.br ? m.br.forca : 0);
    m.lucroMedio = m.vendas ? m.lucro / m.vendas : null;
    m.dica = m.estoque ? { cls: 'sk-blue', txt: `Já tem ${m.estoque}`, sub: 'Venda antes de repor' }
      : m.vendas && m.lucroMedio <= 0 ? { cls: 'sk-red', txt: 'Cuidado', sub: 'Vendeu sem lucro' }
      : m.vendas && m.lucro / m.fat < RADAR_MARGEM_MIN ? { cls: 'sk-amber', txt: 'Só se for barato', sub: 'Sai, mas sobra pouco' }
      : m.vendas + m.pedidos >= 2 ? { cls: 'sk-green', txt: 'Comprar', sub: 'Tem procura, falta aqui', comprar: true }
      : m.regiao ? { cls: 'sk-amber', txt: 'Boa aposta', sub: 'Já teve procura aqui' }
      : { cls: 'sk-gray', txt: 'Observar', sub: 'Ainda sem procura aqui' };
    return m;
  }).filter(m => m.pontos).sort((a, b) => b.pontos - a.pontos || b.regiao - a.regiao);
}

function renderRadar() {
  const lista = radarModelos();
  const reg = regiaoDaLoja();
  const nomeReg = reg ? `DDD ${reg.ddd}${reg.uf ? ' · ' + reg.uf : ''}` : 'sua região';
  const max = Math.max(1, ...lista.map(m => m.pontos));
  const daRegiao = [...lista].filter(m => m.regiao).sort((a, b) => b.regiao - a.regiao || b.pontos - a.pontos)[0];
  const comprar = lista.filter(m => m.dica.comprar);
  const vendas = lista.reduce((s, m) => s + m.vendas, 0), pedidos = lista.reduce((s, m) => s + m.pedidos, 0);
  const procuras = [...(state.config.procuras || [])].sort((a, b) => b.data.localeCompare(a.data)).slice(0, 6);
  const opcoes = [...new Set([...lista.map(m => m.nome), ...['16', '17'].flatMap(n => ['', ' Pro', ' Pro Max'].map(l => 'iPhone ' + n + l)), 'iPhone 13 Pro', 'iPhone 13 Pro Max', 'iPhone 14 Pro', 'iPhone 14 Pro Max', 'iPhone 15 Pro', 'iPhone 16e', 'iPhone XR'])].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const olx = nome => `https://www.olx.com.br/celulares/apple${reg && reg.uf ? '/estado-' + reg.uf.toLowerCase() : ''}?q=${encodeURIComponent(nome.toLowerCase())}`;
  const trends = `https://trends.google.com/trends/explore?date=today%203-m&geo=BR${reg && reg.uf ? '-' + reg.uf : ''}&q=${lista.slice(0, 5).map(m => encodeURIComponent(m.nome.toLowerCase())).join(',')}`;
  const stat = (ic, cor, rot, val, sub) => `<div class="card sk-stat">
      <div class="sk-ic" style="--c:var(--${cor});--cs:var(--${cor}-soft)">${ic}</div>
      <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div>
    </div>`;

  return `
    <div class="pf-topo">
      <div><h2>iPhones mais procurados · ${nomeReg}</h2><p>Suas vendas e os pedidos dos seus clientes, comparados com o que mais se busca no Brasil</p></div>
      <div class="toolbar"><a class="btn" href="${trends}" target="_blank" rel="noopener">Buscas no Google${reg && reg.uf ? ' em ' + reg.uf : ''} ↗</a></div>
    </div>
    <div class="sk-stats gar-stats">
      ${stat('🔥', 'amber', 'Mais comprado com você', daRegiao ? daRegiao.nome : '—', daRegiao ? `${daRegiao.vendas} venda(s) · ${daRegiao.pedidos} pedido(s)` : 'Ainda sem vendas de iPhone')}
      ${stat('🛒', 'green', 'Para comprar agora', comprar.length ? comprar[0].nome : '—', comprar.length ? (comprar.length > 1 ? `e mais ${comprar.length - 1} modelo(s) com procura` : 'Tem procura e você está sem') : 'Nada com procura faltando')}
      ${stat('🔎', 'blue', 'Usado mais buscado no Brasil', MERCADO_BR.buscas[0].lista[0][0], '1º nas buscas da OLX')}
    </div>
    <div class="card">
      <div class="card-head"><div><h3>O que os clientes mais pesquisam</h3><p>Buscas no Brasil todo, ${MERCADO_BR.data}</p></div></div>
      <div class="rad-buscas">${MERCADO_BR.buscas.map(b => `<section>
        <h4>${b.ic} ${b.nome}</h4><p class="hint">${b.onde} · <a href="${b.url}" target="_blank" rel="noopener">fonte ↗</a></p>
        <ol>${b.lista.map(([nome, pos]) => {
          const m = lista.find(x => x.nome === nome);
          return `<li><b>${pos}</b><span>${esc(nome)}</span>${m && m.estoque ? `<em class="sk-pill sk-blue">Você tem ${m.estoque}</em>` : '<em class="muted">Você não tem</em>'}</li>`;
        }).join('')}</ol>
      </section>`).join('')}</div>
    </div>
    <div class="card">
      <div class="card-head"><div><h3>Cliente pediu e você não tinha?</h3><p>Anote na hora. É isso que mostra o que falta na sua região</p></div></div>
      <form data-form="procura" class="rad-form">
        <select name="modelo" aria-label="Modelo que o cliente pediu" required><option value="">Escolha o modelo</option>${opcoes.map(o => `<option>${esc(o)}</option>`).join('')}</select>
        <button class="btn primary">Anotar pedido</button>
      </form>
      ${procuras.length ? `<div class="rad-pedidos">${procuras.map(p => `<span>${esc(p.modelo)} <em>${fmtDate(p.data).slice(0, 5)}</em><button type="button" data-action="excluir-procura" data-id="${p.id}" aria-label="Apagar pedido de ${esc(p.modelo)}" title="Apagar">×</button></span>`).join('')}</div>` : ''}
    </div>
    <div class="card sk-painel">
      <div class="card-head"><div><h3>Ranking</h3><p>Últimos 6 meses na sua loja + buscas e vendas no Brasil</p></div></div>
      <div class="table-wrap"><table class="erp-tabela sk-tabela">
        <thead><tr><th>Modelo</th><th>Procura</th><th>Com seus clientes</th><th>No Brasil</th><th class="num">Seu lucro médio</th><th>O que fazer</th><th class="erp-btns"></th></tr></thead>
        <tbody>${lista.map((m, i) => `<tr>
          <td><div class="rad-mod"><b>${i + 1}º</b><div class="cell-title">${esc(m.nome)}</div></div></td>
          <td data-l="Procura"><div class="rad-barra" title="Região ${m.regiao} + Brasil ${m.pontos - m.regiao}"><i style="width:${m.regiao / max * 100}%"></i><i class="br" style="width:${(m.pontos - m.regiao) / max * 100}%"></i></div></td>
          <td data-l="Com seus clientes">${m.regiao ? `<div class="cell-title">${m.vendas} venda(s)</div><div class="cell-sub">${[m.pedidos && m.pedidos + ' pedido(s)', m.dias.length && (Math.round(media(m.dias)) ? 'vende em ' + Math.round(media(m.dias)) + ' dia(s)' : 'vende no mesmo dia')].filter(Boolean).join(' · ')}</div>` : '<span class="muted">Nenhuma ainda</span>'}</td>
          <td data-l="No Brasil">${m.br ? `<div>${m.br.nota}</div>${m.br.preco ? `<div class="cell-sub">anunciado por ~${brl(m.br.preco)}</div>` : ''}` : '<span class="muted">Fora das pesquisas</span>'}</td>
          <td class="num ${m.vendas ? (m.lucroMedio > 0 ? 'pos' : 'neg') : ''}" data-l="Seu lucro médio">${m.vendas ? brl(m.lucroMedio) : '—'}</td>
          <td data-l="O que fazer"><span class="sk-pill ${m.dica.cls}">${m.dica.txt}</span><div class="cell-sub">${m.dica.sub}</div></td>
          <td class="num erp-btns"><a class="btn sm" href="${olx(m.nome)}" target="_blank" rel="noopener">Ver na OLX ↗</a></td>
        </tr>`).join('')}</tbody>
      </table></div>
      <div class="cx-legenda rad-leg"><span><i style="background:var(--green)"></i>Seus clientes</span><span><i style="background:#71717a"></i>Brasil</span></div>
      <p class="hint">Não encontrei dado público de iPhone por cidade, então a parte da região vem da sua loja: cada venda vale 3 pontos, cada pedido vale 2 e as buscas no Brasil somam até 4.${vendas + pedidos < 20 ? ` Com ${vendas + pedidos} registro(s) ainda é uma pista, não uma certeza.` : ''} Vendas e preços no Brasil: ${MERCADO_BR.fontes.map(([n, u]) => `<a href="${u}" target="_blank" rel="noopener">${n}</a>`).join(' e ')}.</p>
    </div>`;
}

function salvarProcura(form) {
  const modelo = form.modelo.value;
  if (!modelo) return toast('Escolha o modelo.');
  // Fica na configuração da loja; o que passou de um ano não entra mais no radar.
  const limite = somaDias(todayISO(), -365);
  state.config.procuras = [...(state.config.procuras || []).filter(p => p.data >= limite), { id: uid(), data: todayISO(), modelo }];
  save(); rerender(); toast('Pedido de ' + modelo + ' anotado.');
}

/* ---------- Recibo e WhatsApp ---------- */
// Deixa o lojista escrever {{cliente}}, {{dataCompra}} e {{dataEntrega}} em
// qualquer trecho dos Termos da garantia (ex.: "Cliente: {{cliente}}") e eles
// saem sozinhos com os dados da venda — sem editar o texto a cada venda. Não
// existe campo de data de entrega separado no app (a entrega é na hora da
// venda), então os dois tokens de data usam a mesma data da venda.
// Quem não usar os tokens e só deixar "Cliente:", "Data da compra:" ou
// "Data de entrega:" em branco no fim da linha também recebe o preenchimento
// automático, para não depender de editar o texto antes de funcionar.
function aplicarTokensTermos(texto, v) {
  return String(texto || '')
    .replace(/\{\{\s*cliente\s*\}\}/gi, v.cliente || '')
    .replace(/\{\{\s*data(Compra|Entrega)?\s*\}\}/gi, fmtDate(v.data))
    .replace(/(cliente\s*:)[ \t\r]*$/gim, (_, rotulo) => `${rotulo} ${v.cliente || ''}`)
    .replace(/(data\s*(?:da)?\s*compra\s*:)[ \t\r]*$/gim, (_, rotulo) => `${rotulo} ${fmtDate(v.data)}`)
    .replace(/(data\s*(?:de)?\s*entrega\s*:)[ \t\r]*$/gim, (_, rotulo) => `${rotulo} ${fmtDate(v.data)}`);
}

function imprimirRecibo(id) {
  const v = state.vendas.find(x => x.id === id);
  if (!v) return;
  const L = state.config;
  const ate = garantiaAte(v);
  const pago = v.troca ? v.pagoDinheiro : v.cobrado;
  const pagamento = pagamentoLabel(v);
  $('#recibo').innerHTML = `
    <div class="r-topo">
      <div><h1>${esc(L.loja)}</h1>
        ${L.documento ? `<div>CNPJ/CPF: ${esc(L.documento)}</div>` : ''}
        ${L.endereco ? `<div>${esc(L.endereco)}</div>` : ''}
        ${L.telefone ? `<div>Tel.: ${esc(L.telefone)}</div>` : ''}</div>
      <div style="text-align:right"><b>RECIBO DE VENDA</b><div>Data: ${fmtDate(v.data)}</div><div>Nº ${esc(String(v.id).slice(0, 8).toUpperCase())}</div></div>
    </div>
    <div><b>Cliente:</b> ${esc(v.cliente || '—')}${v.cpf ? ' · CPF ' + esc(v.cpf) : ''}${v.telefone ? ' · Tel. ' + esc(v.telefone) : ''}</div>
    <table>
      <tr><th>Produto</th><th>IMEI</th><th>Valor</th></tr>
      <tr><td>${esc(v.descricao)}${v.condicao ? ' (' + esc(v.condicao) + ')' : ''}</td><td>${esc(v.imei || '—')}</td><td>${brl(v.cobrado)}</td></tr>
      ${v.sinal ? `<tr><td colspan="2">Sinal pago antecipadamente (incluído no total pago)</td><td>${brl(v.sinal)}</td></tr>` : ''}
      ${v.troca ? `<tr><td>Aparelho recebido na troca: ${esc(v.troca.modelo)}${v.troca.cor ? ' · ' + esc(v.troca.cor) : ''}</td><td>${esc(v.troca.imei || '—')}</td><td>− ${brl(v.troca.valor)}</td></tr>` : ''}
      <tr class="r-total"><td colspan="2">Total pago (${esc(pagamento)})</td><td>${brl(pago)}</td></tr>
    </table>
    ${ate ? `<p><b>Garantia:</b> ${v.garantiaDias} dias — válida até <b>${fmtDate(ate)}</b>.</p>
    <p><b>Termo de garantia de ${esc(v.cliente || 'cliente')}:</b></p>
    <div class="r-termos">${esc(aplicarTokensTermos(L.termos || TERMOS_PADRAO, v))}</div>` : '<p><b>Sem garantia.</b></p>'}
    ${v.troca ? '<p class="r-pequeno">O cliente declara ser o proprietário do aparelho entregue na troca e que ele não tem origem ilícita, bloqueio ou restrição.</p>' : ''}
    <div class="r-assin"><div>${esc(L.loja)}</div><div>${esc(v.cliente || 'Cliente')}</div></div>`;
  window.print();
}

// Termo longo (várias cláusulas) estoura o link do WhatsApp: vai só o aviso,
// e o texto completo segue no recibo impresso.
function termosCurtos(t) {
  return t.length <= 600 ? t : 'Os termos completos da garantia estão no recibo entregue com o aparelho.';
}

function mandarWhatsapp(id) {
  const v = state.vendas.find(x => x.id === id);
  if (!v) return;
  const L = state.config;
  const ate = garantiaAte(v);
  let tel = digitos(v.telefone);
  if (tel.length <= 11) tel = '55' + tel;
  const texto = `Olá${v.cliente ? ', ' + v.cliente.split(' ')[0] : ''}! Obrigado pela compra na ${L.loja}.\n\n` +
    `*Recibo de venda* — ${fmtDate(v.data)}\nProduto: ${v.descricao}` + (v.imei ? `\nIMEI: ${v.imei}` : '') +
    (v.troca ? `\nTroca: ${v.troca.modelo} (− ${brl(v.troca.valor)})` : '') +
    (v.sinal ? `\nSinal pago antes: ${brl(v.sinal)}` : '') +
    `\nTotal pago: ${brl(v.troca ? v.pagoDinheiro : v.cobrado)} (${pagamentoLabel(v)})` +
    (ate ? `\n\n*Garantia:* ${v.garantiaDias} dias, até ${fmtDate(ate)}.\n*Termo de garantia de ${v.cliente || 'cliente'}:*\n${termosCurtos(aplicarTokensTermos(L.termos || TERMOS_PADRAO, v))}` : '');
  window.open('https://wa.me/' + tel + '?text=' + encodeURIComponent(texto), '_blank', 'noopener');
}

/* ---------- Caixa ---------- */
function renderCaixa() {
  const saldo = saldoCaixa();
  // No mesmo dia, entradas antes das saídas; a tela mostra do mais novo para o mais antigo.
  const doMes = state.caixa.filter(l => monthOf(l.data) === ui.mes)
    .sort((a, b) => a.data.localeCompare(b.data) || a.tipo.localeCompare(b.tipo));
  const ent = doMes.filter(l => l.tipo === 'entrada').reduce((s, l) => s + l.valor, 0);
  const sai = doMes.filter(l => l.tipo === 'saida').reduce((s, l) => s + l.valor, 0);
  const porCat = {};
  doMes.forEach(l => { porCat[l.categoria] = (porCat[l.categoria] || 0) + (l.tipo === 'entrada' ? l.valor : -l.valor); });
  // Saldo de abertura = tudo que foi lançado antes do dia 1º do mês escolhido.
  const inicio = round2(state.caixa.filter(l => l.data < ui.mes + '-01').reduce((s, l) => s + valorCaixa(l), 0));
  const fim = round2(inicio + ent - sai);
  // Saldo depois de cada lançamento, como no extrato do banco.
  const saldoApos = new Map();
  doMes.reduce((s, l) => { const n = round2(s + valorCaixa(l)); saldoApos.set(l.id, n); return n; }, inicio);
  doMes.reverse();
  const ultConf = (state.config.conciliacoes || []).at(-1);
  const atual = ui.mes === monthOf(todayISO());
  const r = resumoMes(ui.mes);
  const probs = problemasCaixa().filter(p => p.grav !== 'info');
  const diasConf = ultConf ? daysBetween(ultConf.data) : null;

  return `
    <a class="card cfo-faixa ${probs.length ? 'alerta' : 'certa'}" href="#cfo" data-action="caixa-conferir">
      <span class="cfo-faixa-ic">${probs.length ? '⚠️' : '✅'}</span>
      <div><b>${probs.length ? `${probs.length} ponto(s) para corrigir no seu caixa` : `Contas certas: ${state.caixa.length} lançamento(s) conferido(s), nenhum erro`}</b>
      <span>${probs.length ? 'Veja o que é e corrija em poucos cliques' : diasConf == null ? 'Falta comparar com o saldo do seu banco' : `Última comparação com o banco: ${diasConf <= 0 ? 'hoje' : diasConf === 1 ? 'ontem' : `há ${diasConf} dias`}${diasConf >= 7 ? ' — confira de novo' : ''}`}</span></div>
      <span class="cfo-faixa-ir">Conferir →</span>
    </a>
    <div class="grid kpis">
      <div class="card kpi"><div class="label">Começou o mês com</div><div class="value">${brl(inicio)}</div><div class="sub">Saldo em 1º de ${monthLabel(ui.mes)}</div></div>
      <div class="card kpi"><div class="label">Entradas no mês</div><div class="value pos">+${brl(ent)}</div></div>
      <div class="card kpi"><div class="label">Saídas no mês</div><div class="value neg">-${brl(sai)}</div></div>
      <div class="card kpi accent"><div class="label">${atual ? 'Saldo em caixa hoje' : 'Terminou o mês com'}</div><div class="value">${brl(atual ? saldo : fim)}</div><div class="sub">${atual ? 'Disponível para comprar aparelhos' : 'Saldo no último dia do mês'}</div></div>
    </div>
    ${cardSituacaoCaixa()}
    <div class="grid cols-3-1">
      <div class="card">
        <div class="card-head">
          <div class="toolbar">${monthPicker()}</div>
          <button class="btn primary" data-action="novo-lancamento">+ Lançamento</button>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Data</th><th>Descrição</th><th>Categoria</th><th class="num">Valor</th><th class="num">Saldo</th><th></th></tr></thead>
          <tbody>
            ${doMes.length ? doMes.map(l => `<tr>
              <td>${fmtDate(l.data)}</td>
              <td>${esc(l.descricao || '—')}</td>
              <td><span class="badge ${l.tipo === 'entrada' ? 'b-green' : 'b-red'}">${esc(l.categoria)}</span></td>
              <td class="num ${l.tipo === 'entrada' ? 'pos' : 'neg'}"><b>${l.tipo === 'entrada' ? '+' : '-'}${brl(l.valor)}</b></td>
              <td class="num muted">${brl(saldoApos.get(l.id))}</td>
              <td class="num" style="white-space:nowrap">${l.ref ? '<span class="cell-sub">automático</span>' : `<button class="sk-icone" data-action="editar-lancamento" data-id="${l.id}" title="Editar">✎</button> <button class="btn sm danger" data-action="excluir-lancamento" data-id="${l.id}">Excluir</button>`}</td>
            </tr>`).join('') : `<tr><td colspan="6" class="empty">Nenhum lançamento neste mês.</td></tr>`}
          </tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Lucro do mês</h3><p>${monthLabel(ui.mes)}</p></div></div>
        <div class="summary">
          <div><span>Lucro das vendas (${r.vendas.length})</span><b class="${r.lucro >= 0 ? 'pos' : 'neg'}">${brl(r.lucro)}</b></div>
          ${r.despesas ? `<div><span>Despesas e insumos</span><span class="neg">-${brl(r.despesas)}</span></div>` : ''}
          <div class="total"><span>Lucro líquido</span><span class="${r.lucroLiquido >= 0 ? 'pos' : 'neg'}">${brl(r.lucroLiquido)}</span></div>
        </div>
        <p class="hint" style="margin-top:10px">O caixa não sobe igual ao lucro: dinheiro de aparelho comprado e ainda não vendido está no estoque, e aportes, retiradas e sinais de cliente mexem no caixa sem ser lucro.</p>
        <div class="card-head" style="margin-top:18px"><div><h3>Por categoria</h3><p>${monthLabel(ui.mes)}</p></div></div>
        ${Object.keys(porCat).length ? `<div class="summary">${Object.entries(porCat).map(([k, v]) => `<div><span>${esc(k)}</span><b class="${v >= 0 ? 'pos' : 'neg'}">${brl(v)}</b></div>`).join('')}</div>` : '<p class="hint">Sem movimentação.</p>'}
        <p class="hint" style="margin-top:14px">Compras de aparelhos e vendas entram no caixa automaticamente. Use “Lançamento” para aportes, despesas (aluguel, frete…), insumos (sacola, adesivo, embalagem…) e retiradas.</p>
      </div>
    </div>`;
}

// Quanto do caixa é de fato lucro livre para sacar. O saldo do caixa já conta
// as parcelas de boleto (a venda entra inteira no dia) e os sinais de clientes
// cujo aparelho ainda não foi vendido — nenhum dos dois é dinheiro livre.
// Lucro a sacar = (lucro de todas as vendas − despesas/insumos) − a parte que
// fica na loja (reinvestePct) − o que já foi sacado.
const CAT_SAQUE = 'Retirada (pró-labore)';
// A loja vem antes do dono: pelo menos metade do lucro sempre fica nela.
const REINVESTE_MIN = 50;
const pctReinveste = () => { const v = Number(state.config.reinvestePct); return Number.isFinite(v) && v <= 100 ? Math.max(REINVESTE_MIN, v) : REINVESTE_MIN; };
function situacaoCaixa() {
  const soma = (lista, f) => lista.reduce((s, x) => s + f(x), 0);
  const saldo = saldoCaixa();
  const boletos = soma(state.vendas, v => soma(v.boletos || [], b => b.pago ? 0 : b.valor));
  const sinais = soma(emEstoque(), a => a.sinal ? a.sinal.valor : 0);
  const estoque = soma(emEstoque(), a => a.custo);
  const lucroVendas = soma(state.vendas, v => v.lucro);
  const despesas = soma(state.caixa, l => l.tipo === 'saida' && (l.categoria === 'Despesa' || l.categoria === 'Insumos') ? l.valor : 0);
  const sacado = soma(state.caixa, l => l.tipo === 'saida' && l.categoria === CAT_SAQUE ? l.valor : 0);
  // Caixa de verdade: o saldo do banco digitado na conferência (ou a última
  // conferência salva sem ajuste). A diferença ainda não acertada mexe no lucro
  // do saque; depois de "Lançar ajuste" ela é página virada (o ajuste não conta no lucro).
  const real = caixaReal();
  const semLancamento = round2(-real.diferenca);
  const lucroContabil = round2(lucroVendas - despesas);
  // Só o que faltou desconta: dinheiro a mais sem explicação ainda não é lucro.
  const lucroTotal = round2(lucroContabil - Math.max(0, semLancamento));
  const reserva = politicaCFO().reserva;
  const pctReinv = pctReinveste();
  const reinvestir = round2(Math.max(0, lucroTotal) * pctReinv / 100);
  const parteDono = round2(lucroTotal - reinvestir);
  const lucroASacar = round2(parteDono - sacado);
  const semReinvestir = round2(lucroTotal - sacado);
  const livre = round2(saldo - sinais);
  const livreReal = round2(real.valor - sinais);
  const disponivel = round2(Math.max(0, Math.min(lucroASacar, livreReal - reserva)));
  return { saldo, boletos, sinais, estoque, lucroVendas, despesas, sacado, lucroContabil, semLancamento, lucroTotal, pctReinv, reinvestir, parteDono, lucroASacar, semReinvestir, livre, livreReal, reserva, real, cartao: cartaoAReceber(), disponivel };
}

// Quanto tem de fato no banco + gaveta, e de onde veio esse número.
function caixaReal() {
  const esperado = round2(saldoCaixa() - cartaoAReceber());
  const c = conferencia();
  if (c.informou) return { valor: c.real, diferenca: c.diferenca, fonte: 'digitado' };
  const ult = (state.config.conciliacoes || []).at(-1);
  if (ult && !ult.ajustado && Math.abs(ult.diferenca) > 1) return { valor: round2(esperado + ult.diferenca), diferenca: round2(ult.diferenca), fonte: 'conferencia', data: ult.data };
  return { valor: esperado, diferenca: 0, fonte: ult ? 'conferencia-ok' : 'sistema', data: ult?.data };
}

function cardSituacaoCaixa() {
  const s = situacaoCaixa();
  // Barra do saldo: quanto é livre e quanto é sinal de cliente (boleto só entra no caixa quando cai).
  const partes = [
    { nome: 'Dinheiro livre', valor: Math.max(0, s.livre), cor: 'var(--green)' },
    { nome: 'Sinais de clientes', valor: s.sinais, cor: 'var(--blue)' }
  ].filter(p => p.valor > 0);
  const totalBarra = partes.reduce((t, p) => t + p.valor, 0) || 1;
  const rec = planoCrescimento(s).recomendado;
  const pctSacado = s.lucroVendas - s.despesas > 0 ? Math.min(100, (s.sacado / (s.lucroVendas - s.despesas)) * 100) : 0;
  const passo = (rot, val, cls = '', op = '') => `<div class="cx-passo">${op ? `<span class="cx-op">${op}</span>` : ''}<div><div class="cx-rot">${rot}</div><div class="cx-val ${cls}">${val}</div></div></div>`;
  return `<section class="card cx">
    <div class="card-head">
      <div><h3>Como está meu caixa</h3><p>Visão de hoje, somando todos os meses</p></div>
    </div>
    <div class="cx-tiles">
      <div class="cx-tile">
        <div class="cx-rot">💵 Dinheiro livre</div>
        <div class="cx-grande ${s.livre >= 0 ? '' : 'neg'}">${brl(s.livre)}</div>
        <div class="cx-sub">de ${brl(s.saldo)} no saldo do caixa</div>
      </div>
      <div class="cx-tile">
        <div class="cx-rot">📦 Investido em estoque</div>
        <div class="cx-grande">${brl(s.estoque)}</div>
        <div class="cx-sub">${emEstoque().length} aparelho(s) a preço de custo</div>
      </div>
      <div class="cx-tile cx-destaque">
        <div class="cx-rot">💸 Limite de saque</div>
        <div class="cx-grande">${brl(s.disponivel)}</div>
        <div class="cx-sub">máximo possível. O melhor para a loja: ${rec > 0 ? 'tirar até ' + brl(rec) : 'não sacar agora'}</div>
        <button class="btn cx-btn" data-action="sacar-lucro" ${s.disponivel > 0 ? '' : 'disabled'}>Sacar lucro</button>
      </div>
    </div>
    <div class="cx-bloco">
      <div class="cx-bloco-head"><b>Do que é feito o saldo</b><span>${brl(s.saldo)}</span></div>
      <div class="cx-barra">${partes.map(p => `<i style="width:${(p.valor / totalBarra) * 100}%;background:${p.cor}" title="${p.nome}: ${brl(p.valor)}"></i>`).join('')}</div>
      <div class="cx-legenda">${partes.map(p => `<span><i style="background:${p.cor}"></i>${p.nome} <b>${brl(p.valor)}</b></span>`).join('') || '<span>Caixa vazio</span>'}</div>
    </div>
    <div class="cx-bloco">
      <div class="cx-bloco-head"><b>Caminho do lucro</b><span>${pctSacado ? `você já sacou ${pct(pctSacado)} do lucro` : 'nenhum saque ainda'}</span></div>
      <div class="cx-fluxo">
        ${passo('Lucro das vendas', brl(s.lucroVendas), s.lucroVendas >= 0 ? 'pos' : 'neg')}
        ${passo('Despesas e insumos', brl(s.despesas), 'neg', '−')}
        ${s.semLancamento > 0.01 ? passo('Sumiu sem lançamento', brl(s.semLancamento), 'neg', '−') : ''}
        ${passo(`Fica na loja (${s.pctReinv}%)`, brl(s.reinvestir), '', '−')}
        ${passo('Já sacado', brl(s.sacado), '', '−')}
        ${passo('Lucro a sacar', brl(s.lucroASacar), s.lucroASacar >= 0 ? 'pos' : 'neg', '=')}
      </div>
      <div class="cx-progresso"><i style="width:${pctSacado}%"></i></div>
    </div>
    ${s.lucroASacar > s.disponivel ? `<p class="hint cx-aviso">ℹ️ ${brl(round2(s.lucroASacar - s.disponivel))} da sua parte do lucro ainda não pode sair: está em estoque, a receber ou na reserva mínima de ${brl(s.reserva)}.</p>` : ''}
  </section>`;
}

function formSaque() {
  const s = situacaoCaixa();
  const { recomendado } = planoCrescimento(s);
  return `<form data-form="saque">
    <div class="summary" style="margin-bottom:14px">
      <div><span>Sua parte do lucro (${100 - s.pctReinv}%) ainda não sacada</span><b>${brl(s.lucroASacar)}</b></div>
      <div><span>Fica na loja para reinvestir (${s.pctReinv}%)</span><b>${brl(s.reinvestir)}</b></div>
      <div><span>Dinheiro livre no caixa</span><b>${brl(s.livreReal)}</b></div>
      <div><span>Reserva mínima que fica no caixa</span><b>${brl(s.reserva)}</b></div>
      <div><span>Limite de saque</span><b>${brl(s.disponivel)}</b></div>
      <div class="total"><span>O melhor para a loja</span><span class="pos">${brl(recomendado)}</span></div>
    </div>
    <div class="form-grid">
      <label class="field">Valor do saque<input name="valor" ${ATTR_DINHEIRO} value="${campoDinheiro(recomendado || '')}" required></label>
      <label class="field">Data<input name="data" type="date" value="${todayISO()}" required></label>
      <label class="field full">Descrição<input name="descricao" value="Saque de lucro"></label>
      <p class="hint full">Sai do caixa como "${CAT_SAQUE}" e é descontado do lucro ainda não sacado.</p>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Sacar</button></div>
  </form>`;
}

function salvarSaque(form) {
  const f = Object.fromEntries(new FormData(form));
  const valor = dinheiro(f.valor);
  if (!(valor > 0)) return toast('Digite um valor maior que zero.');
  if (!dataValida(f.data)) return;
  const s = situacaoCaixa(), p = planoCrescimento(s);
  if (valor > p.recomendado + 0.01) {
    const futuro = round2(valor * Math.pow(1 + p.cautela, 12));
    const partes = [`Este saque não é o melhor para a loja. O CFO recomenda ${p.recomendado > 0 ? 'no máximo ' + brl(p.recomendado) : 'não sacar agora'}.`,
      valor > s.disponivel + 0.01 ? `Ele passa do limite de ${brl(s.disponivel)}: você tiraria dinheiro que não é lucro livre.` : '',
      `O caixa livre cai para ${brl(s.livreReal - valor)}.${futuro > valor ? ` Na loja, esse dinheiro poderia virar cerca de ${brl(futuro)} em um ano (estimativa).` : ''}`, 'Sacar mesmo assim?'];
    if (!confirm(partes.filter(Boolean).join('\n\n'))) return;
  }
  state.caixa.push({ id: uid(), data: f.data, tipo: 'saida', categoria: CAT_SAQUE, descricao: f.descricao.trim() || 'Saque de lucro', valor });
  save(); closeModal(); rerender(); toast(`Saque de ${brl(valor)} registrado.`);
}

function formLancamento(pre = {}) {
  const tipo = pre.tipo || 'entrada';
  const cats = [...new Set([...(pre.categoria ? [pre.categoria] : []), ...CATEGORIAS_CAIXA[tipo]])];
  return `<form data-form="lancamento" data-id="${pre.id || ''}">
    <div class="form-grid">
      <label class="field">Tipo<select name="tipo"><option value="entrada">Entrada</option><option value="saida" ${tipo === 'saida' ? 'selected' : ''}>Saída</option></select></label>
      <label class="field">Categoria<select name="categoria">${cats.map(c => `<option>${esc(c)}</option>`).join('')}</select></label>
      <label class="field">Data<input name="data" type="date" value="${pre.data || todayISO()}" required></label>
      <label class="field">Valor<input name="valor" ${ATTR_DINHEIRO} value="${pre.valor ? campoDinheiro(pre.valor) : ''}" required></label>
      <label class="field full">Descrição<input name="descricao" value="${esc(pre.descricao || '')}" placeholder="Ex.: Caixa inicial, aluguel, sacola, adesivo…"></label>
      ${pre.dica ? `<p class="hint full">${pre.dica}</p>` : ''}
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">${pre.id ? 'Salvar' : 'Lançar'}</button></div>
  </form>`;
}

function salvarLancamento(form) {
  const f = Object.fromEntries(new FormData(form));
  const valor = dinheiro(f.valor);
  if (!(valor > 0)) return toast('Digite um valor maior que zero.');
  const id = form.dataset.id;
  if (!dataValida(f.data) || !confirmaRepetido(f.tipo, valor, f.data, id)) return;
  const dados = { data: f.data, tipo: f.tipo, categoria: f.categoria, descricao: f.descricao.trim(), valor };
  if (id) Object.assign(state.caixa.find(l => l.id === id), dados);
  else state.caixa.push({ id: uid(), ...dados });
  save(); closeModal(); rerender(); toast(id ? 'Lançamento atualizado.' : 'Lançamento registrado.');
}

/* ---------- Agente CFO ---------- */
// Um "diretor financeiro" por regras, sem IA (como o agente do WhatsApp):
// confere o caixa do sistema com o que existe de verdade no banco e na gaveta,
// acha lançamentos errados e diz o que fazer. Regras fixas porque conta de
// dinheiro não pode depender de palpite.
const CAT_AJUSTE = 'Ajuste de conferência';
const RECEBE_CREDITO = {
  hora: 'Na hora / antecipo',
  d30: 'Tudo em 30 dias',
  parcelado: 'Uma parcela por mês'
};

// Dinheiro de crédito que já está no caixa do sistema mas a maquininha ainda não depositou.
function cartaoAReceber() {
  const modo = state.config.creditoRecebe || 'hora';
  if (modo === 'hora') return 0;
  const hoje = todayISO();
  let total = 0;
  state.vendas.forEach(v => pagamentosDe(v).forEach(p => {
    if (p.forma !== 'credito' || !(p.liquido > 0)) return;
    if (modo === 'd30') { if (somaDias(v.data, 30) > hoje) total += p.liquido; return; }
    const n = Math.max(1, p.parcelas || 1);
    for (let i = 1; i <= n; i++) if (somaDias(v.data, 30 * i) > hoje) total += p.liquido / n;
  }));
  return round2(total);
}

// Quanto da venda entra no caixa: o que foi pago em dinheiro de verdade
// (sem o aparelho da troca e sem o sinal, que já entrou na compra).
const valorEsperadoVenda = v => round2(v.liquido - (v.troca ? v.troca.valor : 0) - (v.sinal || 0) - totalBoletos(v));
const lucroDaVenda = v => round2(v.liquido - v.custo - (v.brindes || 0));
const valorEsperadoCompra = a => round2(a.custo - (a.custoManutencao || 0));

function problemasCaixa() {
  const lista = [];
  const add = (grav, tipo, titulo, detalhe, valor, id, corrige = true) => lista.push({ grav, tipo, titulo, detalhe, valor, id, corrige });
  const porRef = {};
  // Boleto tem um lançamento por parcela com a mesma ref: a parcela entra na chave.
  // Conserto fica fora: o mesmo aparelho pode ir mais de uma vez para a manutenção.
  state.caixa.forEach(l => { if (l.ref && !l.ref.startsWith('manut:')) { const k = l.parcela ? l.ref + '#' + l.parcela : l.ref; (porRef[k] = porRef[k] || []).push(l); } });
  const vendas = new Set(state.vendas.map(v => v.id));
  const aparelhos = new Set(state.aparelhos.map(a => a.id));

  // Lançamento automático que sobrou de venda ou aparelho apagado.
  state.caixa.forEach(l => {
    if (!l.ref) return;
    const [tipo, id] = [l.ref.split(':')[0], l.ref.replace(/^[^:]+:/, '')];
    const existe = tipo === 'venda' || tipo === 'boleto' ? vendas.has(id) : aparelhos.has(id);
    if (!existe) add('erro', 'orfao', `Lançamento sem dono: ${l.descricao || l.categoria}`, `${fmtDate(l.data)} · ${l.tipo === 'entrada' ? '+' : '−'}${brl(l.valor)} — a ${tipo === 'venda' ? 'venda' : 'compra'} foi apagada, mas o dinheiro continuou no caixa.`, l.tipo === 'entrada' ? -l.valor : l.valor, l.id);
  });
  // Mesmo registro lançado duas vezes.
  Object.values(porRef).forEach(ls => ls.slice(1).forEach(l => add('erro', 'duplicado', `Lançado duas vezes: ${l.descricao || l.categoria}`, `${fmtDate(l.data)} · ${brl(l.valor)} aparece ${ls.length} vezes no caixa.`, l.tipo === 'entrada' ? -l.valor : l.valor, l.id)));

  state.vendas.forEach(v => {
    const esperado = valorEsperadoVenda(v);
    const l = (porRef['venda:' + v.id] || [])[0];
    if (!l && esperado > 0.01) add('aviso', 'venda-falta', `Venda fora do caixa: ${v.descricao}${v.cliente ? ' — ' + v.cliente : ''}`, `${fmtDate(v.data)} · ${brl(esperado)} que você recebeu não entrou no caixa.`, esperado, v.id);
    else if (l && Math.abs(l.valor - esperado) > 0.011) add('erro', 'venda-valor', `Valor errado da venda: ${v.descricao}`, `No caixa está ${brl(l.valor)}, mas a venda rendeu ${brl(esperado)}.`, round2(esperado - l.valor), l.id);
    if (Math.abs(v.lucro - lucroDaVenda(v)) > 0.011) add('erro', 'lucro', `Lucro errado na venda: ${v.descricao}`, `Está ${brl(v.lucro)}, mas a conta certa (recebido − custo − brindes) dá ${brl(lucroDaVenda(v))}. Não mexe no caixa.`, 0, v.id);
    const bolErrado = (v.boletos || []).filter(b => { const lb = (porRef[refBoleto(v) + '#' + b.n] || [])[0]; return b.pago ? !lb || Math.abs(lb.valor - b.valor) > 0.011 : !!lb; });
    if (bolErrado.length) add('erro', 'boleto', `Boleto não bate com o caixa: ${v.descricao}${v.cliente ? ' — ' + v.cliente : ''}`, `Parcela(s) ${bolErrado.map(b => b.n).join(', ')}: o que está marcado como recebido em Boletos está diferente do caixa.`,
      round2(bolErrado.reduce((s, b) => { const lb = (porRef[refBoleto(v) + '#' + b.n] || [])[0]; return s + (b.pago ? b.valor : 0) - (lb ? lb.valor : 0); }, 0)), v.id);
    const ap = state.aparelhos.find(a => a.id === v.aparelhoId);
    if (ap && ap.status !== 'vendido') add('erro', 'status', `Vendido, mas ainda no estoque: ${v.descricao}`, `Vendido em ${fmtDate(v.data)}. O estoque está contando um aparelho que já saiu.`, 0, ap.id);
  });
  state.aparelhos.forEach(a => {
    const ls = (porRef['sinal:' + a.id] || [])[0];
    if (a.sinal && (!ls || Math.abs(ls.valor - a.sinal.valor) > 0.011)) add('erro', 'sinal', `Sinal não bate com o caixa: ${nomeAparelho(a)}`, `O cliente adiantou ${brl(a.sinal.valor)}, mas no caixa está ${brl(ls ? ls.valor : 0)}.`, round2(a.sinal.valor - (ls ? ls.valor : 0)), a.id);
    const l = (porRef['compra:' + a.id] || [])[0];
    if (!l) {
      if (a.origem !== 'troca' && a.custo > 0) add('info', 'compra-falta', `Compra que não saiu do caixa: ${nomeAparelho(a)}`, `${fmtDate(a.dataCompra)} · ${brl(valorEsperadoCompra(a))}. Se você pagou com dinheiro da loja, lance a saída.`, -valorEsperadoCompra(a), a.id);
      return;
    }
    const esperado = valorEsperadoCompra(a);
    if (Math.abs(l.valor - esperado) > 0.01) add('erro', 'compra-valor', `Valor errado da compra: ${nomeAparelho(a)}`, `No caixa está ${brl(l.valor)}, mas o aparelho custou ${brl(esperado)}.`, round2(l.valor - esperado), l.id);
  });

  const hoje = todayISO();
  state.caixa.filter(l => l.data > hoje).forEach(l => add('aviso', 'futuro', `Lançamento com data no futuro: ${l.descricao || l.categoria}`, `Marcado para ${fmtDate(l.data)} (${brl(l.valor)}). Já entra no saldo de hoje — confira a data.`, 0, l.id, false));

  const ordem = { erro: 0, aviso: 1, info: 2 };
  return lista.sort((a, b) => ordem[a.grav] - ordem[b.grav]);
}

function corrigirProblema(p) {
  const l = p.id && state.caixa.find(x => x.id === p.id);
  if (p.tipo === 'lucro') { const v = state.vendas.find(x => x.id === p.id); v.lucro = lucroDaVenda(v); return; }
  if (p.tipo === 'boleto') return sincronizarBoletos(state.vendas.find(x => x.id === p.id));
  if (p.tipo === 'sinal') return sincronizarSinal(state.aparelhos.find(x => x.id === p.id));
  if (p.tipo === 'status') { state.aparelhos.find(x => x.id === p.id).status = 'vendido'; return; }
  if (p.tipo === 'orfao' || p.tipo === 'duplicado') state.caixa = state.caixa.filter(x => x.id !== p.id);
  else if (p.tipo === 'venda-valor' && l) l.valor = valorEsperadoVenda(state.vendas.find(v => 'venda:' + v.id === l.ref));
  else if (p.tipo === 'compra-valor' && l) l.valor = valorEsperadoCompra(state.aparelhos.find(a => 'compra:' + a.id === l.ref));
  else if (p.tipo === 'venda-falta') {
    const v = state.vendas.find(x => x.id === p.id);
    state.caixa.push({ id: uid(), data: v.data, tipo: 'entrada', categoria: 'Venda', descricao: 'Venda ' + v.descricao + (v.cliente ? ' — ' + v.cliente : ''), valor: valorEsperadoVenda(v), ref: 'venda:' + v.id });
  } else if (p.tipo === 'compra-falta') {
    const a = state.aparelhos.find(x => x.id === p.id);
    state.caixa.push({ id: uid(), data: a.dataCompra, tipo: 'saida', categoria: 'Compra de aparelho', descricao: 'Compra ' + nomeAparelho(a), valor: valorEsperadoCompra(a), ref: 'compra:' + a.id });
  }
}

function conferencia() {
  const saldo = round2(saldoCaixa());
  const boletos = round2(state.vendas.reduce((s, v) => s + (v.boletos || []).reduce((t, b) => t + (b.pago ? 0 : b.valor), 0), 0));
  const cartao = cartaoAReceber();
  // Boleto não pago já não está no saldo (só entra quando cai); só o cartão falta descontar.
  const esperado = round2(saldo - cartao);
  const informou = ui.cfoBanco !== '' || ui.cfoGaveta !== '';
  const real = round2(dinheiro(ui.cfoBanco) + dinheiro(ui.cfoGaveta));
  return { saldo, boletos, cartao, esperado, informou, real, diferenca: round2(real - esperado) };
}

// O parecer: o que um diretor financeiro falaria olhando os números.
function parecerCFO(probs) {
  const s = situacaoCaixa();
  const hoje = todayISO();
  const itens = [];
  const meses = [0, 1, 2].map(i => monthOf(somaDias(hoje.slice(0, 8) + '01', -1 - 31 * i)));
  const custoFixo = round2(meses.reduce((t, m) => t + state.caixa.filter(l => l.tipo === 'saida' && monthOf(l.data) === m && (l.categoria === 'Despesa' || l.categoria === 'Insumos')).reduce((x, l) => x + l.valor, 0), 0) / 3);
  let nota = 100;
  const erros = probs.filter(p => p.grav === 'erro').length, avisos = probs.filter(p => p.grav === 'aviso').length;
  nota -= Math.min(40, erros * 10 + avisos * 4);

  if (probs.length) itens.push({ ic: '🧹', cls: erros ? 'neg' : 'alerta', txt: `<b>${probs.length} coisa(s) no caixa precisam de atenção.</b> Enquanto isso não for arrumado, o saldo do sistema não vai bater com o banco.` });
  else itens.push({ ic: '✅', cls: 'pos', txt: '<b>Nenhum erro nos lançamentos.</b> Se ainda não bate com o banco, falta lançar alguma despesa ou entrada que não passou pelo sistema.' });

  if (custoFixo > 0) {
    const livre = round2(s.livre - cartaoAReceber());
    const folego = livre / custoFixo;
    if (folego < 1) nota -= 20;
    else if (folego < 3) nota -= 8;
    itens.push({ ic: '⛽', cls: folego < 1 ? 'neg' : folego < 3 ? 'alerta' : 'pos', txt: `<b>Fôlego de ${folego < 0 ? 0 : folego.toFixed(1).replace('.', ',')} mês(es).</b> Suas despesas fixas são em média ${brl(custoFixo)}/mês e você tem ${brl(livre)} livre. ${folego < 3 ? 'O ideal é ter pelo menos 3 meses guardados.' : 'Boa reserva.'}` });
  }
  const parados = emEstoque().filter(a => daysBetween(a.dataCompra) > (state.config.diasAlerta || 30));
  const valorParado = parados.reduce((t, a) => t + a.custo, 0);
  if (parados.length) {
    if (s.estoque && valorParado / s.estoque > 0.4) nota -= 10;
    itens.push({ ic: '🐢', cls: 'alerta', txt: `<b>${brl(valorParado)} parado</b> em ${parados.length} aparelho(s) há mais de ${state.config.diasAlerta || 30} dias. Dinheiro parado não gira: vale baixar o preço ou anunciar em mais canais.` });
  }
  if (s.semReinvestir < 0) {
    nota -= 15;
    const porRetirada = Math.min(s.sacado, -s.semReinvestir);
    itens.push(porRetirada > 0
      ? { ic: '🚨', cls: 'neg', txt: `<b>Você tirou ${brl(porRetirada)} a mais do que a loja lucrou.</b> Essas retiradas estão saindo do capital de giro, não do lucro.` }
      : { ic: '🚨', cls: 'neg', txt: `<b>As despesas já passaram o lucro das vendas em ${brl(-s.semReinvestir)}.</b> No acumulado a loja está no prejuízo: corte despesa ou aumente a margem.` });
  }
  else if (s.lucroASacar < -0.01) itens.push({ ic: '🏪', cls: 'alerta', txt: `<b>Você já sacou ${brl(-s.lucroASacar)} da parte que era para ficar na loja</b> (${s.pctReinv}% do lucro). Segure os próximos saques até o lucro repor.` });
  const r = resumoMes(monthOf(hoje)), ra = resumoMes(meses[0]);
  if (ra.lucroLiquido || r.lucroLiquido) {
    const d = r.lucroLiquido - ra.lucroLiquido;
    itens.push({ ic: d >= 0 ? '📈' : '📉', cls: d >= 0 ? 'pos' : 'alerta', txt: `<b>Lucro líquido do mês: ${brl(r.lucroLiquido)}</b> — ${d >= 0 ? 'acima' : 'abaixo'} do mês passado em ${brl(Math.abs(d))}.` });
  }
  const ultima = (state.config.conciliacoes || []).at(-1);
  if (!ultima) { nota -= 10; itens.push({ ic: '🏦', cls: 'alerta', txt: '<b>Você nunca conferiu o caixa com o banco aqui.</b> Faça a conferência abaixo: é o único jeito de saber se o sistema está certo.' }); }
  else {
    const dias = daysBetween(ultima.data);
    if (Math.abs(ultima.diferenca) > 1) nota -= 10;
    if (dias > 7) { nota -= 5; itens.push({ ic: '🗓️', cls: 'alerta', txt: `<b>Última conferência foi há ${dias} dias.</b> Um CFO confere toda semana: diferença pequena é fácil de achar, diferença de um mês inteiro não.` }); }
  }
  return { nota: Math.max(0, Math.min(100, Math.round(nota))), itens };
}

// Custo médio dos últimos aparelhos comprados: quanto a loja precisa ter para repor o estoque.
function custoMedioCompra() {
  const ultimos = [...state.aparelhos].sort((a, b) => (b.dataCompra || '').localeCompare(a.dataCompra || '')).slice(0, 5);
  return ultimos.length ? round2(ultimos.reduce((t, a) => t + a.custo, 0) / ultimos.length) : 0;
}

// Quanto o dono pode sacar, deixando sempre uma parte do lucro na loja.
// Antes de liberar o saque: o que a loja tem hoje e como fica depois de sacar.
function checagemSaque(s) {
  const estoqueQtd = emEstoque().length;
  const receber = round2(s.boletos + s.cartao);
  const caixa = s.livreReal;
  const total = round2(caixa + s.estoque + receber);
  const depois = round2(caixa - s.disponivel);
  const custoMedio = custoMedioCompra();
  const FONTE = {
    digitado: 'saldo que você digitou na conferência',
    conferencia: `pela conferência de ${fmtDate(s.real.data || todayISO())}`,
    'conferencia-ok': `sistema, conferido em ${fmtDate(s.real.data || todayISO())}`,
    sistema: 'pelo sistema — ainda não conferido com o banco'
  };
  const item = (ic, rot, val, sub) => `<div class="cfo-chk-item"><span>${ic}</span><div><small>${rot}</small><b>${brl(val)}</b><em>${sub}</em></div></div>`;
  return `<div class="cfo-chk">
    <div class="cfo-chk-head"><b>Dá mesmo para tirar?</b><span>atualiza sozinho a cada venda, compra ou lançamento</span></div>
    <div class="cfo-chk-grade">
      ${item('🏦', 'Caixa livre', caixa, FONTE[s.real.fonte] + (s.sinais ? ` · sem ${brl(s.sinais)} de sinais` : ''))}
      ${item('📦', 'Estoque a custo', s.estoque, `${estoqueQtd} aparelho(s)`)}
      ${item('⏳', 'A receber', receber, 'boletos e cartão que ainda não caíram')}
      ${item('🏪', 'A loja vale', total, 'caixa + estoque + a receber')}
    </div>
    ${Math.abs(s.semLancamento) > 0.01 ? `<p class="cfo-chk-aviso ruim">⚠️ ${brl(Math.abs(s.semLancamento))} ${s.semLancamento > 0 ? 'saíram do caixa sem lançamento' : 'entraram no caixa sem lançamento'}. ${s.semLancamento > 0 ? 'Por enquanto tirei esse valor do lucro' : 'Não conto como lucro até saber de onde veio'}. Se quer esquecer o passado e começar daqui, acerte o caixa: ele fica igual ao banco (${brl(s.real.valor)}) e a diferença sai da conta do saque.</p>
    ${s.real.fonte === 'digitado' ? `<button class="btn primary sm cfo-chk-btn" data-action="cfo-ajuste">✔ Acertar caixa com o banco</button>` : ''}` : ''}
    ${s.real.fonte === 'sistema' || s.real.fonte === 'conferencia' ? `<p class="cfo-chk-aviso">💡 ${s.real.fonte === 'sistema' ? 'Esse caixa é o do sistema.' : 'Usei a última conferência.'} Para ter certeza, <a href="#cfo-conferir" data-action="cfo-ir-conferir">digite o saldo do banco de hoje</a> — o valor do saque se recalcula na hora.</p>` : ''}
    ${s.disponivel > 0 ? `<div class="cfo-chk-depois">Depois de sacar ${brl(s.disponivel)}, a loja fica com <b>${brl(depois)}</b> no caixa e <b>${brl(s.estoque)}</b> em aparelhos.${custoMedio ? (depois >= custoMedio ? ` <span class="pos">Ainda dá para comprar um aparelho (custo médio ${brl(custoMedio)}).</span>` : ` <span class="neg">Fica abaixo do custo médio de um aparelho (${brl(custoMedio)}): talvez seja melhor sacar menos.</span>`) : ''}</div>` : ''}
  </div>`;
}

// Plano para viver da loja. O limite de saque diz quanto dá para tirar; aqui o
// CFO diz quanto vale a pena tirar, conforme o objetivo e a fase da loja.
const PARTE_SALARIO = 0.7; // vivendo da loja, 30% do lucro continua nela
function planoCrescimento(s) {
  const hoje = todayISO(), ini = somaDias(hoje, -90);
  const primeira = state.vendas.map(v => v.data).sort()[0];
  const vendas = state.vendas.filter(v => v.data >= ini && v.data <= hoje);
  const meses = primeira ? Math.max(1, daysBetween(primeira > ini ? primeira : ini) / 30) : 1;
  const lucroMes = round2(vendas.reduce((t, v) => t + v.lucro, 0) / meses - gastoMensal());
  const capital = round2(s.livreReal + s.estoque + s.boletos + s.cartao);
  const taxa = capital > 0 && lucroMes > 0 ? lucroMes / capital : 0;
  const cautela = taxa / 2; // o começo costuma ser mais rápido do que dá para manter
  const salario = Number(state.config.cfoSalario) > 0 ? Number(state.config.cfoSalario) : 0;
  const lucroPreciso = salario ? round2(salario / PARTE_SALARIO) : 0;
  const colchao = round2(3 * (salario + gastoMensal()));
  const cobre = lucroPreciso ? Math.max(0, lucroMes / lucroPreciso) : 0;
  const fase = !salario || cobre < 0.5 ? 1 : cobre >= 1 && s.livreReal >= colchao ? 3 : 2;
  // Meses guardando todo o lucro até o capital render o que você precisa.
  const prazo = t => !(t > 0) || !lucroPreciso ? null : Math.max(0, Math.ceil(Math.log(lucroPreciso / t / capital) / Math.log(1 + t)));
  // O CFO trabalha para a loja: só recomenda o que sobra depois da reserva e do
  // dinheiro para repor um aparelho, descontando o que já saiu neste mês.
  const protegido = round2(s.reserva + custoMedioCompra());
  const sacadoMes = state.caixa.reduce((t, l) => t + (l.tipo === 'saida' && l.categoria === CAT_SAQUE && monthOf(l.data) === monthOf(hoje) ? l.valor : 0), 0);
  const teto = fase === 1 ? 0 : (fase === 2 ? Math.max(0, lucroMes) * 0.2 : salario) - sacadoMes;
  const recomendado = round2(Math.max(0, Math.min(s.disponivel, teto, s.livreReal - protegido)));
  const em12 = guarda => round2(capital * Math.pow(1 + cautela * guarda, 12));
  return { lucroMes, capital, taxa, cautela, salario, lucroPreciso, colchao, cobre, fase, protegido, sacadoMes, recomendado, em12,
    rapido: prazo(taxa), lento: prazo(cautela), poucoDado: state.vendas.length < 20 || meses < 3 };
}

function cardPlanoCFO() {
  const s = situacaoCaixa(), p = planoCrescimento(s);
  const tempo = n => n >= 24 ? `${(n / 12).toFixed(1).replace('.', ',').replace(',0', '')} anos` : n === 1 ? '1 mês' : `${n} meses`;
  const titulo = p.recomendado > 0 ? `Pode tirar ${brl(p.recomendado)}` : 'Não saque agora';
  const porque = p.fase === 1 ? 'O melhor para a loja é guardar todo o lucro e comprar aparelho. Ela ainda está formando o caixa.'
    : p.recomendado <= 0 ? (p.sacadoMes > 0 && s.livreReal > p.protegido ? `Você já tirou ${brl(p.sacadoMes)} neste mês. Para a loja, chega até o mês que vem.` : `A loja precisa manter ${brl(p.protegido)} no caixa: a reserva mais o custo de um aparelho. Primeiro ela, depois o saque.`)
    : p.fase === 2 ? 'Este valor não faz falta para a loja: a reserva e a próxima compra estão garantidas. O resto do lucro continua nela.'
    : 'A loja paga este valor sem mexer na reserva nem na próxima compra, e ainda sobra lucro para crescer.';
  const FASES = [['Construir', 'Não sacar. Todo lucro vira aparelho'], ['Transição', 'Até 20% do lucro do mês, se sobrar'], ['Viver da loja', 'Salário fixo, sem mexer na reserva']];
  const cen = [['Guardando tudo', 1], ['Tirando metade do lucro', .5], ['Tirando todo o lucro', 0]].map(([n, g]) => [n, p.em12(g)]);
  const custoSaque = s.disponivel > 0 && p.cautela > 0 ? round2(s.disponivel * Math.pow(1 + p.cautela, 12)) : 0;
  return `<section class="card pl">
    <div class="pl-topo">
      <div>
        <div class="cx-rot">O melhor para a loja</div>
        <h3 class="${p.recomendado > 0 ? 'pos' : ''}">${titulo}</h3>
        <p>${porque}</p>
      </div>
    </div>

    <ol class="pl-fases">${FASES.map(([n, t], i) => `<li class="${i + 1 < p.fase ? 'feita' : i + 1 === p.fase ? 'atual' : ''}" ${i + 1 === p.fase ? 'aria-current="step"' : ''}><b>${i + 1}. ${n}</b><span>${t}</span>${i + 1 === p.fase ? '<em>Você está aqui</em>' : ''}</li>`).join('')}</ol>

    <div class="pl-grade">
      <div>
        <h4>Quanto falta para viver da loja</h4>
        <label class="field">Quanto você precisa tirar por mês?<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-action="cfo-politica" data-v="cfoSalario" value="${p.salario ? campoDinheiro(p.salario) : ''}"></div></label>
        ${!p.salario ? '<p class="dir-fala">Coloque suas contas de casa somadas. Com isso eu calculo quanto a loja precisa lucrar e em quanto tempo dá para chegar lá.</p>' : `
        <div class="dir-meta"><b>${brl(p.lucroMes)}</b><span>de ${brl(p.lucroPreciso)} de lucro por mês</span></div>
        <div class="dir-trilho"><i style="width:${Math.min(100, p.cobre * 100)}%"></i></div>
        <p class="dir-fala">${p.cobre >= 1
          ? (p.fase === 3 ? 'A loja já lucra o suficiente e tem a segurança necessária.' : `O lucro já chega. Falta a segurança: ${brl(p.colchao)} no caixa, três meses das suas contas e das despesas da loja.`)
          : p.lento == null ? 'A loja ainda não tem lucro mensal para eu projetar um prazo.'
          : `Guardando todo o lucro, a estimativa é de <b>${p.rapido === p.lento ? tempo(p.lento) : `${tempo(p.rapido)} a ${tempo(p.lento)}`}</b>. O prazo menor supõe manter o ritmo atual; o maior, metade dele.`}</p>
        <p class="hint">A meta é ${brl(p.lucroPreciso)} porque 30% do lucro continua na loja, mesmo quando você viver dela.</p>`}
      </div>
      <div>
        <h4>O tamanho da loja em 12 meses</h4>
        ${p.cautela > 0 ? `${cen.map(([n, v], i) => `<div class="pl-cen ${i ? '' : 'melhor'}"><span>${n}</span><b>${brl(Math.round(v))}</b><div><i style="width:${v / cen[0][1] * 100}%"></i></div></div>`).join('')}
        <p class="dir-fala">Hoje a loja vale ${brl(p.capital)}.${custoSaque ? ` Os ${brl(s.disponivel)} que você sacaria agora poderiam virar cerca de <b>${brl(Math.round(custoSaque))}</b> em um ano.` : ''}</p>
        <p class="hint">Usei metade do ritmo de lucro atual, por segurança.${p.poucoDado ? ` Ainda é uma estimativa fraca: são só ${state.vendas.length} venda(s). Ela melhora a cada mês.` : ''}</p>` : '<p class="dir-fala">Aparece aqui quando a loja tiver lucro.</p>'}
      </div>
    </div>
  </section>`;
}

function cardSaqueCFO() {
  const s = situacaoCaixa();
  const preso = round2(Math.max(0, s.lucroASacar - s.disponivel));
  const usado = s.parteDono > 0 ? Math.min(100, (s.sacado / s.parteDono) * 100) : 0;
  const passo = (rot, val, cls = '', op = '') => `<div class="cx-passo">${op ? `<span class="cx-op">${op}</span>` : ''}<div><div class="cx-rot">${rot}</div><div class="cx-val ${cls}">${val}</div></div></div>`;
  const fala = s.lucroTotal <= 0 ? 'A loja ainda não tem lucro acumulado. Por enquanto, não saque: todo dinheiro precisa girar.'
    : s.lucroASacar < -0.01 ? `Você já sacou ${brl(-s.lucroASacar)} além da sua parte. Espere novas vendas antes do próximo saque.`
    : s.livreReal <= s.reserva ? `O caixa livre (${brl(s.livreReal)}) não passa da reserva mínima de ${brl(s.reserva)}. Espere entrar dinheiro para sacar.`
    : s.disponivel <= 0 ? 'Sua parte do lucro está toda em estoque ou a receber, não no caixa. Assim que vender, o saque libera.'
    : `É o máximo que dá para tirar sem mexer nos ${brl(s.reinvestir)} que ficam na loja para comprar aparelhos.`;
  return `<section class="card cfo-saque">
    <div class="card-head"><div><h3>Limite de saque</h3><p>O máximo possível, não o melhor para a loja: ${100 - s.pctReinv}% do lucro é seu, ${s.pctReinv}% fica na loja</p></div></div>
    <div class="cfo-saque-topo">
      <div class="cfo-saque-valor">
        <div class="cx-rot">Limite hoje</div>
        <div class="cfo-saque-grande">${brl(s.disponivel)}</div>
        <p>${fala}</p>
        <button class="btn" data-action="sacar-lucro" ${s.disponivel > 0 ? '' : 'disabled'}>Sacar lucro</button>
      </div>
      <div class="cfo-saque-pct">
        <div class="sm-rot">Quanto do lucro reinvestir na loja</div>
        <div class="tabs sk-seg sm-chips">${[50, 60, 70, 80, 90, 100].map(v => `<button class="${s.pctReinv === v ? 'on' : ''}" data-action="cfo-reinveste" data-v="${v}">${v}%</button>`).join('')}</div>
        <div class="cfo-saque-divisao"><i style="width:${100 - s.pctReinv}%"></i></div>
        <div class="cfo-saque-leg"><span><i class="voce"></i>Você ${brl(Math.max(0, s.parteDono))}</span><span><i class="loja"></i>Loja ${brl(s.reinvestir)}</span></div>
      </div>
    </div>
    <div class="cx-fluxo cfo-saque-fluxo">
      ${s.semLancamento > 0.01 ? passo('Lucro das vendas − despesas', brl(s.lucroContabil), 'pos') + passo('Sumiu sem lançamento', brl(s.semLancamento), 'neg', '−') : passo('Lucro da loja', brl(s.lucroTotal), s.lucroTotal >= 0 ? 'pos' : 'neg')}
      ${passo(`Fica na loja (${s.pctReinv}%)`, brl(s.reinvestir), '', '−')}
      ${passo('Já sacado', brl(s.sacado), '', '−')}
      ${passo('Sua parte livre', brl(s.lucroASacar), s.lucroASacar >= 0 ? 'pos' : 'neg', '=')}
    </div>
    <div class="cx-progresso" title="quanto da sua parte você já sacou"><i style="width:${usado}%"></i></div>
    ${checagemSaque(s)}
    ${preso ? `<p class="hint cx-aviso">ℹ️ ${brl(preso)} da sua parte ainda não pode sair: está em estoque, a receber ou na reserva mínima de ${brl(s.reserva)}. Libera conforme entrar dinheiro.</p>` : ''}
  </section>`;
}

/* ---------- CFO: direção financeira ---------- */
// As regras da casa. O CFO usa as mesmas para aprovar compra, liberar saque e
// cobrar meta; o lojista muda na própria tela.
function politicaCFO() {
  const num = (v, padrao) => v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0 ? padrao : Number(v);
  const mes = monthOf(todayISO());
  const anteriores = [1, 2, 3].map(i => resumoMes(somaMeses(mes + '-01', -i).slice(0, 7)).lucroLiquido);
  const sugerida = Math.max(500, Math.ceil(Math.max(0, ...anteriores) * 1.1 / 100) * 100);
  return {
    margem: Math.min(90, num(state.config.cfoMargem, 10)),
    reserva: num(state.config.cfoReserva, 1000),
    meta: num(state.config.cfoMeta, 0) || sugerida,
    metaSugerida: !num(state.config.cfoMeta, 0)
  };
}

// Média de despesas e insumos por mês, só nos meses em que a loja já existia.
function gastoMensal() {
  const hoje = todayISO();
  const ini = somaDias(hoje, -90);
  const primeiro = state.caixa.map(l => l.data).sort()[0];
  if (!primeiro) return 0;
  const total = state.caixa.filter(l => l.tipo === 'saida' && (l.categoria === 'Despesa' || l.categoria === 'Insumos') && l.data >= ini && l.data <= hoje).reduce((t, l) => t + l.valor, 0);
  return round2(total / Math.max(1, daysBetween(primeiro > ini ? primeiro : ini) / 30));
}

// Caixa daqui a 30 dias, contando só o que já está combinado. Boleto atrasado
// fica de fora: enquanto não cair, não é dinheiro.
function previsaoCaixa(s) {
  const hoje = todayISO(), fimJanela = somaDias(hoje, 30);
  const linhas = [];
  parcelasBoleto().filter(x => !x.b.pago && x.b.vencimento >= hoje && x.b.vencimento <= fimJanela)
    .sort((a, b) => a.b.vencimento.localeCompare(b.b.vencimento))
    .forEach(({ v, b }) => linhas.push({ txt: `Boleto ${v.cliente || v.descricao} (${fmtDate(b.vencimento).slice(0, 5)})`, valor: b.valor }));
  const modo = state.config.creditoRecebe || 'hora';
  let cartao = 0;
  if (modo !== 'hora') state.vendas.forEach(v => pagamentosDe(v).forEach(p => {
    if (p.forma !== 'credito' || !(p.liquido > 0)) return;
    const n = modo === 'd30' ? 1 : Math.max(1, p.parcelas || 1);
    for (let i = 1; i <= n; i++) { const d = somaDias(v.data, 30 * i); if (d > hoje && d <= fimJanela) cartao += p.liquido / n; }
  }));
  if (cartao > 0) linhas.push({ txt: 'Cartão a cair', valor: round2(cartao) });
  emEstoque().filter(a => a.manutencao?.orcado > 0).forEach(a => linhas.push({ txt: `Conserto ${nomeAparelho(a)}`, valor: -a.manutencao.orcado }));
  const fixo = gastoMensal();
  if (fixo > 0) linhas.push({ txt: 'Despesas (média do mês)', valor: -fixo });
  return { linhas, fim: round2(s.livreReal + linhas.reduce((t, l) => t + l.valor, 0)) };
}

// Resultado de cada modelo já vendido e o teto de compra que respeita a margem.
function desempenhoModelos(margem) {
  const grupos = {};
  state.vendas.forEach(v => {
    const a = state.aparelhos.find(x => x.id === v.aparelhoId);
    const nome = a?.modelo || v.descricao;
    const g = grupos[nome] || (grupos[nome] = { nome, qtd: 0, lucro: 0, preco: 0, dias: 0, comDias: 0 });
    g.qtd++; g.lucro += v.lucro; g.preco += v.preco;
    if (a?.dataCompra) { g.dias += daysBetween(a.dataCompra, v.data); g.comDias++; }
  });
  return Object.values(grupos).map(g => {
    const m = g.preco ? (g.lucro / g.preco) * 100 : 0;
    const precoMedio = round2(g.preco / g.qtd);
    return { ...g, lucro: round2(g.lucro), margem: m, precoMedio, dias: g.comDias ? Math.round(g.dias / g.comDias) : null,
      teto: Math.floor(precoMedio * (1 - margem / 100)), veredito: g.lucro < 0 ? 'evite' : m >= margem ? 'compre' : 'negocie' };
  }).sort((a, b) => b.margem - a.margem);
}

// "Posso comprar?": aprova, pede cautela ou barra, sempre com o motivo.
function avaliarCompra(s, pol, modelos) {
  const custo = dinheiro(ui.cfoCompraCusto);
  if (!(custo > 0)) return null;
  const hist = modelos.find(m => m.nome === ui.cfoCompraModelo);
  const digitou = dinheiro(ui.cfoCompraVenda) > 0;
  const venda = digitou ? dinheiro(ui.cfoCompraVenda) : hist?.precoMedio || 0;
  const depois = round2(s.livreReal - custo);
  const motivos = [];
  let nivel = 0;
  const add = (n, txt) => { nivel = Math.max(nivel, n); motivos.push({ n, txt }); };
  if (depois < 0) add(2, `Não tem caixa: faltam ${brl(-depois)}.`);
  else if (depois < pol.reserva) add(1, `O caixa cai para ${brl(depois)}, abaixo da reserva de ${brl(pol.reserva)}.`);
  else add(0, `Cabe no caixa: sobram ${brl(depois)}, acima da reserva.`);
  let teto = null, lucro = null, m = null;
  if (venda > 0) {
    lucro = round2(venda - custo); m = (lucro / venda) * 100;
    teto = Math.floor(venda * (1 - pol.margem / 100));
    if (lucro <= 0) add(2, `Não dá lucro vendendo a ${brl(venda)}.`);
    else if (m < pol.margem) add(2, `Lucro de ${brl(lucro)}, margem de ${pct(m)}: abaixo do mínimo de ${pct(pol.margem)}.`);
    else add(0, `Lucro previsto de ${brl(lucro)}, margem de ${pct(m)}.`);
  } else add(1, 'Informe por quanto pretende vender para eu calcular a margem.');
  if (hist && digitou && venda > hist.precoMedio * 1.05) add(1, `Você vendeu esse modelo por ${brl(hist.precoMedio)} em média. Contar com ${brl(venda)} é otimista.`);
  if (hist?.veredito === 'evite') add(1, 'Esse modelo já deu prejuízo na sua loja.');
  if (depois >= 0 && s.livreReal > 0 && custo / s.livreReal > 0.7) add(1, `Coloca ${pct(Math.round((custo / s.livreReal) * 100))} do caixa em um aparelho só. Se demorar a vender, a loja trava.`);
  return { nivel, motivos, teto, lucro, margem: m, depois };
}

// As decisões do dia, da mais urgente para a menos urgente.
function planoCFO(s, pol, prev, modelos, probs) {
  const hoje = todayISO();
  const itens = [];
  const add = (peso, cls, ic, titulo, txt, rotulo, attrs) => itens.push({ peso, cls, ic, titulo, txt, rotulo, attrs });
  const ir = rota => `href="#${rota}"`;
  const conferir = 'href="#cfo-conferir" data-action="cfo-ir-conferir"';

  const atrasados = parcelasBoleto().filter(x => !x.b.pago && x.b.vencimento < hoje);
  if (atrasados.length) add(100, 'ruim', '⏰', `Cobre ${brl(atrasados.reduce((t, x) => t + x.b.valor, 0))} em atraso`, `${atrasados.length} parcela(s) vencida(s). Quanto mais tempo passa, mais difícil receber.`, 'Ver boletos', ir('boletos'));
  if (s.semReinvestir < 0) add(95, 'ruim', '🚨', 'Pare os saques', `Entre despesas e retiradas, já saiu ${brl(-s.semReinvestir)} a mais do que a loja lucrou. Isso é capital da loja.`, 'Ver caixa', ir('caixa'));
  else if (s.lucroASacar < -0.01) add(70, 'alerta', '🏪', 'Segure os próximos saques', `Você já tirou ${brl(-s.lucroASacar)} da parte que era para ficar na loja.`, 'Ver caixa', ir('caixa'));
  if (s.livreReal < pol.reserva) add(90, 'ruim', '🛑', 'Não compre nem saque agora', `Caixa livre de ${brl(s.livreReal)}, abaixo da reserva de ${brl(pol.reserva)}. Venda o que está em estoque primeiro.`, 'Ver estoque', ir('estoque'));
  else if (prev.fim < pol.reserva) add(85, 'alerta', '🌧️', 'O caixa vai apertar em 30 dias', `Com o que já está combinado, ele chega a ${brl(prev.fim)}. Evite compra grande até entrar dinheiro.`);

  const graves = probs.filter(x => x.grav !== 'info').length;
  if (graves) add(80, 'alerta', '🧹', `Arrume ${graves} lançamento(s)`, 'Com lançamento errado, qualquer decisão sai errada.', 'Ver o que achei', 'href="#cfo-achei" data-action="cfo-ir-achei"');
  const ultima = (state.config.conciliacoes || []).at(-1);
  if (Math.abs(s.semLancamento) > 1) add(78, 'alerta', '⚖️', `Explique a diferença de ${brl(Math.abs(s.semLancamento))}`, s.semLancamento > 0 ? 'Saiu do banco sem lançamento. Procure no extrato e lance, ou acerte o caixa.' : 'Tem dinheiro a mais no banco. Até saber de onde veio, não conto como lucro.', 'Conferir', conferir);
  else if (!ultima || daysBetween(ultima.data) > 7) add(60, 'alerta', '🏦', 'Confira o caixa com o banco', ultima ? `A última conferência foi há ${daysBetween(ultima.data)} dias. O certo é toda semana.` : 'Ainda não houve conferência. Sem ela, decido em cima de um número que pode estar errado.', 'Conferir', conferir);

  emEstoque().filter(a => a.manutencao?.previsao && a.manutencao.previsao < hoje).forEach(a => add(65, 'alerta', '🔧', `Cobre o conserto do ${esc(nomeAparelho(a))}`, `Era para voltar em ${fmtDate(a.manutencao.previsao)}. Parado no conserto, ele não vende: são ${brl(a.custo)} travados.`, 'Ver estoque', ir('estoque')));
  emEstoque().filter(a => !a.manutencao && !a.sinal && daysBetween(a.dataCompra) > (state.config.diasAlerta || 30)).sort((a, b) => b.custo - a.custo).slice(0, 2).forEach(a => {
    const minimo = Math.ceil(a.custo / (1 - pol.margem / 100));
    add(55, 'alerta', '🐢', `Gire o ${esc(nomeAparelho(a))}`, `Parado há ${daysBetween(a.dataCompra)} dias. ${a.precoVenda > minimo ? `Dá para baixar até ${brl(minimo)} e ainda manter ${pct(pol.margem)} de margem.` : `Já está no preço mínimo (${brl(minimo)}). Anuncie em mais canais.`}`, 'Ver estoque', ir('estoque'));
  });

  const ruim = [...modelos].reverse().find(m => m.veredito !== 'compre');
  if (ruim) add(45, ruim.veredito === 'evite' ? 'ruim' : 'alerta', '✋', `Pague menos no ${esc(ruim.nome)}`, `${ruim.lucro < 0 ? `Já perdeu ${brl(-ruim.lucro)}` : `Margem de só ${pct(ruim.margem)}`} em ${ruim.qtd} venda(s). Pelo preço que você vende, o teto de compra é ${brl(ruim.teto)}.`);
  const bom = modelos.find(m => m.veredito === 'compre');
  const paraComprar = round2(s.livreReal - pol.reserva);
  if (bom && paraComprar >= bom.teto && prev.fim >= pol.reserva) add(40, 'ok', '🎯', `Invista no ${esc(bom.nome)}`, `É o seu melhor modelo: ${pct(bom.margem)} de margem em ${bom.qtd} venda(s). Você tem ${brl(paraComprar)} para comprar sem mexer na reserva. Pague até ${brl(bom.teto)}.`);
  return itens.sort((a, b) => b.peso - a.peso);
}

// Blocos de cada aba do CFO: visão geral, compras e regras.
function blocosDirecaoCFO(s, pol, prev, modelos, plano) {
  const hoje = todayISO();
  const r = resumoMes(monthOf(hoje));
  const falta = round2(Math.max(0, pol.meta - r.lucroLiquido));
  const progresso = Math.max(0, Math.min(100, (r.lucroLiquido / pol.meta) * 100));
  const [ano, m] = hoje.split('-').map(Number);
  const diasRestantes = new Date(ano, m, 0).getDate() - Number(hoje.slice(8));
  const lucroMedio = state.vendas.length ? state.vendas.reduce((t, v) => t + v.lucro, 0) / state.vendas.length : 0;
  const vendasFaltam = lucroMedio > 0 ? Math.ceil(falta / lucroMedio) : 0;
  const av = avaliarCompra(s, pol, modelos);
  const VER = [['ok', 'Aprovado', '✓'], ['alerta', 'Só com cautela', '!'], ['ruim', 'Não compre assim', '✕']];
  const MOD = { compre: ['sk-green', 'Compre mais'], negocie: ['sk-amber', 'Só mais barato'], evite: ['sk-red', 'Deu prejuízo'] };
  const URG = { ruim: ['sk-red', 'Urgente'], alerta: ['sk-amber', 'Atenção'], ok: ['sk-green', 'Oportunidade'] };
  const linha = (rot, val, cls = '') => `<div class="dir-lin ${cls}"><span>${rot}</span><b>${val}</b></div>`;
  const maiorMargem = Math.max(pol.margem, 1, ...modelos.map(x => x.margem));
  // A primeira decisão já está em destaque no topo da tela.
  const resto = plano.slice(1, 6);

  const visao = `<div class="grid dir-grade dir-visao">
      <section class="card">
        <div class="card-head"><div><h3>Próximas decisões</h3><p>Depois de resolver a prioridade acima, siga esta ordem</p></div></div>
        ${resto.length ? `<ol class="dir-lista">${resto.map(d => `<li class="cfo-${d.cls}">
          <span class="dir-ic">${d.ic}</span>
          <div><div class="dir-tit"><b>${d.titulo}</b><span class="sk-pill ${URG[d.cls][0]}">${URG[d.cls][1]}</span></div><p>${d.txt}</p>
          ${d.rotulo ? `<a class="dir-link" ${d.attrs}>${d.rotulo} →</a>` : ''}</div>
        </li>`).join('')}</ol>` : '<div class="sk-vazio"><b>Nada mais na fila</b><p>Continue vendendo e lançando tudo.</p></div>'}
      </section>
      <div class="dir-pilha">
        <section class="card">
          <div class="card-head"><div><h3>Meta de lucro do mês</h3><p>${pol.metaSugerida ? 'Sugerida: 10% acima do seu melhor mês recente' : 'Definida por você'}</p></div><b class="dir-pct">${Math.round(progresso)}%</b></div>
          <div class="dir-meta"><b class="${r.lucroLiquido >= 0 ? 'pos' : 'neg'}">${brl(r.lucroLiquido)}</b><span>de ${brl(pol.meta)}</span></div>
          <div class="dir-trilho"><i style="width:${progresso}%"></i></div>
          <p class="dir-fala">${!falta ? 'Meta batida. O que entrar agora é ganho extra.'
            : `Faltam <b>${brl(falta)}</b>, com ${diasRestantes ? `${diasRestantes} dia(s) até o fim do mês` : 'o mês acabando hoje'}.${vendasFaltam ? ` Pelo seu lucro médio, são cerca de <b>${vendasFaltam} venda(s)</b>.` : ''}`}</p>
        </section>
        <section class="card">
          <div class="card-head"><div><h3>Caixa em 30 dias</h3><p>Só o que já está combinado, sem vendas novas</p></div></div>
          ${linha('Caixa livre hoje', brl(s.livreReal))}
          ${prev.linhas.map(l => linha(esc(l.txt), (l.valor > 0 ? '+' : '−') + brl(Math.abs(l.valor)), l.valor > 0 ? 'pos' : 'neg')).join('')}
          ${linha('Previsão', brl(prev.fim), 'total ' + (prev.fim >= pol.reserva ? 'pos' : 'neg'))}
        </section>
      </div>
    </div>`;

  const comprar = `<div class="grid dir-grade">
      <section class="card">
        <div class="card-head"><div><h3>Posso comprar?</h3><p>Me consulte antes de fechar negócio</p></div></div>
        <div class="form-grid">
          <label class="field full">Modelo<select data-bind="cfoCompraModelo"><option value="">Outro (nunca vendi)</option>${modelos.map(x => `<option value="${esc(x.nome)}" ${ui.cfoCompraModelo === x.nome ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}</select></label>
          <label class="field">Vão cobrar<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-bind="cfoCompraCusto" value="${esc(ui.cfoCompraCusto)}"></div></label>
          <label class="field">Vou vender por<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-bind="cfoCompraVenda" value="${esc(ui.cfoCompraVenda)}"></div></label>
        </div>
        ${av ? `<div class="dir-ver cfo-${VER[av.nivel][0]}">
          <div class="dir-ver-topo"><span>${VER[av.nivel][2]}</span><div><small>Parecer do CFO</small><b>${VER[av.nivel][1]}</b></div></div>
          <div class="dir-fatos">
            <div><small>Lucro</small><b>${av.lucro == null ? '—' : brl(av.lucro)}</b></div>
            <div><small>Margem</small><b>${av.margem == null ? '—' : pct(Math.round(av.margem * 10) / 10)}</b></div>
            <div><small>Caixa depois</small><b class="${av.depois < 0 ? 'neg' : ''}">${brl(av.depois)}</b></div>
            <div><small>Pague até</small><b>${av.teto > 0 ? brl(av.teto) : '—'}</b></div>
          </div>
          <ul>${av.motivos.sort((a, b) => b.n - a.n).map(x => `<li class="n${x.n}">${x.txt}</li>`).join('')}</ul>
        </div>` : '<div class="dir-espera">Digite quanto vão cobrar e eu digo se aprovo, com o motivo e o preço máximo.</div>'}
      </section>
      <section class="card">
        <div class="card-head"><div><h3>Onde colocar o dinheiro</h3><p>Margem de cada modelo que você já vendeu. O mínimo é ${pct(pol.margem)}</p></div></div>
        ${modelos.length ? modelos.map(x => `<div class="dir-mod ${x.veredito}">
          <div class="dir-mod-topo"><b>${esc(x.nome)}</b><span class="sk-pill ${MOD[x.veredito][0]}">${MOD[x.veredito][1]}</span><strong>${pct(Math.round(x.margem * 10) / 10)}</strong></div>
          <div class="dir-mod-barra"><i style="width:${Math.max(0, x.margem / maiorMargem * 100)}%"></i><u style="left:${pol.margem / maiorMargem * 100}%"></u></div>
          <small>${x.qtd} venda(s) · lucro de ${brl(x.lucro)}${x.dias != null ? ` · vendeu ${x.dias ? `em ${x.dias} dia(s)` : 'no mesmo dia'}` : ''} · pague até <b>${brl(x.teto)}</b></small>
        </div>`).join('') : '<div class="dir-espera">Aparece aqui depois da primeira venda.</div>'}
      </section>
    </div>`;

  const regra = (rot, sub, prefixo, attrs, k, valor) => `<label class="dir-regra"><div><b>${rot}</b><small>${sub}</small></div>
      <div class="sm-moeda"><span>${prefixo}</span><input ${attrs} data-action="cfo-politica" data-v="${k}" value="${valor}"></div></label>`;
  const regras = `<section class="card dir-regras">
      <div class="card-head"><div><h3>Regras da casa</h3><p>Sigo estas regras em todas as decisões. Apague um valor para voltar ao padrão</p></div></div>
      ${regra('Reserva mínima no caixa', 'Dinheiro que nunca libero para compra nem para saque', 'R$', ATTR_DINHEIRO, 'cfoReserva', campoDinheiro(pol.reserva))}
      ${regra('Margem mínima por venda', 'Abaixo disso, não aprovo a compra do aparelho', '%', 'type="text" inputmode="decimal" autocomplete="off"', 'cfoMargem', String(pol.margem).replace('.', ','))}
      ${regra('Meta de lucro por mês', 'O lucro líquido que cobro de você todo mês', 'R$', ATTR_DINHEIRO, 'cfoMeta', campoDinheiro(pol.meta))}
    </section>`;
  return { visao, comprar, regras };
}

function renderCFO() {
  const probs = problemasCaixa();
  const c = conferencia();
  const p = parecerCFO(probs);
  const corrigiveis = probs.filter(x => x.corrige && x.tipo !== 'compra-falta' && x.tipo !== 'duplicado');
  const impacto = round2(probs.filter(x => x.grav !== 'info').reduce((t, x) => t + x.valor, 0));
  const cor = p.nota >= 80 ? 'green' : p.nota >= 55 ? 'amber' : 'red';
  const rotNota = p.nota >= 80 ? 'Caixa saudável' : p.nota >= 55 ? 'Precisa de atenção' : 'Caixa desorganizado';
  const todasConf = state.config.conciliacoes || [];
  const ultima = todasConf.at(-1);
  const hist = todasConf.slice(-8);
  const conta = g => probs.filter(x => x.grav === g).length;
  const filtro = ui.cfoFiltro;
  const visiveis = probs.map((x, i) => ({ ...x, i })).filter(x => filtro === 'todos' || x.grav === filtro);
  const GRAV = { erro: ['sk-red', 'Erro', '⛔'], aviso: ['sk-amber', 'Atenção', '⚠️'], info: ['sk-blue', 'Confira', '🔎'] };
  const BOTAO = { lucro: 'Corrigir lucro', boleto: 'Corrigir caixa', sinal: 'Corrigir caixa', status: 'Tirar do estoque', orfao: 'Remover', duplicado: 'Remover a repetida', 'venda-valor': 'Corrigir valor', 'compra-valor': 'Corrigir valor', 'venda-falta': 'Lançar no caixa', 'compra-falta': 'Saiu do caixa? Lançar' };
  const TOM = { neg: 'ruim', pos: 'ok', alerta: 'alerta' };
  const bateu = c.informou && Math.abs(c.diferenca) <= 1;
  const stat = (ic, cor2, rot, val, sub) => `<div class="card sk-stat"><div class="sk-ic" style="--c:var(--${cor2});--cs:var(--${cor2}-soft)">${ic}</div>
    <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div></div>`;
  // Cascata: do saldo do sistema até o que deveria existir na conta.
  const topo = Math.max(c.saldo, c.real, 1);
  const barra = (rot, val, tipo, op = '') => `<div class="cfo-cas ${tipo}">
      <span class="cfo-cas-rot">${op ? `<i>${op}</i>` : ''}${rot}</span>
      <div class="cfo-cas-trilho"><i style="width:${Math.max(val > 0 ? 1.5 : 0, Math.min(100, (Math.abs(val) / topo) * 100))}%"></i></div>
      <b>${op === '−' && val ? '−' : ''}${brl(val)}</b>
    </div>`;
  const maxHist = Math.max(1, ...hist.map(h => Math.abs(h.diferenca)));
  const sit = situacaoCaixa(), pol = politicaCFO(), prev = previsaoCaixa(sit), modelos = desempenhoModelos(pol.margem);
  const plano = planoCFO(sit, pol, prev, modelos, probs);
  const topo1 = plano[0];
  const { recomendado } = planoCrescimento(sit);
  const blocos = blocosDirecaoCFO(sit, pol, prev, modelos, plano);
  const lucroMes = resumoMes(monthOf(todayISO())).lucroLiquido;
  const ABAS = [['visao', 'Visão geral'], ['comprar', 'Comprar'], ['sacar', 'Sacar'], ['conferir', 'Conferir'], ['regras', 'Regras']];
  const aba = ABAS.some(([k]) => k === ui.cfoAba) ? ui.cfoAba : 'visao';
  const kpi = (rot, val, sub, ir, cls = '') => `<button type="button" class="card cfo-kpi" data-action="cfo-aba" data-v="${ir}"><span>${rot}</span><b class="${cls}">${val}</b><small>${sub}</small></button>`;

  return `
    <section class="card cfo-hero cfo-${cor}">
      <div class="cfo-avatar">🧑‍💼<i></i></div>
      <div class="cfo-hero-txt">
        <div class="cfo-hero-rot">${topo1 ? 'Prioridade de hoje' : 'Agente CFO'} · ${ultima ? `última conferência ${daysBetween(ultima.data) ? `há ${daysBetween(ultima.data)} dia(s)` : 'hoje'}` : 'nenhuma conferência ainda'}</div>
        <h2>${topo1 ? topo1.titulo : 'A loja está em ordem hoje'}</h2>
        <p>${topo1 ? topo1.txt : 'Nada urgente. Continue vendendo e lançando tudo.'}</p>
        <div class="cfo-hero-acoes">
          ${corrigiveis.length ? `<button class="btn primary" data-action="cfo-corrigir-tudo">✨ Corrigir ${corrigiveis.length} automaticamente</button>` : ''}
          ${topo1?.rotulo ? `<a class="btn ${corrigiveis.length ? '' : 'primary'}" ${topo1.attrs}>${topo1.rotulo}</a>` : ''}
          <button class="btn" data-action="cfo-resumo">Resumo do mês</button>
        </div>
      </div>
      <div class="cfo-score">
        <div class="cfo-anel" style="--p:${p.nota}"><b>${p.nota}</b><span>de 100</span></div>
        <div class="cfo-score-rot">${rotNota}</div>
        <div class="cfo-score-chips">
          <span class="sk-pill sk-red">${conta('erro')} erro(s)</span>
          <span class="sk-pill sk-amber">${conta('aviso')} atenção</span>
        </div>
      </div>
    </section>

    <div class="cfo-kpis">
      ${kpi('Caixa livre', brl(sit.livreReal), sit.livreReal >= pol.reserva ? `${brl(sit.livreReal - pol.reserva)} acima da reserva` : 'abaixo da reserva mínima', 'conferir', sit.livreReal >= pol.reserva ? '' : 'neg')}
      ${kpi('Saque recomendado', brl(recomendado), `limite de ${brl(sit.disponivel)}`, 'sacar', recomendado > 0 ? 'pos' : '')}
      ${kpi('Lucro do mês', brl(lucroMes), `meta de ${brl(pol.meta)}`, 'visao', lucroMes >= 0 ? '' : 'neg')}
      ${kpi('Livre para comprar', brl(Math.max(0, sit.livreReal - pol.reserva)), 'sem mexer na reserva', 'comprar')}
    </div>

    <div class="cfo-abas" role="tablist">${ABAS.map(([k, n]) => `<button type="button" role="tab" aria-selected="${aba === k}" class="${aba === k ? 'on' : ''}" data-action="cfo-aba" data-v="${k}">${n}${k === 'conferir' && probs.length ? ` <i>${probs.length}</i>` : ''}</button>`).join('')}</div>

    ${aba === 'sacar' ? cardPlanoCFO() + cardSaqueCFO() : aba !== 'conferir' ? blocos[aba] : `<div class="sk-stats">
      ${stat('🧾', 'blue', 'Saldo no sistema', brl(c.saldo), 'o que a aba Caixa mostra')}
      ${stat('⏳', 'amber', 'Cartão a cair', brl(c.cartao), c.boletos ? `+ ${brl(c.boletos)} em boletos, fora do caixa até cair` : 'crédito que a maquininha ainda não depositou')}
      ${stat('🎯', 'green', 'Deveria ter', brl(c.esperado), 'no banco + gaveta hoje')}
      ${stat(bateu ? '✅' : c.informou ? '⚖️' : '❔', bateu ? 'green' : c.informou ? 'red' : 'blue', 'Diferença', c.informou ? `<span class="${bateu ? 'pos' : 'neg'}">${c.diferenca > 0 ? '+' : ''}${brl(c.diferenca)}</span>` : '—', c.informou ? (bateu ? 'bateu com o banco' : c.diferenca > 0 ? 'sobrando no banco' : 'faltando no banco') : 'digite o saldo do banco')}
      ${stat('🧹', probs.length ? 'red' : 'green', 'Pontos a arrumar', String(probs.length), impacto ? `mexem ${brl(Math.abs(impacto))} no saldo` : 'lançamentos em ordem')}
    </div>

    <div class="grid cfo-grade">
      <div class="card" id="cfo-conferir">
        <div class="card-head"><div><h3>Conferir com o banco</h3><p>Abra o app do banco e conte a gaveta — eu comparo com o sistema</p></div>
          ${ultima ? `<span class="sk-pill ${Math.abs(ultima.diferenca) <= 1 ? 'sk-green' : 'sk-amber'}">última: ${fmtDate(ultima.data)}</span>` : ''}</div>
        <div class="cfo-passos">
          <div class="cfo-passo"><span class="cfo-num ${c.informou ? 'ok' : ''}">${c.informou ? '✓' : '1'}</span>
            <div class="form-grid">
              <label class="field">Saldo na conta do banco<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-bind="cfoBanco" value="${esc(ui.cfoBanco)}" placeholder="0,00"></div></label>
              <label class="field">Dinheiro na gaveta<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-bind="cfoGaveta" value="${esc(ui.cfoGaveta)}" placeholder="0,00"></div></label>
            </div>
          </div>
          <div class="cfo-passo"><span class="cfo-num ok">2</span>
            <div style="flex:1;min-width:0"><div class="sm-rot">O crédito da maquininha cai na conta</div>
              <div class="tabs sk-seg sm-chips">${Object.entries(RECEBE_CREDITO).map(([k, n]) => `<button class="${(state.config.creditoRecebe || 'hora') === k ? 'on' : ''}" data-action="cfo-credito" data-v="${k}">${n}</button>`).join('')}</div></div>
          </div>
        </div>
        <div class="cfo-cascata">
          ${barra('Saldo no sistema', c.saldo, 'base')}
          ${barra('Cartão não depositado', c.cartao, 'menos', '−')}
          ${barra('Deveria ter', c.esperado, 'meta', '=')}
          ${c.informou ? barra('Você tem de verdade', c.real, bateu ? 'real ok' : 'real ruim') : ''}
        </div>
        ${c.informou ? `
        <div class="cfo-dif ${bateu ? 'ok' : 'ruim'}">
          <span class="cfo-dif-ic">${bateu ? '✅' : c.diferenca > 0 ? '📥' : '📤'}</span>
          <div>${bateu
            ? `<b>Bateu!</b><span>O caixa do sistema confere com o banco. Salve a conferência para ficar no histórico.</span>`
            : `<b>${c.diferenca > 0 ? 'Sobrando' : 'Faltando'} ${brl(Math.abs(c.diferenca))}</b>
               <span>${c.diferenca > 0 ? 'Tem mais dinheiro no banco do que o sistema sabe: alguma entrada não foi lançada (aporte, venda, Pix recebido).' : 'Saiu dinheiro que o sistema não sabe: despesa, retirada, taxa do banco ou compra que não foi lançada.'}
               ${corrigiveis.length ? ' <b class="cfo-antes">Antes de ajustar, corrija os pontos ao lado — eles mudam essa diferença.</b>' : ''}</span>`}</div>
        </div>
        <div class="form-actions" style="margin-top:14px">
          ${!bateu ? `<button class="btn" data-action="cfo-ajuste">Lançar ajuste de ${brl(Math.abs(c.diferenca))}</button>` : ''}
          <button class="btn primary" data-action="cfo-salvar">Salvar conferência</button>
        </div>` : '<p class="hint cfo-espera">👆 Digite o saldo do banco para eu ver se bate.</p>'}
      </div>

      <div class="card sk-painel" id="cfo-achei">
        <div class="card-head"><div><h3>O que eu achei</h3><p>Lançamentos que deixam o caixa diferente da realidade</p></div></div>
        ${probs.length ? `
        <div class="sk-filtros" style="padding-top:0">
          <div class="tabs sk-seg">${[['todos', 'Todos', probs.length], ['erro', 'Erros', conta('erro')], ['aviso', 'Atenção', conta('aviso')], ['info', 'Confira', conta('info')]].map(([k, n, q]) => `<button class="${filtro === k ? 'on' : ''}" data-action="cfo-filtro" data-v="${k}">${n} <span class="sk-conta">${q}</span></button>`).join('')}</div>
        </div>
        ${visiveis.length ? `<div class="cfo-probs">${visiveis.map(x => `<div class="cfo-prob cfo-p-${x.grav}">
          <span class="cfo-prob-ic">${GRAV[x.grav][2]}</span>
          <div class="cfo-prob-txt">
            <div class="cfo-prob-top"><b>${esc(x.titulo)}</b>${x.valor ? `<span class="cfo-impacto ${x.valor > 0 ? 'pos' : 'neg'}">${x.valor > 0 ? '+' : '−'}${brl(Math.abs(x.valor))}</span>` : ''}</div>
            <p>${esc(x.detalhe)}</p>
          </div>
          ${x.corrige ? `<button class="btn sm ${x.grav === 'erro' ? 'primary' : ''}" data-action="cfo-corrigir" data-i="${x.i}">${BOTAO[x.tipo]}</button>` : ''}
        </div>`).join('')}</div>` : '<div class="sk-vazio"><div>👌</div><b>Nada neste filtro</b><p>Troque o filtro para ver os outros pontos.</p></div>'}
        <p class="hint" style="margin-top:12px">O valor ao lado de cada ponto é quanto o saldo do sistema muda quando você corrige.</p>`
        : '<div class="sk-vazio"><div>🎯</div><b>Tudo certo nos lançamentos</b><p>Nenhum lançamento duplicado, sem dono ou com valor errado.</p></div>'}
      </div>
    </div>

    ${hist.length ? `<div class="card">
      <div class="card-head"><div><h3>Conferências anteriores</h3><p>Faça toda semana: assim a diferença nunca acumula</p></div>
        <span class="sk-pill sk-gray">${todasConf.filter(h => Math.abs(h.diferenca) <= 1).length} de ${todasConf.length} bateram</span></div>
      <div class="cfo-hist">
        <div class="cfo-hist-graf">${hist.map(h => {
          const ok = Math.abs(h.diferenca) <= 1;
          return `<div class="cfo-hist-col" title="${fmtDate(h.data)}: ${brl(h.diferenca)}">
            <div class="cfo-hist-barra"><i class="${ok ? 'ok' : h.diferenca > 0 ? 'mais' : 'menos'}" style="height:${ok ? 6 : Math.max(10, (Math.abs(h.diferenca) / maxHist) * 100)}%"></i></div>
            <span>${fmtDate(h.data).slice(0, 5)}</span></div>`;
        }).join('')}</div>
        <div class="table-wrap"><table class="erp-tabela sk-tabela">
          <thead><tr><th>Data</th><th class="num">Sistema esperava</th><th class="num">Banco + gaveta</th><th class="num">Diferença</th><th>Resultado</th></tr></thead>
          <tbody>${[...hist].reverse().map(h => `<tr><td>${fmtDate(h.data)}</td><td class="num">${brl(h.esperado)}</td><td class="num">${brl(h.real)}</td>
            <td class="num ${Math.abs(h.diferenca) <= 1 ? '' : h.diferenca > 0 ? 'pos' : 'neg'}"><b>${h.diferenca > 0 ? '+' : ''}${brl(h.diferenca)}</b></td>
            <td>${Math.abs(h.diferenca) <= 1 ? '<span class="sk-pill sk-green">Bateu</span>' : h.ajustado ? '<span class="sk-pill sk-blue">Ajustado</span>' : '<span class="sk-pill sk-amber">Não bateu</span>'}</td></tr>`).join('')}</tbody>
        </table></div>
      </div>
    </div>` : ''}`}`;
}

function salvarConferencia(ajustado = false) {
  const c = conferencia();
  const lista = state.config.conciliacoes || [];
  const reg = { data: todayISO(), esperado: c.esperado, real: c.real, diferenca: c.diferenca, ajustado };
  // Uma conferência por dia: refazer no mesmo dia substitui.
  if (lista.length && lista.at(-1).data === reg.data) lista[lista.length - 1] = reg; else lista.push(reg);
  state.config.conciliacoes = lista.slice(-24);
}

/* ---------- Resumo do CFO ---------- */
// Relatório do mês sob demanda: lucro, para onde foi o dinheiro (separando
// capinha, película, frete...), caixa, a receber, estoque e conselhos.
// Os gastos são agrupados pelo texto do lançamento, porque é ali que o lojista
// escreve o que comprou.
const GRUPOS_GASTO = [
  ['📱', 'Capinhas', /capinh|\bcapas?\b|\bcase\b/],
  ['🛡️', 'Películas', /pelicul/],
  ['🔌', 'Cabos e carregadores', /\bcabos?\b|carregador|\bfontes?\b|\bfones?\b/],
  ['🚚', 'Frete e entregas', /frete|motoboy|correio|entrega|envio|\buber\b|\b99\b/],
  ['🛍️', 'Embalagens', /sacola|embalag|adesivo|caixinha|etiqueta/],
  ['🔧', 'Manutenção', /manuten|conserto|reparo/],
  ['🏠', 'Aluguel e contas', /aluguel|\bluz\b|energia|internet|\bagua\b|condominio|telefone/],
  ['📣', 'Anúncios', /anunc|impulsion|trafego/]
];
const semAcentoLower = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const nomeMes = ym => { const [y, m] = ym.split('-').map(Number); const t = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }); return t.charAt(0).toUpperCase() + t.slice(1); };
const mesAntes = ym => somaMeses(ym + '-01', -1).slice(0, 7);

function gastosDoMes(ym) {
  const grupos = {};
  state.caixa.filter(l => l.tipo === 'saida' && monthOf(l.data) === ym && l.categoria !== 'Compra de aparelho' && l.categoria !== CAT_SAQUE).forEach(l => {
    const txt = semAcentoLower(l.descricao + ' ' + l.categoria);
    const g = GRUPOS_GASTO.find(([, , re]) => re.test(txt));
    const [ic, nome] = g ? g : l.categoria === CAT_AJUSTE ? ['⚖️', 'Ajuste de conferência'] : l.categoria === 'Brindes' ? ['🎁', 'Brindes (outros)'] : ['📦', l.categoria === 'Insumos' ? 'Outros insumos' : 'Outras despesas'];
    const k = grupos[nome] || (grupos[nome] = { ic, nome, total: 0, itens: [] });
    k.total = round2(k.total + l.valor); k.itens.push(l);
  });
  return Object.values(grupos).sort((a, b) => b.total - a.total);
}

function dadosResumo(ym) {
  const r = resumoMes(ym), ra = resumoMes(mesAntes(ym));
  const gastos = gastosDoMes(ym);
  const totalGastos = round2(gastos.reduce((t, g) => t + g.total, 0));
  const inicio = round2(state.caixa.filter(l => l.data < ym + '-01').reduce((s, l) => s + (l.tipo === 'entrada' ? l.valor : -l.valor), 0));
  const doMes = state.caixa.filter(l => monthOf(l.data) === ym);
  const ent = round2(doMes.filter(l => l.tipo === 'entrada').reduce((s, l) => s + l.valor, 0));
  const sai = round2(doMes.filter(l => l.tipo === 'saida').reduce((s, l) => s + l.valor, 0));
  const sacado = round2(doMes.filter(l => l.tipo === 'saida' && l.categoria === CAT_SAQUE).reduce((s, l) => s + l.valor, 0));
  const hoje = todayISO();
  const abertos = parcelasBoleto().filter(x => !x.b.pago);
  const atrasados = abertos.filter(x => x.b.vencimento < hoje);
  const proximo = abertos.filter(x => x.b.vencimento >= hoje).sort((a, b) => a.b.vencimento.localeCompare(b.b.vencimento))[0];
  const ordenadas = [...r.vendas].sort((a, b) => b.lucro - a.lucro);
  const parados = emEstoque().filter(a => daysBetween(a.dataCompra) > (state.config.diasAlerta || 30));
  const margem = r.fat ? (r.lucro / r.fat) * 100 : 0;
  return {
    ym, r, ra, gastos, totalGastos, margem, inicio, ent, sai, fim: round2(inicio + ent - sai), sacado,
    aReceber: round2(abertos.reduce((t, x) => t + x.b.valor, 0)), qtdAbertos: abertos.length,
    atrasado: round2(atrasados.reduce((t, x) => t + x.b.valor, 0)), proximo, cartao: cartaoAReceber(),
    melhor: ordenadas[0], pior: ordenadas.length > 1 ? ordenadas.at(-1) : null, prejuizo: r.vendas.filter(v => v.lucro < 0),
    estoque: emEstoque(), parados, atual: ym === monthOf(hoje)
  };
}

function conselhosResumo(d) {
  const c = [];
  const acessorios = d.gastos.filter(g => /Capinhas|Películas|Cabos|Embalagens|Brindes|insumos/.test(g.nome)).reduce((t, g) => t + g.total, 0);
  if (d.prejuizo.length) c.push(['🚨', `${d.prejuizo.length} venda(s) com prejuízo (${d.prejuizo.map(v => v.descricao).join(', ')}). Antes de comprar, use o Simular margem.`]);
  if (d.r.vendas.length && d.margem < 10) c.push(['📉', `Margem do mês baixa: ${pct(d.margem)}. Mire em pelo menos 15% para sobrar dinheiro depois dos gastos.`]);
  if (d.r.lucro > 0 && acessorios / d.r.lucro > 0.2) c.push(['🛍️', `Acessórios e insumos comeram ${pct((acessorios / d.r.lucro) * 100)} do lucro das vendas. Compre em maior quantidade ou cobre à parte.`]);
  if (d.r.vendas.length && !d.totalGastos) c.push(['📝', 'Nenhum gasto lançado neste mês. Se comprou capinha, película, cabo ou pagou frete, lance em Insumos para o lucro ser o real.']);
  if (d.atrasado) c.push(['⏰', `${brl(d.atrasado)} em boletos atrasados. Cobre pelo WhatsApp na aba Boletos.`]);
  if (d.parados.length) c.push(['🐢', `${d.parados.length} aparelho(s) parado(s) há mais de ${state.config.diasAlerta || 30} dias (${brl(d.parados.reduce((t, a) => t + a.custo, 0))}). Baixe o preço ou anuncie em mais canais.`]);
  if (!c.length) c.push(['✅', 'Mês saudável: margem boa, sem prejuízo e sem boleto atrasado. Continue lançando os gastos para o número ficar certo.']);
  return c;
}

function frasePrincipal(d) {
  const ll = d.r.lucroLiquido, la = d.ra.lucroLiquido;
  if (!d.r.vendas.length && !d.totalGastos) return `Nenhuma venda nem gasto em ${nomeMes(d.ym)} até agora.`;
  const comp = la ? ` — ${ll >= la ? 'acima' : 'abaixo'} de ${nomeMes(mesAntes(d.ym)).split(' de ')[0].toLowerCase()} em ${brl(Math.abs(ll - la))}` : '';
  return ll >= 0 ? `Você lucrou ${brl(ll)} líquido${comp}.` : `O mês está no prejuízo: ${brl(ll)}${comp}.`;
}

function htmlResumo(ym) {
  const d = dadosResumo(ym);
  const meses = [];
  const primeiro = [...state.vendas.map(v => v.data), ...state.caixa.map(l => l.data)].sort()[0] || todayISO();
  for (let m = monthOf(todayISO()); m >= monthOf(primeiro) && meses.length < 24; m = mesAntes(m)) meses.push(m);
  if (!meses.includes(ym)) meses.unshift(ym);
  const lin = (rot, val, cls = '') => `<div class="rs-lin ${cls}"><span>${rot}</span><b>${val}</b></div>`;
  const varLucro = d.ra.lucroLiquido ? d.r.lucroLiquido - d.ra.lucroLiquido : null;
  return `<div class="rs">
    <div class="rs-topo">
      <select data-action="resumo-mes">${meses.map(m => `<option value="${m}" ${m === ym ? 'selected' : ''}>${nomeMes(m)}</option>`).join('')}</select>
      <span class="rs-data">Gerado em ${fmtDate(todayISO())}</span>
    </div>
    <div class="rs-hero ${d.r.lucroLiquido >= 0 ? 'ok' : 'ruim'}">
      <span>🧑‍💼</span>
      <div><div class="rs-rot">Lucro líquido de ${nomeMes(ym).toLowerCase()}</div>
        <div class="rs-grande">${brl(d.r.lucroLiquido)}</div>
        <p>${frasePrincipal(d)}</p></div>
      ${varLucro != null ? `<em class="${varLucro >= 0 ? 'pos' : 'neg'}">${varLucro >= 0 ? '▲' : '▼'} ${brl(Math.abs(varLucro))}</em>` : ''}
    </div>
    <div class="rs-kpis">
      <div><span>Faturamento</span><b>${brl(d.r.fat)}</b></div>
      <div><span>Vendas</span><b>${d.r.vendas.length}</b><small>ticket ${brl(d.r.vendas.length ? d.r.fat / d.r.vendas.length : 0)}</small></div>
      <div><span>Margem</span><b class="${d.margem >= 15 ? 'pos' : d.margem < 10 ? 'neg' : ''}">${pct(d.margem)}</b></div>
      <div><span>Gastos</span><b class="neg">${brl(d.totalGastos)}</b></div>
    </div>

    <h4>💰 De onde veio o lucro</h4>
    <div class="rs-bloco">
      ${lin(`Lucro das vendas (${d.r.vendas.length})`, brl(d.r.lucro), d.r.lucro >= 0 ? 'pos' : 'neg')}
      ${lin('Despesas e insumos', '−' + brl(d.r.despesas), 'neg')}
      ${lin('Lucro líquido', brl(d.r.lucroLiquido), 'total ' + (d.r.lucroLiquido >= 0 ? 'pos' : 'neg'))}
      ${d.r.taxas ? `<p class="rs-nota">Taxas de cartão do mês: ${brl(d.r.taxas)}${d.r.juros ? ` (${brl(d.r.juros)} pagos pelos clientes)` : ''} — já descontadas do lucro das vendas.</p>` : ''}
    </div>

    <h4>🧾 Para onde foi o dinheiro</h4>
    <div class="rs-bloco">
      ${d.gastos.length ? d.gastos.map(g => `<div class="rs-gasto">
          <span class="rs-gic">${g.ic}</span>
          <div><b>${esc(g.nome)}</b><small>${g.itens.length} lançamento(s)</small>
            <div class="rs-barra"><i style="width:${(g.total / d.totalGastos) * 100}%"></i></div></div>
          <strong>${brl(g.total)}</strong>
        </div>`).join('') + lin('Total gasto', brl(d.totalGastos), 'total neg')
        : '<p class="rs-nota">Nenhum gasto lançado neste mês (fora compra de aparelhos).</p>'}
      ${(() => {
        const fora = round2(d.gastos.reduce((t, g) => t + g.itens.filter(l => l.categoria === 'Brindes' || l.categoria === 'Manutenção').reduce((x, l) => x + l.valor, 0), 0));
        return fora ? `<p class="rs-nota">${brl(fora)} desse total são brindes ou manutenção: brinde entra no lucro quando é dado numa venda e manutenção já soma no custo do aparelho, então não descontam de novo no lucro líquido.</p>` : '';
      })()}
    </div>

    ${d.r.vendas.length ? `<h4>📱 Vendas</h4>
    <div class="rs-bloco">
      ${lin(`🏆 Melhor: ${esc(d.melhor.descricao)}${d.melhor.cliente ? ' — ' + esc(d.melhor.cliente) : ''}`, brl(d.melhor.lucro), 'pos')}
      ${d.pior ? lin(`${d.pior.lucro < 0 ? '⚠️' : '🔻'} Menor: ${esc(d.pior.descricao)}${d.pior.cliente ? ' — ' + esc(d.pior.cliente) : ''}`, brl(d.pior.lucro), d.pior.lucro < 0 ? 'neg' : '') : ''}
    </div>` : ''}

    <h4>🏦 Caixa ${d.atual ? 'até hoje' : 'do mês'}</h4>
    <div class="rs-bloco rs-cols">
      ${lin('Começou com', brl(d.inicio))}
      ${lin('Entrou', '+' + brl(d.ent), 'pos')}
      ${lin('Saiu', '−' + brl(d.sai), 'neg')}
      ${lin(d.atual ? 'Tem hoje' : 'Terminou com', brl(d.fim), 'total')}
      ${d.sacado ? lin('Você retirou', brl(d.sacado)) : ''}
    </div>

    <h4>⏳ A receber e estoque</h4>
    <div class="rs-bloco">
      ${lin(`Boletos em aberto (${d.qtdAbertos})`, brl(d.aReceber))}
      ${d.proximo ? lin(`Próximo: ${esc(d.proximo.v.cliente || 'cliente')} em ${fmtDate(d.proximo.b.vencimento)}`, brl(d.proximo.b.valor)) : ''}
      ${d.atrasado ? lin('Boletos atrasados', brl(d.atrasado), 'neg') : ''}
      ${d.cartao ? lin('Cartão a cair', brl(d.cartao)) : ''}
      ${lin(`Estoque (${d.estoque.length} aparelho(s), a custo)`, brl(d.estoque.reduce((t, a) => t + a.custo, 0)))}
    </div>

    <h4>💡 O que eu recomendo</h4>
    <ul class="rs-conselhos">${conselhosResumo(d).map(([ic, t]) => `<li><span>${ic}</span>${esc(t)}</li>`).join('')}</ul>

    <div class="form-actions rs-acoes">
      <button class="btn" data-action="resumo-copiar" data-v="${ym}">📋 Copiar</button>
      <button class="btn primary" data-action="resumo-whats" data-v="${ym}">💬 Mandar no WhatsApp</button>
    </div>
  </div>`;
}

// Versão em texto, para copiar ou mandar no WhatsApp.
function textoResumo(ym) {
  const d = dadosResumo(ym);
  const L = [`*Resumo do CFO — ${nomeMes(ym)}*`, `${state.config.loja || 'Loja'} · gerado em ${fmtDate(todayISO())}`, '',
    `*Lucro líquido: ${brl(d.r.lucroLiquido)}*`, frasePrincipal(d), '',
    `Faturamento: ${brl(d.r.fat)} · ${d.r.vendas.length} venda(s) · margem ${pct(d.margem)}`,
    `Lucro das vendas: ${brl(d.r.lucro)}`, `Despesas e insumos: −${brl(d.r.despesas)}`, '', '*Gastos do mês*'];
  if (d.gastos.length) d.gastos.forEach(g => L.push(`${g.ic} ${g.nome}: ${brl(g.total)}`));
  else L.push('Nenhum gasto lançado.');
  L.push(`Total: ${brl(d.totalGastos)}`, '', '*Caixa*', `Começou com ${brl(d.inicio)} · entrou ${brl(d.ent)} · saiu ${brl(d.sai)} · ${d.atual ? 'tem hoje' : 'terminou com'} ${brl(d.fim)}`);
  if (d.aReceber) L.push(`Boletos a receber: ${brl(d.aReceber)}${d.atrasado ? ` (${brl(d.atrasado)} atrasado)` : ''}`);
  L.push('', '*Recomendações*', ...conselhosResumo(d).map(([ic, t]) => `${ic} ${t}`));
  return L.join('\n');
}

/* ---------- Insumos ---------- */
// Insumos são só lançamentos de caixa com categoria "Insumos" — ficam aqui numa
// aba própria pra ser fácil lançar e ver o total, mas continuam contando no
// saldo do caixa e no resumo "Por categoria" normalmente.
function renderInsumos() {
  const todos = state.caixa.filter(l => l.categoria === 'Insumos');
  const doMes = todos.filter(l => monthOf(l.data) === ui.mes).sort((a, b) => b.data.localeCompare(a.data));
  const totalMes = doMes.reduce((s, l) => s + l.valor, 0);
  const totalGeral = todos.reduce((s, l) => s + l.valor, 0);
  const media = doMes.length ? totalMes / doMes.length : 0;
  const porItem = {};
  doMes.forEach(l => { const k = l.descricao || 'Outro'; porItem[k] = (porItem[k] || 0) + l.valor; });
  const itens = Object.entries(porItem).sort((a, b) => b[1] - a[1]);
  return `
    <div class="grid kpis">
      <div class="card kpi accent"><div class="label">Gasto com insumos no mês</div><div class="value neg">${brl(totalMes)}</div><div class="sub">${doMes.length} lançamento(s)</div></div>
      <div class="card kpi"><div class="label">Média por lançamento</div><div class="value">${brl(media)}</div></div>
      <div class="card kpi"><div class="label">Total gasto (todo período)</div><div class="value neg">${brl(totalGeral)}</div></div>
    </div>
    <div class="grid cols-3-1">
      <div class="card">
        <div class="card-head">
          <div class="toolbar">${monthPicker()}</div>
          <button class="btn primary" data-action="novo-insumo">+ Lançamento</button>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Data</th><th>Descrição</th><th class="num">Valor</th><th></th></tr></thead>
          <tbody>
            ${doMes.length ? doMes.map(l => `<tr>
              <td>${fmtDate(l.data)}</td>
              <td>${esc(l.descricao || '—')}</td>
              <td class="num neg"><b>-${brl(l.valor)}</b></td>
              <td class="num"><button class="btn sm danger" data-action="excluir-lancamento" data-id="${l.id}">Excluir</button></td>
            </tr>`).join('') : `<tr><td colspan="4" class="empty">Nenhum gasto com insumos neste mês.</td></tr>`}
          </tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Por item</h3><p>${monthLabel(ui.mes)}</p></div></div>
        ${itens.length ? `<div class="summary">${itens.map(([k, v]) => `<div><span>${esc(k)}</span><b class="neg">-${brl(v)}</b></div>`).join('')}</div>` : '<p class="hint">Sem gastos neste mês.</p>'}
        <p class="hint" style="margin-top:14px">Sacola, adesivo, etiqueta, embalagem, caixinha... tudo que você compra pra vender ou entregar o aparelho.</p>
      </div>
    </div>`;
}

function formInsumo() {
  return `<form data-form="insumo">
    <div class="form-grid">
      <label class="field">Data<input name="data" type="date" value="${todayISO()}" required></label>
      <label class="field">Valor<input name="valor" ${ATTR_DINHEIRO} required></label>
      <div class="field full">O que comprou (marque quantos usar)
        <div class="check-group">
          ${['Sacola', 'Adesivo', 'Etiqueta', 'Caixa/embalagem', 'Fita/lacre'].map(t =>
            `<label class="check"><input type="checkbox" name="itens" value="${t}"> ${t}</label>`
          ).join('')}
        </div>
      </div>
      <label class="field full">Descrição<input name="descricao" placeholder="Ex.: Sacola, adesivo, etiqueta..."></label>
    </div>
    <div class="form-actions"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Lançar</button></div>
  </form>`;
}

function salvarInsumo(form) {
  const f = Object.fromEntries(new FormData(form));
  const valor = dinheiro(f.valor);
  if (!(valor > 0)) return toast('Digite um valor maior que zero.');
  if (!dataValida(f.data) || !confirmaRepetido('saida', valor, f.data)) return;
  state.caixa.push({ id: uid(), data: f.data, tipo: 'saida', categoria: 'Insumos', descricao: f.descricao.trim() || 'Insumos', valor });
  save(); closeModal(); rerender(); toast('Gasto com insumos registrado.');
}

/* ---------- Boletos ---------- */
// Contas a receber: todas as parcelas de boleto (de todas as vendas). O lojista
// confere mês a mês quem pagou; atrasados e "a vencer" olham todos os meses,
// porque dívida velha não pode sumir só porque o mês virou.
function parcelasBoleto() {
  const todas = [];
  state.vendas.forEach(v => (v.boletos || []).forEach(b => todas.push({ v, b })));
  return todas;
}

function situacaoBoleto(b) {
  if (b.pago) return { cls: 'sk-green', txt: 'Pago', ordem: 3 };
  // daysBetween nunca dá negativo; aqui o sinal importa (atrasado x a vencer).
  const d = Math.round((new Date(b.vencimento + 'T00:00:00') - new Date(todayISO() + 'T00:00:00')) / 86400000);
  if (d < 0) return { cls: 'sk-red', txt: `Atrasado ${-d} dia${d === -1 ? '' : 's'}`, ordem: 0 };
  if (d === 0) return { cls: 'sk-amber', txt: 'Vence hoje', ordem: 1 };
  return { cls: d <= 7 ? 'sk-amber' : 'sk-blue', txt: `Vence em ${d} dia${d === 1 ? '' : 's'}`, ordem: 2 };
}

function iniciais(nome) {
  const p = String(nome || '?').trim().split(/\s+/);
  return esc(((p[0] || '?')[0] + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase());
}

function renderBoletos() {
  const hoje = todayISO();
  const todas = parcelasBoleto();
  const doMes = todas.filter(x => monthOf(x.b.vencimento) === ui.mes);
  const pendentes = todas.filter(x => !x.b.pago);
  const atrasados = pendentes.filter(x => x.b.vencimento < hoje);
  const semana = pendentes.filter(x => x.b.vencimento >= hoje && daysBetween(hoje, x.b.vencimento) <= 7);
  const soma = l => l.reduce((s, x) => s + x.b.valor, 0);
  const recebidoMes = soma(doMes.filter(x => x.b.pago));
  const totalMes = soma(doMes);
  const pctRecebido = totalMes ? (recebidoMes / totalMes) * 100 : 0;
  const filtro = ui.boletoFiltro;
  const busca = ui.boletoBusca.toLowerCase();
  let lista = filtro === 'atrasados' ? atrasados
    : filtro === 'avencer' ? pendentes.filter(x => x.b.vencimento >= hoje)
    : filtro === 'pagos' ? doMes.filter(x => x.b.pago) : doMes;
  if (busca) lista = lista.filter(({ v }) => [v.cliente, v.telefone, v.descricao, v.imei].join(' ').toLowerCase().includes(busca));
  lista = [...lista].sort((a, b) => situacaoBoleto(a.b).ordem - situacaoBoleto(b.b).ordem || a.b.vencimento.localeCompare(b.b.vencimento));
  const stat = (ic, cor, rot, val, sub, acao = '') => `<${acao ? `button data-action="filtro-boleto" data-v="${acao}"` : 'div'} class="card sk-stat ${acao ? 'sk-click' : ''} ${cor === 'red' && val !== brl(0) ? 'alerta' : ''}">
      <div class="sk-ic" style="--c:var(--${cor});--cs:var(--${cor}-soft)">${ic}</div>
      <div class="sk-stat-txt"><div class="sk-rot">${rot}</div><div class="sk-val">${val}</div><div class="sk-sub">${sub}</div></div>
    </${acao ? 'button' : 'div'}>`;

  // Clientes com mais dinheiro em aberto (todos os meses).
  const devedores = {};
  pendentes.forEach(({ v, b }) => {
    const k = v.cliente || 'Sem nome';
    const d = devedores[k] || (devedores[k] = { nome: k, tel: v.telefone, aberto: 0, atrasado: 0, parcelas: 0 });
    d.aberto += b.valor; d.parcelas++;
    if (b.vencimento < hoje) d.atrasado += b.valor;
  });
  const topDev = Object.values(devedores).sort((a, b) => b.atrasado - a.atrasado || b.aberto - a.aberto).slice(0, 6);

  return `
    <div class="pf-topo">
      <div><h2>Contas a receber</h2><p>Parcelas de boleto das suas vendas — marque quem pagou e cobre quem atrasou</p></div>
      <div class="toolbar">${monthPicker()}</div>
    </div>
    <div class="sk-stats">
      ${stat('📅', 'blue', `A receber em ${monthLabel(ui.mes)}`, brl(totalMes), `${doMes.length} parcela(s)`)}
      ${stat('✅', 'green', 'Recebido no mês', `<span class="pos">${brl(recebidoMes)}</span>`, `<div class="sk-meter"><i style="width:${pctRecebido}%"></i></div>${pct(pctRecebido)} do mês`)}
      ${stat('⏳', 'amber', 'Vencem em 7 dias', brl(soma(semana)), `${semana.length} parcela(s)`, 'avencer')}
      ${stat('🚨', 'red', 'Atrasados', brl(soma(atrasados)), atrasados.length ? `${atrasados.length} parcela(s) · ver →` : 'Ninguém atrasado', 'atrasados')}
      ${stat('💼', 'blue', 'Em aberto (total)', brl(soma(pendentes)), `${pendentes.length} parcela(s) em ${Object.keys(devedores).length} cliente(s)`)}
    </div>
    <div class="grid cols-3-1 pf-lado">
      <div class="card sk-painel">
        <div class="sk-filtros" style="padding-top:0">
          <div class="tabs sk-seg">${[['mes', 'Do mês'], ['avencer', 'A vencer'], ['atrasados', `Atrasados${atrasados.length ? ` <span class="sk-conta bol-conta">${atrasados.length}</span>` : ''}`], ['pagos', 'Pagos']].map(([k, n]) => `<button class="${filtro === k ? 'on' : ''}" data-action="filtro-boleto" data-v="${k}">${n}</button>`).join('')}</div>
          <label class="sk-busca"><span>🔍</span><input type="search" placeholder="Buscar cliente, telefone ou aparelho" data-bind="boletoBusca" value="${esc(ui.boletoBusca)}"></label>
        </div>
        ${filtro === 'atrasados' || filtro === 'avencer' ? `<p class="hint" style="margin:-4px 0 10px">Mostrando ${filtro === 'atrasados' ? 'atrasados' : 'parcelas a vencer'} de todos os meses.</p>` : ''}
        ${lista.length ? `<div class="table-wrap"><table class="erp-tabela sk-tabela">
          <thead><tr><th>Vencimento</th><th>Cliente</th><th>Aparelho</th><th>Parcela</th><th class="num">Valor</th><th>Pago em</th><th class="erp-btns"></th></tr></thead>
          <tbody>${lista.map(({ v, b }) => {
            const st = situacaoBoleto(b);
            const pagas = v.boletos.filter(x => x.pago).length;
            return `<tr>
              <td><div class="cell-title">${fmtDate(b.vencimento)}</div><span class="sk-pill ${st.cls}" style="margin-top:4px">${st.txt}</span></td>
              <td><div class="sk-prod"><span class="bol-av">${iniciais(v.cliente)}</span><div><div class="cell-title">${esc(v.cliente || 'Sem nome')}</div><div class="cell-sub">${esc(v.telefone || 'sem telefone')}</div></div></div></td>
              <td>${esc(v.descricao)}</td>
              <td><div class="bol-parc"><b>${b.n}/${v.boletos.length}</b><div class="bol-pontos">${v.boletos.map(x => `<i class="${x.pago ? 'ok' : x.n === b.n ? 'esta' : ''}"></i>`).join('')}</div></div><div class="cell-sub">${pagas} paga(s)</div></td>
              <td class="num"><b>${brl(b.valor)}</b></td>
              <td><input class="bol-data" type="date" data-action="data-boleto" data-venda="${v.id}" data-parcela="${b.n}" value="${b.dataPagamento || ''}"></td>
              <td class="num erp-btns">
                ${b.pago ? `<button class="btn sm" data-action="boleto-pagar" data-venda="${v.id}" data-parcela="${b.n}" title="Desfazer">↩ Desfazer</button>`
                  : `<button class="btn sm primary" data-action="boleto-pagar" data-venda="${v.id}" data-parcela="${b.n}">✓ Recebi</button>${digitos(v.telefone).length >= 10 ? `<button class="sk-icone" data-action="cobrar-boleto" data-venda="${v.id}" data-parcela="${b.n}" title="Cobrar no WhatsApp">💬</button>` : ''}`}
              </td>
            </tr>`;
          }).join('')}</tbody>
          <tfoot><tr><td colspan="4"><b>${lista.length} parcela(s)</b></td><td class="num"><b>${brl(soma(lista))}</b></td><td colspan="2"></td></tr></tfoot>
        </table></div>` : `<div class="sk-vazio"><div>${filtro === 'atrasados' ? '🎉' : '📭'}</div><b>${filtro === 'atrasados' ? 'Nenhum boleto atrasado' : 'Nenhuma parcela aqui'}</b><p>${filtro === 'mes' ? `Nenhum boleto vence em ${monthLabel(ui.mes)}.` : 'Troque o filtro ou o mês para ver outras parcelas.'}</p></div>`}
      </div>
      <div class="card">
        <div class="card-head"><div><h3>Quem está devendo</h3><p>Saldo em aberto por cliente</p></div></div>
        ${topDev.length ? `<div class="bol-devs">${topDev.map(d => `<div class="bol-dev">
          <span class="bol-av">${iniciais(d.nome)}</span>
          <div><b>${esc(d.nome)}</b><span>${d.parcelas} parcela(s)${d.atrasado ? ` · <em class="neg">${brl(d.atrasado)} atrasado</em>` : ''}</span></div>
          <strong>${brl(d.aberto)}</strong>
        </div>`).join('')}</div>` : '<p class="hint">Ninguém devendo. 🎉</p>'}
      </div>
    </div>`;
}

function marcarBoletoPago(vendaId, n, pago) {
  const v = state.vendas.find(x => x.id === vendaId);
  const b = v && v.boletos && v.boletos.find(x => x.n === n);
  if (!b) return;
  b.pago = pago;
  // Ao marcar como recebido sem data, assume hoje; ao desfazer, limpa a data.
  if (pago && !b.dataPagamento) b.dataPagamento = todayISO();
  if (!pago) b.dataPagamento = null;
  sincronizarBoletos(v);
  save(); rerender();
  toast(pago ? `Parcela ${b.n}/${v.boletos.length} recebida: +${brl(b.valor)} no caixa.` : 'Pagamento desfeito: a parcela saiu do caixa.');
}

function definirDataBoleto(vendaId, n, data) {
  const v = state.vendas.find(x => x.id === vendaId);
  const b = v && v.boletos && v.boletos.find(x => x.n === n);
  if (!b) return;
  if (b.pago && !dataValida(data)) return rerender();
  b.dataPagamento = data || null;
  sincronizarBoletos(v);
  save(); rerender();
}

function cobrarBoleto(vendaId, n) {
  const v = state.vendas.find(x => x.id === vendaId);
  const b = v && v.boletos && v.boletos.find(x => x.n === n);
  if (!b) return;
  let tel = digitos(v.telefone);
  if (tel.length <= 11) tel = '55' + tel;
  const atrasado = b.vencimento < todayISO();
  const texto = `Olá${v.cliente ? ', ' + v.cliente.split(' ')[0] : ''}! Tudo bem? Aqui é da ${state.config.loja || 'loja'}.\n\n` +
    `Passando para lembrar da parcela ${b.n}/${v.boletos.length} do boleto do ${v.descricao}, no valor de ${brl(b.valor)}, ` +
    `${atrasado ? `que venceu em ${fmtDate(b.vencimento)}` : `com vencimento em ${fmtDate(b.vencimento)}`}.\n\nQualquer dúvida, é só chamar. Obrigado!`;
  window.open('https://wa.me/' + tel + '?text=' + encodeURIComponent(texto), '_blank', 'noopener');
}

/* ---------- Parcelamento & Juros ---------- */
function renderParcelamento() {
  const valor = dinheiro(ui.simValor);
  const t = state.config.taxas;
  const r = resumoMes(ui.mes);
  // Por pagamento, não por venda: uma venda dividida em Pix + Crédito entra
  // com cada pedaço na coluna certa, em vez de jogar o valor cheio em "cartão".
  const linhas = r.vendas.flatMap(v => pagamentosDe(v).map(p => ({ ...p, venda: v })));
  const cartao = linhas.filter(p => p.forma === 'credito' || p.forma === 'debito');
  const pix = linhas.filter(p => p.forma === 'pix' || p.forma === 'dinheiro');
  const soma = (ps, k) => ps.reduce((s, p) => s + p[k], 0);

  return `
    <div class="grid cols-3-1">
      <div class="card">
        <div class="card-head">
          <div><h3>Simulador de parcelamento</h3><p>Quanto cobrar do cliente para receber o valor à vista</p></div>
          <div class="toolbar"><span class="muted">Valor à vista</span><input ${ATTR_DINHEIRO} data-bind="simValor" value="${esc(ui.simValor)}" style="width:140px"></div>
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>Forma</th><th class="num">Taxa</th><th class="num">Cliente paga (repassando)</th><th class="num">Parcela</th><th class="num">Juros ao cliente</th><th class="num">Você recebe sem repassar</th></tr></thead>
          <tbody>
            ${[['pix', 1], ['debito', 1], ...t.credito.map((_, i) => ['credito', i + 1])].map(([forma, n]) => {
              const rep = calcVenda({ preco: valor, forma, parcelas: n, repassar: true });
              const sem = calcVenda({ preco: valor, forma, parcelas: n, repassar: false });
              return `<tr>
                <td><b>${forma === 'credito' ? `Crédito ${n}x` : FORMAS[forma].nome}</b></td>
                <td class="num">${pct(rep.taxaPct)}</td>
                <td class="num"><b>${brl(rep.cobrado)}</b></td>
                <td class="num">${forma === 'credito' ? `${n}x ${brl(rep.parcelaValor)}` : '—'}</td>
                <td class="num ${rep.jurosCliente ? 'neg' : ''}">${rep.jurosCliente ? '+' + brl(rep.jurosCliente) : '—'}</td>
                <td class="num">${brl(sem.liquido)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table></div>
      </div>
      <div class="grid" style="align-content:start">
        <div class="card">
          <div class="card-head"><div><h3>Pix x Cartão</h3><p>${monthLabel(ui.mes)}</p></div>${monthPicker()}</div>
          <div class="summary">
            <div><span>Pix / dinheiro</span><b>${pix.length} · ${brl(soma(pix, 'cobrado'))}</b></div>
            <div><span>Cartão (débito/crédito)</span><b>${cartao.length} · ${brl(soma(cartao, 'cobrado'))}</b></div>
            <div><span>Juros pagos pelos clientes</span><b>${brl(r.juros)}</b></div>
            <div><span>Taxas pagas à maquininha</span><b class="neg">-${brl(r.taxas)}</b></div>
            <div class="total"><span>Custo de taxa absorvido por você</span><span class="neg">${brl(Math.max(0, r.taxas - r.juros))}</span></div>
          </div>
        </div>
        <div class="card">
          <h3 style="font-size:15px;margin-bottom:8px">Como funciona</h3>
          <p class="hint"><b>Repassando:</b> o cliente paga o valor + a taxa, e você recebe o preço à vista cheio.<br><b>Sem repassar:</b> o cliente paga o preço à vista e a taxa sai do seu lucro.<br><br>As taxas são editáveis em <a href="#config" style="color:var(--primary);font-weight:600">Configurações</a>.</p>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-head"><div><h3>Vendas parceladas no mês</h3></div></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Data</th><th>Aparelho</th><th>Cliente</th><th>Pagamento</th><th class="num">À vista</th><th class="num">Cobrado</th><th class="num">Juros cliente</th><th class="num">Taxa</th><th class="num">Líquido</th></tr></thead>
        <tbody>
          ${cartao.length ? cartao.map(p => `<tr>
            <td>${fmtDate(p.venda.data)}</td><td>${esc(p.venda.descricao)}</td><td>${esc(p.venda.cliente || '—')}</td>
            <td>${formaBadge(p)}</td><td class="num">${brl(p.valor)}</td><td class="num">${brl(p.cobrado)}</td>
            <td class="num">${p.jurosCliente ? brl(p.jurosCliente) : '—'}</td><td class="num neg">-${brl(p.taxaValor)}</td><td class="num"><b>${brl(p.liquido)}</b></td>
          </tr>`).join('') : `<tr><td colspan="9" class="empty">Nenhuma venda no cartão neste mês.</td></tr>`}
        </tbody>
      </table></div>
    </div>`;
}

/* ---------- Configurações ---------- */
/* ---------- Simular margem ---------- */
// A conta de antes de comprar: quanto sobra entre pagar X e vender por Y,
// já com a taxa da maquininha da forma de pagamento escolhida.
function simulacao(compra, extras, venda, forma, parcelas, repassar) {
  const c = calcVenda({ preco: venda, forma, parcelas, repassar });
  const custo = round2(compra + extras);
  const lucro = round2(c.liquido - custo);
  return { ...c, custo, lucro, margem: c.cobrado ? (lucro / c.cobrado) * 100 : 0, markup: custo ? (lucro / custo) * 100 : 0 };
}

// Preço à vista para a margem desejada (lucro ÷ o que o cliente paga, como no resto da loja).
// Repassando, o cliente paga preço ÷ (1 − taxa); sem repassar, a taxa sai do preço.
function precoParaMargem(custo, metaPct, taxaPct, repassar) {
  const m = metaPct / 100, t = taxaPct / 100;
  const div = repassar ? 1 - m / (1 - t) : (1 - t) - m;
  return div > 0 ? round2(custo / div) : null;
}

// Nota rápida da margem, para o lojista decidir sem fazer conta.
function vereditoMargem(m) {
  if (m <= 0) return { cls: 'red', ic: '⛔', txt: 'Prejuízo', dica: 'Nesse preço você perde dinheiro. Suba o preço ou pague menos no aparelho.' };
  if (m < 10) return { cls: 'amber', ic: '⚠️', txt: 'Margem apertada', dica: 'Sobra pouco. Qualquer imprevisto (reparo, frete, desconto) come o lucro.' };
  if (m < 20) return { cls: 'blue', ic: '👍', txt: 'Margem razoável', dica: 'Dá lucro, mas com pouca folga para negociar.' };
  return { cls: 'green', ic: '🚀', txt: 'Ótimo negócio', dica: 'Boa margem, com espaço para dar desconto se precisar.' };
}

function renderSimulador() {
  const compra = dinheiro(ui.simCompra), venda = dinheiro(ui.simVenda), extras = dinheiro(ui.simExtras);
  const forma = ui.simForma;
  const max = state.config.taxas.credito.length;
  const parcelas = forma === 'credito' ? Math.min(max, Math.max(1, Number(ui.simParcelas) || 1)) : 1;
  const repassar = ui.simRepassar === 'sim';
  const pronto = compra > 0 && venda > 0;
  const s = simulacao(compra, extras, venda, forma, parcelas, repassar);
  const meta = dinheiro(ui.simMeta);
  const sugerido = compra > 0 ? precoParaMargem(compra + extras, meta, taxaPara(forma, parcelas), repassar) : null;
  const sug = sugerido ? simulacao(compra, extras, sugerido, forma, parcelas, repassar) : null;
  const ver = vereditoMargem(s.margem);
  const chips = (acao, atual, opcoes) => `<div class="tabs sk-seg sm-chips">${opcoes.map(([v, n]) => `<button class="${atual === v ? 'on' : ''}" data-action="${acao}" data-v="${v}">${n}</button>`).join('')}</div>`;
  const campo = (rot, bind, dica) => `<label class="field">${rot}<div class="sm-moeda"><span>R$</span><input ${ATTR_DINHEIRO} data-bind="${bind}" value="${esc(ui[bind])}" placeholder="0,00"></div>${dica ? `<small class="sm-dica">${dica}</small>` : ''}</label>`;
  // Barra "para onde vai o dinheiro": do que o cliente paga, quanto é taxa, custo e lucro.
  const base = Math.max(s.cobrado, s.custo + s.taxaValor) || 1;
  const fatia = (v, cor, nome) => v > 0 ? `<i style="width:${(v / base) * 100}%;background:${cor}" title="${nome}: ${brl(v)}"></i>` : '';
  const formasTabela = [['pix', 1], ['dinheiro', 1], ['debito', 1], ...state.config.taxas.credito.map((_, i) => ['credito', i + 1])].map(([f, n]) => ({ f, n, r: simulacao(compra, extras, venda, f, n, repassar) }));
  const melhorLucro = Math.max(...formasTabela.map(x => x.r.lucro));

  return `
    <div class="pf-topo">
      <div><h2>Simulador de margem</h2><p>Antes de fechar a compra: veja quanto sobra no bolso e por quanto precisa vender</p></div>
      ${pronto ? `<button class="btn primary" data-action="sim-cadastrar">✓ Comprei — cadastrar no estoque</button>` : ''}
    </div>
    <div class="grid sm-grade">
      <div class="card">
        <div class="card-head"><div><h3>1. Os números do negócio</h3><p>Quanto vai pagar e por quanto pretende vender</p></div>${compra || venda || extras ? '<button class="sk-limpar" data-action="sim-limpar">✕ Limpar</button>' : ''}</div>
        <div class="form-grid">
          ${campo('Vou pagar no aparelho', 'simCompra')}
          ${campo('Vou vender por (à vista)', 'simVenda')}
          ${campo('Outros custos', 'simExtras', 'Película, capinha, frete, reparo…')}
        </div>
        <div class="sm-bloco">
          <div class="sm-rot">Como o cliente vai pagar</div>
          ${chips('sim-forma', forma, Object.entries(FORMAS).filter(([k]) => k !== 'misto' && k !== 'boleto').map(([k, f]) => [k, f.nome]))}
          ${forma === 'credito' ? `<label class="field" style="margin-top:10px">Parcelas<select data-bind="simParcelas">${Array.from({ length: max }, (_, i) => `<option value="${i + 1}" ${String(parcelas) === String(i + 1) ? 'selected' : ''}>${i + 1}x — taxa ${pct(num(state.config.taxas.credito[i]))}</option>`).join('')}</select></label>` : ''}
        </div>
        ${s.taxaPct ? `<div class="sm-bloco">
          <div class="sm-rot">Taxa da maquininha (${pct(s.taxaPct)})</div>
          ${chips('sim-repassar', ui.simRepassar, [['sim', 'Cliente paga'], ['nao', 'Eu pago']])}
        </div>` : ''}
      </div>

      <div class="card sm-resultado ${pronto ? 'sm-' + ver.cls : ''}">
        <div class="card-head"><div><h3>2. Resultado</h3><p>${pronto ? `${FORMAS[forma].nome}${forma === 'credito' ? ` em ${parcelas}x` : ''} · ${s.taxaPct ? (repassar ? 'cliente paga a taxa' : 'você paga a taxa') : 'sem taxa'}` : 'Preencha os valores ao lado'}</p></div></div>
        ${pronto ? `
        <div class="sm-lucro">
          <div class="sm-rot">Seu lucro</div>
          <div class="sm-grande ${s.lucro >= 0 ? 'pos' : 'neg'}">${brl(s.lucro)}</div>
          <span class="sk-pill sk-${ver.cls === 'blue' ? 'blue' : ver.cls}">${ver.ic} ${ver.txt}</span>
          <p class="sm-dica">${ver.dica}</p>
        </div>
        <div class="sm-metricas">
          <div><span>Margem</span><b class="${s.lucro >= 0 ? 'pos' : 'neg'}">${pct(s.margem)}</b></div>
          <div><span>Retorno</span><b class="${s.lucro >= 0 ? 'pos' : 'neg'}">${pct(s.markup)}</b></div>
          <div><span>Cliente paga</span><b>${brl(s.cobrado)}</b>${forma === 'credito' ? `<small>${parcelas}x ${brl(s.parcelaValor)}</small>` : ''}</div>
        </div>
        <div class="sm-rot" style="margin-top:16px">Para onde vai o dinheiro</div>
        <div class="cx-barra sm-barra">${fatia(s.custo, '#71717a', 'Custo')}${fatia(s.taxaValor, 'var(--red)', 'Taxa')}${fatia(Math.max(0, s.lucro), 'var(--green)', 'Lucro')}</div>
        <div class="cx-legenda">
          <span><i style="background:#71717a"></i>Custo <b>${brl(s.custo)}</b></span>
          ${s.taxaValor ? `<span><i style="background:var(--red)"></i>Taxa <b>${brl(s.taxaValor)}</b></span>` : ''}
          <span><i style="background:var(--green)"></i>Lucro <b>${brl(s.lucro)}</b></span>
        </div>`
        : `<div class="sk-vazio" style="padding:30px 10px"><div>🧮</div><b>Coloque quanto vai pagar e por quanto vai vender</b><p>O lucro, a margem e a nota do negócio aparecem aqui na hora.</p></div>`}
      </div>

      <div class="card sm-meta">
        <div class="card-head"><div><h3>3. Por quanto vender?</h3><p>Escolha a margem que você quer</p></div></div>
        <div class="sm-bloco" style="margin-top:0">
          ${chips('sim-meta', String(meta), [['10', '10%'], ['15', '15%'], ['20', '20%'], ['25', '25%'], ['30', '30%']])}
          <label class="field" style="margin-top:10px">Ou digite (%)<input type="text" inputmode="decimal" data-bind="simMeta" value="${esc(ui.simMeta)}" placeholder="25"></label>
        </div>
        ${compra > 0 ? (sug ? `
        <div class="sm-sugerido">
          <div class="sm-rot">Venda por (à vista)</div>
          <div class="sm-grande">${brl(sugerido)}</div>
          <div class="sm-dica">Cliente paga ${brl(sug.cobrado)}${forma === 'credito' ? ` em ${parcelas}x` : ''} · lucro de <b class="pos">${brl(sug.lucro)}</b></div>
          <button class="btn primary" style="margin-top:12px;width:100%" data-action="sim-usar-preco" data-v="${sugerido}">Usar esse preço</button>
        </div>` : `<p class="hint sm-aviso">Com essa taxa da maquininha não dá para chegar a ${pct(meta)} de margem. Tente uma margem menor ou deixe o cliente pagar a taxa.</p>`)
        : `<p class="hint sm-aviso">Preencha quanto vai pagar no aparelho para ver o preço certo.</p>`}
        <p class="hint" style="margin-top:14px">Margem = lucro ÷ o que o cliente paga. Retorno = lucro ÷ o que você gastou.</p>
      </div>
    </div>
    ${pronto ? `
    <div class="card">
      <div class="card-head"><div><h3>Lucro em cada forma de pagamento</h3><p>Pagando ${brl(compra + extras)} e vendendo por ${brl(venda)} à vista — ${repassar ? 'cliente paga a taxa' : 'você paga a taxa'}</p></div></div>
      <div class="table-wrap"><table class="erp-tabela sk-tabela">
        <thead><tr><th>Forma</th><th class="num">Taxa</th><th class="num">Cliente paga</th><th class="num">Você recebe</th><th class="num">Lucro</th><th>Margem</th><th></th></tr></thead>
        <tbody>
          ${formasTabela.map(({ f, n, r }) => {
            const v = vereditoMargem(r.margem);
            const atual = f === forma && n === parcelas;
            return `<tr class="${atual ? 'sm-atual' : ''}">
              <td><b>${f === 'credito' ? `Crédito ${n}x` : FORMAS[f].nome}</b>${atual ? ' <span class="sk-pill sk-gray">simulando</span>' : ''}</td>
              <td class="num">${pct(r.taxaPct)}</td>
              <td class="num">${brl(r.cobrado)}${f === 'credito' && n > 1 ? `<div class="cell-sub">${n}x ${brl(r.parcelaValor)}</div>` : ''}</td>
              <td class="num">${brl(r.liquido)}</td>
              <td class="num ${r.lucro >= 0 ? 'pos' : 'neg'}"><b>${brl(r.lucro)}</b>${r.lucro === melhorLucro ? ' 🏆' : ''}</td>
              <td><div class="sk-marg"><div class="sk-meter" style="width:80px"><i class="${r.margem < 0 ? 'neg' : ''}" style="width:${Math.max(0, Math.min(100, r.margem * 2.5))}%"></i></div>${pct(r.margem)}</div></td>
              <td><span class="sk-pill sk-${v.cls}">${v.txt}</span></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table></div>
    </div>` : ''}`;
}

function renderConfig() {
  const c = state.config;
  return `
    <div class="grid cols-2">
      <form class="card" data-form="config">
        <div class="card-head"><div><h3>Loja e taxas da maquininha</h3><p>Usadas no cálculo de juros e lucro das vendas</p></div></div>
        <div class="form-grid">
          <label class="field">Nome da loja<input name="loja" value="${esc(c.loja)}"></label>
          <label class="field">Alerta de aparelho parado (dias)<input name="diasAlerta" type="number" min="1" value="${c.diasAlerta}"></label>
          <label class="field">Taxa Pix (%)<input name="pix" type="number" step="0.01" min="0" value="${c.taxas.pix}"></label>
          <label class="field">Taxa Débito (%)<input name="debito" type="number" step="0.01" min="0" value="${c.taxas.debito}"></label>
          ${c.taxas.credito.map((v, i) => `<label class="field">Crédito ${i + 1}x (%)<input name="credito${i}" type="number" step="0.01" min="0" value="${v}"></label>`).join('')}
        </div>
        <div class="card-head" style="margin-top:22px"><div><h3>Recibo e garantia</h3><p>Aparecem no recibo impresso e na mensagem de WhatsApp</p></div></div>
        <div class="form-grid">
          <label class="field">CNPJ / CPF<input name="documento" value="${esc(c.documento)}"></label>
          <label class="field">Telefone / WhatsApp<input name="telefone" value="${esc(c.telefone)}"></label>
          <label class="field full">Endereço<input name="endereco" value="${esc(c.endereco)}"></label>
          <label class="field">Garantia padrão (dias)<input name="garantiaDias" type="number" min="0" max="730" value="${num(c.garantiaDias)}"></label>
          <label class="field full">Termos da garantia<textarea name="termos" rows="14" maxlength="10000">${esc(c.termos)}</textarea></label>
          <p class="hint full">Deixe uma linha terminando em "Cliente:", "Data da compra:" ou "Data de entrega:" (sem nada depois) que o nome e as datas da venda são preenchidos sozinhos ao imprimir o recibo ou mandar no WhatsApp. Se preferir, também pode usar <code>{{cliente}}</code>, <code>{{dataCompra}}</code> e <code>{{dataEntrega}}</code> em qualquer parte do texto.</p>
        </div>
        <div class="form-actions"><button class="btn primary">Salvar configurações</button></div>
      </form>
      <div class="grid" style="align-content:start">
        <div class="card">
          <div class="card-head"><div><h3>Backup dos dados</h3><p>Seus dados ficam salvos na sua conta. Baixe uma cópia de vez em quando por segurança.</p></div></div>
          <div class="toolbar">
            <button class="btn primary" data-action="exportar">⬇ Baixar backup</button>
            <label class="btn">⬆ Restaurar backup<input type="file" accept="application/json" data-action="importar" hidden></label>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><div><h3>Zona de perigo</h3></div></div>
          <div class="toolbar">
            <button class="btn" data-action="exemplo">Carregar dados de exemplo</button>
            <button class="btn danger" data-action="limpar">Apagar todos os dados</button>
          </div>
        </div>
      </div>
    </div>`;
}

function salvarConfig(form) {
  const f = Object.fromEntries(new FormData(form));
  const c = state.config;
  c.loja = f.loja.trim() || 'Minha Loja';
  c.diasAlerta = Math.max(1, parseInt(f.diasAlerta) || 30);
  c.documento = f.documento.trim();
  c.telefone = f.telefone.trim();
  c.endereco = f.endereco.trim();
  c.garantiaDias = Math.min(730, Math.max(0, parseInt(f.garantiaDias) || 0));
  c.termos = f.termos.trim() || TERMOS_PADRAO;
  c.taxas.pix = num(f.pix);
  c.taxas.debito = num(f.debito);
  c.taxas.credito = c.taxas.credito.map((_, i) => num(f['credito' + i]));
  save(); rerender(); toast('Configurações salvas.');
}

function exportar() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `backup-wonner-loja-${todayISO()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Backups do CelGestor (antes de virar Wonner Loja) têm ids curtos, e o servidor
// só aceita UUID. Troca cada id e corrige as ligações (venda → aparelho, caixa → compra/venda).
function reidentificar(s) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const novo = {};
  const id = old => old == null ? old : UUID.test(old) ? old : (novo[old] = novo[old] || uid());
  const aparelhos = s.aparelhos.map(a => ({ ...a, id: id(a.id) }));
  const vendas = s.vendas.map(v => ({
    ...v, id: id(v.id), aparelhoId: id(v.aparelhoId),
    ...(v.troca ? { troca: { ...v.troca, aparelhoId: id(v.troca.aparelhoId) } } : {})
  }));
  const caixa = s.caixa.map(l => ({
    ...l, id: id(l.id), ...(l.ref ? { ref: l.ref.replace(/:(.+)$/, (_, x) => ':' + id(x)) } : {})
  }));
  return { ...s, aparelhos, vendas, caixa };
}

function importar(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const s = JSON.parse(reader.result);
      if (!Array.isArray(s.aparelhos) || !Array.isArray(s.vendas) || !Array.isArray(s.caixa)) throw new Error();
      if (!confirm('Restaurar este backup? Os dados atuais serão substituídos.')) return;
      state = normalize(reidentificar(s));
      migrarBoletosCaixa();
      save(); rerender(); toast('Backup restaurado.');
    } catch { toast('Arquivo de backup inválido.'); }
  };
  reader.readAsText(file);
}

function carregarExemplo() {
  if ((state.aparelhos.length || state.caixa.length) && !confirm('Substituir os dados atuais por dados de exemplo?')) return;
  const config = state.config;
  state = { config, aparelhos: [], vendas: [], caixa: [] };
  const diasAtras = n => { const d = new Date(); d.setDate(d.getDate() - n); return d.toLocaleDateString('sv-SE'); };
  state.caixa.push({ id: uid(), data: diasAtras(170), tipo: 'entrada', categoria: 'Aporte', descricao: 'Caixa inicial', valor: 40000 });
  const modelos = [
    ['Apple', 'iPhone 13', '128GB', 'Meia-noite', 'Seminovo', 2350, 2999],
    ['Apple', 'iPhone 14 Pro', '256GB', 'Roxo-profundo', 'Seminovo', 4300, 5299],
    ['Apple', 'iPhone 12', '64GB', 'Azul', 'Usado', 1500, 1999],
    ['Samsung', 'Galaxy S23', '256GB', 'Preto', 'Seminovo', 2400, 3099],
    ['Xiaomi', 'Redmi Note 13', '256GB', 'Verde', 'Novo', 1050, 1449],
    ['Motorola', 'Edge 40', '256GB', 'Preto', 'Novo', 1600, 2199],
    ['Apple', 'iPhone 15', '128GB', 'Rosa', 'Seminovo', 3900, 4699],
    ['Samsung', 'Galaxy A55', '128GB', 'Azul', 'Novo', 1500, 1999],
    ['Apple', 'iPhone 11', '128GB', 'Branco', 'Usado', 1150, 1599],
    ['Xiaomi', 'Poco X6 Pro', '512GB', 'Amarelo', 'Novo', 1700, 2299],
    ['Apple', 'iPhone 13 Pro Max', '256GB', 'Grafite', 'Seminovo', 3800, 4599],
    ['Samsung', 'Galaxy S22', '128GB', 'Branco', 'Usado', 1600, 2099]
  ];
  // índice do aparelho → [dias até vender, forma, parcelas]
  const vendidos = { 0: [12, 'pix', 1], 1: [25, 'credito', 10], 2: [9, 'pix', 1], 3: [40, 'credito', 12], 4: [18, 'debito', 1], 5: [30, 'credito', 3], 8: [45, 'credito', 6], 9: [38, 'pix', 1], 10: [20, 'credito', 12] };
  modelos.forEach((m, i) => {
    const compra = 160 - i * 13;
    const a = { id: uid(), status: 'estoque', marca: m[0], modelo: m[1], armazenamento: m[2], cor: m[3], condicao: m[4], bateria: m[4] === 'Novo' ? 100 : 85 + (i % 10), fornecedor: i % 2 ? 'Fornecedor SP' : 'Particular', imei: String(350000000000000 + i * 7919), dataCompra: diasAtras(compra), custo: m[5], precoVenda: m[6], obs: '' };
    state.aparelhos.push(a);
    state.caixa.push({ id: uid(), data: a.dataCompra, tipo: 'saida', categoria: 'Compra de aparelho', descricao: 'Compra ' + nomeAparelho(a), valor: a.custo, ref: 'compra:' + a.id });
    if (vendidos[i]) {
      const [dias, forma, parcelas] = vendidos[i];
      const data = diasAtras(Math.max(0, compra - dias));
      const c = calcVenda({ preco: a.precoVenda, forma, parcelas, repassar: i % 3 !== 2 });
      const v = { id: uid(), aparelhoId: a.id, descricao: nomeAparelho(a), dataCompra: a.dataCompra, data, cliente: ['Ana Souza', 'Bruno Lima', 'Carla Dias', 'Diego Rocha', 'Elisa Prado', 'Felipe Melo', 'Gabi Nunes', 'Hugo Reis', 'Igor Alves', 'Júlia Castro', 'Lucas Pinto'][i], telefone: '', forma, parcelas, repassar: i % 3 !== 2 && c.taxaPct > 0, preco: a.precoVenda, ...c, custo: a.custo, lucro: round2(c.liquido - a.custo) };
      state.vendas.push(v);
      a.status = 'vendido';
      state.caixa.push({ id: uid(), data, tipo: 'entrada', categoria: 'Venda', descricao: 'Venda ' + v.descricao + ' — ' + v.cliente, valor: v.liquido, ref: 'venda:' + v.id });
    }
  });
  [150, 120, 90, 60, 30, 0].forEach(n => state.caixa.push({ id: uid(), data: diasAtras(n), tipo: 'saida', categoria: 'Despesa', descricao: 'Aluguel e internet', valor: 1200 }));
  save(); rerender(); toast('Dados de exemplo carregados.');
}

/* ---------- Modal ---------- */
function openModal(title, html) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal').hidden = false;
  const form = $('#modalBody form');
  if (form?.dataset.form === 'venda') updateVendaResumo(form);
  if (form?.dataset.form === 'aparelho') updatePrevLucro(form);
  setTimeout(() => $('#modalBody input:not([type=hidden]), #modalBody select')?.focus(), 30);
}

function closeModal() { $('#modal').hidden = true; $('#modalBody').innerHTML = ''; }

/* ---------- Eventos ---------- */
document.addEventListener('click', e => {
  if (e.target.closest('[data-close]') || e.target.id === 'modal') return closeModal();
  if (e.target.closest('#menuBtn')) return $('#sidebar').classList.toggle('open');
  if (e.target.closest('#grupoFinanceiro > summary')) {
    // O <details> só troca de estado depois do clique: lê no próximo tique.
    return setTimeout(() => localStorage.setItem('lojaFinanceiroAberto', $('#grupoFinanceiro').open ? '1' : '0'));
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.tagName === 'INPUT') return;
  if (el.dataset.action === 'sair') return sair();
  if (!usuario) return; // dados ainda não chegaram do servidor
  const id = el.dataset.id;
  switch (el.dataset.action) {
    case 'nova-compra': return openModal('Comprar aparelho', formAparelho());
    case 'editar-aparelho': return openModal('Editar aparelho', formAparelho(state.aparelhos.find(a => a.id === id)));
    case 'manutencao': return openModal('Mandar para manutenção', formManutencao(state.aparelhos.find(a => a.id === id)));
    case 'retorno-manutencao': return openModal('Voltou da manutenção', formRetorno(state.aparelhos.find(a => a.id === id)));
    case 'excluir-aparelho': return excluirAparelho(id);
    case 'nova-venda': return openModal('Nova venda', formVenda());
    case 'vender': return openModal('Nova venda', formVenda(id));
    case 'excluir-venda': return excluirVenda(id);
    case 'sim-forma': ui.simForma = el.dataset.v; return rerender();
    case 'sim-repassar': ui.simRepassar = el.dataset.v; return rerender();
    case 'sim-meta': ui.simMeta = el.dataset.v; return rerender();
    case 'sim-limpar': Object.assign(ui, { simCompra: '', simVenda: '', simExtras: '' }); return rerender();
    case 'sim-usar-preco': ui.simVenda = campoDinheiro(Number(el.dataset.v)); return rerender();
    case 'sim-cadastrar': {
      const extras = dinheiro(ui.simExtras);
      return openModal('Comprar aparelho', formAparelho({
        custo: round2(dinheiro(ui.simCompra) + extras), precoVenda: dinheiro(ui.simVenda),
        obs: extras ? `Custo inclui ${brl(extras)} de outros custos` : ''
      }));
    }
    case 'recibo': return imprimirRecibo(id);
    case 'whatsapp': return mandarWhatsapp(id);
    case 'editar-lancamento': return openModal('Editar lançamento', formLancamento(state.caixa.find(l => l.id === id)));
    case 'novo-lancamento': return openModal('Lançamento no caixa', formLancamento());
    case 'novo-brinde': return openModal('Comprar brindes', formBrinde());
    case 'sacar-lucro': return openModal('Sacar lucro', formSaque());
    case 'novo-insumo': return openModal('Gasto com insumos', formInsumo());
    case 'excluir-lancamento':
      if (!confirm('Excluir este lançamento?')) return;
      state.caixa = state.caixa.filter(l => l.id !== id);
      save(); rerender(); return toast('Lançamento excluído.');
    case 'filtro-estoque': ui.estoqueFiltro = el.dataset.v; ui.estoquePend = ''; return rerender();
    case 'visao-estoque': ui.estoqueVisao = el.dataset.v; ui.estoquePend = ''; return rerender();
    case 'pendencia-estoque':
      Object.assign(ui, { estoqueVisao: 'itens', estoqueFiltro: 'estoque', estoquePend: ui.estoquePend === el.dataset.v ? '' : el.dataset.v });
      return rerender();
    case 'ficha-aparelho': return openModal('Ficha do aparelho', fichaAparelho(state.aparelhos.find(a => a.id === id)));
    case 'caixa-conferir': ui.cfoAba = 'conferir'; return; // o link abre o CFO nessa aba
    case 'usar-preco': el.closest('form').precoVenda.value = campoDinheiro(Number(el.dataset.v)); return;
    case 'ordenar-estoque':
      ui.estoqueDir = ui.estoqueOrdem === el.dataset.v && ui.estoqueDir === 'asc' ? 'desc' : 'asc';
      ui.estoqueOrdem = el.dataset.v;
      return rerender();
    case 'limpar-filtros-estoque':
      Object.assign(ui, { estoqueBusca: '', estoqueCondicao: '', estoqueMarca: '', estoqueOrigem: '', estoquePend: '' });
      return rerender();
    case 'estoque-csv': return exportarEstoqueCsv();
    case 'cfo-resumo': return openModal('📋 Resumo do CFO', htmlResumo(monthOf(todayISO())));
    case 'resumo-copiar': return navigator.clipboard.writeText(textoResumo(el.dataset.v)).then(() => toast('Resumo copiado.'), () => toast('Não deu para copiar.'));
    case 'resumo-whats': return window.open('https://wa.me/?text=' + encodeURIComponent(textoResumo(el.dataset.v)), '_blank', 'noopener');
    case 'cfo-aba': ui.cfoAba = el.dataset.v; return rerender();
    case 'cfo-ir-achei': e.preventDefault(); ui.cfoAba = 'conferir'; rerender(); return document.getElementById('cfo-achei')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    case 'cfo-filtro': ui.cfoFiltro = el.dataset.v; return rerender();
    case 'cfo-ir-conferir': e.preventDefault(); ui.cfoAba = 'conferir'; rerender(); document.getElementById('cfo-conferir')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return document.querySelector('[data-bind="cfoBanco"]')?.focus({ preventScroll: true });
    case 'cfo-reinveste': state.config.reinvestePct = Number(el.dataset.v); save(); return rerender();
    case 'cfo-credito': state.config.creditoRecebe = el.dataset.v; save(); return rerender();
    case 'cfo-corrigir': {
      const p = problemasCaixa()[Number(el.dataset.i)];
      if (!p) return;
      corrigirProblema(p); save(); rerender(); return toast('Corrigido.');
    }
    case 'cfo-corrigir-tudo': {
      const ps = problemasCaixa().filter(x => x.corrige && x.tipo !== 'compra-falta' && x.tipo !== 'duplicado');
      if (!confirm(`Corrigir ${ps.length} lançamento(s)?\n\n• Remove os lançamentos sem dono\n• Acerta valores, lucros, boletos e sinais errados\n• Tira do estoque aparelho que já foi vendido\n• Lança no caixa as vendas que ficaram de fora\n\nDuplicados e compras sem saída você confere um por um.`)) return;
      ps.forEach(corrigirProblema); save(); rerender(); return toast(`${ps.length} correção(ões) feita(s).`);
    }
    case 'cfo-salvar': salvarConferencia(); save(); rerender(); return toast('Conferência salva.');
    case 'cfo-ajuste': {
      const c = conferencia();
      if (!confirm(`Lançar ${c.diferenca > 0 ? 'uma entrada' : 'uma saída'} de ${brl(Math.abs(c.diferenca))} como "${CAT_AJUSTE}"?\n\nO caixa do sistema passa a bater com o banco. Faça isso só depois de procurar o que faltou lançar.`)) return;
      // Registra a conferência antes do ajuste, para o histórico guardar a diferença que existia.
      salvarConferencia(true);
      state.caixa.push({ id: uid(), data: todayISO(), tipo: c.diferenca > 0 ? 'entrada' : 'saida', categoria: CAT_AJUSTE, descricao: 'Ajuste da conferência com o banco', valor: Math.abs(c.diferenca) });
      save(); rerender(); return toast('Ajuste lançado. Caixa conferido.');
    }
    case 'excluir-procura':
      state.config.procuras = (state.config.procuras || []).filter(p => p.id !== id);
      save(); rerender(); return toast('Pedido apagado.');
    case 'filtro-garantia': Object.assign(ui, { garantiaFiltro: el.dataset.v, garantiaBusca: '' }); return rerender();
    case 'filtro-boleto': ui.boletoFiltro = el.dataset.v; return rerender();
    case 'boleto-pagar': {
      const v = state.vendas.find(x => x.id === el.dataset.venda);
      const b = v && v.boletos && v.boletos.find(x => x.n === Number(el.dataset.parcela));
      return b && marcarBoletoPago(v.id, b.n, !b.pago);
    }
    case 'cobrar-boleto': return cobrarBoleto(el.dataset.venda, Number(el.dataset.parcela));
    case 'ver-parados':
      Object.assign(ui, { estoqueVisao: 'itens', estoqueFiltro: 'estoque', estoqueOrdem: 'dias', estoqueDir: 'desc', estoquePend: '' });
      return rerender();
    case 'exportar': return exportar();
    case 'sair': return sair();
    case 'exemplo': return carregarExemplo();
    case 'limpar':
      if (!confirm('Apagar TODOS os dados? Esta ação não pode ser desfeita. Faça um backup antes.')) return;
      state = { config: state.config, aparelhos: [], vendas: [], caixa: [] };
      save(); rerender(); return toast('Dados apagados.');
  }
});

document.addEventListener('input', e => {
  const t = e.target;
  if (t.dataset.bind) {
    ui[t.dataset.bind] = t.value;
    const pos = t.selectionStart;
    rerender();
    const again = document.querySelector(`[data-bind="${t.dataset.bind}"]`);
    if (again && t.type !== 'month') { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } }
    return;
  }
  const form = t.form;
  if (form?.dataset.form === 'venda') updateVendaResumo(form, t.name === 'aparelhoId');
  if (form?.dataset.form === 'aparelho') updatePrevLucro(form);
  if (form?.dataset.form === 'lancamento' && t.name === 'tipo') {
    form.categoria.innerHTML = CATEGORIAS_CAIXA[t.value].map(c => `<option>${c}</option>`).join('');
  }
});

document.addEventListener('change', e => {
  if (e.target.dataset.action === 'importar' && e.target.files[0]) importar(e.target.files[0]);
  if (e.target.dataset.action === 'cfo-politica') {
    // Campo vazio volta para o padrão (null, porque o servidor mescla campos).
    state.config[e.target.dataset.v] = e.target.value.trim() === '' ? null : Math.max(0, dinheiro(e.target.value));
    save(); rerender(); return toast('Regra salva.');
  }
  if (e.target.dataset.action === 'resumo-mes') { $('#modalBody').innerHTML = htmlResumo(e.target.value); return; }
  if (e.target.dataset.action === 'marcar-boleto') return marcarBoletoPago(e.target.dataset.venda, Number(e.target.dataset.parcela), e.target.checked);
  if (e.target.dataset.action === 'data-boleto') return definirDataBoleto(e.target.dataset.venda, Number(e.target.dataset.parcela), e.target.value);
  if (e.target.form?.dataset.form === 'venda' && e.target.name === 'formas') updateFormasSplit(e.target.form);
  if (e.target.form?.dataset.form === 'venda') updateVendaResumo(e.target.form, e.target.name === 'aparelhoId');
  if (e.target.form?.dataset.form === 'brinde' && e.target.name === 'tipo') {
    const marcados = [...e.target.form.querySelectorAll('input[name="tipo"]:checked')].map(c => c.value);
    e.target.form.descricao.value = marcados.join(', ');
  }
  if (e.target.form?.dataset.form === 'insumo' && e.target.name === 'itens') {
    const marcados = [...e.target.form.querySelectorAll('input[name="itens"]:checked')].map(c => c.value);
    e.target.form.descricao.value = marcados.join(', ');
  }
});

document.addEventListener('submit', e => {
  const form = e.target;
  e.preventDefault();
  ({ aparelho: salvarAparelho, venda: salvarVenda, lancamento: salvarLancamento, config: salvarConfig, brinde: salvarBrinde, insumo: salvarInsumo, saque: salvarSaque, manutencao: salvarManutencao, retorno: salvarRetorno, preco: salvarPreco, procura: salvarProcura })[form.dataset.form]?.(form);
});

document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });

window.addEventListener('hashchange', () => { if (usuario) route(); });

/* ---------- Login (contas do Wonner Sols) ---------- */
const auth = {
  modo: 'login',
  textos: {
    login: ['Entrar', 'Acesse sua loja.', 'Entrar'],
    cadastro: ['Criar conta', 'Cadastre sua loja. A senha precisa de pelo menos 8 caracteres.', 'Criar conta'],
    recuperar: ['Recuperar senha', 'Enviaremos um link para redefinir sua senha.', 'Enviar link']
  },
  set(modo) {
    this.modo = modo;
    const [titulo, dica, botao] = this.textos[modo];
    $('#authTitle').textContent = titulo;
    $('#authHint').textContent = dica;
    $('#authSubmit').textContent = botao;
    $('#authSubmit').hidden = false;
    const form = $('#authForm');
    form.email.closest('label').hidden = false;
    $('#authSenha').hidden = modo === 'recuperar';
    form.senha.required = modo !== 'recuperar';
    form.senha.minLength = modo === 'cadastro' ? 8 : 1;
    form.senha.autocomplete = modo === 'login' ? 'current-password' : 'new-password';
    document.querySelectorAll('[data-auth]').forEach(a => (a.hidden = modo === 'login' ? a.dataset.auth === 'login' : a.dataset.auth !== 'login'));
    $('#authSemAcesso').hidden = true;
    this.msg('');
  },
  msg(texto, ok) {
    const el = $('#authMsg');
    el.hidden = !texto;
    el.textContent = texto;
    el.classList.toggle('ok', !!ok);
  },
  // Conta sem a loja liberada: o mesmo cartão, só com o aviso e a saída.
  semAcesso(texto) {
    $('#auth').hidden = false;
    $('#authTitle').textContent = 'Loja não liberada';
    $('#authHint').textContent = texto || 'A Wonner Loja ainda não foi liberada para esta conta. Fale com o suporte para liberar.';
    $('#authForm').email.closest('label').hidden = true;
    $('#authSenha').hidden = true;
    $('#authSubmit').hidden = true;
    document.querySelectorAll('[data-auth]').forEach(a => (a.hidden = true));
    $('#authSemAcesso').hidden = false;
    this.msg('');
  }
};

$('#authForm').addEventListener('click', e => {
  const a = e.target.closest('[data-auth]');
  if (a) { e.preventDefault(); auth.set(a.dataset.auth); }
});

$('#authForm').addEventListener('submit', async e => {
  e.preventDefault();
  e.stopPropagation();
  const f = e.target;
  const email = f.email.value.trim(), password = f.senha.value;
  const btn = $('#authSubmit');
  btn.disabled = true;
  auth.msg('');
  try {
    if (auth.modo === 'login') {
      await api('POST', '/api/auth/login', { email, password });
      await iniciar();
    } else if (auth.modo === 'cadastro') {
      // "produto: loja" faz a conta já nascer com a loja liberada.
      const r = await api('POST', '/api/auth/signup', { email, password, produto: 'loja' });
      if (r && r.aprovado === false) {
        auth.set('login');
        auth.msg('Conta criada! Ela será liberada em breve — você recebe um aviso por e-mail.', true);
      } else {
        await iniciar();
      }
    } else if (auth.modo === 'recuperar') {
      await api('POST', '/api/auth/esqueci', { email });
      auth.msg('Se o e-mail tiver conta, você vai receber o link em instantes.', true);
    }
  } catch (err) {
    auth.msg((err && err.message) || 'Não foi possível concluir agora.');
  } finally {
    btn.disabled = false;
  }
});

async function iniciar() {
  let me;
  try {
    me = await api('GET', '/api/auth/me');
  } catch (e) {
    $('#auth').hidden = false;
    if (e.status !== 401) auth.msg((e && e.message) || 'Sem conexão com o servidor.');
    return;
  }
  try {
    const cfg = await api('GET', '/api/config');
    if (!me.isAdmin && !(cfg && cfg.minhasVendas)) return auth.semAcesso();
    // "usuario" só depois dos dados: antes disso, um cadastro feito na tela
    // seria apagado quando a lista do servidor chegasse.
    await nuvem.baixar();
    usuario = { email: me.email, isAdmin: !!me.isAdmin };
  } catch (e) {
    console.error(e);
    usuario = null;
    if (e && e.status === 403) return auth.semAcesso();
    if (e && e.status === 503) return auth.semAcesso(e.message);
    $('#auth').hidden = false;
    auth.msg('Não foi possível carregar seus dados: ' + ((e && e.message) || 'verifique a internet') + '.');
    return;
  }
  $('#auth').hidden = true;
  route();
}

async function sair() {
  await nuvem.fila;
  await api('POST', '/api/auth/logout').catch(() => {});
  location.reload();
}

auth.set('login');
iniciar();
