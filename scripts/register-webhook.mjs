const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const siteUrl = (process.env.NETLIFY_SITE_URL || process.env.SITE_URL || '').replace(/\/$/, '');
if (!token || !secret || !siteUrl) {
  console.error('Required: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, NETLIFY_SITE_URL');
  process.exit(1);
}
const webhookUrl = `${siteUrl}/.netlify/functions/telegram-webhook`;
const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    url: webhookUrl,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query', 'channel_post']
  })
});
const result = await response.json();
console.log(JSON.stringify({ webhook_url: webhookUrl, ...result }, null, 2));
if (!result.ok) process.exit(1);
