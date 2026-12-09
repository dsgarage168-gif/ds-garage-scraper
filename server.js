const express = require("express");
const axios = require("axios");

const app = express();

app.use(express.json({ limit: "1mb" }));

// Diagnostico seguro de entrada e saida das requisicoes (sem registrar credenciais).
app.use((req, res, next) => {
  const inicio = Date.now();
  console.log(`[ENTRADA] ${req.method} ${req.path}`);
  res.on("finish", () => {
    console.log(
      `[SAÍDA] ${req.method} ${req.path} | HTTP ${res.statusCode} | ${Date.now() - inicio}ms`
    );
  });
  next();
});

const PORT = process.env.PORT || 10000;

const AFFILIATE_ENDPOINT =
  "https://www.mercadolivre.com.br/affiliate-program/api/v2/stripe/user/links";
const AFFILIATE_HUB_SEARCH_ENDPOINT =
  "https://www.mercadolivre.com.br/affiliate-program/api/hub/search?is_affiliate=true&device=desktop";

function resposta(res, status, dados) {
  return res.status(status).json(dados);
}

function resumirErroAfiliado(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { tipo_resposta: typeof data };
  }

  const resumo = { campos_recebidos: Object.keys(data).slice(0, 20) };
  for (const campo of ["error", "message", "error_description", "code", "status", "title"]) {
    const valor = data[campo];
    if (typeof valor === "string" || typeof valor === "number") {
      resumo[campo] = String(valor).slice(0, 240);
    }
  }

  if (typeof data.error === "string" || typeof data.error === "number") {
    resumo.error = String(data.error).slice(0, 240);
  } else if (data.error && typeof data.error === "object" && !Array.isArray(data.error)) {
    resumo.error_campos = Object.keys(data.error).slice(0, 20);
    for (const campo of ["code", "type", "message", "description", "status", "detail"]) {
      const valor = data.error[campo];
      if (typeof valor === "string" || typeof valor === "number") {
        resumo["error_" + campo] = String(valor).slice(0, 240);
      }
    }
  }

  if (Array.isArray(data.errors)) {
    resumo.errors = data.errors.slice(0, 5).map((item) => {
      if (!item || typeof item !== "object") return String(item).slice(0, 160);
      const erro = {};
      for (const campo of ["field", "path", "code", "message", "description"]) {
        if (typeof item[campo] === "string" || typeof item[campo] === "number") {
          erro[campo] = String(item[campo]).slice(0, 180);
        }
      }
      return erro;
    });
  }

  if (data.data && typeof data.data === "object" && !Array.isArray(data.data)) {
    resumo.data_campos = Object.keys(data.data).slice(0, 20);
  }

  return resumo;
}

app.get("/health", (req, res) => {
  return resposta(res, 200, {
    ok: true,
    status: "healthy",
    uptime_seconds: Math.floor(process.uptime())
  });
});

function obterCredenciais() {
  return {
    cookie: String(process.env.ML_AFFILIATE_COOKIE || "").trim(),
    csrf: String(process.env.ML_AFFILIATE_CSRF || "").trim(),
    tag: String(process.env.ML_AFFILIATE_TAG || "").trim()
  };
}

function validarConfiguracao() {
  const credenciais = obterCredenciais();

  return {
    ok:
      credenciais.cookie.length > 0 &&
      credenciais.csrf.length > 0 &&
      credenciais.tag.length > 0,
    cookie_configurado: credenciais.cookie.length > 0,
    csrf_configurado: credenciais.csrf.length > 0,
    tag_configurada: credenciais.tag.length > 0
  };
}

function limparOriginUrl(url) {
  if (!url) return null;

  let valor = String(url).trim();
  valor = valor.replace(/^https?:\/\//i, "");
  valor = valor.split("?")[0];
  valor = valor.split("#")[0];
  valor = valor.replace(/\/+$/, "");

  if (!/^www\.mercadolivre\.com\.br\//i.test(valor)) {
    return null;
  }

  return valor;
}

// O createLink exige a página de catálogo. Não confundimos item_id com product_id.
function montarOriginUrlCatalogo(productId, urlRecebida) {
  let catalogId = /^MLB\d{6,}$/.test(String(productId || "").trim())
    ? String(productId).trim()
    : null;

  if (!catalogId && urlRecebida) {
    try {
      const url = new URL(String(urlRecebida).trim());
      const hostValido = [
        "www.mercadolivre.com.br",
        "mercadolivre.com.br"
      ].includes(url.hostname.toLowerCase());
      const match = url.pathname.match(/\/p\/(MLB\d{6,})(?:\/|$)/i);

      if (hostValido && match) catalogId = match[1].toUpperCase();
    } catch {
      // URL inválida: o produto será descartado no feed.
    }
  }

  return catalogId
    ? `www.mercadolivre.com.br/p/${catalogId}`
    : null;
}

function extrairOriginDoItem(itemId, urlRecebida) {
  if (urlRecebida) {
    return limparOriginUrl(urlRecebida);
  }

  /*
   * Não tentamos inventar a URL do produto.
   *
   * O Mercado Livre exige a URL real/canônica do produto
   * no campo "urls" do createLink.
   */
  return null;
}

let affiliateQueue = Promise.resolve();
let lastAffiliateRequestAt = 0;
const AFFILIATE_MIN_INTERVAL_MS = 1500;

function aguardar(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function executarAfiliadoEmFila(fn) {
  const execucao = affiliateQueue.then(async () => {
    const espera = Math.max(
      0,
      AFFILIATE_MIN_INTERVAL_MS - (Date.now() - lastAffiliateRequestAt)
    );
    if (espera > 0) await aguardar(espera);
    lastAffiliateRequestAt = Date.now();
    return fn();
  });
  affiliateQueue = execucao.then(() => undefined, () => undefined);
  return execucao;
}

async function criarLinkAfiliado({ itemId, originUrl, credenciais }) {
  const canonicalUrl = `https://${originUrl}`;
  const payload = { url: canonicalUrl, tag: credenciais.tag };

  return executarAfiliadoEmFila(async () => {
    const response = await axios.post(
      AFFILIATE_ENDPOINT,
      payload,
      {
        timeout: 30000,
        validateStatus: () => true,
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json",
          Origin: "https://www.mercadolivre.com.br",
          Referer: "https://www.mercadolivre.com.br/afiliados/hub?is_affiliate=true",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36",
          "X-CSRF-Token": credenciais.csrf,
          Cookie: credenciais.cookie
        }
      }
    );

    const retryHeader = Number(response.headers?.["retry-after"] || 0);
    return {
      http_status: response.status,
      retry_after_seconds: Number.isFinite(retryHeader) && retryHeader > 0
        ? Math.min(retryHeader, 120)
        : null,
      payload_enviado: { url: canonicalUrl, tag_configurada: true },
      resposta: response.data
    };
  });
}

/*
|--------------------------------------------------------------------------
| HOME
|--------------------------------------------------------------------------
*/

app.get("/", (req, res) => {
  return resposta(res, 200, {
    sucesso: true,
    servidor: "online",
    projeto: "DS Garage - Mercado Livre Afiliados",
    versao: "2.6",
    endpoints: [
      "/",
      "/buscar",
      "/status-afiliado",
      "/validar-afiliado",
      "/teste-afiliado"
    ]
  });
});

/*
|--------------------------------------------------------------------------
| BUSCAR
|--------------------------------------------------------------------------
|
| Endpoint simples para conferir se o servidor está online.
|
*/

app.get("/buscar", (req, res) => {
  return resposta(res, 200, {
    sucesso: true,
    servidor: "online",
    mensagem: "Servidor DS Garage funcionando."
  });
});

/*
|--------------------------------------------------------------------------
| BUSCA DE OFERTAS NO HUB DE AFILIADOS
|--------------------------------------------------------------------------
*/
const TERMOS_OFERTAS_ML = new Set([
  "pneu automotivo",
  "ferramentas automotivas",
  "limpeza automotiva",
  "som automotivo",
  "acessorios automotivos"
]);

app.get("/buscar-ofertas", async (req, res) => {
  const termo = String(req.query.termo || "").trim().toLowerCase();
  if (!TERMOS_OFERTAS_ML.has(termo)) {
    return resposta(res, 400, { sucesso: false, erro: "Termo de busca não permitido." });
  }

  const credenciais = obterCredenciais();
  if (!credenciais.cookie || !credenciais.csrf) {
    return resposta(res, 503, { sucesso: false, erro: "Sessão de afiliado não configurada." });
  }

  try {
    const response = await axios.post(
      AFFILIATE_HUB_SEARCH_ENDPOINT,
      { search: termo, sort: "relevance", filters: [], offset: 0 },
      {
        timeout: 30000,
        validateStatus: () => true,
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/json",
          Origin: "https://www.mercadolivre.com.br",
          Referer: "https://www.mercadolivre.com.br/afiliados/hub?is_affiliate=true",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36",
          "X-CSRF-Token": credenciais.csrf,
          Cookie: credenciais.cookie
        }
      }
    );

    if (response.status < 200 || response.status >= 300) {
      return resposta(res, response.status >= 400 ? response.status : 502, {
        sucesso: false,
        etapa: "hub_search",
        http_status: response.status
      });
    }

    const cards = response.data?.polycard_client_model?.polycards || [];
    const ofertas = cards.map(card => {
      const components = Array.isArray(card.components)
        ? card.components
        : Object.values(card.components || {});
      const titulo = components.find(c => c.type === "title")?.title?.text || "";
      const price = components.find(c => c.type === "price")?.price || {};
      const itemId = String(card.metadata?.id || "");
      const productId = String(card.metadata?.product_id || "");
      const url = String(card.metadata?.url || "");
      const pictureId = card.pictures?.pictures?.[0]?.id || "";
      const preco = Number(price.current_price?.value || 0);
      const original = Number(price.previous_price?.value || preco);
      const originUrl = montarOriginUrlCatalogo(productId, url);

      if (!/^MLB\d{6,}$/.test(itemId) || !titulo || !originUrl || !pictureId || preco <= 0) {
        return null;
      }

      return {
        itemId,
        productId,
        nome: titulo,
        preco,
        original,
        imagem: `https://http2.mlstatic.com/D_NQ_NP_2X_${pictureId}-O.jpg`,
        originUrl: `https://${originUrl}`,
        source: "affiliate_hub"
      };
    }).filter(Boolean);

    return resposta(res, 200, {
      sucesso: true,
      termo,
      quantidade: ofertas.length,
      ofertas
    });
  } catch (error) {
    console.error("[HUB SEARCH ERRO]", termo, error.message);
    return resposta(res, 502, {
      sucesso: false,
      etapa: "hub_search",
      erro: error.message
    });
  }
});

/*
|--------------------------------------------------------------------------
| STATUS DAS CREDENCIAIS
|--------------------------------------------------------------------------
|
| Nunca mostramos os valores das credenciais.
|
*/

app.get("/status-afiliado", (req, res) => {
  const config = validarConfiguracao();

  return resposta(res, 200, {
    sucesso: true,
    servidor: "online",
    configuracao: config,
    observacao: "Nenhum valor de credencial é exibido."
  });
});

/*
|--------------------------------------------------------------------------
| VALIDAR SESSÃO DO AFILIADO
|--------------------------------------------------------------------------
*/

app.get("/validar-afiliado", async (req, res) => {
  const credenciais = obterCredenciais();

  if (!credenciais.cookie) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "configuracao",
      autenticado: false,
      erro: "ML_AFFILIATE_COOKIE ainda não está configurado no Render.",
      cookie_configurado: false,
      csrf_configurado: credenciais.csrf.length > 0
    });
  }

  if (!credenciais.csrf) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "configuracao",
      autenticado: false,
      erro: "ML_AFFILIATE_CSRF ainda não está configurado no Render.",
      cookie_configurado: true,
      csrf_configurado: false
    });
  }

  try {
    const response = await axios.get(
      "https://www.mercadolivre.com.br/afiliados/hub?is_affiliate=true",
      {
        timeout: 30000,
        maxRedirects: 10,
        validateStatus: () => true,
        headers: {
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/152.0.0.0 Safari/537.36",
          Referer: "https://www.mercadolivre.com.br/",
          Cookie: credenciais.cookie
        }
      }
    );

    const html = String(response.data || "");

    const encontrouPaginaAfiliados =
      html.includes("/afiliados/") ||
      html.toLowerCase().includes("afiliados");

    const encontrouTelaLogin =
      html.includes("Para continuar, acesse sua conta") ||
      html.includes("login") && html.includes("account-verification");

    const sessaoAceita =
      response.status >= 200 &&
      response.status < 400 &&
      !encontrouTelaLogin;

    return resposta(res, 200, {
      sucesso: true,
      autenticado: sessaoAceita,
      http_status: response.status,
      url_final:
        response.request?.res?.responseUrl ||
        "https://www.mercadolivre.com.br/afiliados/hub?is_affiliate=true",
      diagnostico: {
        encontrou_pagina_afiliados: encontrouPaginaAfiliados,
        encontrou_tela_login: encontrouTelaLogin,
        sessao_aceita: sessaoAceita
      },
      observacao: sessaoAceita
        ? "O Mercado Livre aceitou a sessão enviada pelo Render."
        : "O Mercado Livre não confirmou a sessão enviada pelo Render."
    });
  } catch (error) {
    return resposta(res, 500, {
      sucesso: false,
      etapa: "validar_sessao",
      autenticado: false,
      erro: error.message
    });
  }
});

/*
|--------------------------------------------------------------------------
| TESTE DE CREATE LINK
|--------------------------------------------------------------------------
|
| Agora a URL do produto NÃO é fixa.
|
| Exemplo:
|
| /teste-afiliado?item_id=MLB3506502529&origin_url=https://www.mercadolivre.com.br/slug-do-produto/p/MLB23445212
|
| Também aceitamos "url" no lugar de "origin_url".
|
*/

app.get("/teste-afiliado", async (req, res) => {
  const itemId = String(req.query.item_id || "").trim();

  const urlRecebida = String(
    req.query.origin_url ||
    req.query.url ||
    ""
  ).trim();

  if (!/^MLB\d{6,}$/.test(itemId)) {
    return resposta(res, 400, {
      sucesso: false,
      erro: "item_id inválido. Informe um identificador MLB numérico válido."
    });
  }

  const credenciais = obterCredenciais();

  if (!credenciais.cookie) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "configuracao",
      autenticado: false,
      erro: "ML_AFFILIATE_COOKIE ainda não está configurado no Render.",
      cookie_configurado: false,
      csrf_configurado: credenciais.csrf.length > 0,
      tag_configurada: credenciais.tag.length > 0
    });
  }

  if (!credenciais.csrf) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "configuracao",
      autenticado: false,
      erro: "ML_AFFILIATE_CSRF ainda não está configurado no Render.",
      cookie_configurado: true,
      csrf_configurado: false,
      tag_configurada: credenciais.tag.length > 0
    });
  }

  if (!credenciais.tag) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "configuracao",
      autenticado: false,
      erro: "ML_AFFILIATE_TAG ainda não está configurado no Render.",
      cookie_configurado: true,
      csrf_configurado: true,
      tag_configurada: false
    });
  }

  if (!urlRecebida) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "origin_url",
      erro:
        "Informe a URL real do produto em &origin_url=. A URL precisa ser a página /p/MLB... do produto.",
      exemplo:
        "/teste-afiliado?item_id=MLB3506502529&origin_url=https://www.mercadolivre.com.br/nome-do-produto/p/MLB23445212"
    });
  }

  const originUrl = extrairOriginDoItem(
    itemId,
    urlRecebida
  );

  if (!originUrl) {
    return resposta(res, 400, {
      sucesso: false,
      etapa: "origin_url",
      erro:
        "A origin_url não é válida. Use uma URL do Mercado Livre começando com www.mercadolivre.com.br/."
    });
  }

  try {
    const resultado = await criarLinkAfiliado({
      itemId,
      originUrl,
      credenciais
    });

    if (resultado.http_status === 429) {
      const retryAfter = resultado.retry_after_seconds || 30;
      res.set("Retry-After", String(retryAfter));
      return resposta(res, 429, {
        sucesso: false,
        etapa: "createLink",
        http_status: 429,
        item_id: itemId,
        erro: "O Mercado Livre limitou temporariamente a geração de links.",
        retry_after_seconds: retryAfter
      });
    }

    const shortUrl =
      resultado.resposta?.short_url ||
      resultado.resposta?.urls?.[0]?.short_url ||
      resultado.resposta?.data?.short_url ||
      resultado.resposta?.data?.urls?.[0]?.short_url ||
      null;

    if (resultado.http_status < 200 || resultado.http_status >= 300 || !shortUrl) {
      const upstreamStatus = Number(resultado.http_status || 0);
      const temporario = upstreamStatus >= 500;
      const statusResposta =
        upstreamStatus === 401 || upstreamStatus === 403
          ? upstreamStatus
          : upstreamStatus === 429
            ? 429
            : temporario
              ? 503
              : 502;

      if (temporario) res.set("Retry-After", "30");

      let codigoDiagnostico = "RESPOSTA_SEM_LINK";
      let mensagemErro = "O Mercado Livre respondeu, mas não forneceu um link de afiliado.";

      if (upstreamStatus === 401 || upstreamStatus === 403) {
        codigoDiagnostico = "SESSAO_OU_PERMISSAO";
        mensagemErro = "O Mercado Livre recusou a sessão ou a permissão de afiliado. Atualize a sessão e o token CSRF no Render.";
      } else if (upstreamStatus === 429) {
        codigoDiagnostico = "RATE_LIMIT";
        mensagemErro = "O Mercado Livre limitou temporariamente a geração de links.";
      } else if (temporario) {
        codigoDiagnostico = "ML_INDISPONIVEL";
        mensagemErro = "O serviço de afiliados do Mercado Livre está temporariamente indisponível.";
      } else if (upstreamStatus >= 400) {
        codigoDiagnostico = "DADOS_REJEITADOS";
        mensagemErro = "O Mercado Livre rejeitou os dados enviados para gerar o link.";
      }

      const diagnosticoUpstream = resumirErroAfiliado(resultado.resposta);

      console.error("[CREATE LINK SEM SUCESSO]", JSON.stringify({
        item_id: itemId,
        upstream_http_status: upstreamStatus,
        codigo: codigoDiagnostico,
        short_url_recebida: !!shortUrl,
        upstream_diagnostico: diagnosticoUpstream
      }));

      return resposta(res, statusResposta, {
        sucesso: false,
        etapa: "createLink",
        item_id: itemId,
        http_status: upstreamStatus,
        codigo_diagnostico: codigoDiagnostico,
        retryable: temporario,
        erro: mensagemErro,
        upstream_diagnostico: diagnosticoUpstream
      });
    }

    return resposta(res, 200, {
      sucesso: true,
      http_status: resultado.http_status,
      item_id: itemId,
      short_url: shortUrl,
      resposta: { short_url: shortUrl }
    });
  } catch (error) {
    return resposta(res, 500, {
      sucesso: false,
      etapa: "createLink",
      item_id: itemId,
      origin_url: originUrl,
      erro: error.message,
      detalhes: error.response?.data || null,
      http_status: error.response?.status || null
    });
  }
});

/*
|--------------------------------------------------------------------------
| TRATAMENTO DE ERROS
|--------------------------------------------------------------------------
*/

app.use((req, res) => {
  return resposta(res, 404, {
    sucesso: false,
    erro: "Endpoint não encontrado.",
    rota: req.path
  });
});

app.use((error, req, res, next) => {
  console.error(error);

  return resposta(res, 500, {
    sucesso: false,
    erro: error.message || "Erro interno do servidor."
  });
});

/*
|--------------------------------------------------------------------------
| START
|--------------------------------------------------------------------------
*/

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `DS Garage afiliados rodando na porta ${PORT}`
  );

});
