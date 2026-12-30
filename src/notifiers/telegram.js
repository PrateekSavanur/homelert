import db from '../db/index.js';

const SEVERITY_EMOJI = {
  critical: '❌',
  warning: '⚠️',
  info: 'ℹ️'
};

function formatMessage(alert) {
  const emoji = SEVERITY_EMOJI[alert.severity] || 'ℹ️';
  // Local time (TZ) as YYYY-MM-DD HH:MM:SS
  const ts = new Date(alert.timestamp).toLocaleString('sv-SE');

  return [
    `${emoji} *[${(alert.severity || 'info').toUpperCase()}] ${escapeMarkdown(alert.title)}*`,
    ``,
    `📡 *Source:* \`${escapeMarkdown(alert.source)}\``,
    `🕐 *Time:* \`${ts}\``,
    alert.rule_name ? `📋 *Rule:* \`${escapeMarkdown(alert.rule_name)}\`` : null,
    ``,
    alert.body ? `${escapeMarkdown(alert.body)}` : null,
  ].filter(Boolean).join('\n');
}

function escapeMarkdown(text) {
  if (!text) return '';
  // Escape MarkdownV2 special chars
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

export async function sendTelegramAlert(alert) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    console.warn('[telegram] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set, skipping notification');
    return;
  }

  const text = formatMessage(alert);

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'MarkdownV2',
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(15000)
    });

    const data = await res.json();

    if (!data.ok) {
      // Telegram rejected the message itself, so sending it again would not help
      if (alert.id && res.status === 400) {
        db.prepare('UPDATE alerts SET notified = 2 WHERE id = ?').run(alert.id);
      }
      throw new Error(`Telegram API error: ${data.description}`);
    }

    // Mark alert as notified
    if (alert.id) {
      db.prepare('UPDATE alerts SET notified = 1 WHERE id = ?').run(alert.id);
    }

    console.log(`[telegram] Sent alert: ${alert.title}`);
  } catch (err) {
    console.error(`[telegram] Failed to send notification: ${err.message}`);
  }
}

// Alerts that could not be delivered, e.g. because the internet was down, are sent again
export function startTelegramRetries() {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    const now = Math.floor(Date.now() / 1000);
    const pending = db.prepare(`
      SELECT * FROM alerts WHERE notified = 0 AND created_at BETWEEN ? AND ? ORDER BY id LIMIT 10
    `).all(now - 24 * 60 * 60, now - 60);
    for (const alert of pending) await sendTelegramAlert(alert);
    running = false;
  }, 60000);
}
