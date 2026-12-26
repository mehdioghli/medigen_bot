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
function mainKeyboard(admin=false) {
  const keyboard = [
    [{text:'📤 ارسال نتیجه آزمون'},{text:'🎁 دعوت دوستان و کسب امتیاز'}],
    [{text:'🏆 امتیاز من'},{text:'🏠 منوی اصلی'}]
  ];
  if (admin) keyboard.push([{text:'⚙️ پنل مدیریت'}]);
  return {keyboard, resize_keyboard:true, is_persistent:true};
}
async function home(id) {
  await rows('DELETE FROM tg_user_nav WHERE telegram_id=$1',[String(id)]);
  const u = await one('SELECT role FROM tg_users WHERE telegram_id=$1',[String(id)]);
  const welcome = await setting('welcome_after_start','سلام! به ربات مدیژن خوش آمدید 🌱');
  const roots = await rows('SELECT id,title FROM tg_menu_items WHERE parent_id IS NULL ORDER BY sort_order,id');
  const admin = await isAdmin(id);
  const buttons = roots.map(x=>[{text:x.title}]);
  const reply = mainKeyboard(admin);
  if (buttons.length) reply.keyboard.splice(0,0,...buttons);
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
    [{text:'🏠 منوی اصلی',callback_data:'home'}]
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
  if(table==='required') await rows(`INSERT INTO tg_required_channels(chat_id,title,invite_link) VALUES($1,$2,$3)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title,invite_link=EXCLUDED.invite_link,updated_at=NOW()`,[chatId,name,invite]);
  else if(table==='content') await rows(`INSERT INTO tg_content_channels(chat_id,title) VALUES($1,$2)
    ON CONFLICT(chat_id) DO UPDATE SET title=EXCLUDED.title`,[chatId,name]);
  else {
    if(table==='mother') await rows("DELETE FROM tg_channel_groups WHERE kind='mother'");
    await rows(`INSERT INTO tg_channel_groups(kind,chat_id,title) VALUES($1,$2,$3)
      ON CONFLICT(chat_id) DO UPDATE SET kind=EXCLUDED.kind,title=EXCLUDED.title,updated_at=NOW()`,[table,chatId,name]);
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
  const kb=items.map(x=>[{text:x.title.slice(0,60),callback_data:`menu:${x.id}`}]);
  if(menuId!==null) kb.push([{text:'↩️ بازگشت',callback_data:`menuback:${menuId}`}]);
  if(await isAdmin(id)) {
    kb.push([{text:'➕ افزودن پوشه',callback_data:`addfolder:${menuId??0}`},{text:'🔗 افزودن لینک/فایل',callback_data:`addlinks:${menuId??0}`}]);
    if(menuId!==null) kb.push([{text:'🗑 حذف این پوشه',callback_data:`delmenu:${menuId}`}]);
  }
  kb.push([{text:'🏠 منوی اصلی',callback_data:'home'}]);
  await send(id,menuId===null?'🧩 منوهای اصلی':`📁 ${esc((await one('SELECT title FROM tg_menu_items WHERE id=$1',[menuId]))?.title||'منو')}`,{inline_keyboard:kb});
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
  let ref=null; if(start?.[1]?.startsWith('ref_')) ref=start[1].slice(4);
  const user=await upsertUser(m.from,ref);
  if(user?.is_blocked && !(await isAdmin(id))) return;
  if(start) {
    if(!(await isAdmin(id)) && !(await membershipOk(id))) return;
    return home(id);
  }
  if(text==='/cancel'){await setState(id,'');return send(id,'عملیات لغو شد.');}
  if(text==='/myid') return send(id,`شناسه تلگرام شما: <code>${id}</code>`);
  if(!(await isAdmin(id)) && !(await membershipOk(id))) return;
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
    const changed=await rows('UPDATE tg_users SET role=$1,updated_at=NOW() WHERE telegram_id=$2 RETURNING telegram_id',[parts[2],parts[1]]);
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
  if(text==='🏠 منوی اصلی') return home(id);
  if(text==='📤 ارسال نتیجه آزمون') return beginResult(id,user);
  if(text==='🎁 دعوت دوستان و کسب امتیاز') return referralInfo(id);
  if(text==='🏆 امتیاز من') return scoreInfo(id);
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
    const parent=Number(state.split(':')[1])||null;
    if(!text) return send(id,'عنوان پوشه را به‌صورت متن بفرستید.');
    const item=await one('INSERT INTO tg_menu_items(parent_id,title,content_type) VALUES($1,$2,$3) RETURNING id',[parent,text,'menu']);
    await setState(id,''); await send(id,'✅ پوشه ساخته شد.'); return menuView(id,parent);
  }
  if(state.startsWith('links:')) {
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
  if(state.startsWith('welcome:')) {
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
  if(data==='check_join') {if(await membershipOk(id)){await upsertUser(c.from);return home(id);}return;}
  if(data.startsWith('joininfo:')) {
    const ch=await one('SELECT title,invite_link FROM tg_required_channels WHERE id=$1',[data.slice(9)]);
    return send(id,ch?.invite_link?`برای عضویت در ${esc(ch.title)} از لینک زیر استفاده کنید:\n${esc(ch.invite_link)}`:`لینک عضویت ${esc(ch?.title||'کانال')} در تنظیمات مدیر ثبت نشده است.`);
  }
  if(!(await isAdmin(id)) && !(await membershipOk(id))) return;
  if(data==='home') {await rows('DELETE FROM tg_user_nav WHERE telegram_id=$1',[id]);return home(id);}
  if(data==='admin') return isAdmin(id)?adminPanel(id):null;
  if(data==='stats' && await isAdmin(id)) {
    const s=await one(`SELECT COUNT(*)::int users,COUNT(*) FILTER(WHERE role='student')::int students,
      COUNT(*) FILTER(WHERE role='teacher')::int teachers,COUNT(*) FILTER(WHERE role='admin')::int admins,
      COALESCE(SUM(points),0)::int points FROM tg_users`);
    const r=await one('SELECT COUNT(*)::int n FROM tg_result_submissions');
    return send(id,`📊 آمار\nکاربران: ${s.users}\nشاگرد: ${s.students}\nاستاد: ${s.teachers}\nمدیر: ${s.admins}\nامتیازها: ${s.points}\nنتایج فعال: ${r.n}`);
  }
  if(data==='users:0' || data.startsWith('users:')) return isAdmin(id)?usersList(id,Number(data.split(':')[1])||0):null;
  if(data.startsWith('user:') && await isAdmin(id)) {
    const target=data.slice(5),u=await one('SELECT * FROM tg_users WHERE telegram_id=$1',[target]);
    if(!u)return send(id,'کاربر پیدا نشد.');
    return send(id,`👤 ${esc(u.first_name||'کاربر')}\nشناسه: <code>${target}</code>\nنقش: ${u.role}\nامتیاز: ${u.points||0}\nوضعیت: ${u.is_blocked?'مسدود':'فعال'}`,{inline_keyboard:[
      [{text:'شاگرد',callback_data:`setrole:${target}:student`},{text:'استاد',callback_data:`setrole:${target}:teacher`}],
      [{text:'مدیر',callback_data:`setrole:${target}:admin`},{text:'مسدود/فعال',callback_data:`toggleblock:${target}`}],
      [{text:'↩️ کاربران',callback_data:'users:0'}]
    ]});
  }
  if(data.startsWith('setrole:') && await isAdmin(id)) {
    const [,target,role]=data.split(':'); if(!['student','teacher','admin'].includes(role))return;
    await rows('UPDATE tg_users SET role=$1 WHERE telegram_id=$2',[role,target]); return send(id,'✅ نقش کاربر تغییر کرد.');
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
    const mid=data.slice(8),item=await one('SELECT parent_id FROM tg_menu_items WHERE id=$1',[mid]);
    await rows('DELETE FROM tg_menu_items WHERE id=$1',[mid]);return menuView(id,item?.parent_id??null);
  }
}
async function handleChannelPost(post) {
  if(!post.chat?.id || !post.message_id)return;
  const mother=await one("SELECT * FROM tg_channel_groups WHERE kind='mother' LIMIT 1");
  if(!mother || String(mother.chat_id)!==String(post.chat.id))return;
  const children=await rows("SELECT chat_id FROM tg_channel_groups WHERE kind='child'");
  for(const child of children) await tg('forwardMessage',{chat_id:child.chat_id,from_chat_id:post.chat.id,message_id:post.message_id});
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
