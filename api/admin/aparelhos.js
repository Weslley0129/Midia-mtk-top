import { autorizado } from "../_lib.js";
import { temRedis, redis, pipe } from "../_redis.js";

const normalizar = (m) => String(m || "").toLowerCase().replace(/\s+/g, " ").trim();
const paraObj = (arr) => { const o = {}; for (let i = 0; i < (arr || []).length; i += 2) o[arr[i]] = arr[i + 1]; return o; };

async function listar(atual) {
  const hs = (await redis("SMEMBERS", "sessoes")) || [];
  const dados = hs.length ? await pipe(hs.map((h) => ["HGETALL", "sess:" + h])) : [];
  return hs.map((h, i) => {
    const o = paraObj(dados[i]);
    return {
      id: h.slice(0, 16), atual: h === atual,
      modelo: o.modelo || "", sistema: o.sistema || "", navegador: o.navegador || "", app: o.app === "1",
      cidade: o.cidade || "", criado: Number(o.criado) || 0, ultimo: Number(o.ultimo) || 0,
    };
  }).sort((a, b) => (b.atual - a.atual) || (b.ultimo - a.ultimo));
}

async function remover(hs, motivo) {
  if (!hs.length) return;
  const dados = await pipe(hs.map((h) => ["HGETALL", "sess:" + h]));
  const agora = Date.now();
  const log = dados.map((d) => { const o = paraObj(d); return JSON.stringify({
    modelo: o.modelo || "", sistema: o.sistema || "", navegador: o.navegador || "", app: o.app === "1",
    cidade: o.cidade || "", criado: Number(o.criado) || 0, ultimo: Number(o.ultimo) || 0, removidoEm: agora, motivo }); });
  await pipe([["SREM", "sessoes", ...hs], ...hs.map((h) => ["DEL", "sess:" + h]),
    ...(motivo === "saiu" ? [] : [["LPUSH", "removidos", ...log], ["LTRIM", "removidos", 0, 29]])]);
}

async function historico() {
  const [rem, bloq] = await pipe([["LRANGE", "removidos", 0, 29], ["HGETALL", "bloqueados"]]);
  const b = paraObj(bloq);
  const ok = (x) => { try { return JSON.parse(x); } catch (_) { return null; } };
  return {
    removidos: (rem || []).map(ok).filter(Boolean),
    bloqueados: Object.values(b).map(ok).filter(Boolean).sort((x, y) => y.ultimo - x.ultimo),
  };
}

async function resposta(atual) {
  return { lista: await listar(atual), trava: (await redis("GET", "admin:trava")) || "", ...(await historico()) };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!temRedis()) return res.status(200).json({ lista: [], semRedis: true });
  if (!(await autorizado(req))) return res.status(401).json({ erro: "Senha incorreta" });
  const atual = req.sessao;
  try {
    if (req.method === "GET") {
      return res.status(200).json(await resposta(atual));
    }
    if (req.method !== "POST") return res.status(405).json({ erro: "Use GET ou POST" });
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const todos = (await redis("SMEMBERS", "sessoes")) || [];

    if (b.acao === "remover") {
      const id = String(b.id || "");
      await remover(todos.filter((h) => id.length === 16 && h.startsWith(id) && h !== atual), "removido manualmente");
    } else if (b.acao === "remover-outros") {
      await remover(todos.filter((h) => h !== atual), "removido junto com os outros");
    } else if (b.acao === "sair") {
      await remover([atual], "saiu");
      return res.status(200).json({ ok: true });
    } else if (b.acao === "travar") {
      const modelo = normalizar(await redis("HGET", "sess:" + atual, "modelo"));
      if (!modelo) return res.status(400).json({ erro: "Não foi possível identificar o modelo deste aparelho." });
      await redis("SET", "admin:trava", modelo);
    } else if (b.acao === "destravar") {
      await redis("DEL", "admin:trava");
    } else {
      return res.status(400).json({ erro: "Ação inválida" });
    }
    return res.status(200).json(await resposta(atual));
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: "Falha ao atualizar aparelhos" });
  }
}
