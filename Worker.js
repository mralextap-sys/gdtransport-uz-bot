const FEEDS = [
  "https://news.google.com/rss/search?q=залізниця+Україна&hl=uk&gl=UA&ceid=UA:uk",
  "https://news.google.com/rss/search?q=Укрзалізниця&hl=uk&gl=UA&ceid=UA:uk",
  "https://news.google.com/rss/search?q=громадський+транспорт&hl=uk&gl=UA&ceid=UA:uk",
  "https://news.google.com/rss/search?q=авіація+транспорт&hl=uk&gl=UA&ceid=UA:uk",
  "https://news.google.com/rss/search?q=морський+транспорт+логістика&hl=uk&gl=UA&ceid=UA:uk",
  "https://news.google.com/rss/search?q=railway+transport+world&hl=en&gl=US&ceid=US:en"
];

const CHANNEL = "@gdtransport";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/setup") {
      const webhook = `${url.origin}/telegram`;
      const result = await tg(env, "setWebhook", {
        url: webhook
      });
      return Response.json(result);
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      const update = await request.json();

      if (update.message) {
        const msg = update.message;
        if (String(msg.chat.id) !== String(env.TELEGRAM_CHAT_ID)) {
          return new Response("OK");
        }

        if (msg.text === "/start" || msg.text === "/help") {
          await send(env,
            "🚆 <b>GD Transport AI</b>\n\n" +
            "Бот запущений.\n" +
            "/scan — перевірити новини зараз\n" +
            "/help — допомога"
          );
        }

        if (msg.text === "/scan") {
          await send(env, "🔎 Починаю перевірку транспортних новин...");
          await scan(env);
          await send(env, "✅ Перевірку завершено.");
        }
      }

      if (update.callback_query) {
        const cb = update.callback_query;

        if (String(cb.from.id) !== String(env.TELEGRAM_CHAT_ID)) {
          return new Response("OK");
        }

        const [action, id] = cb.data.split(":");
        const article = await env.DB.prepare(
          "SELECT * FROM articles WHERE id = ?"
        ).bind(id).first();

        if (article) {
          if (action === "pub" && article.status === "new") {
            const text = `${escapeHtml(article.draft || article.title)}\n\n` +
              `<a href="${escapeHtml(article.url)}">Джерело</a>\n\n` +
              "#GDTransport #транспорт";

            const result = await tg(env, "sendMessage", {
              chat_id: CHANNEL,
              text,
              parse_mode: "HTML",
              disable_web_page_preview: false
            });

            if (result.ok) {
              await env.DB.prepare(
                "UPDATE articles SET status='published', reviewed_at=CURRENT_TIMESTAMP WHERE id=?"
              ).bind(id).run();
              await tg(env, "editMessageReplyMarkup", {
                chat_id: cb.message.chat.id,
                message_id: cb.message.message_id,
                reply_markup: { inline_keyboard: [] }
              });
              await send(env, "✅ Матеріал опубліковано в каналі.");
            } else {
              await send(env, "❌ Не вдалося опублікувати. Перевір права бота в каналі.");
            }
          }

          if (action === "rej") {
            await env.DB.prepare(
              "UPDATE articles SET status='rejected', reviewed_at=CURRENT_TIMESTAMP WHERE id=?"
            ).bind(id).run();
            await tg(env, "editMessageReplyMarkup", {
              chat_id: cb.message.chat.id,
              message_id: cb.message.message_id,
              reply_markup: { inline_keyboard: [] }
            });
            await send(env, "Матеріал відхилено.");
          }
        }

        await tg(env, "answerCallbackQuery", {
          callback_query_id: cb.id
        });
      }

      return new Response("OK");
    }

    return new Response("GD Transport AI is running.");
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(scan(env));
  }
};

async function scan(env) {
  for (const feed of FEEDS) {
    try {
      const response = await fetch(feed);
      if (!response.ok) continue;

      const xml = await response.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];

      for (const match of items.slice(0, 8)) {
        const item = match[1];
        const title = getTag(item, "title");
        const link = getTag(item, "link");
        const description = clean(getTag(item, "description"));
        const date = getTag(item, "pubDate");

        if (!title || !link) continue;

        const exists = await env.DB.prepare(
          "SELECT id FROM articles WHERE url=?"
        ).bind(link).first();

        if (exists) continue;

        const draft = await makeDraft(env, title, description, link);

        const result = await env.DB.prepare(
          `INSERT INTO articles
          (url,title,summary,source_name,published_at,draft,status)
          VALUES (?,?,?,?,?,?,'new')`
        ).bind(link, title, description, "Google News", date, draft).run();

        const id = result.meta.last_row_id;

        await send(env,
          `📰 <b>${escapeHtml(title)}</b>\n\n` +
          `${escapeHtml(draft)}\n\n` +
          `<a href="${escapeHtml(link)}">Джерело</a>`,
          {
            inline_keyboard: [[
              { text: "✅ Погодити", callback_data: `pub:${id}` },
              { text: "❌ Відхилити", callback_data: `rej:${id}` }
            ]]
          }
        );
      }
    } catch (error) {
      console.log("RSS error:", String(error));
    }
  }
}

async function makeDraft(env, title, description, link) {
  if (env.GEMINI_API_KEY) {
    try {
      const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=" +
        env.GEMINI_API_KEY,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [{
                text:
                  "Напиши коротку інформаційну новину українською для Telegram-каналу GD Transport. " +
                  "До 500 символів, нейтральний журналістський стиль, без вигаданих фактів. " +
                  "Використовуй лише наведені дані. Додай 2 хештеги.\n\n" +
                  "Заголовок: " + title +
                  "\nОпис: " + description +
                  "\nПосилання: " + link
              }]
            }]
          })
        }
      );
      const data = await response.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return text;
    } catch (e) {
      console.log("AI error:", String(e));
    }
  }

  return `${title}\n\n${description}`.slice(0, 900);
}

async function send(env, text, keyboard) {
  const body = {
    chat_id: env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  };
  if (keyboard) body.reply_markup = keyboard;
  return tg(env, "sendMessage", body);
}

async function tg(env, method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }
  );
  return response.json();
}

function getTag(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? decode(match[1].trim()) : "";
}

function clean(value) {
  return decode(value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

function decode(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
