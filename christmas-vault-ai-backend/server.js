
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import OpenAI from "openai";

const app = express();

app.use(helmet());
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));

app.use(rateLimit({
  windowMs: 60_000,
  limit: 15,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

// Environment variables
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENAI_API_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN;
const MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET;

const EXPECTED_HOSTNAME = "muzyaotabekov-ops.github.io";

if (!API_KEY) {
  console.warn("OPENAI_API_KEY is missing.");
}

if (!TURNSTILE_SECRET) {
  console.error("TURNSTILE_SECRET is missing.");
}

const openai = API_KEY
  ? new OpenAI({ apiKey: API_KEY })
  : null;

// CORS protection
app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (ALLOWED_ORIGIN && origin && origin !== ALLOWED_ORIGIN) {
    return res.status(403).json({
      error: "Origin is not allowed."
    });
  }

  if (origin) {
    res.setHeader(
      "Access-Control-Allow-Origin",
      ALLOWED_ORIGIN || origin
    );

    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  }

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// Cloudflare Turnstile verification
async function verifyTurnstile(token, remoteIp, expectedAction) {
  if (!TURNSTILE_SECRET) {
    return {
      ok: false,
      status: 503,
      error: "CAPTCHA не настроена на сервере."
    };
  }

  if (typeof token !== "string" || !token.trim()) {
    return {
      ok: false,
      status: 400,
      error: "Необходимо пройти CAPTCHA."
    };
  }

  const form = new URLSearchParams();

  form.set("secret", TURNSTILE_SECRET);
  form.set("response", token.trim());

  if (remoteIp) {
    form.set("remoteip", remoteIp);
  }

  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: form,
        signal: AbortSignal.timeout(8000)
      }
    );

    if (!response.ok) {
      throw new Error("Cloudflare Siteverify request failed.");
    }

    const result = await response.json();

    const valid =
      result.success === true &&
      result.hostname === EXPECTED_HOSTNAME &&
      result.action === expectedAction;

    if (!valid) {
      console.warn(
        "Turnstile rejected:",
        result["error-codes"] || "Invalid verification"
      );

      return {
        ok: false,
        status: 403,
        error: "CAPTCHA не пройдена. Попробуй ещё раз."
      };
    }

    return { ok: true };

  } catch (error) {
    console.error(
      "Turnstile error:",
      error?.message || error
    );

    return {
      ok: false,
      status: 503,
      error: "Не удалось проверить CAPTCHA. Попробуй ещё раз."
    };
  }
}

// Health check
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    configured: Boolean(openai),
    captchaConfigured: Boolean(TURNSTILE_SECRET)
  });
});

// Mandatory CAPTCHA when opening the application
app.post("/api/verify-captcha", async (req, res) => {
  const verification = await verifyTurnstile(
    req.body?.turnstileToken,
    req.ip,
    "app_entry"
  );

  if (!verification.ok) {
    return res.status(verification.status).json({
      verified: false,
      error: verification.error
    });
  }

  return res.json({
    verified: true,
    message: "CAPTCHA успешно пройдена."
  });
});

// AI chat
app.post("/api/chat", async (req, res) => {
  try {
    // Verify CAPTCHA before using OpenAI
    const verification = await verifyTurnstile(
      req.body?.turnstileToken,
      req.ip,
      "ai_chat"
    );

    if (!verification.ok) {
      return res.status(verification.status).json({
        error: verification.error
      });
    }

    if (!openai) {
      return res.status(503).json({
        error: "ИИ-сервер пока не настроен."
      });
    }

    const message =
      typeof req.body?.message === "string"
        ? req.body.message.trim()
        : "";

    if (!message || message.length > 4000) {
      return res.status(400).json({
        error: "Сообщение должно содержать от 1 до 4000 символов."
      });
    }

    const history = Array.isArray(req.body?.history)
      ? req.body.history.slice(-10)
      : [];

    const safeHistory = history
      .filter(item =>
        item &&
        ["user", "assistant"].includes(item.role) &&
        typeof item.content === "string"
      )
      .map(item => ({
        role: item.role,
        content: item.content.slice(0, 4000)
      }));

    const input = [
      ...safeHistory,
      {
        role: "user",
        content: message
      }
    ];

    const result = await openai.responses.create({
      model: MODEL,

      tools: [
        {
          type: "web_search_preview",
          search_context_size: "medium"
        }
      ],

      tool_choice: "auto",

      instructions:
        "Ты — дружелюбный и безопасный ИИ-помощник Christmas Vault. " +
        "Отвечай по-русски, понятно и кратко. " +
        "Когда вопрос касается актуальных событий, свежих новостей, цен, обновлений, " +
        "расписаний или другой информации, которая могла измениться, используй интернет-поиск. " +
        "Не выдумывай результаты поиска и не утверждай, что искал в интернете, если поиск не выполнялся. " +
        "По возможности указывай источники и ссылки. " +
        "Не проси пароли, PIN, CVV, номера карт или одноразовые коды. " +
        "Пользователь может быть несовершеннолетним: не помогай с опасными, незаконными " +
        "или финансово рискованными действиями; при необходимости советуй обратиться к взрослому.",

      input,
      max_output_tokens: 700
    });

    res.json({
      reply: result.output_text ||
        "Не удалось получить текстовый ответ."
    });

  } catch (error) {
    console.error(
      "AI request failed:",
      error?.message || error
    );

    res.status(502).json({
      error: "Не удалось получить ответ от ИИ. Попробуй ещё раз позже."
    });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(
    `Christmas Vault AI server listening on ${PORT}`
  );
});
