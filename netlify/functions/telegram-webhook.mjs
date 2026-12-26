import { neon } from '@neondatabase/serverless';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || '');
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const sql = DATABASE_URL ? neon(DATABASE_URL) : null;
const BOT_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const log = (event, details = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
const esc = (s = '') => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const rows = async (q, p = []) => {
  if (!sql) throw new Error('DATABASE_URL is not configured');
  const r = await sql.query(q, p); return Array.isArray(r) ? r : (r?.rows || []);
};
const one = async (q, p = []) => (await rows(q, p))[0] || null;

async function tg(method, data = {}) {
  if (!BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  const response = await fetch(`${BOT_API}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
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
async function sendDoc(chat, filename, text, caption = '') {
  const form = new FormData();
  form.set('chat_id', String(chat)); form.set('caption', caption.slice(0, 1024));
  form.set('document', new Blob([text], { type: 'text/plain; charset=utf-8' }), filename);
  const r = await fetch(`${BOT_API}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(25000) });
  return r.json().catch(() => ({ ok: false }));
}
async function isAdmin(id) {
  if (ADMIN_ID && String(id) === ADMIN_ID) return true;
  return (await one("SELECT role FROM tg_users WHERE telegram_id=$1", [String(id)]))?.role === 'admin';
}
async function upsertUser(from, referrer = null) {
  const id = String(from.id);
  const existed = await one('SELECT telegram_id FROM tg_users WHERE telegram_id=$1', [id]);
  await rows(`INSERT INTO tg_users(telegram_id,username,first_name,role)
    VALUES($1,$2,$3,'student')
    ON CONFLICT(telegram_id) DO UPDATE SET username=EXCLUDED.username,first_name=EXCLUDED.first_name,updated_at=NOW()`,
    [id, from.username || null, from.first_name || '']);
  if (!existed && referrer && referrer !== id) {
    const ref = await one('SELECT telegram_id FROM tg_users WHERE telegram_id=$1', [referrer]);
    if (ref) await rows('UPDATE tg_users SET points=points+10 WHERE telegram_id=$1', [referrer]);
    await rows('UPDATE tg_users SET referred_by=$1 WHERE telegram_id=$2 AND referred_by IS NULL', [referrer, id]);
  }
  if (ADMIN_ID && id === ADMIN_ID) await rows("UPDATE tg_users SET role='admin' WHERE telegram_id=$1", [id]);
  await rows('UPDATE tg_users SET referral_code=COALESCE(referral_code,telegram_id::text) WHERE telegram_id=$1', [id]);
  return one('SELECT * FROM tg_users WHERE telegram_id=$1', [id]);
}
async function setState(id, value) {
  await rows(`INSERT INTO tg_bot_state(telegram_id,state_value) VALUES($1,$2)
    ON CONFLICT(telegram_id) DO UPDATE SET state_value=EXCLUDED.state_value,updated_at=NOW()`, [String(id), value]);
}
async function getState(id) {
  return (await one('SELECT state_value FROM tg_bot_state WHERE telegram_id=$1', [String(id)]))?.state_value || '';
}
async function setting(key, fallback='') {
  return (await one('SELECT setting_value FROM tg_bot_settings WHERE setting_key=$1', [key]))?.setting_value ?? fallback;
}
async function setSetting(key, value) {
  await rows(`INSERT INTO tg_bot_settings(setting_key,setting_value) VALUES($1,$2)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=NOW()`, [key,value]);
}
async function cleanExpired() {
  await rows("DELETE FROM tg_result_submissions WHERE expires_at <= NOW()");
  await rows("DELETE FROM tg_result_exams e WHERE e.expires_at <= NOW() OR NOT EXISTS (SELECT 1 FROM tg_result_submissions s WHERE s.exam_id=e.id)");
  await rows("DELETE FROM tg_updates WHERE received_at < NOW() - INTERVAL '10 days'");
}
async function membershipOk(id) {
  const channels = await rows('SELECT * FROM tg_required_channels ORDER BY id');
  const missing = [];
  for (const c of channels) {
    const r = await tg('getChatMember', { chat_id:c.chat_id, user_id:id });
    const st = r?.result?.status || 'left';
    if (!['creator','administrator','member'].includes(st) && !(st==='restricted' && r?.result?.is_member)) missing.push(c);
  }
  if (!missing.length) return true;
  const keyboard = missing.map(c => c.invite_link
    ? [{ text:`عضویت در ${c.title}`.slice(0,60), url:c.invite_link }]
    : [{ text:`لینک عضویت ${c.title}`.slice(0,60), callback_data:`joininfo:${c.id}` }]);
  keyboard.push([{ text:'✅ بررسی عضویت', callback_data:'check_join' }]);
  await send(id, `برای استفاده از ربات، ابتدا در کانال‌های زیر عضو شوید:\n\n${missing.map(c=>`• ${esc(c.title)}`).join('\n')}`, {inline_keyboard:keyboard});
  return false;
}
function mainKeyboard(admin=false, user=null, folders=[]) {
  const keyboard = [];
  for (const f of folders) keyboard.push([{text:f.title}]);
  keyboard.push([{text:'📤 ارسال نتیجه آزمون'},{text:'🎁 دعوت دوستان و کسب امتیاز'}]);
  keyboard.push([{text:'🏆 امتیاز من'},{text:'💎 خدمات VIP'}]);
  const vipAvailable=!!user?.vip_level && (!user.vip_expires_at || new Date(user.vip_expires_at)>new Date()) && (user.vip_consultations_used||0)<(user.vip_consultations_total||0);
  keyboard.push(vipAvailable?[{text:'🗓 درخواست مشاوره'},{text:'🆘 ارتباط با پشتیبانی'}]:[{text:'🆘 ارتباط با پشتیبانی'}]);
  if (user?.role==='teacher') keyboard.push([{text:'👨‍🎓 دانش‌آموزان من'},{text:'📣 ارسال به دانش‌آموزان من'}]);
  if (user?.role==='teacher') keyboard.push([{text:'🔗 لینک اختصاصی من'}]);
  if (admin) keyboard.push([{text:'📣 ارسال پیام گروهی'},{text:'⚙️ پنل مدیریت'}]);
  keyboard.push([{text:'🏠 برگشت به منوی اصلی'}]);
  return {keyboard, resize_keyboard:true, is_persistent:true};
}
async function home(id) {
  await setState(id,'');
  await rows('DELETE FROM tg_user_nav WHERE telegram_id=$1',[String(id)]);
  const u = await one('SELECT * FROM tg_users WHERE telegram_id=$1',[String(id)]);
  const welcome = await setting('welcome_after_start','سلام! به ربات مدیژن خوش آمدید 🌱');
  const roots = await rows("SELECT id,title FROM tg_menu_items WHERE parent_id IS NULL AND content_type='menu' ORDER BY sort_order,id");
  const reply = mainKeyboard(await isAdmin(id),u,roots);
  await send(id, `${esc(welcome)}\n\nسطح دسترسی: ${u?.role==='admin'?'مدیر':u?.role==='teacher'?'استاد':'شاگرد'}`, reply);
}
async function adminPanel(id) {
  await send(id,'⚙️ پنل مدیریت مدیژن\nبخش موردنظر را انتخاب کنید:',{inline_keyboard:[
    [{text:'👥 کاربران',callback_data:'users:0'},{text:'📊 آمار',callback_data:'stats'}],
    [{text:'📢 عضویت اجباری',callback_data:'reqchannels'},{text:'🛰 کانال مادر/زیرمجموعه',callback_data:'groups'}],
    [{text:'🎞 کانال‌های محتوا',callback_data:'contentchannels'}],
    [{text:'📄 نتایج آزمون‌ها',callback_data:'results'}],
    [{text:'🧩 مدیریت منوها',callback_data:'menuroot'}],
    [{text:'💬 پیام‌های خوش‌آمدگویی',callback_data:'welcomes'}],
    [{text:'👨‍🏫 مدیریت استادان',callback_data:'teachers:0'}],
    [{text:'📣 ارسال پیام گروهی',callback_data:'broadcast'}],
    [{text:'🗓 درخواست‌های مشاوره',callback_data:'consultadmin'}],
    [{text:'🆘 پیام‌های پشتیبانی',callback_data:'supportadmin'}],
    [{text:'🏠 برگشت به منوی اصلی',callback_data:'home'}]
  ]});
}
async function usersList(id, offset=0) {
  const us=await rows('SELECT telegram_id,first_name,username,role,is_blocked,points FROM tg_users ORDER BY created_at DESC LIMIT 10 OFFSET $1',[Math.max(0,offset)]);
  const kb=us.map(u=>[{text:`${u.is_blocked?'🚫':'👤'} ${(u.first_name||'کاربر').slice(0,18)} | ${u.role} | ${u.points||0}`,callback_data:`user:${u.telegram_id}`}]);
  if(us.length===10) kb.push([{text:'صفحه بعد ➡️',callback_data:`users:${offset+10}`}]);
  kb.push([{text:'↩️ مدیریت',callback_data:'admin'}]);
  await send(id,`👥 کاربران (از ${offset+1})`,{inline_keyboard:kb});
}
async function resultsList(id) {
  const exams=await rows('SELECT id,title FROM tg_result_exams ORDER BY title');
  const kb=exams.map(e=>[{text:e.title.slice(0,60),callback_data:`download:${e.id}`}]);
  kb.push([{text:'↩️ مدیریت',callback_data:'admin'}]);
  await send(id,exams.length?'برای دریافت فایل TXT آزمون انتخاب کنید:':'هنوز نتیجه‌ای ثبت نشده است.',{inline_keyboard:kb});
}
async function sendExamFile(id, examId) {
  const e=await one('SELECT * FROM tg_result_exams WHERE id=$1',[examId]);
  if(!e) return send(id,'آزمون پیدا نشد.');
  const ss=await rows('SELECT raw_text FROM tg_result_submissions WHERE exam_id=$1 ORDER BY id',[examId]);
  if(!ss.length) return send(id,'نتیجه فعالی برای این آزمون وجود ندارد.');
  return sendDoc(id,`medigen_exam_${examId}.txt`,ss.map(s=>String(s.raw_text).trim()).join('\n\n\n'),`${e.title} | ${ss.length} نتیجه`);
}
async function receiveResult(id, text, user) {
  if(user.role==='student' && user.last_result_at && Date.now()-new Date(user.last_result_at).getTime()<1800000)
    return send(id,'⏳ شاگردان هر ۳۰ دقیقه فقط یک نتیجه می‌توانند ارسال کنند.');
  const match=String(text||'').match(/^---\s*\r?\n\s*آزمون\s*:\s*(.+)$/mu);
  const title=match?.[1]?.trim();
  if(!title || !/^نام\s*:/mu.test(text) || !/^رمز اختصاصی\s*:/mu.test(text))
    return send(id,'قالب نتیجه معتبر نیست:\n<code>---\nآزمون: نام آزمون\nنام: نام شما\nرمز اختصاصی: رمز\n1: پاسخ</code>');
  let exam=await one('SELECT * FROM tg_result_exams WHERE title=$1',[title]);
  if(!exam) exam=await one('INSERT INTO tg_result_exams(title,filename,expires_at) VALUES($1,$2,NOW()+INTERVAL \'7 days\') RETURNING *',[title,`exam_${Date.now()}.txt`]);
  const nm=String(text).match(/^نام\s*:\s*(.*)$/mu)?.[1]?.trim()||user.first_name||'';
  await rows('INSERT INTO tg_result_submissions(exam_id,telegram_id,student_name,raw_text,expires_at) VALUES($1,$2,$3,$4,NOW()+INTERVAL \'7 days\')',[exam.id,id,nm,text]);
  await rows("UPDATE tg_result_exams SET updated_at=NOW(),expires_at=NOW()+INTERVAL '7 days' WHERE id=$1",[exam.id]);
  await rows('UPDATE tg_users SET last_result_at=NOW() WHERE telegram_id=$1',[id]);
  await setState(id,'');
  return send(id,'✅ نتیجه شما با موفقیت ثبت شد. گزارش دریافت شد.');
}
async function addChannel(table, id, title, link=null) {
  const info=await tg('getChat',{chat_id:id});
  if(!info?.ok) return {ok:false,why:'ربات نتوانست کانال را پیدا کند. ربات را به کانال اضافه و ادمین کنید و سپس @username یا شناسه عددی را بفرستید.'};
  const chatId=String(info.result.id), name=title||info.result.title||String(id);
  const invite=link || (String(id).trim().startsWith('@') ? `https://t.me/${String(id).trim().slice(1)}` : null);
  if(table==='mother' && !invite && !info.result.username) return {ok:false,why:'کانال مادر خصوصی است؛ لینک دعوت معتبر را هم ارسال کنید: شناسه کانال | عنوان | لینک دعوت'};
  if(table==='required') await rows(`INSERT INTO tg_required_channels(chat_id,title,invite_link) VALUES($1,$2,$3)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title,invite_link=EXCLUDED.invite_link,updated_at=NOW()`,[chatId,name,invite]);
  else if(table==='content') await rows(`INSERT INTO tg_content_channels(chat_id,title) VALUES($1,$2)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title`,[chatId,name]);
  else {
    if(table==='mother') await rows("DELETE FROM tg_channel_groups WHERE kind='mother'");
    await rows(`INSERT INTO tg_channel_groups(kind,chat_id,title,invite_link) VALUES($1,$2,$3,$4)
      ON CONFLICT(chat_id) DO UPDATE SET kind=EXCLUDED.kind,title=EXCLUDED.title,invite_link=COALESCE(EXCLUDED.invite_link,tg_channel_groups.invite_link),updated_at=NOW()`,[table,chatId,name,link||invite]);
  }
  return {ok:true,title:name,chatId};
}
async function channelStatus(id, title, kind) {
  const me=await tg('getMe'); if(!me?.ok) return `❌ ${title}: دریافت شناسه ربات ناموفق`;
  const r=await tg('getChatMember',{chat_id:id,user_id:me.result.id});
  const s=r?.result?.status||'خطا';
  const admin=['creator','administrator'].includes(s);
  return `${admin?'✅ ادمین':'❌ نیازمند ادمین'} | ${kind} | ${esc(title)} | ${s}`;
}
async function showChannels(id, table) {
  let list=[], label='';
  if(table==='required'){list=await rows('SELECT id,chat_id,title,invite_link FROM tg_required_channels ORDER BY id');label='عضویت اجباری';}
  if(table==='groups'){list=await rows('SELECT id,chat_id,title,kind FROM tg_channel_groups ORDER BY kind,id');label='کانال مادر و زیرمجموعه';}
  if(table==='content'){list=await rows('SELECT id,chat_id,title FROM tg_content_channels ORDER BY id');label='کانال محتوا';}
  const kb=[];
  for(const c of list) {
    const st=await channelStatus(c.chat_id,c.title,table==='groups'?c.kind:label);
    kb.push([{text:`${c.title.slice(0,25)} | ${st.includes('✅')?'✅':'❌'}`,callback_data:`chdetail:${table}:${c.id}`}]);
  }
  if(table==='required') kb.push([{text:'➕ افزودن کانال اجباری',callback_data:'chadd:required'}]);
  if(table==='groups') kb.push([{text:'➕ تعیین کانال مادر',callback_data:'chadd:mother'},{text:'➕ افزودن زیرمجموعه',callback_data:'chadd:child'}]);
  if(table==='content') kb.push([{text:'➕ افزودن کانال محتوا',callback_data:'chadd:content'}]);
  kb.push([{text:'↩️ پنل مدیریت',callback_data:'admin'}]);
  await send(id,`مدیریت ${label}\n${list.length? 'برای جزئیات و حذف/جایگزینی روی کانال بزنید.':'هنوز کانالی ثبت نشده است.'}`,{inline_keyboard:kb});
}
async function menuView(id, menuId=null) {
  const items=await rows('SELECT id,title,content_type FROM tg_menu_items WHERE parent_id IS NOT DISTINCT FROM $1 ORDER BY sort_order,id',[menuId]);
  const folders=items.filter(x=>x.content_type==='menu');
  const contents=items.filter(x=>x.content_type!=='menu');
  const keyboard=folders.map(x=>[{text:x.title.slice(0,60)}]);
  if(menuId!==null) keyboard.push([{text:'↩️ پوشه قبلی'}]);
  keyboard.push([{text:'🏠 برگشت به منوی اصلی'}]);
  await send(id,menuId===null?'🧩 پوشه‌های اصلی را انتخاب کنید:':`📁 ${esc((await one('SELECT title FROM tg_menu_items WHERE id=$1',[menuId]))?.title||'پوشه')}`,{keyboard,resize_keyboard:true,is_persistent:true});
  const inline=[];
  for(const x of contents){inline.push([{text:`📄 ${x.title.slice(0,48)}`,callback_data:`menu:${x.id}`}]);if(await isAdmin(id))inline.push([{text:`🗑 حذف «${x.title.slice(0,32)}»`,callback_data:`delmenu:${x.id}`}]);}
  if(await isAdmin(id)) {
    if(menuId!==null)inline.push([{text:'➕ افزودن پوشه',callback_data:`addfolder:${menuId}`},{text:'🔗 افزودن لینک/فایل',callback_data:`addlinks:${menuId}`}]);
    else inline.push([{text:'➕ افزودن پوشه',callback_data:'addfolder:0'},{text:'🔗 افزودن لینک/فایل',callback_data:'addlinks:0'}]);
    if(menuId!==null)inline.push([{text:'🗑 حذف این پوشه',callback_data:`delmenu:${menuId}`}]);
  }
  if(inline.length) await send(id,'محتوا و ابزارهای مدیریت این پوشه:',{inline_keyboard:inline});
}
function parseTelegramLink(url) {
  try {
    const u=new URL(url.trim());
    if(!['t.me','www.t.me','telegram.me'].includes(u.hostname)) return null;
    const p=u.pathname.split('/').filter(Boolean);
    if(p[0]==='s' && p.length>=3) return {chat:`@${p[1]}`,message:Number(p[2])};
    if(p[0]==='c' && p.length>=3) return {chat:`-100${p[1]}`,message:Number(p[2])};
    if(p.length>=2 && /^\d+$/.test(p[1])) return {chat:`@${p[0]}`,message:Number(p[1])};
  } catch {}
  return null;
}
async function deliverMenuItem(id,item) {
  if(item.content_type==='text' && item.content_text) await send(id,esc(item.content_text));
  if(item.content_type==='links' && item.link_list) {
    const urls=item.link_list.split(/\s+/).filter(Boolean);
    let sent=0;
    for(const url of urls) {
      const p=parseTelegramLink(url); if(!p) continue;
      const r=await tg('forwardMessage',{chat_id:id,from_chat_id:p.chat,message_id:p.message});
      if(r?.ok) sent++;
    }
    if(!sent) await send(id,'محتوای لینک‌ها قابل ارسال نبود؛ دسترسی ربات به کانال محتوا و صحت لینک‌ها را بررسی کنید.');
  }
  if(item.file_id) {
    const methods={photo:'sendPhoto',video:'sendVideo',document:'sendDocument',audio:'sendAudio',voice:'sendVoice',animation:'sendAnimation'};
    const method=methods[item.content_type];
    if(method) await tg(method,{chat_id:id,[item.content_type]:item.file_id,caption:item.content_text||''});
  }
}
async function handleMessage(m) {
  if(!m.from?.id) return;
  const id=String(m.from.id), text=String(m.text||'').trim();
  const start=text.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/u);
  let ref=null; let newTeacherLink=false; let hadTeacherVip=false; if(start?.[1]?.startsWith('ref_')) ref=start[1].slice(4); else if(start?.[1]?.startsWith('teacher_')) {ref=start[1];const code=start[1].slice(8);const t=await one("SELECT telegram_id FROM tg_users WHERE teacher_referral_code=$1 AND role='teacher'",[code]);if(t){newTeacherLink=!(await one('SELECT id FROM tg_teacher_students WHERE teacher_id=$1 AND student_id=$2',[t.telegram_id,id]));hadTeacherVip=!!(await one("SELECT vip_source FROM tg_users WHERE telegram_id=$1 AND vip_source='teacher_link'",[id]));}}
  const user=await upsertUser(m.from,ref);
  if(user?.is_blocked && !(await isAdmin(id))) return;
  if(start) {
    if(start[1]?.startsWith('teacher_') && newTeacherLink && !hadTeacherVip && user?.vip_source==='teacher_link') await send(id,'🎁 به مناسبت ورود از لینک اختصاصی استاد، VIP درجه ۳ برای شما فعال شد. ۱ نوبت گفت‌وگوی چتی ۲۰ دقیقه‌ای تا ۳۰ روز آینده دارید.');
    if(!(await isAdmin(id)) && (!(await membershipOk(id)) || !(await checkTeacherMembership(id)))) return;
    return home(id);
  }
  if(text==='/cancel' || text==='🏠 برگشت به منوی اصلی' || text==='🏠 منوی اصلی'){return home(id);}
  if(text==='/myid') return send(id,`شناسه تلگرام شما: <code>${id}</code>`);
  if(!(await isAdmin(id)) && (!(await membershipOk(id)) || !(await checkTeacherMembership(id)))) return;
  // Backward-compatible command handlers retained from v1.0.
  if(text==='/help') return send(id,'📚 راهنمای ربات\n/start شروع\n/myid شناسه کاربری\n/help راهنما\n/cancel لغو عملیات\n/admin پنل مدیریت\nبرای مدیریت کامل از دکمه‌های ربات استفاده کنید.');
  if(text==='/admin') return isAdmin(id)?adminPanel(id):send(id,'دسترسی مدیر ندارید.');
  if(text==='/stats' && await isAdmin(id)) {
    const st=await one(`SELECT COUNT(*)::int users,COUNT(*) FILTER(WHERE role='student')::int students,
      COUNT(*) FILTER(WHERE role='teacher')::int teachers,COUNT(*) FILTER(WHERE is_blocked)::int blocked FROM tg_users`);
    const rr=await one('SELECT COUNT(*)::int n FROM tg_result_submissions');
    return send(id,`📊 آمار مدیژن\nکل کاربران: ${st.users}\nشاگردان: ${st.students}\nاستادان: ${st.teachers}\nمسدود: ${st.blocked}\nنتایج فعال: ${rr.n}`);
  }
  if(text==='/botstatus' && await isAdmin(id)) {
    let db=false;try{await rows('SELECT 1');db=true;}catch{}
    const me=await tg('getMe');
    return send(id,`🩺 وضعیت ربات\nدیتابیس: ${db?'✅':'❌'}\nتلگرام: ${me?.ok?'✅':'❌'}\nNetlify Function: ✅`);
  }
  if(text.startsWith('/promote ') && await isAdmin(id)) {
    const parts=text.split(/\s+/);
    if(parts.length!==3 || !['student','teacher','admin'].includes(parts[2])) return send(id,'فرمت: /promote شناسه student|teacher|admin');
    const changed=await rows("UPDATE tg_users SET role=$1,teacher_referral_code=CASE WHEN $1='teacher' THEN COALESCE(teacher_referral_code,'T'||telegram_id::text) ELSE teacher_referral_code END,updated_at=NOW() WHERE telegram_id=$2 RETURNING telegram_id",[parts[2],parts[1]]);
    return send(id,changed.length?'✅ نقش تغییر کرد.':'کاربر پیدا نشد.');
  }
  if((text.startsWith('/block ') || text.startsWith('/unblock ')) && await isAdmin(id)) {
    const blocked=text.startsWith('/block '), target=text.split(/\s+/)[1];
    const changed=await rows('UPDATE tg_users SET is_blocked=$1 WHERE telegram_id=$2 RETURNING telegram_id',[blocked,target]);
    return send(id,changed.length?(blocked?'🚫 کاربر مسدود شد.':'✅ مسدودیت برداشته شد.'):'کاربر پیدا نشد.');
  }
  if(text.startsWith('/require ') && await isAdmin(id)) {
    const a=text.slice(9).split('|').map(x=>x.trim()), r=await addChannel('required',a[0],a[1],a[2]);
    return send(id,r.ok?'✅ کانال عضویت اجباری ذخیره شد.':r.why);
  }
  if(text.startsWith('/mother ') && await isAdmin(id)) {
    const r=await addChannel('mother',text.slice(8).trim());
    return send(id,r.ok?'✅ کانال مادر ذخیره شد.':r.why);
  }
  if(text.startsWith('/sub ') && await isAdmin(id)) {
    const r=await addChannel('child',text.slice(5).trim());
    return send(id,r.ok?'✅ کانال زیرمجموعه ذخیره شد.':r.why);
  }
  if(text==='/checkchannels' && await isAdmin(id)) {
    const all=await rows("SELECT chat_id,title,'عضویت اجباری' AS typ FROM tg_required_channels UNION ALL SELECT chat_id,title,kind AS typ FROM tg_channel_groups UNION ALL SELECT chat_id,title,'محتوا' AS typ FROM tg_content_channels");
    const lines=[];for(const ch of all)lines.push(await channelStatus(ch.chat_id,ch.title,ch.typ));
    return send(id,lines.join('\n')||'هنوز کانالی ثبت نشده است.');
  }
  if(text.startsWith('/newbutton ') && await isAdmin(id)) {
    const a=text.slice(11).split('|',2), parent=Number.parseInt(a[0]?.trim(),10)||null;
    if(!a[1]?.trim())return send(id,'فرمت: /newbutton شناسه_والد|عنوان');
    const made=await one('INSERT INTO tg_menu_items(parent_id,title,content_type) VALUES($1,$2,$3) RETURNING id',[parent,a[1].trim(),'menu']);
    return send(id,`✅ دکمه ساخته شد. شناسه: ${made.id}`);
  }
  const setMatch=text.match(/^\/setcontent\s+(\d+)/);
  if(setMatch && await isAdmin(id)) {
    const found=await one('SELECT id FROM tg_menu_items WHERE id=$1',[setMatch[1]]);
    if(!found)return send(id,'شناسه دکمه پیدا نشد.');
    await setState(id,`legacycontent:${found.id}`);
    return send(id,'پیام یا فایل موردنظر را ارسال کنید. برای لغو /cancel را بفرستید.');
  }
  const state=await getState(id);
  if(state) return handleState(id,m,state,user);
  if(text==='⚙️ پنل مدیریت') return isAdmin(id)?adminPanel(id):null;
  if(text==='🏠 منوی اصلی' || text==='🏠 برگشت به منوی اصلی') return home(id);
  if(text==='↩️ پوشه قبلی'){const nav=await one('SELECT menu_id FROM tg_user_nav WHERE telegram_id=$1',[id]);const cur=nav?.menu_id?await one('SELECT parent_id FROM tg_menu_items WHERE id=$1',[nav.menu_id]):null;await rows('INSERT INTO tg_user_nav(telegram_id,menu_id) VALUES($1,$2) ON CONFLICT(telegram_id) DO UPDATE SET menu_id=EXCLUDED.menu_id',[id,cur?.parent_id??null]);return menuView(id,cur?.parent_id??null);}
  if(text==='📤 ارسال نتیجه آزمون') return beginResult(id,user);
  if(text==='🎁 دعوت دوستان و کسب امتیاز') return referralInfo(id);
  if(text==='🏆 امتیاز من') return scoreInfo(id);
  if(text==='💎 خدمات VIP') return vipMenu(id);
  if(text==='🗓 درخواست مشاوره') return startConsultation(id,user);
  if(text==='🆘 ارتباط با پشتیبانی') {await setState(id,'support:user');return send(id,'پیام خود را برای پشتیبانی بفرستید. (حداکثر ۵ پیام در روز)');}
  if(text==='👨‍🎓 دانش‌آموزان من') return teacherStudentsList(id);
  if(text==='🔗 لینک اختصاصی من') return teacherLink(id);
  if(text==='📣 ارسال به دانش‌آموزان من') return startBroadcast(id,'teacher_students');
  if(text==='📣 ارسال پیام گروهی' && await isAdmin(id)) return send(id,'مخاطبان را انتخاب کنید:',{inline_keyboard:[[{text:'تمام شاگردان',callback_data:'broadcastaud:all_students'}],[{text:'انتخاب کاربران (در نسخه بعدی)',callback_data:'broadcastaud:selected_users'}]]});
  const current=await one('SELECT menu_id FROM tg_user_nav WHERE telegram_id=$1',[id]);
  const parent=current?.menu_id??null;
  const item=await one('SELECT * FROM tg_menu_items WHERE parent_id IS NOT DISTINCT FROM $1 AND title=$2',[parent,text]);
  if(item) return openMenuItem(id,item);
  if(text.startsWith('---')) return receiveResult(id,text,user);
  return home(id);
}
async function beginResult(id,user) {
  if(user.role==='student' && user.last_result_at && Date.now()-new Date(user.last_result_at).getTime()<1800000)
    return send(id,'⏳ ارسال نتیجه بعدی پس از پایان ۳۰ دقیقه امکان‌پذیر است.');
  await setState(id,'result');
  return send(id,'قالب نتیجه را ارسال کنید:\n<code>---\nآزمون: آزمون جامع\nنام: رضا\nرمز اختصاصی: 132\n1: 2</code>');
}
async function referralInfo(id) {
  const me=await one('SELECT points,referral_code FROM tg_users WHERE telegram_id=$1',[id]);
  const bot=await tg('getMe');
  const link=`https://t.me/${bot.result.username}?start=ref_${me.referral_code||id}`;
  return send(id,`🎁 لینک دعوت اختصاصی شما:\n<code>${link}</code>\n\nهر کاربر جدیدی که برای اولین بار با لینک شما وارد شود، ۱۰ امتیاز می‌گیرید.\nامتیاز فعلی: ${me.points||0}`);
}
const VIP_TIERS = {
  1:{name:'VIP درجه ۳',cost:400,total:4,minutes:20,kind:'گفت‌وگوی چتی'},
  2:{name:'VIP درجه ۲',cost:800,total:4,minutes:20,kind:'مشاوره تلفنی'},
  3:{name:'VIP درجه ۱',cost:1600,total:4,minutes:30,kind:'گفت‌وگو در اسکای‌روم'}
};
async function vipMenu(id) {
  const u=await one('SELECT * FROM tg_users WHERE telegram_id=$1',[id]);
  const active=u?.vip_level && (!u.vip_expires_at || new Date(u.vip_expires_at)>new Date());
  const left=active?Math.max(0,(u.vip_consultations_total||0)-(u.vip_consultations_used||0)):0;
  const status=active?`VIP فعال: ${VIP_TIERS[u.vip_level]?.name||'VIP'}\nمشاوره باقی‌مانده: ${left}\nاعتبار تا: ${u.vip_expires_at?new Date(u.vip_expires_at).toLocaleDateString('fa-IR'):'بدون انقضا'}`:'در حال حاضر VIP فعال ندارید.';
  const kb=Object.entries(VIP_TIERS).map(([k,t])=>[{text:`فعال‌سازی ${t.name} | ${t.cost} سکه`,callback_data:`vipbuy:${k}`}]);
  kb.push([{text:'🏠 برگشت به منوی اصلی',callback_data:'home'}]);
  return send(id,`💎 خدمات VIP\nسکه فعلی: ${u?.points||0}\n\n${status}\n\n۱) VIP درجه ۳: ۴۰۰ سکه، ۴ نوبت چت ۲۰ دقیقه‌ای\n۲) VIP درجه ۲: ۸۰۰ سکه، ۴ نوبت تلفنی ۲۰ دقیقه‌ای\n۳) VIP درجه ۱ (بالاترین سطح): ۱۶۰۰ سکه، ۴ نوبت اسکای‌روم ۳۰ دقیقه‌ای\n\nبا فعال‌سازی، سکه‌ها از موجودی شما کسر می‌شود.`,{inline_keyboard:kb});
}
async function startConsultation(id,user) {
  const u=await one('SELECT * FROM tg_users WHERE telegram_id=$1',[id]);
  const pending=await one("SELECT id FROM tg_consultations WHERE telegram_id=$1 AND status='pending' LIMIT 1",[id]);
  if(pending)return send(id,'یک درخواست مشاوره در انتظار بررسی دارید. تا تعیین تکلیف آن، درخواست جدید ثبت نمی‌شود.');
  if(!u?.vip_level || (u.vip_expires_at && new Date(u.vip_expires_at)<=new Date()) || (u.vip_consultations_total||0)<=(u.vip_consultations_used||0))
    return send(id,'این بخش فقط برای کاربران دارای VIP فعال و نوبت مشاوره باقی‌مانده است. ابتدا از بخش خدمات VIP اشتراک تهیه کنید.');
  await setState(id,'consult:name');
  return send(id,'برای ثبت درخواست مشاوره، ابتدا نام و نام خانوادگی خود را ارسال کنید.\n\nبرای لغو، دکمه «🏠 برگشت به منوی اصلی» را بزنید.');
}
async function teacherStudentsList(id) {
  const u=await one('SELECT role FROM tg_users WHERE telegram_id=$1',[id]);
  if(u?.role!=='teacher') return send(id,'این بخش مخصوص استادان است.');
  const list=await rows(`SELECT u.telegram_id,u.first_name,u.username,u.role,u.points FROM tg_teacher_students ts JOIN tg_users u ON u.telegram_id=ts.student_id WHERE ts.teacher_id=$1 ORDER BY ts.created_at DESC LIMIT 50`,[id]);
  const lines=list.map((x,i)=>`${i+1}. ${esc(x.first_name||'دانش‌آموز')} ${x.username?'(@'+esc(x.username)+')':''} — ${x.points||0} سکه`);
  return send(id,`👨‍🎓 دانش‌آموزان شما (${list.length})\n\n${lines.join('\n')||'هنوز دانش‌آموزی از لینک شما وارد نشده است.'}`);
}
async function teacherLink(id) {
  const u=await one("SELECT teacher_referral_code FROM tg_users WHERE telegram_id=$1 AND role='teacher'",[id]);
  if(!u) return send(id,'این حساب در حال حاضر استاد نیست.');
  const bot=await tg('getMe');
  if(!bot?.ok) return send(id,'دریافت لینک اختصاصی ناموفق بود.');
  return send(id,`🔗 لینک اختصاصی استاد شما:\n<code>https://t.me/${bot.result.username}?start=teacher_${u.teacher_referral_code}</code>\n\nهر کاربری که با این لینک وارد شود در فهرست دانش‌آموزان شما ثبت می‌شود. برای ورود از این لینک، عضویت در کانال مادر و کانال‌های اختصاصی تعیین‌شده برای شما الزامی است.`);
}
async function startBroadcast(id,audience) {
  const u=await one('SELECT role FROM tg_users WHERE telegram_id=$1',[id]);
  if(audience==='teacher_students' && u?.role!=='teacher') return send(id,'این امکان مخصوص استادان است.');
  await setState(id,`broadcast:${audience}`);
  return send(id,'پیام یا محتوایی را که می‌خواهید ارسال شود بفرستید. برای لغو، برگشت به منوی اصلی را بزنید.');
}
async function adminUserCard(id,target) {
  const u=await one('SELECT * FROM tg_users WHERE telegram_id=$1',[target]);
  if(!u) return send(id,'کاربر پیدا نشد.');
  const kb=[
    [{text:'شاگرد',callback_data:`setrole:${target}:student`},{text:'استاد',callback_data:`setrole:${target}:teacher`},{text:'مدیر',callback_data:`setrole:${target}:admin`}],
    [{text:'➕ افزودن سکه',callback_data:`coin:${target}:add`},{text:'➖ کسر سکه',callback_data:`coin:${target}:sub`}],
    [{text:'✉️ ارسال پیام',callback_data:`adminmsg:${target}`},{text:'🚫 مسدود/فعال',callback_data:`toggleblock:${target}`}],
    [{text:'🔗 لینک استاد',callback_data:`teacherlinkadmin:${target}`}],
    [{text:'↩️ کاربران',callback_data:'users:0'}]
  ];
  return send(id,`👤 ${esc(u.first_name||'کاربر')}\nشناسه: <code>${target}</code>\nنقش: ${u.role}\nسکه: ${u.points||0}\nوضعیت: ${u.is_blocked?'مسدود':'فعال'}\nVIP: ${u.vip_level||0}`,{inline_keyboard:kb});
}
async function adminTeachers(id,offset=0) {
  await rows("UPDATE tg_users SET teacher_referral_code='T'||telegram_id::text WHERE role='teacher' AND teacher_referral_code IS NULL");
  const ts=await rows("SELECT telegram_id,first_name,username,points FROM tg_users WHERE role='teacher' ORDER BY created_at DESC LIMIT 10 OFFSET $1",[offset]);
  const kb=ts.map(t=>[{text:`👨‍🏫 ${(t.first_name||'استاد').slice(0,22)} | ${t.points||0} سکه`,callback_data:`teacheradmin:${t.telegram_id}`}]);
  if(ts.length===10)kb.push([{text:'صفحه بعد ➡️',callback_data:`teachers:${offset+10}`}]);
  kb.push([{text:'↩️ مدیریت',callback_data:'admin'}]);
  return send(id,'فهرست استادان؛ برای مدیریت هر استاد انتخاب کنید:',{inline_keyboard:kb});
}
async function adminTeacherCard(id,target) {
  const t=await one("SELECT * FROM tg_users WHERE telegram_id=$1 AND role='teacher'",[target]);
  if(!t)return send(id,'استاد پیدا نشد یا نقش او تغییر کرده است.');
  const n=await one('SELECT COUNT(*)::int n FROM tg_teacher_students WHERE teacher_id=$1',[target]);
  const channels=await rows('SELECT id,title FROM tg_teacher_required_channels WHERE teacher_id=$1 ORDER BY id',[target]);
  const kb=[
    [{text:'🔗 مشاهده/تغییر لینک',callback_data:`teacherlinkadmin:${target}`}],
    [{text:'➕ افزودن کانال اجباری',callback_data:`teacherchadd:${target}`}],
    ...channels.map(c=>[{text:`🗑 حذف ${c.title.slice(0,30)}`,callback_data:`teacherchdel:${target}:${c.id}`}]),
    [{text:'➕ افزودن سکه',callback_data:`coin:${target}:add`},{text:'➖ کسر سکه',callback_data:`coin:${target}:sub`}],
    [{text:'✉️ ارسال پیام',callback_data:`adminmsg:${target}`}],
    [{text:'👤 تغییر سطح کاربر',callback_data:`user:${target}`}],
    [{text:'↩️ فهرست استادان',callback_data:'teachers:0'}]
  ];
  return send(id,`👨‍🏫 ${esc(t.first_name||'استاد')}\nشناسه: <code>${target}</code>\nدانش‌آموزان ثبت‌شده: ${n.n}\nسکه: ${t.points||0}\nلینک اختصاصی: ${t.teacher_referral_code||'در حال ایجاد' }\nکانال‌های اختصاصی: ${channels.length}`,{inline_keyboard:kb});
}
async function checkTeacherMembership(id) {
  const account=await one('SELECT role FROM tg_users WHERE telegram_id=$1',[id]);
  if(account?.role!=='student') return true;
  const teachers=await rows('SELECT DISTINCT teacher_id FROM tg_teacher_students WHERE student_id=$1',[id]);
  if(!teachers.length) return true;
  const missing=[];
  const mother=await one("SELECT chat_id,title,invite_link FROM tg_channel_groups WHERE kind='mother' LIMIT 1");
  const required=[];
  if(mother){let invite=mother.invite_link||null;const info=await tg('getChat',{chat_id:mother.chat_id});if(!invite&&info?.ok&&info.result.username)invite=`https://t.me/${info.result.username}`;required.push({...mother,invite_link:invite});}
  for(const t of teachers) required.push(...await rows('SELECT chat_id,title,invite_link FROM tg_teacher_required_channels WHERE teacher_id=$1 ORDER BY id',[t.teacher_id]));
  const unique=[...new Map(required.map(c=>[String(c.chat_id),c])).values()];
  for(const c of unique){const r=await tg('getChatMember',{chat_id:c.chat_id,user_id:id});const st=r?.result?.status||'left';if(!['creator','administrator','member'].includes(st)&&!(st==='restricted'&&r?.result?.is_member))missing.push(c);}
  if(!missing.length)return true;
  const kb=missing.map(c=>c.invite_link?[{text:`عضویت در ${c.title}`.slice(0,60),url:c.invite_link}]:[{text:c.title.slice(0,60),callback_data:'home'}]);
  kb.push([{text:'✅ بررسی عضویت',callback_data:'check_join'}]);
  kb.push([{text:'🏠 برگشت به منوی اصلی',callback_data:'home'}]);
  await send(id,`برای استفاده از لینک اختصاصی استاد، ابتدا عضو کانال‌های زیر شوید:\n${missing.map(c=>'• '+esc(c.title)).join('\n')}`,{inline_keyboard:kb});
  return false;
}
async function sendBroadcastSelection(id,offset=0) {
  const users=await rows('SELECT telegram_id,first_name,username FROM tg_users WHERE is_blocked=FALSE ORDER BY created_at DESC LIMIT 10 OFFSET $1',[offset]);
  const selected=await rows('SELECT telegram_id FROM tg_broadcast_draft_recipients WHERE sender_id=$1',[id]);
  const set=new Set(selected.map(x=>String(x.telegram_id)));
  const kb=users.map(u=>[{text:`${set.has(String(u.telegram_id))?'☑️':'⬜'} ${(u.first_name||u.username||'کاربر').slice(0,30)}`,callback_data:`${set.has(String(u.telegram_id))?'bunsel':'bsel'}:${u.telegram_id}:${offset}`}]);
  if(users.length===10)kb.push([{text:'صفحه بعد ➡️',callback_data:`bselpage:${offset+10}`}]);
  if(offset>0)kb.push([{text:'⬅️ صفحه قبل',callback_data:`bselpage:${Math.max(0,offset-10)}`}]);
  kb.push([{text:`ادامه با ${selected.length} کاربر`,callback_data:'bselnext'}]);
  kb.push([{text:'🏠 برگشت به منوی اصلی',callback_data:'home'}]);
  await send(id,'کاربران موردنظر را انتخاب کنید. با زدن دوباره، انتخاب حذف می‌شود:',{inline_keyboard:kb});
}
async function handleExtraCallback(id,data) {
  const account=await one('SELECT is_blocked FROM tg_users WHERE telegram_id=$1',[id]);
  if(account?.is_blocked && !(await isAdmin(id))) return true;
  if(data==='vipmenu') {await vipMenu(id);return true;}
  if(data.startsWith('vipbuy:')) {
    const tier=Number(data.split(':')[1]),t=VIP_TIERS[tier];if(!t)return true;
    const u=await one('SELECT points FROM tg_users WHERE telegram_id=$1',[id]);
    if((u?.points||0)<t.cost){await send(id,`❌ سکه کافی نیست. برای ${t.name} به ${t.cost} سکه نیاز دارید.`);return true;}
    const bought=await rows(`UPDATE tg_users SET points=points-$1,vip_level=$2,vip_expires_at=NOW()+INTERVAL '30 days',vip_consultations_total=4,vip_consultations_used=0,vip_source='purchase' WHERE telegram_id=$3 AND points >= $1 AND (vip_level=0 OR vip_expires_at<=NOW() OR vip_consultations_used>=vip_consultations_total) RETURNING points`,[t.cost,tier,id]);
    if(!bought.length){await send(id,'خرید انجام نشد؛ یا سکه کافی نیست یا VIP فعالی با نوبت باقی‌مانده دارید.');return true;}
    await send(id,`✅ ${t.name} فعال شد.\n۴ نوبت ${t.kind} ${t.minutes} دقیقه‌ای تا ۳۰ روز آینده در اختیار دارید.`);
    await vipMenu(id);return true;
  }
  if(data==='consultadmin' && await isAdmin(id)) {
    const cs=await rows("SELECT c.id,c.student_name,c.vip_level,c.created_at,u.first_name FROM tg_consultations c JOIN tg_users u ON u.telegram_id=c.telegram_id WHERE c.status='pending' ORDER BY c.created_at DESC LIMIT 20");
    const kb=cs.map(c=>[{text:`${c.student_name} | VIP ${c.vip_level}`,callback_data:`consult:${c.id}`}]);kb.push([{text:'↩️ مدیریت',callback_data:'admin'}]);
    await send(id,'درخواست‌های مشاوره در انتظار:',{inline_keyboard:kb});return true;
  }
  if(data.startsWith('consult:') && await isAdmin(id)) {
    const c=await one(`SELECT c.*,u.first_name,u.username FROM tg_consultations c JOIN tg_users u ON u.telegram_id=c.telegram_id WHERE c.id=$1`,[data.slice(8)]);
    if(!c){await send(id,'درخواست پیدا نشد.');return true;}
    await send(id,`🗓 درخواست مشاوره #${c.id}\nنام: ${esc(c.student_name)}\nتلفن: ${esc(c.phone)}\nزمان‌های پیشنهادی: ${esc(c.availability)}\nمشکل: ${esc(c.problem)}\nسطح VIP: ${c.vip_level}\nکاربر: <code>${c.telegram_id}</code>\nوضعیت: ${c.status}`,{inline_keyboard:[[{text:'✉️ ارسال پیام به دانش‌آموز',callback_data:`consultadminmsg:${c.id}`}],[{text:'✅ قطعی‌سازی مشاوره',callback_data:`consultconfirm:${c.id}`}],[{text:'↩️ درخواست‌ها',callback_data:'consultadmin'}]]});return true;
  }
  if(data.startsWith('consultconfirm:') && await isAdmin(id)) {
    const cid=data.slice(15);
    const c=await one(`UPDATE tg_consultations SET status='confirmed',confirmed_at=NOW() WHERE id=$1 AND status='pending' RETURNING *`,[cid]);
    if(!c){await send(id,'این درخواست قبلاً تعیین تکلیف شده یا وجود ندارد.');return true;}
    const used=await rows(`UPDATE tg_users SET vip_consultations_used=vip_consultations_used+1 WHERE telegram_id=$1 AND vip_level=$2 AND vip_consultations_used<vip_consultations_total AND (vip_expires_at IS NULL OR vip_expires_at>NOW()) RETURNING telegram_id`,[c.telegram_id,c.vip_level]);
    if(!used.length){await rows("UPDATE tg_consultations SET status='pending',confirmed_at=NULL WHERE id=$1",[cid]);await send(id,'نوبت قابل کسر نبود؛ وضعیت درخواست تغییر نکرد.');return true;}
    const rem=await one('SELECT GREATEST(0,vip_consultations_total-vip_consultations_used)::int n FROM tg_users WHERE telegram_id=$1',[c.telegram_id]);
    await send(c.telegram_id,`✅ مشاوره شما قطعی شد. یک نوبت کسر شد؛ ${rem?.n||0} نوبت باقی مانده است. برای هماهنگی، از دکمه ارسال پیام به مشاور استفاده کنید.`,{inline_keyboard:[[{text:'✉️ ارسال پیام به مشاور',callback_data:`consultreply:${cid}`}],[{text:'❌ لغو مشاوره',callback_data:`consultcancel:${cid}`}]]});
    await send(id,'مشاوره قطعی شد و یک نوبت از سهمیه کاربر کسر شد.');return true;
  }
  if(data.startsWith('consultcancel:')) {
    const cid=data.slice(14);const c=await one("UPDATE tg_consultations SET status='cancelled',cancelled_at=NOW() WHERE id=$1 AND telegram_id=$2 AND status IN ('pending','confirmed') RETURNING vip_level, (confirmed_at IS NOT NULL) was_confirmed",[cid,id]);
    if(c?.was_confirmed) await rows('UPDATE tg_users SET vip_consultations_used=GREATEST(0,vip_consultations_used-1) WHERE telegram_id=$1 AND vip_level=$2',[id,c.vip_level]);
    await send(id,c?'درخواست مشاوره لغو شد؛ نوبت کسرشده نیز به سهمیه شما برگشت.':'درخواست قابل لغو پیدا نشد.');return true;
  }
  if(data.startsWith('consultreply:')) {const cid=data.slice(13);const c=await one("SELECT id FROM tg_consultations WHERE id=$1 AND telegram_id=$2 AND status='confirmed'",[cid,id]);if(!c){await send(id,'این گفت‌وگو برای حساب شما فعال نیست.');return true;}await setState(id,`consultreply:${cid}`);await send(id,'پیام خود را برای مشاور ارسال کنید.');return true;}
  if(data==='broadcast' && await isAdmin(id)) {
    await send(id,'مخاطبان ارسال را انتخاب کنید:',{inline_keyboard:[[{text:'تمام شاگردان',callback_data:'broadcastaud:all_students'}],[{text:'انتخاب کاربران',callback_data:'broadcastaud:selected_users'}],[{text:'↩️ مدیریت',callback_data:'admin'}]]});return true;
  }
  if(data==='broadcastaud:selected_users' && await isAdmin(id)) {
    await rows('DELETE FROM tg_broadcast_draft_recipients WHERE sender_id=$1',[id]);
    await sendBroadcastSelection(id,0);return true;
  }
  if(data.startsWith('bselpage:') && await isAdmin(id)) {await sendBroadcastSelection(id,Number(data.slice(9))||0);return true;}
  if(data.startsWith('bsel:') && await isAdmin(id)) {const [,target,offset]=data.split(':');await rows('INSERT INTO tg_broadcast_draft_recipients(sender_id,telegram_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,target]);await sendBroadcastSelection(id,Number(offset)||0);return true;}
  if(data.startsWith('bunsel:') && await isAdmin(id)) {const [,target,offset]=data.split(':');await rows('DELETE FROM tg_broadcast_draft_recipients WHERE sender_id=$1 AND telegram_id=$2',[id,target]);await sendBroadcastSelection(id,Number(offset)||0);return true;}
  if(data==='bselnext' && await isAdmin(id)) {const n=await one('SELECT COUNT(*)::int n FROM tg_broadcast_draft_recipients WHERE sender_id=$1',[id]);if(!n.n){await send(id,'حداقل یک کاربر انتخاب کنید.');return true;}await setState(id,'broadcast:selected_users');await send(id,`برای ${n.n} کاربر انتخاب‌شده، پیام یا محتوا را ارسال کنید.`);return true;}
  if(data.startsWith('broadcastaud:') && await isAdmin(id)) {await setState(id,`broadcast:${data.slice(13)}`);await send(id,'پیام یا محتوای موردنظر را همین‌جا برای ربات بفرستید.');return true;}
  if(data.startsWith('teacheradmin:') && await isAdmin(id)){await adminTeacherCard(id,data.slice(13));return true;}
  if(data.startsWith('teachers:') && await isAdmin(id)){await adminTeachers(id,Number(data.split(':')[1])||0);return true;}
  if(data.startsWith('teacherlinkadmin:') && await isAdmin(id)) {
    const target=data.slice(17);await rows("UPDATE tg_users SET teacher_referral_code=COALESCE(teacher_referral_code,'T'||telegram_id::text) WHERE telegram_id=$1 AND role='teacher'",[target]);const t=await one("SELECT teacher_referral_code FROM tg_users WHERE telegram_id=$1 AND role='teacher'",[target]);
    if(!t){await send(id,'این کاربر استاد نیست.');return true;}
    const bot=await tg('getMe');await send(id,`لینک استاد:\n<code>https://t.me/${bot.result.username}?start=teacher_${t.teacher_referral_code}</code>\nبرای تغییر کد اختصاصی، کد جدید را ارسال کنید.`,{inline_keyboard:[[{text:'✏️ تغییر کد لینک',callback_data:`teachercode:${target}`}],[{text:'➕ افزودن کانال اجباری',callback_data:`teacherchadd:${target}`}],[{text:'↩️ بازگشت',callback_data:`teacheradmin:${target}`}]]});return true;
  }
  if(data.startsWith('teachercode:') && await isAdmin(id)){await setState(id,`teachercode:${data.slice(12)}`);await send(id,'کد جدید لینک استاد را ارسال کنید (فقط حروف و اعداد انگلیسی).');return true;}
  if(data.startsWith('teacherchadd:') && await isAdmin(id)){await setState(id,`teacherchadd:${data.slice(13)}`);await send(id,'کانال را به شکل زیر ارسال کنید:\n@username | عنوان | لینک عضویت');return true;}
  if(data.startsWith('teacherchdel:') && await isAdmin(id)){const [,teacher,cid]=data.split(':');await rows('DELETE FROM tg_teacher_required_channels WHERE id=$1 AND teacher_id=$2',[cid,teacher]);await adminTeacherCard(id,teacher);return true;}
  if(data.startsWith('coin:') && await isAdmin(id)){const [,target,mode]=data.split(':');await setState(id,`coin:${target}:${mode}`);await send(id,'تعداد سکه را به‌صورت عدد صحیح ارسال کنید.');return true;}
  if(data.startsWith('adminmsg:') && await isAdmin(id)){await setState(id,`adminmsg:${data.slice(9)}`);await send(id,'پیام متنی یا محتوایی را که می‌خواهید برای این کاربر ارسال شود بفرستید.');return true;}
  if(data.startsWith('consultadminmsg:') && await isAdmin(id)){const cid=data.slice(16);const c=await one('SELECT telegram_id FROM tg_consultations WHERE id=$1',[cid]);if(!c){await send(id,'درخواست مشاوره پیدا نشد.');return true;}await setState(id,`consultadminmsg:${cid}:${c.telegram_id}`);await send(id,'پیام یا محتوای خود را برای دانش‌آموز ارسال کنید.');return true;}
  if(data.startsWith('supportreply:') && await isAdmin(id)){await setState(id,`supportreply:${data.slice(13)}`);await send(id,'پاسخ خود را ارسال کنید.');return true;}
  if(data.startsWith('supportuserreply:')) {await setState(id,`support:user`);await send(id,'پیام خود را برای پشتیبانی ارسال کنید.');return true;}
  if(data==='supportadmin' && await isAdmin(id)) {
    const ss=await rows(`SELECT DISTINCT ON (telegram_id) telegram_id,body,created_at FROM tg_support_messages WHERE direction='user_to_admin' ORDER BY telegram_id,created_at DESC LIMIT 20`);
    const kb=ss.map(x=>[{text:`کاربر ${x.telegram_id}`,callback_data:`supportthread:${x.telegram_id}`}]);kb.push([{text:'↩️ مدیریت',callback_data:'admin'}]);await send(id,'گفت‌وگوهای پشتیبانی:',{inline_keyboard:kb});return true;
  }
  if(data.startsWith('supportthread:') && await isAdmin(id)) {
    const target=data.slice(14);const ss=await rows('SELECT direction,body,created_at FROM tg_support_messages WHERE telegram_id=$1 ORDER BY id DESC LIMIT 10',[target]);
    await send(id,`گفت‌وگو با <code>${target}</code>\n${ss.reverse().map(x=>(x.direction==='user_to_admin'?'کاربر: ':'پشتیبانی: ')+esc(x.body)).join('\n\n')}`,{inline_keyboard:[[{text:'✉️ ارسال پیام',callback_data:`supportreply:${target}`}]]});return true;
  }
  return false;
}
async function scoreInfo(id) {
  const u=await one('SELECT points FROM tg_users WHERE telegram_id=$1',[id]);
  return send(id,`🏆 امتیاز شما: ${u?.points||0}`);
}
async function handleState(id,m,state,user) {
  const text=String(m.text||m.caption||'').trim();
  if(state==='result') return receiveResult(id,text,user);
  if(state.startsWith('legacycontent:') && await isAdmin(id)) {
    const menuId=Number(state.split(':')[1]);
    let type='text',fileId=null,contentText=String(m.text||m.caption||'');
    for(const candidate of ['photo','video','document','audio','voice','animation']) {
      if(!m[candidate])continue;
      type=candidate;const obj=m[candidate];fileId=candidate==='photo'?obj[obj.length-1].file_id:obj.file_id;break;
    }
    await rows('UPDATE tg_menu_items SET content_type=$1,content_text=$2,file_id=$3,link_list=NULL,updated_at=NOW() WHERE id=$4',[type,contentText,fileId,menuId]);
    await setState(id,'');return send(id,'✅ محتوای دکمه ذخیره شد.');
  }
  if(state.startsWith('folder:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const parent=Number(state.split(':')[1])||null;
    if(!text) return send(id,'عنوان پوشه را به‌صورت متن بفرستید.');
    const item=await one('INSERT INTO tg_menu_items(parent_id,title,content_type) VALUES($1,$2,$3) RETURNING id',[parent,text,'menu']);
    await setState(id,''); await send(id,'✅ پوشه ساخته شد.'); return menuView(id,parent);
  }
  if(state.startsWith('links:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const parent=Number(state.split(':')[1])||null;
    const entries=[];
    for(const line of text.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)) {
      if(line.includes('|')) {
        const cut=line.indexOf('|');
        entries.push({title:line.slice(0,cut).trim(),url:line.slice(cut+1).trim()});
      } else {
        for(const url of line.split(/\s+/).filter(Boolean)) entries.push({title:'',url});
      }
    }
    if(!entries.length || entries.some(x=>!parseTelegramLink(x.url))) return send(id,'لینک‌های t.me را بفرستید. برای تعیین عنوان هر دکمه از قالب «عنوان | لینک» استفاده کنید. می‌توانید چند خط یا چند لینک را در یک پیام بفرستید.');
    const channels=await rows('SELECT chat_id FROM tg_content_channels');
    for(const entry of entries) {
      const parsed=parseTelegramLink(entry.url);
      let resolved=String(parsed.chat);
      if(resolved.startsWith('@')) {
        const info=await tg('getChat',{chat_id:resolved});
        if(!info?.ok) return send(id,'ربات به یکی از کانال‌های لینک‌شده دسترسی ندارد یا لینک معتبر نیست.');
        resolved=String(info.result.id);
      }
      if(!channels.some(ch=>String(ch.chat_id)===resolved))
        return send(id,'لینک باید متعلق به یکی از کانال‌های محتوایی ثبت‌شده باشد.');
    }
    let added=0;
    for(const entry of entries) {
      const title=entry.title || `محتوا ${added+1}`;
      await one('INSERT INTO tg_menu_items(parent_id,title,content_type,link_list) VALUES($1,$2,$3,$4) RETURNING id',[parent,title,'links',entry.url]);
      added++;
    }
    await setState(id,''); await send(id,`✅ ${added} دکمه محتوا به این منو اضافه شد.`); return menuView(id,parent);
  }
  if(state.startsWith('channel:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const [,table,action,recordId]=state.split(':');
    const parts=text.split('|').map(x=>x.trim());
    let targetTable=table;
    if(table==='groups' && action==='replace') {
      const old=await one('SELECT kind FROM tg_channel_groups WHERE id=$1',[recordId]);
      targetTable=old?.kind || 'child';
    }
    const result=await addChannel(targetTable,parts[0],parts[1],parts[2]||null);
    if(!result.ok) return send(id,result.why);
    if(action==='replace' && recordId) {
      const old=table==='required' ? await one('SELECT chat_id FROM tg_required_channels WHERE id=$1',[recordId])
        : table==='content' ? await one('SELECT chat_id FROM tg_content_channels WHERE id=$1',[recordId])
        : await one('SELECT chat_id FROM tg_channel_groups WHERE id=$1',[recordId]);
      if(old && String(old.chat_id)!==String(result.chatId)) {
        if(table==='required') await rows('DELETE FROM tg_required_channels WHERE id=$1',[recordId]);
        else if(table==='content') await rows('DELETE FROM tg_content_channels WHERE id=$1',[recordId]);
        else await rows('DELETE FROM tg_channel_groups WHERE id=$1',[recordId]);
      }
    }
    await setState(id,''); return showChannels(id,table==='mother'||table==='child'?'groups':table);
  }
  if(state.startsWith('consult:')) {
    const step=state.split(':')[1];
    if(!text)return send(id,'لطفاً پاسخ این مرحله را به‌صورت متن ارسال کنید.');
    if(step==='name'){await setState(id,`consult:phone:${encodeURIComponent(text)}`);await send(id,'شماره تلفن خود را ارسال کنید.');return;}
    if(step==='phone'){const prev=state.split(':');await setState(id,`consult:availability:${prev.slice(2).join(':')}:${encodeURIComponent(text)}`);await send(id,'چه روزها و چه ساعت‌هایی برای شما مناسب است؟');return;}
    if(step==='availability'){const prev=state.split(':');await setState(id,`consult:problem:${prev.slice(2).join(':')}:${encodeURIComponent(text)}`);await send(id,'مشکل اصلی یا موضوعی که برای آن مشاوره می‌خواهید چیست؟');return;}
    if(step==='problem'){
      const prior=await one('SELECT state_value FROM tg_bot_state WHERE telegram_id=$1',[id]);
      // Earlier answers are stored in a compact state payload to survive serverless invocations.
      const parts=(prior?.state_value||'').split(':').slice(2);const payload={name:decodeURIComponent(parts[0]||''),phone:decodeURIComponent(parts[1]||''),availability:decodeURIComponent(parts.slice(2).join(':')||'')};
      const u=await one('SELECT * FROM tg_users WHERE telegram_id=$1',[id]);
      if(!u?.vip_level || (u.vip_expires_at && new Date(u.vip_expires_at)<=new Date()) || u.vip_consultations_used>=u.vip_consultations_total){await setState(id,'');return send(id,'اعتبار یا نوبت VIP شما تمام شده است؛ درخواست ثبت نشد.');}
      const c=await one(`INSERT INTO tg_consultations(telegram_id,teacher_id,vip_level,student_name,phone,availability,problem)
        VALUES($1,(SELECT teacher_id FROM tg_teacher_students WHERE student_id=$1 ORDER BY created_at DESC LIMIT 1),$2,$3,$4,$5,$6) RETURNING id`,[id,u.vip_level,payload.name||u.first_name||'نامشخص',payload.phone||'ثبت نشده',payload.availability||'ثبت نشده',text]);
      await setState(id,'');
      const adminText=`🗓 درخواست مشاوره #${c.id}\nنام: ${esc(payload.name||u.first_name||'نامشخص')}\nشماره تلفن: ${esc(payload.phone||'ثبت نشده')}\nروزها و زمان‌ها: ${esc(payload.availability||'ثبت نشده')}\nمشکل اصلی: ${esc(text)}\nسطح VIP: ${u.vip_level}\nکاربر: <code>${id}</code>`;
      await send(ADMIN_ID,adminText,{inline_keyboard:[[{text:'✉️ ارسال پیام به دانش‌آموز',callback_data:`consultadminmsg:${c.id}`}],[{text:'✅ قطعی‌سازی مشاوره',callback_data:`consultconfirm:${c.id}`}]]});
      return send(id,'✅ درخواست شما برای ادمین ارسال شد. تا زمان قطعی‌سازی، از تعداد نوبت‌های شما کم نمی‌شود.');
    }
  }
  if(state==='support:user') {
    const n=await one("SELECT COUNT(*)::int n FROM tg_support_messages WHERE telegram_id=$1 AND direction='user_to_admin' AND created_at>=date_trunc('day',NOW())",[id]);
    if((n?.n||0)>=5)return send(id,'سقف روزانه پیام به پشتیبانی (۵ پیام) تکمیل شده است. فردا دوباره تلاش کنید.');
    await rows("INSERT INTO tg_support_messages(telegram_id,direction,body) VALUES($1,'user_to_admin',$2)",[id,text||'[محتوای رسانه‌ای]']);
    if(m.message_id) await tg('copyMessage',{chat_id:ADMIN_ID,from_chat_id:m.chat.id,message_id:m.message_id});
    await send(ADMIN_ID,`🆘 پیام پشتیبانی از کاربر <code>${id}</code>`,{inline_keyboard:[[{text:'✉️ ارسال پیام',callback_data:`supportreply:${id}`}]]});
    await setState(id,'');return send(id,'پیام شما برای پشتیبانی ارسال شد.');
  }
  if(state.startsWith('supportreply:') || state.startsWith('adminmsg:') || state.startsWith('consultadminmsg:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
  }
  if(state.startsWith('supportreply:') || state.startsWith('adminmsg:') || state.startsWith('consultreply:') || state.startsWith('consultadminmsg:')) {
    const [kind,targetOrId,extraTarget]=state.split(':');let target=kind==='consultadminmsg'?extraTarget:targetOrId;
    let consultStudent=null;if(kind==='consultreply'){const daily=await one("SELECT COUNT(*)::int n FROM tg_support_messages WHERE telegram_id=$1 AND direction='user_to_admin' AND created_at>=date_trunc('day',NOW())",[id]);if((daily?.n||0)>=5){await setState(id,'');return send(id,'سقف روزانه ۵ پیام به مشاور/پشتیبانی تکمیل شده است.');}const c=await one("SELECT telegram_id FROM tg_consultations WHERE id=$1 AND telegram_id=$2 AND status='confirmed'",[targetOrId,id]);if(!c){await setState(id,'');return send(id,'این گفت‌وگو دیگر فعال نیست.');}target=ADMIN_ID;consultStudent=c.telegram_id;}
    if(kind==='consultadminmsg' && !target){const c=await one('SELECT telegram_id FROM tg_consultations WHERE id=$1',[targetOrId]);target=c?.telegram_id;}
    if(!target){await setState(id,'');return send(id,'مخاطب پیدا نشد.');}
    const buttons=kind==='consultreply'?[]:[[{text:'✉️ ارسال پیام به مشاور',callback_data:'supportuserreply'}]];
    if(kind==='consultadminmsg')buttons.push([{text:'❌ لغو مشاوره',callback_data:`consultcancel:${targetOrId}`}]);
    const copyPayload={chat_id:target,from_chat_id:m.chat.id,message_id:m.message_id};
    if(buttons.length)copyPayload.reply_markup={inline_keyboard:buttons};
    const sent=await tg('copyMessage',copyPayload);
    if(kind==='consultreply' && sent?.ok) {await rows("INSERT INTO tg_support_messages(telegram_id,direction,body) VALUES($1,'user_to_admin',$2)",[id,text||'[محتوای رسانه‌ای]']);await send(ADMIN_ID,`💬 پیام جدید درباره مشاوره #${targetOrId} از کاربر <code>${consultStudent}</code>`,{inline_keyboard:[[{text:'✉️ پاسخ به دانش‌آموز',callback_data:`supportreply:${consultStudent}`}]]});}
    if(kind==='supportreply'||kind==='adminmsg'||kind==='consultadminmsg')await rows("INSERT INTO tg_support_messages(telegram_id,direction,body,telegram_message_id) VALUES($1,'admin_to_user',$2,$3)",[target,text||'[محتوای رسانه‌ای]',sent?.result?.message_id||null]);
    await setState(id,'');return send(id,sent?.ok?(kind==='consultreply'?'پیام شما برای ادمین/مشاور ارسال شد.':'پیام ارسال شد.'):'ارسال پیام ناموفق بود.');
  }
  if(state.startsWith('coin:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const [,target,mode]=state.split(':');const amount=Number(text);
    if(!Number.isSafeInteger(amount)||amount<=0||amount>1000000)return send(id,'یک عدد صحیح بین ۱ تا ۱۰۰۰۰۰۰ ارسال کنید.');
    if(mode==='sub')await rows('UPDATE tg_users SET points=GREATEST(0,points-$1) WHERE telegram_id=$2',[amount,target]);
    else await rows('UPDATE tg_users SET points=points+$1 WHERE telegram_id=$2',[amount,target]);
    await rows("INSERT INTO tg_admin_audit(admin_id,action,target_id,details) VALUES($1,'points_adjust',$2,$3::jsonb)",[id,target,JSON.stringify({mode,amount})]);
    await setState(id,'');return adminUserCard(id,target);
  }
  if(state.startsWith('teachercode:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const target=state.split(':')[1];if(!/^[A-Za-z0-9_-]{4,40}$/.test(text))return send(id,'کد باید ۴ تا ۴۰ کاراکتر و فقط شامل حروف انگلیسی، عدد، خط تیره یا زیرخط باشد.');
    let r=[];try{r=await rows("UPDATE tg_users SET teacher_referral_code=$1 WHERE telegram_id=$2 AND role='teacher' RETURNING telegram_id",[text,target]);}catch{return send(id,'این کد قبلاً برای استاد دیگری ثبت شده است. کد دیگری انتخاب کنید.');}
    if(!r.length)return send(id,'تغییر کد انجام نشد؛ ممکن است کد تکراری باشد یا کاربر استاد نباشد.');
    await setState(id,'');return adminTeacherCard(id,target);
  }
  if(state.startsWith('teacherchadd:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const target=state.split(':')[1],parts=text.split('|').map(x=>x.trim());const info=await tg('getChat',{chat_id:parts[0]});
    if(!info?.ok)return send(id,'ربات به کانال دسترسی ندارد یا شناسه نامعتبر است.');
    const me=await tg('getMe');const botMember=me?.ok?await tg('getChatMember',{chat_id:info.result.id,user_id:me.result.id}):null;
    if(!['creator','administrator'].includes(botMember?.result?.status))return send(id,'ابتدا ربات را در کانال استاد ادمین کنید و سپس دوباره کانال را ثبت کنید.');
    const invite=parts[2]|| (info.result.username?`https://t.me/${info.result.username}`:info.result.invite_link||null);
    if(!invite)return send(id,'این کانال خصوصی است؛ لینک دعوت معتبر را در قسمت سوم وارد کنید: @channel | عنوان | https://t.me/+invite');
    await rows(`INSERT INTO tg_teacher_required_channels(teacher_id,chat_id,title,invite_link) VALUES($1,$2,$3,$4) ON CONFLICT(teacher_id,chat_id) DO UPDATE SET title=EXCLUDED.title,invite_link=EXCLUDED.invite_link`,[target,String(info.result.id),parts[1]||info.result.title,invite]);
    await setState(id,'');return adminTeacherCard(id,target);
  }
  if(state.startsWith('broadcast:')) {
    const audience=state.split(':')[1];
    if(audience==='teacher_students' && (await one('SELECT role FROM tg_users WHERE telegram_id=$1',[id]))?.role!=='teacher'){await setState(id,'');return send(id,'دسترسی ارسال گروهی استاد لغو شده است.');}
    if(audience!=='teacher_students' && !(await isAdmin(id))){await setState(id,'');return send(id,'فقط مدیر می‌تواند این ارسال را انجام دهد.');}
    let recipients=[];
    if(audience==='teacher_students')recipients=await rows('SELECT ts.student_id telegram_id FROM tg_teacher_students ts JOIN tg_users u ON u.telegram_id=ts.student_id WHERE ts.teacher_id=$1 AND u.is_blocked=FALSE',[id]);
    else if(audience==='all_students')recipients=await rows("SELECT telegram_id FROM tg_users WHERE role='student' AND is_blocked=FALSE");
    else if(audience==='selected_users')recipients=await rows('SELECT telegram_id FROM tg_broadcast_draft_recipients WHERE sender_id=$1',[id]);
    else return send(id,'نوع مخاطب پشتیبانی نمی‌شود.');
    const job=await one(`INSERT INTO tg_broadcast_jobs(sender_id,audience,teacher_id,payload_chat_id,payload_message_id) VALUES($1,$2,$3,$4,$5) RETURNING id`,[id,audience,audience==='teacher_students'?id:null,m.chat.id,m.message_id]);
    for(const r of recipients)await rows('INSERT INTO tg_broadcast_recipients(job_id,telegram_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[job.id,r.telegram_id]);
    await setState(id,'');
    await rows('DELETE FROM tg_broadcast_draft_recipients WHERE sender_id=$1',[id]);
    return send(id,`✅ پیام برای ${recipients.length} مخاطب در صف ارسال قرار گرفت. ارسال به‌صورت مرحله‌ای و پایدار انجام می‌شود تا محدودیت زمانی Webhook باعث قطع ارسال نشود. شناسه عملیات: ${job.id}`);
  }
  if(state.startsWith('welcome:')) {
    if(!(await isAdmin(id))){await setState(id,'');return send(id,'دسترسی این عملیات لغو شده است.');}
    const key=state.split(':')[1];
    await setSetting(key,text);
    if(key==='welcome_before_start') await tg('setMyDescription',{description:text.slice(0,512)}).catch(()=>null);
    await setState(id,'');
    return send(id,'✅ پیام ذخیره شد.',{inline_keyboard:[[{text:'↩️ مدیریت پیام‌ها',callback_data:'welcomes'}]]});
  }
  await setState(id,''); return send(id,'وضعیت قبلی لغو شد.');
}
async function openMenuItem(id,item) {
  await deliverMenuItem(id,item);
  await rows(`INSERT INTO tg_user_nav(telegram_id,menu_id) VALUES($1,$2)
    ON CONFLICT(telegram_id) DO UPDATE SET menu_id=EXCLUDED.menu_id,updated_at=NOW()`,[id,item.id]);
  return menuView(id,item.id);
}
async function handleCallback(c) {
  if(!c.from?.id) return;
  const id=String(c.from.id), data=String(c.data||'');
  await tg('answerCallbackQuery',{callback_query_id:c.id});
  if(data==='check_join') {if(await membershipOk(id) && await checkTeacherMembership(id)){await upsertUser(c.from);return home(id);}return;}
  if(data.startsWith('joininfo:')) {
    const ch=await one('SELECT title,invite_link FROM tg_required_channels WHERE id=$1',[data.slice(9)]);
    return send(id,ch?.invite_link?`برای عضویت در ${esc(ch.title)} از لینک زیر استفاده کنید:\n${esc(ch.invite_link)}`:`لینک عضویت ${esc(ch?.title||'کانال')} در تنظیمات مدیر ثبت نشده است.`);
  }
  if(data==='home') {await rows('DELETE FROM tg_user_nav WHERE telegram_id=$1',[id]);return home(id);}
  if(data.startsWith('consultcancel:') || data==='supportuserreply') {if(await handleExtraCallback(id,data))return;}
  if(!(await isAdmin(id)) && (!(await membershipOk(id)) || !(await checkTeacherMembership(id)))) return;
  if(await handleExtraCallback(id,data)) return;
  if(data==='admin') return isAdmin(id)?adminPanel(id):null;
  if(data==='stats' && await isAdmin(id)) {
    const s=await one(`SELECT COUNT(*)::int users,COUNT(*) FILTER(WHERE role='student')::int students,
      COUNT(*) FILTER(WHERE role='teacher')::int teachers,COUNT(*) FILTER(WHERE role='admin')::int admins,
      COALESCE(SUM(points),0)::int points FROM tg_users`);
    const r=await one('SELECT COUNT(*)::int n FROM tg_result_submissions');
    return send(id,`📊 آمار\nکاربران: ${s.users}\nشاگرد: ${s.students}\nاستاد: ${s.teachers}\nمدیر: ${s.admins}\nامتیازها: ${s.points}\nنتایج فعال: ${r.n}`);
  }
  if(data==='users:0' || data.startsWith('users:')) return isAdmin(id)?usersList(id,Number(data.split(':')[1])||0):null;
  if(data.startsWith('user:') && await isAdmin(id)) return adminUserCard(id,data.slice(5));
  if(data.startsWith('setrole:') && await isAdmin(id)) {
    const [,target,role]=data.split(':'); if(!['student','teacher','admin'].includes(role))return;
    await rows("UPDATE tg_users SET role=$1,teacher_referral_code=CASE WHEN $1='teacher' THEN COALESCE(teacher_referral_code,'T'||telegram_id::text) ELSE teacher_referral_code END WHERE telegram_id=$2",[role,target]); await rows("INSERT INTO tg_admin_audit(admin_id,action,target_id,details) VALUES($1,'role_change',$2,$3::jsonb)",[id,target,JSON.stringify({role})]); return adminUserCard(id,target);
  }
  if(data.startsWith('toggleblock:') && await isAdmin(id)) {
    await rows('UPDATE tg_users SET is_blocked=NOT is_blocked WHERE telegram_id=$1',[data.slice(12)]);return send(id,'وضعیت کاربر تغییر کرد.');
  }
  if(data==='send_result') return beginResult(id,await one('SELECT * FROM tg_users WHERE telegram_id=$1',[id]));
  if(data==='results' && await isAdmin(id)) return resultsList(id);
  if(data.startsWith('download:') && await isAdmin(id)) return sendExamFile(id,data.slice(9));
  if((data==='reqchannels' || data==='channels') && await isAdmin(id)) return showChannels(id,'required');
  if(data==='groups' && await isAdmin(id)) return showChannels(id,'groups');
  if(data==='contentchannels' && await isAdmin(id)) return showChannels(id,'content');
  if(data.startsWith('chadd:') && await isAdmin(id)) {
    const table=data.slice(6); await setState(id,`channel:${table}:add:`);
    return send(id,table==='required'?'کانال را بفرستید: @username | عنوان | لینک عضویت': 'کانال را بفرستید: @username یا شناسه عددی');
  }
  if(data.startsWith('chdetail:') && await isAdmin(id)) {
    const [,table,rid]=data.split(':');let c=null;
    if(table==='required')c=await one('SELECT * FROM tg_required_channels WHERE id=$1',[rid]);
    if(table==='groups')c=await one('SELECT * FROM tg_channel_groups WHERE id=$1',[rid]);
    if(table==='content')c=await one('SELECT * FROM tg_content_channels WHERE id=$1',[rid]);
    if(!c)return send(id,'کانال پیدا نشد.');
    const status=await channelStatus(c.chat_id,c.title,c.kind||table);
    return send(id,`${status}\nشناسه: <code>${c.chat_id}</code>`,{inline_keyboard:[
      [{text:'🔁 جایگزینی',callback_data:`chreplace:${table}:${rid}`}],
      [{text:'🗑 حذف',callback_data:`chdelete:${table}:${rid}`}],
      [{text:'↩️ بازگشت',callback_data:table==='required'?'reqchannels':table==='groups'?'groups':'contentchannels'}]
    ]});
  }
  if(data.startsWith('chreplace:') && await isAdmin(id)) {
    const [,table,rid]=data.split(':');await setState(id,`channel:${table}:replace:${rid}`);
    return send(id,'کانال جایگزین را بفرستید. برای عضویت اجباری: @username | عنوان | لینک عضویت');
  }
  if(data.startsWith('chdelete:') && await isAdmin(id)) {
    const [,table,rid]=data.split(':');
    if(table==='required')await rows('DELETE FROM tg_required_channels WHERE id=$1',[rid]);
    else if(table==='groups')await rows('DELETE FROM tg_channel_groups WHERE id=$1',[rid]);
    else await rows('DELETE FROM tg_content_channels WHERE id=$1',[rid]);
    return showChannels(id,table==='groups'?'groups':table);
  }
  if(data==='welcomes' && await isAdmin(id)) return send(id,'کدام پیام را ویرایش می‌کنید؟',{inline_keyboard:[
    [{text:'پیام قبل از Start',callback_data:'welcomeedit:welcome_before_start'}],
    [{text:'پیام بعد از Start',callback_data:'welcomeedit:welcome_after_start'}],
    [{text:'↩️ مدیریت',callback_data:'admin'}]
  ]});
  if(data.startsWith('welcomeedit:') && await isAdmin(id)) {
    const key=data.slice(12);await setState(id,`welcome:${key}`);
    return send(id,`متن جدید را ارسال کنید:\n\n${esc(await setting(key,''))}`);
  }
  if((data==='menuroot' || data==='menuhelp') && await isAdmin(id)) return menuView(id,null);
  if(data.startsWith('addfolder:') && await isAdmin(id)) {
    await setState(id,`folder:${data.slice(10)}`);return send(id,'عنوان پوشه جدید را بفرستید.');
  }
  if(data.startsWith('addlinks:') && await isAdmin(id)) {
    await setState(id,`links:${data.slice(9)}`);return send(id,'یک یا چند لینک پست از کانال محتوای ثبت‌شده را در یک پیام بفرستید. فقط لینک‌های t.me پذیرفته می‌شوند.');
  }
  if(data.startsWith('menu:')) {
    const item=await one('SELECT * FROM tg_menu_items WHERE id=$1',[data.slice(5)]);
    if(item)return openMenuItem(id,item);
  }
  if(data.startsWith('menuback:')) {
    const mid=data.slice(9),item=await one('SELECT parent_id FROM tg_menu_items WHERE id=$1',[mid]);
    const parent=item?.parent_id??null;
    await rows(`INSERT INTO tg_user_nav(telegram_id,menu_id) VALUES($1,$2)
      ON CONFLICT(telegram_id) DO UPDATE SET menu_id=EXCLUDED.menu_id`,[id,parent]);
    return menuView(id,parent);
  }
  if(data.startsWith('delmenu:') && await isAdmin(id)) {
    const mid=data.slice(8),item=await one('SELECT id,title,parent_id,content_type FROM tg_menu_items WHERE id=$1',[mid]);
    if(!item)return send(id,'محتوا یا پوشه پیدا نشد.');
    return send(id,`آیا از حذف ${item.content_type==='menu'?'پوشه':'محتوا'} «${esc(item.title)}» مطمئن هستید؟${item.content_type==='menu'?' تمام زیرپوشه‌ها و محتوای داخل آن نیز حذف می‌شوند.':''}`,{inline_keyboard:[[{text:'بله، حذف شود',callback_data:`confirmdelmenu:${mid}`}],[{text:'انصراف',callback_data:'home'}]]});
  }
  if(data.startsWith('confirmdelmenu:') && await isAdmin(id)) {
    const mid=data.slice(15),item=await one('SELECT parent_id FROM tg_menu_items WHERE id=$1',[mid]);
    await rows('DELETE FROM tg_menu_items WHERE id=$1',[mid]);await send(id,'✅ مورد انتخاب‌شده حذف شد.');return menuView(id,item?.parent_id??null);
  }
}
async function handleChannelPost(post) {
  if(!post.chat?.id || !post.message_id)return;
  const mother=await one("SELECT * FROM tg_channel_groups WHERE kind='mother' LIMIT 1");
  if(!mother || String(mother.chat_id)!==String(post.chat.id))return;
  const children=await rows("SELECT chat_id FROM tg_channel_groups WHERE kind='child'");
  for(const child of children) await rows(`INSERT INTO tg_channel_forward_queue(source_chat_id,source_message_id,target_chat_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[String(post.chat.id),post.message_id,String(child.chat_id)]);
}

export default async (request) => {
  if(request.method==='GET') {
    const missing=[];
    if(!BOT_TOKEN)missing.push('TELEGRAM_BOT_TOKEN');
    if(!ADMIN_ID)missing.push('TELEGRAM_ADMIN_ID');
    if(!WEBHOOK_SECRET)missing.push('TELEGRAM_WEBHOOK_SECRET');
    if(!DATABASE_URL)missing.push('DATABASE_URL');
    return json({endpoint:'medigen-netlify-webhook',status:missing.length?'configuration_required':'ready',missing,runtime:'Netlify Functions / Node.js'});
  }
  if(request.method!=='POST')return json({ok:false,error:'method_not_allowed'},405);
  if(!BOT_TOKEN||!ADMIN_ID||!WEBHOOK_SECRET||!DATABASE_URL||!sql)return json({ok:false,error:'server_configuration_missing'},503);
  if((request.headers.get('x-telegram-bot-api-secret-token')||'')!==WEBHOOK_SECRET)return json({ok:false,error:'forbidden'},403);
  let update;try{update=await request.json();}catch{return json({ok:false,error:'invalid_json'},400);}
  if(!update||!Number.isInteger(update.update_id))return json({ok:true,ignored:true});
  try {
    await cleanExpired();
    const inserted=await rows('INSERT INTO tg_updates(update_id) VALUES($1) ON CONFLICT DO NOTHING RETURNING update_id',[String(update.update_id)]);
    if(!inserted.length)return json({ok:true,duplicate:true});
    if(update.message)await handleMessage(update.message);
    if(update.callback_query)await handleCallback(update.callback_query);
    if(update.channel_post)await handleChannelPost(update.channel_post);
    return json({ok:true});
  } catch(error) {
    log('processing_error',{update_id:update.update_id,error:String(error?.message||error).slice(0,500)});
    await rows('DELETE FROM tg_updates WHERE update_id=$1',[String(update.update_id)]).catch(()=>{});
    return json({ok:false,error:'processing_error'},500);
  }
};
