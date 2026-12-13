import { put, list, get } from "@vercel/blob";
import crypto from "node:crypto";
import { temRedis, redis, pipe } from "./_redis.js";

// Preços oficiais (o servidor sempre recalcula o valor; não confia no navegador)
export const PACOTES = { 100: 29.0, 500: 59.0, 1000: 89.0, 5000: 249.0 };
// Quantidade personalizada: mesma regra do site (interpolação entre os pacotes; acima de 5.000, R$ 49,80/mil)
export const QTD_MIN = 100, QTD_MAX = 50000, QTD_PASSO = 100;
export function precoPara(q) {
  const pts = Object.entries(PACOTES).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0]);
  if (q <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [q0, v0] = pts[i - 1], [q1, v1] = pts[i];
    if (q <= q1) return Math.round((v0 + (v1 - v0) * (q - q0) / (q1 - q0)) * 100) / 100;
  }
  const [qu, vu] = pts[pts.length - 1];
  return Math.round((vu + (q - qu) * vu / qu) * 100) / 100;
}
export const qtdValida = (q) => Number.isInteger(q) && q >= QTD_MIN && q <= QTD_MAX && q % QTD_PASSO === 0;

export const STATUS = ["aguardando", "pago", "em_entrega", "concluido", "cancelado"];

const caminho = (id) => `pedidos/${id}.json`;

// Pedidos ficam no Redis quando ele está conectado; senão, no Blob.
export async function salvar(pedido) {
  if (temRedis()) {
    await pipe([
      ["SET", `pedido:${pedido.id}`, JSON.stringify(pedido)],
      ["ZADD", "pedidos", Date.parse(pedido.criadoEm), pedido.id],
    ]);
    return;
  }
  await put(caminho(pedido.id), JSON.stringify(pedido), {
    access: "private",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
  });
}

export async function ler(id) {
  if (temRedis()) {
    const s = await redis("GET", `pedido:${id}`);
    return s ? JSON.parse(s) : null;
  }
  const r = await get(caminho(id), { access: "private", useCache: false });
  if (!r || r.statusCode !== 200) return null;
  return JSON.parse(await new Response(r.stream).text());
}

export async function listarTodos() {
  if (temRedis()) {
    const ids = await redis("ZREVRANGE", "pedidos", 0, 999);
    if (!ids || !ids.length) return [];
    const vals = await redis("MGET", ...ids.map((i) => `pedido:${i}`));
    return vals.filter(Boolean).map((s) => JSON.parse(s));
  }
  const blobs = [];
  let cursor;
  do {
    const res = await list({ prefix: "pedidos/", cursor, limit: 1000 });
    blobs.push(...res.blobs);
    cursor = res.hasMore ? res.cursor : undefined;
  } while (cursor);
  const pedidos = await Promise.all(
    blobs.map(async (b) => {
      try {
        const r = await get(b.pathname, { access: "private", useCache: false });
        if (!r || r.statusCode !== 200) return null;
        return JSON.parse(await new Response(r.stream).text());
      } catch {
        return null;
      }
    })
  );
  return pedidos.filter(Boolean).sort((a, b) => (a.criadoEm < b.criadoEm ? 1 : -1));
}

// ---------- Acesso ao painel: uma sessão por aparelho ----------
export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

export function senhaConfere(enviada) {
  const senha = process.env.ADMIN_PASSWORD || "";
  enviada = String(enviada || "");
  if (!senha || enviada.length !== senha.length) return false;
  return crypto.timingSafeEqual(Buffer.from(enviada), Buffer.from(senha));
}

// Descreve o aparelho a partir dos cabeçalhos (o Chrome envia o modelo quando o painel pede via Accept-CH)
export function aparelhoDosCabecalhos(req) {
  const h = req.headers, ua = String(h["user-agent"] || "");
  const tira = (v) => String(v || "").replace(/^"|"$/g, "");
  let modelo = tira(h["sec-ch-ua-model"]);
  if (!modelo) { const m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/); if (m && m[1] !== "K") modelo = m[1]; }
  if (!modelo) modelo = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Computador Windows" : /Android/.test(ua) ? "Android (modelo oculto)" : /Linux/.test(ua) ? "Computador Linux" : "Desconhecido";
  const sistema = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "macOS" : "";
  const navegador = /EdgA?\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /OPR\//.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Navegador";
  let cidade = ""; try { cidade = decodeURIComponent(String(h["x-vercel-ip-city"] || "")).slice(0, 40); } catch (_) {}
  return { modelo: limpar(modelo, 60), sistema, navegador, cidade, ua: ua.slice(0, 300) };
}

// Com Redis: só vale o token de um aparelho que fez login e não foi removido.
// Quem ainda manda a senha do jeito antigo é barrado e fica registrado como "bloqueado".
// Sem Redis (modo reserva): continua valendo a senha no cabeçalho.
export async function autorizado(req) {
  if (!temRedis()) return senhaConfere(req.headers["x-admin-senha"]);
  const tok = String(req.headers["x-admin-token"] || "");
  if (/^[a-f0-9]{64}$/.test(tok)) {
    const h = hashToken(tok);
    if (await redis("SISMEMBER", "sessoes", h)) {
      await redis("HSET", "sess:" + h, "ultimo", Date.now());
      req.sessao = h;
      return true;
    }
  } else if (senhaConfere(req.headers["x-admin-senha"])) {
    try {
      const a = aparelhoDosCabecalhos(req);
      const chave = hashToken(a.ua + a.modelo).slice(0, 12);
      const antes = JSON.parse((await redis("HGET", "bloqueados", chave)) || "{}");
      await redis("HSET", "bloqueados", chave, JSON.stringify({
        modelo: a.modelo, sistema: a.sistema, navegador: a.navegador, cidade: a.cidade,
        motivo: "versão antiga do painel", vezes: (antes.vezes || 0) + 1, ultimo: Date.now(), primeiro: antes.primeiro || Date.now(),
      }));
    } catch (e) { console.error(e); }
  }
  return false;
}

export function novoId() {
  const t = Date.now().toString(36).toUpperCase().slice(-5);
  const r = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `PED${t}${r}`;
}

export const limpar = (v, n) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
