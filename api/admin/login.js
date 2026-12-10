import crypto from "node:crypto";
import { senhaConfere, hashToken, limpar, aparelhoDosCabecalhos } from "../_lib.js";
import { temRedis, redis, pipe } from "../_redis.js";

const normalizar = (m) => String(m || "").toLowerCase().replace(/\s+/g, " ").trim();

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ erro: "Use POST" });
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
    const chaveFalha = "loginfalha:" + hashToken(ip).slice(0, 16);

    if (temRedis()) {
      const falhas = Number(await redis("GET", chaveFalha)) || 0;
      if (falhas >= 8) return res.status(429).json({ erro: "Muitas tentativas. Espere 15 minutos." });
    }
    if (!senhaConfere(b.senha)) {
      if (temRedis()) await pipe([["INCR", chaveFalha], ["EXPIRE", chaveFalha, 900]]);
      return res.status(401).json({ erro: "Senha incorreta" });
    }
    if (!temRedis()) return res.status(200).json({ modo: "senha" });

    const a = b.aparelho || {};
    const cab = aparelhoDosCabecalhos(req);
    const aparelho = {
      modelo: limpar(a.modelo || cab.modelo, 60),
      sistema: limpar(a.sistema, 40),
      navegador: limpar(a.navegador, 40),
      app: a.app ? "1" : "0",
    };

    const trava = await redis("GET", "admin:trava");
    if (trava && normalizar(aparelho.modelo) !== trava) {
      const chave = hashToken(cab.ua + aparelho.modelo).slice(0, 12);
      const antes = JSON.parse((await redis("HGET", "bloqueados", chave)) || "{}");
      await redis("HSET", "bloqueados", chave, JSON.stringify({ modelo: aparelho.modelo || cab.modelo, sistema: aparelho.sistema || cab.sistema,
        navegador: aparelho.navegador || cab.navegador, cidade: cab.cidade, motivo: "tentou entrar com o painel travado",
        vezes: (antes.vezes || 0) + 1, ultimo: Date.now(), primeiro: antes.primeiro || Date.now() }));
      return res.status(403).json({ erro: "O painel está travado em outro aparelho. Entre pelo aparelho liberado." });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const h = hashToken(token);
    const agora = Date.now();
    const cidade = cab.cidade;
    await pipe([
      ["HSET", "sess:" + h, "modelo", aparelho.modelo, "sistema", aparelho.sistema, "navegador", aparelho.navegador,
        "app", aparelho.app, "cidade", cidade, "criado", agora, "ultimo", agora],
      ["SADD", "sessoes", h],
      ["DEL", chaveFalha],
    ]);
    return res.status(200).json({ token });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: "Falha no login" });
  }
}
