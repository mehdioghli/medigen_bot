import { neon } from '@neondatabase/serverless';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || '');
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const sql = DATABASE_URL ? neon(DATABASE_URL) : null;
const BOT_API = `https://api.telegram.org/bot${BOT_TOKEN}`;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const log = (event, details = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
const esc = (s = '') => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const rows = async (query, params = []) => {
  if (!sql) throw new Error('DATABASE_URL is not configured');
  const result = await sql.query(query, params);
  return Array.isArray(result) ? result : (result?.rows || []);
};
const one = async (query, params = []) => (await rows(query, params))[0] || null;

async function tg(method, data = {}) {
  if (!BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  const response = await fetch(`${BOT_API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(25000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    log('telegram_api_error', { method, status: response.status, description: result?.description || 'invalid response' });
    return result || { ok: false, description: `HTTP ${response.status}` };
  }
  return result;
}

async function send(chat, text, markup = null, extra = {}) {
  const payload = { chat_id: chat, text: String(text).slice(0, 4090), parse_mode: 'HTML', ...extra };
  if (markup) payload.reply_markup = markup;
  return tg('sendMessage', payload);
}
async function sendDocumentText(chat, filename, text, caption = '') {
  const form = new FormData();
  form.set('chat_id', String(chat));
  if (caption) form.set('caption', caption.slice(0, 1024));
  form.set('document', new Blob([text], { type: 'text/plain; charset=utf-8' }), filename);
  const response = await fetch(`${BOT_API}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(25000) });
  return response.json().catch(() => ({ ok: false, description: `HTTP ${response.status}` }));
}

async function isAdmin(id) {
  if (ADMIN_ID && String(id) === ADMIN_ID) return true;
  const user = await one('SELECT role FROM tg_users WHERE telegram_id=$1 LIMIT 1', [String(id)]);
  return user?.role === 'admin';
}
async function upsertUser(from) {
  await rows(`INSERT INTO tg_users(telegram_id,username,first_name,role)
    VALUES($1,$2,$3,'student')
    ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username, first_name=EXCLUDED.first_name, updated_at=NOW()`,
    [String(from.id), from.username || null, from.first_name || '']);
  if (ADMIN_ID && String(from.id) === ADMIN_ID) {
    await rows("UPDATE tg_users SET role='admin', updated_at=NOW() WHERE telegram_id=$1", [String(from.id)]);
  }
  return await one('SELECT * FROM tg_users WHERE telegram_id=$1 LIMIT 1', [String(from.id)]);
}
async function setState(id, value) {
  await rows(`INSERT INTO tg_bot_state(telegram_id,state_value) VALUES($1,$2)
    ON CONFLICT(telegram_id) DO UPDATE SET state_value=EXCLUDED.state_value, updated_at=NOW()`, [String(id), value]);
}
async function getState(id) {
  const row = await one('SELECT state_value FROM tg_bot_state WHERE telegram_id=$1', [String(id)]);
  return row?.state_value || null;
}
async function membershipOk(id) {
  const channels = await rows('SELECT * FROM tg_required_channels ORDER BY id');
  const missing = [];
  for (const channel of channels) {
    const result = await tg('getChatMember', { chat_id: channel.chat_id, user_id: id });
    const status = result?.result?.status || 'left';
    const member = ['creator', 'administrator', 'member'].includes(status) || (status === 'restricted' && result?.result?.is_member);
    if (!member) missing.push(channel);
  }
  if (!missing.length) return true;
  const keyboard = missing.filter(x => x.invite_link).map(x => [{ text: `عضویت در ${x.title}`.slice(0, 60), url: x.invite_link }]);
  keyboard.push([{ text: '✅ بررسی عضویت', callback_data: 'check_join' }]);
  await send(id, 'برای استفاده از ربات ابتدا در کانال‌های زیر عضو شوید.', { inline_keyboard: keyboard });
  return false;
}
async function home(id) {
  const user = await one('SELECT role FROM tg_users WHERE telegram_id=$1', [String(id)]);
  const items = await rows('SELECT id,title FROM tg_menu_items WHERE parent_id IS NULL ORDER BY sort_order,id');
  const keyboard = [[{ text: '📤 ارسال نتیجه آزمون', callback_data: 'send_result' }]];
  for (const item of items) keyboard.push([{ text: item.title.slice(0, 60), callback_data: `menu:${item.id}` }]);
  if (await isAdmin(id)) keyboard.push([{ text: '⚙️ پنل مدیریت', callback_data: 'admin' }]);
  const role = user?.role === 'admin' ? 'مدیر' : user?.role === 'teacher' ? 'استاد' : 'شاگرد';
  await send(id, `سلام! به ربات مدیژن خوش آمدید 🌱\nسطح دسترسی: ${role}\n\nاز دکمه‌های زیر استفاده کنید.`, { inline_keyboard: keyboard });
}
async function adminPanel(id) {
  await send(id, '⚙️ پنل مدیریت مدیژن\nبخش موردنظر را انتخاب کنید:', { inline_keyboard: [
    [{ text: '👥 کاربران', callback_data: 'users:0' }, { text: '📊 آمار', callback_data: 'stats' }],
    [{ text: '📢 کانال‌ها', callback_data: 'channels' }],
    [{ text: '📄 نتایج آزمون‌ها', callback_data: 'results' }],
    [{ text: '🧩 راهنمای منوها', callback_data: 'menuhelp' }],
    [{ text: '🏠 منوی اصلی', callback_data: 'home' }]
  ] });
}
async function usersList(id, offset = 0) {
  const users = await rows('SELECT telegram_id,first_name,username,role,is_blocked FROM tg_users ORDER BY created_at DESC LIMIT 10 OFFSET $1', [Math.max(0, offset)]);
  const keyboard = users.map(u => [{ text: `${u.is_blocked ? '🚫' : '👤'} ${(u.first_name || 'کاربر').slice(0, 20)} | ${u.telegram_id}`, callback_data: `user:${u.telegram_id}` }]);
  if (users.length === 10) keyboard.push([{ text: 'صفحه بعد ➡️', callback_data: `users:${offset + 10}` }]);
  keyboard.push([{ text: '↩️ پنل مدیریت', callback_data: 'admin' }]);
  await send(id, `👥 کاربران (از ${offset + 1})\nبرای مشاهده و تغییر نقش، کاربر را انتخاب کنید.`, { inline_keyboard: keyboard });
}
async function resultsList(id) {
  const exams = await rows('SELECT id,title FROM tg_result_exams ORDER BY title');
  if (!exams.length) return send(id, 'هنوز نتیجه‌ای ثبت نشده است.');
  const keyboard = exams.map(x => [{ text: x.title.slice(0, 60), callback_data: `download:${x.id}` }]);
  keyboard.push([{ text: '↩️ پنل مدیریت', callback_data: 'admin' }]);
  await send(id, '📄 برای دریافت فایل تجمیعی هر آزمون انتخاب کنید:', { inline_keyboard: keyboard });
}
async function sendExamFile(id, examId) {
  const exam = await one('SELECT id,title FROM tg_result_exams WHERE id=$1', [examId]);
  if (!exam) return send(id, 'آزمون پیدا نشد.');
  const submissions = await rows('SELECT student_name,raw_text,created_at FROM tg_result_submissions WHERE exam_id=$1 ORDER BY id', [examId]);
  if (!submissions.length) return send(id, 'هنوز نتیجه‌ای برای این آزمون ثبت نشده است.');
  const body = submissions.map(s => String(s.raw_text).trim()).join('\n\n\n');
  return sendDocumentText(id, `medigen_exam_${examId}.txt`, body, `📄 ${exam.title} | ${submissions.length} نتیجه`);
}
async function deliverContent(id, item) {
  if (item.content_type === 'text') return send(id, item.content_text || '');
  if (!item.file_id) return;
  const methods = { photo: 'sendPhoto', video: 'sendVideo', document: 'sendDocument', audio: 'sendAudio', voice: 'sendVoice', animation: 'sendAnimation' };
  const method = methods[item.content_type] || 'sendDocument';
  return tg(method, { chat_id: id, [item.content_type]: item.file_id, caption: item.content_text || '' });
}
async function receiveResult(id, text, user) {
  if (user.role === 'student' && user.last_result_at && new Date(user.last_result_at).getTime() > Date.now() - 1800000) {
    return send(id, '⏳ محدودیت ارسال: هر ۳۰ دقیقه فقط یک نتیجه.');
  }
  const match = text.match(/^---\s*\r?\n\s*آزمون\s*:\s*(.+)$/mu);
  const title = match?.[1]?.trim();
  if (!title || !/^نام\s*:/mu.test(text) || !/^رمز اختصاصی\s*:/mu.test(text)) {
    return send(id, 'قالب نتیجه معتبر نیست. قالب صحیح:\n---\nآزمون: نام آزمون\nنام: نام شما\nرمز اختصاصی: رمز\n1: پاسخ');
  }
  let exam = await one('SELECT * FROM tg_result_exams WHERE title=$1', [title]);
  if (!exam) exam = await one('INSERT INTO tg_result_exams(title,filename) VALUES($1,$2) RETURNING *', [title, `tg_exam_${Date.now()}.txt`]);
  const nameMatch = text.match(/^نام\s*:\s*(.*)$/mu);
  await rows('INSERT INTO tg_result_submissions(exam_id,telegram_id,student_name,raw_text) VALUES($1,$2,$3,$4)', [exam.id, String(id), (nameMatch?.[1] || '').trim(), text]);
  await rows('UPDATE tg_users SET last_result_at=NOW(), updated_at=NOW() WHERE telegram_id=$1', [String(id)]);
  await setState(id, '');
  await send(id, '✅ نتیجه شما با موفقیت ثبت شد.\nگزارش شما دریافت شد و پس از بررسی در اسرع وقت پیگیری می‌شود.');
}
async function addRequiredChannel(admin, parts) {
  const chat = (parts[0] || '').trim();
  if (!chat) return send(admin, 'فرمت: /require @channel | عنوان | https://t.me/channel');
  const info = await tg('getChat', { chat_id: chat });
  if (!info?.ok) return send(admin, 'کانال پیدا نشد؛ ربات را ابتدا در کانال ادمین کنید و آیدی صحیح بدهید.');
  const id = String(info.result.id);
  const title = (parts[1] || info.result.title || chat).trim();
  const link = (parts[2] || '').trim() || null;
  await rows(`INSERT INTO tg_required_channels(chat_id,title,invite_link) VALUES($1,$2,$3)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title, invite_link=EXCLUDED.invite_link`, [id, title, link]);
  await send(admin, '✅ کانال عضویت اجباری ذخیره شد. اکنون /checkchannels را اجرا کنید.');
}
async function setChannelGroup(admin, kind, chat) {
  if (!chat) return send(admin, 'آیدی یا شناسه کانال را وارد کنید.');
  const info = await tg('getChat', { chat_id: chat });
  if (!info?.ok) return send(admin, 'کانال پیدا نشد. ابتدا ربات را در کانال ادمین کنید.');
  const chatId = String(info.result.id);
  const title = info.result.title || chat;
  if (kind === 'mother') await rows("DELETE FROM tg_channel_groups WHERE kind='mother'");
  await rows(`INSERT INTO tg_channel_groups(kind,chat_id,title) VALUES($1,$2,$3)
    ON CONFLICT(chat_id) DO UPDATE SET kind=EXCLUDED.kind,title=EXCLUDED.title`, [kind, chatId, title]);
  await send(admin, `✅ ${kind === 'mother' ? 'کانال مادر' : 'کانال زیرمجموعه'} ذخیره شد.`);
}
async function checkChannels(admin) {
  const me = await tg('getMe');
  const botId = me?.result?.id;
  if (!botId) return send(admin, 'دریافت شناسه ربات از تلگرام ناموفق بود.');
  const all = await rows("SELECT chat_id,title,'عضویت اجباری' AS typ FROM tg_required_channels UNION ALL SELECT chat_id,title,kind AS typ FROM tg_channel_groups");
  const lines = [];
  for (const c of all) {
    const result = await tg('getChatMember', { chat_id: c.chat_id, user_id: botId });
    const status = result?.result?.status || 'خطا';
    lines.push(`${['creator','administrator'].includes(status) ? '✅' : '❌'} ${c.typ} — ${c.title} — ${status}`);
  }
  await send(admin, lines.join('\n') || 'هنوز کانالی ثبت نشده است.');
}
async function handleMessage(message) {
  if (!message.from?.id) return;
  const id = String(message.from.id);
  const user = await upsertUser(message.from);
  if (user?.is_blocked && !(await isAdmin(id))) return;
  const text = String(message.text || '').trim();
  if (/^\/start(?:@\w+)?(?:\s|$)/u.test(text)) {
    if (!(await isAdmin(id)) && !(await membershipOk(id))) return;
    return home(id);
  }
  if (text === '/myid') return send(id, `شناسه تلگرام شما: <code>${id}</code>`);
  if (text === '/cancel') { await setState(id, ''); return send(id, 'عملیات جاری لغو شد.'); }
  if (!(await isAdmin(id)) && !(await membershipOk(id))) return;

  if (text.startsWith('/require ')) return isAdmin(id) ? addRequiredChannel(id, text.slice(9).split('|').map(x => x.trim())) : null;
  if (text.startsWith('/mother ')) return isAdmin(id) ? setChannelGroup(id, 'mother', text.slice(8).trim()) : null;
  if (text.startsWith('/sub ')) return isAdmin(id) ? setChannelGroup(id, 'child', text.slice(5).trim()) : null;
  if (text === '/checkchannels') return isAdmin(id) ? checkChannels(id) : null;
  if (text === '/botstatus') {
    if (!await isAdmin(id)) return;
    let dbOk = false; try { await rows('SELECT 1 AS ok'); dbOk = true; } catch {}
    const me = await tg('getMe');
    return send(id, `🩺 وضعیت ربات مدیژن\nدیتابیس: ${dbOk ? '✅' : '❌'}\nNetlify Function: ✅\nاتصال تلگرام: ${me?.ok ? '✅' : '❌'}\nزمان: ${new Date().toLocaleString('fa-IR', { timeZone: 'Asia/Tehran' })}`);
  }
  if (text === '/stats') {
    if (!await isAdmin(id)) return;
    const s = await one(`SELECT COUNT(*)::int AS users,
      COUNT(*) FILTER (WHERE role='student')::int AS students,
      COUNT(*) FILTER (WHERE role='teacher')::int AS teachers,
      COUNT(*) FILTER (WHERE is_blocked)::int AS blocked FROM tg_users`);
    const r = await one('SELECT COUNT(*)::int AS submissions FROM tg_result_submissions');
    return send(id, `📊 آمار مدیژن\n👥 کل کاربران: ${s.users}\n🎓 شاگردان: ${s.students}\n👨‍🏫 استادان: ${s.teachers}\n🚫 مسدود: ${s.blocked}\n📨 نتایج ثبت‌شده: ${r.submissions}`);
  }
  if (text === '/help') return send(id, '📚 راهنمای ربات\n/start شروع\n/myid شناسه کاربری\n/help راهنما\n/cancel لغو عملیات\n/stats آمار مدیر\n/block و /unblock مسدودسازی مدیر\nبرای ارسال نتیجه از دکمه ارسال نتیجه آزمون استفاده کنید.');
  if (text.startsWith('/admin')) return isAdmin(id) ? adminPanel(id) : send(id, 'دسترسی مدیر ندارید.');
  if (text.startsWith('/promote ')) {
    if (!await isAdmin(id)) return;
    const p = text.trim().split(/\s+/);
    if (p.length !== 3 || !['student','teacher','admin'].includes(p[2])) return send(id, 'فرمت: /promote شناسه student|teacher|admin');
    const result = await rows('UPDATE tg_users SET role=$1,updated_at=NOW() WHERE telegram_id=$2 RETURNING telegram_id', [p[2], p[1]]);
    return send(id, result.length ? '✅ سطح دسترسی به‌روزرسانی شد.' : 'کاربر پیدا نشد.');
  }
  if (text.startsWith('/block ') || text.startsWith('/unblock ')) {
    if (!await isAdmin(id)) return;
    const blocked = text.startsWith('/block ');
    const target = text.split(/\s+/)[1];
    const result = await rows('UPDATE tg_users SET is_blocked=$1,updated_at=NOW() WHERE telegram_id=$2 RETURNING telegram_id', [blocked, target]);
    return send(id, result.length ? (blocked ? '🚫 کاربر مسدود شد.' : '✅ مسدودیت برداشته شد.') : 'کاربر پیدا نشد.');
  }
  if (text.startsWith('/newbutton ')) {
    if (!await isAdmin(id)) return;
    const parts = text.slice(11).split('|', 2);
    if (parts.length < 2 || !parts[1].trim()) return send(id, 'فرمت: /newbutton شناسه_والد|عنوان (برای منوی اصلی 0)');
    const parent = Number.parseInt(parts[0].trim(), 10) || null;
    const item = await one('INSERT INTO tg_menu_items(parent_id,title) VALUES($1,$2) RETURNING id', [parent, parts[1].trim()]);
    return send(id, `✅ دکمه ساخته شد. شناسه: ${item.id}\nبرای افزودن محتوا: /setcontent ${item.id}`);
  }
  const setMatch = text.match(/^\/setcontent\s+(\d+)/);
  if (setMatch) {
    if (!await isAdmin(id)) return;
    const item = await one('SELECT id FROM tg_menu_items WHERE id=$1', [setMatch[1]]);
    if (!item) return send(id, 'شناسه دکمه پیدا نشد.');
    await setState(id, `content:${item.id}`);
    return send(id, 'پیام، عکس، ویدئو یا فایل موردنظر را ارسال کنید تا محتوای دکمه ذخیره شود. برای لغو /cancel را بفرستید.');
  }
  const state = await getState(id);
  if (state) return handleStateInput(id, message, state, user);
  if (text.startsWith('---')) return membershipOk(id) ? receiveResult(id, text, user) : null;
  return home(id);
}
async function handleStateInput(id, message, state, user) {
  if (state === 'result') return receiveResult(id, String(message.text || ''), user);
  if (state.startsWith('content:') && await isAdmin(id)) {
    const menuId = Number(state.slice(8));
    let type = 'text';
    let fileId = null;
    let contentText = String(message.text || message.caption || '');
    for (const candidate of ['photo','video','document','audio','voice','animation']) {
      if (!message[candidate]) continue;
      type = candidate;
      const obj = message[candidate];
      fileId = candidate === 'photo' ? obj[obj.length - 1].file_id : obj.file_id;
      break;
    }
    await rows('UPDATE tg_menu_items SET content_type=$1,content_text=$2,file_id=$3 WHERE id=$4', [type, contentText, fileId, menuId]);
    await setState(id, '');
    return send(id, '✅ محتوای دکمه ذخیره شد.');
  }
  await setState(id, '');
  return send(id, 'وضعیت قبلی لغو شد.');
}
async function handleCallback(callback) {
  if (!callback.from?.id) return;
  const id = String(callback.from.id);
  const data = String(callback.data || '');
  await tg('answerCallbackQuery', { callback_query_id: callback.id });
  if (data === 'check_join') {
    if (await membershipOk(id)) { await upsertUser(callback.from); return home(id); }
    return;
  }
  if (!(await isAdmin(id)) && !(await membershipOk(id))) return;
  if (data === 'admin') return isAdmin(id) ? adminPanel(id) : null;
  if (data === 'home') return home(id);
  if (data === 'stats') return isAdmin(id) ? handleMessage({ from: callback.from, text: '/stats' }) : null;
  if (data === 'send_result') {
    if (!await membershipOk(id)) return;
    const user = await one('SELECT role,last_result_at FROM tg_users WHERE telegram_id=$1', [id]) || { role: 'student' };
    if (user.role === 'student' && user.last_result_at && new Date(user.last_result_at).getTime() > Date.now() - 1800000) return send(id, '⏳ ارسال نتیجه بعدی پس از پایان ۳۰ دقیقه امکان‌پذیر است.');
    await setState(id, 'result');
    return send(id, '📝 متن نتیجه را با قالب زیر ارسال کنید:\n<code>---\nآزمون: نام آزمون\nنام: نام شما\nرمز اختصاصی: رمز\n1: پاسخ</code>');
  }
  if (data.startsWith('menu:')) {
    const menuId = data.slice(5);
    const item = await one('SELECT * FROM tg_menu_items WHERE id=$1', [menuId]);
    if (!item) return;
    const children = await rows('SELECT id,title FROM tg_menu_items WHERE parent_id=$1 ORDER BY sort_order,id', [menuId]);
    const keyboard = children.map(x => [{ text: x.title.slice(0, 60), callback_data: `menu:${x.id}` }]);
    keyboard.push([{ text: '↩️ بازگشت به منوی اصلی', callback_data: 'home' }]);
    if (item.content_type !== 'menu') await deliverContent(id, item);
    if (children.length || item.content_type === 'menu') return send(id, item.title, { inline_keyboard: keyboard });
    return;
  }
  if (data.startsWith('users:') && await isAdmin(id)) return usersList(id, Number(data.slice(6)) || 0);
  if (data.startsWith('user:') && await isAdmin(id)) {
    const target = data.slice(5);
    const user = await one('SELECT * FROM tg_users WHERE telegram_id=$1', [target]);
    if (!user) return send(id, 'کاربر پیدا نشد.');
    return send(id, `👤 ${esc(user.first_name || 'کاربر')}\nشناسه: <code>${target}</code>\nنقش: ${user.role}\nوضعیت: ${user.is_blocked ? 'مسدود' : 'فعال'}`, { inline_keyboard: [
      [{ text: '🎓 شاگرد', callback_data: `setrole:${target}:student` }, { text: '👨‍🏫 استاد', callback_data: `setrole:${target}:teacher` }],
      [{ text: '🛡 مدیر', callback_data: `setrole:${target}:admin` }],
      [{ text: user.is_blocked ? 'رفع مسدودیت' : 'مسدودکردن', callback_data: `toggleblock:${target}` }],
      [{ text: '↩️ کاربران', callback_data: 'users:0' }]
    ] });
  }
  if (data.startsWith('setrole:') && await isAdmin(id)) {
    const [, target, role] = data.split(':');
    if (!['student','teacher','admin'].includes(role)) return;
    await rows('UPDATE tg_users SET role=$1,updated_at=NOW() WHERE telegram_id=$2', [role, target]);
    return send(id, '✅ نقش کاربر به‌روزرسانی شد.');
  }
  if (data.startsWith('toggleblock:') && await isAdmin(id)) {
    const target = data.slice(12);
    await rows('UPDATE tg_users SET is_blocked=NOT is_blocked,updated_at=NOW() WHERE telegram_id=$1', [target]);
    return send(id, '✅ وضعیت مسدودیت تغییر کرد.');
  }
  if (data === 'channels' && await isAdmin(id)) return send(id, '📢 مدیریت کانال‌ها\n/require @channel | عنوان | لینک عضویت\n/mother @channel\n/sub @channel\n/checkchannels');
  if (data === 'menuhelp' && await isAdmin(id)) return send(id, '🧩 مدیریت منوهای داینامیک\n/newbutton 0|عنوان (منوی اصلی)\n/newbutton شناسه_والد|عنوان (زیرمنو)\n/setcontent شناسه\n/cancel لغو عملیات');
  if (data === 'results' && await isAdmin(id)) return resultsList(id);
  if (data.startsWith('download:') && await isAdmin(id)) return sendExamFile(id, data.slice(9));
}
async function handleChannelPost(post) {
  if (!post.chat?.id || !post.message_id) return;
  const mother = await one("SELECT * FROM tg_channel_groups WHERE kind='mother' LIMIT 1");
  if (!mother || String(mother.chat_id) !== String(post.chat.id)) return;
  const children = await rows("SELECT chat_id FROM tg_channel_groups WHERE kind='child'");
  for (const child of children) await tg('forwardMessage', { chat_id: child.chat_id, from_chat_id: post.chat.id, message_id: post.message_id });
}

export default async (request) => {
  if (request.method === 'GET') {
    const missing = [];
    if (!BOT_TOKEN) missing.push('TELEGRAM_BOT_TOKEN');
    if (!ADMIN_ID) missing.push('TELEGRAM_ADMIN_ID');
    if (!WEBHOOK_SECRET) missing.push('TELEGRAM_WEBHOOK_SECRET');
    if (!DATABASE_URL) missing.push('DATABASE_URL');
    return json({ endpoint: 'medigen-netlify-webhook', status: missing.length ? 'configuration_required' : 'ready', missing, runtime: 'Netlify Functions / Node.js' });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (!BOT_TOKEN || !ADMIN_ID || !WEBHOOK_SECRET || !DATABASE_URL || !sql) {
    log('configuration_missing');
    return json({ ok: false, error: 'server_configuration_missing' }, 503);
  }
  const receivedSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (receivedSecret !== WEBHOOK_SECRET) {
    log('secret_mismatch', { header_present: Boolean(receivedSecret) });
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  let update;
  try { update = await request.json(); }
  catch { return json({ ok: false, error: 'invalid_json' }, 400); }
  if (!update || !Number.isInteger(update.update_id)) return json({ ok: true, ignored: true });
  const updateId = String(update.update_id);
  try {
    const inserted = await rows('INSERT INTO tg_updates(update_id) VALUES($1) ON CONFLICT DO NOTHING RETURNING update_id', [updateId]);
    if (!inserted.length) return json({ ok: true, duplicate: true });
    log('update_received', { update_id: updateId, type: Object.keys(update).find(k => ['message','callback_query','channel_post'].includes(k)) || 'other' });
    if (update.message) await handleMessage(update.message);
    if (update.callback_query) await handleCallback(update.callback_query);
    if (update.channel_post) await handleChannelPost(update.channel_post);
    log('update_processed', { update_id: updateId });
    return json({ ok: true });
  } catch (error) {
    log('processing_error', { update_id: updateId, error: String(error?.message || error).slice(0, 500) });
    await rows('DELETE FROM tg_updates WHERE update_id=$1', [updateId]).catch(() => {});
    return json({ ok: false, error: 'processing_error' }, 500);
  }
};
