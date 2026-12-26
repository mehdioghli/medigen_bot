# بسته انتقال ربات مدیژن به Netlify

این پروژه، نسخه Node.js از **بخش ربات تلگرام** است که در فایل ZIP ارسالی شما وجود داشت. کدهای ربات قبلی PHP بودند؛ Netlify اجرای مستقیم PHP ندارد، بنابراین لایه Webhook و منطق ربات به Netlify Functions منتقل شده است.

> نکته دامنه: فایل ZIP اولیه شامل کل وب‌سایت مدیژن نبود؛ فقط `config.php`، پوشه `telegram_bot` و `telegram_bot_data` را داشت. بنابراین این بسته، وب‌سایت اصلی یا صفحات PHP آن را جایگزین نمی‌کند. سایت اصلی می‌تواند روی هاست فعلی بماند.

## امکانات منتقل‌شده

- `/start`، `/help`، `/myid`، `/cancel` و بررسی عضویت اجباری کانال‌ها
- نقش‌های شاگرد، استاد و مدیر
- ارسال نتیجه با محدودیت ۳۰ دقیقه‌ای برای شاگرد
- ایجاد آزمون و ذخیره نتایج به‌صورت رکوردهای دیتابیس
- دریافت فایل TXT تجمیعی نتایج هر آزمون از پنل مدیر
- منوها و زیرمنوهای پویا و محتوای متنی/عکس/ویدئو/سند/صوت/ویس/انیمیشن
- کانال مادر و کانال‌های زیرمجموعه و فوروارد پست‌های جدید
- دستورات `/require`، `/mother`، `/sub`، `/checkchannels`، `/newbutton`، `/setcontent` و `/promote`
- پنل مدیریت تلگرام، فهرست کاربران، تغییر نقش، مسدودسازی/رفع مسدودسازی
- امکانات افزوده‌شده: `/stats`، `/block شناسه`، `/unblock شناسه`، مدیریت تعاملی نقش و وضعیت کاربران و `/botstatus`
- جلوگیری از پردازش تکراری Updateهای تلگرام
- گزارش ساختاریافته خطاها در Netlify Function logs

## معماری و پیش‌نیازها

- Netlify Functions با Node.js 20+
- دیتابیس PostgreSQL در Neon (پلن رایگان برای شروع)
- متغیرهای محیطی Netlify؛ هیچ رمز یا توکنی داخل کد قرار نگرفته است.

این نسخه از دیتابیس MySQL قبلی مستقیماً استفاده نمی‌کند. Netlify به یک دیتابیس PostgreSQL قابل‌دسترسی از بیرون نیاز دارد؛ برای همین Neon در نظر گرفته شده است. جدول‌ها در `db/schema.sql` ساخته می‌شوند.

## نصب قدم‌به‌قدم

### ۱) ساخت دیتابیس Neon

1. وارد https://neon.com/ شوید و یک پروژه PostgreSQL بسازید.
2. در Neon، بخش SQL Editor را باز کنید.
3. محتوای فایل `db/schema.sql` را کامل اجرا کنید.
4. از بخش Connection Details، رشته اتصال PostgreSQL را کپی کنید. رشته باید SSL داشته باشد؛ معمولاً `?sslmode=require` در انتها وجود دارد.

### ۲) قرار دادن پروژه در GitHub

**برای این پروژه از گزینه Drop files to deploy استفاده نکنید.** آن روش برای انتشار فایل‌های استاتیک مناسب است و به‌تنهایی فرایند Build و بسته‌بندی Netlify Functions را اجرا نمی‌کند.

1. در GitHub یک Repository جدید بسازید.
2. فایل‌های همین پوشه را با حفظ ساختار پوشه‌ها در Repository قرار دهید.
3. در Netlify روی `Add new project` و سپس `Import from Git` بزنید.
4. Repository را انتخاب کنید.
5. Build command را خالی بگذارید و Publish directory را `public` قرار دهید. فایل `netlify.toml` مسیر Functionها را مشخص می‌کند.
6. Deploy را انجام دهید.

راهنمای رسمی: https://docs.netlify.com/start/quickstarts/deploy-from-repository/

### ۳) تنظیم متغیرهای محیطی Netlify

در پروژه Netlify به مسیر `Project configuration > Environment variables` بروید و این چهار متغیر را اضافه کنید:

| نام متغیر | مقدار |
|---|---|
| `TELEGRAM_BOT_TOKEN` | توکن ربات تلگرام |
| `TELEGRAM_ADMIN_ID` | شناسه عددی مدیر اصلی |
| `TELEGRAM_WEBHOOK_SECRET` | رشته تصادفی قوی؛ حداقل ۳۲ کاراکتر |
| `DATABASE_URL` | Connection string دیتابیس Neon |

مقادیر را در چت، کد یا فایل‌های عمومی قرار ندهید. پس از افزودن متغیرها، یک بار Deploy جدید انجام دهید تا Functionها مقادیر را دریافت کنند.

راهنمای رسمی: https://docs.netlify.com/build/functions/environment-variables/

### ۴) آزمایش Function

پس از Deploy، این آدرس را باز کنید:

`https://YOUR-SITE.netlify.app/.netlify/functions/telegram-webhook`

اگر تنظیمات کامل باشد، پاسخ JSON شامل `status: ready` می‌بینید. اگر نام متغیری جا افتاده باشد، نام متغیر در فیلد `missing` نمایش داده می‌شود؛ مقدار محرمانه هرگز نمایش داده نمی‌شود.

### ۵) ثبت Webhook تلگرام

آدرس Webhook:

`https://YOUR-SITE.netlify.app/.netlify/functions/telegram-webhook`

در این پروژه مسیر کوتاه `/telegram-webhook` نیز تعریف شده است، ولی برای ثبت تلگرام از آدرس کامل Function استفاده کنید.

در Telegram Bot API متد `setWebhook` را با این مقادیر اجرا کنید:

- `url`: آدرس بالا
- `secret_token`: دقیقاً همان مقدار `TELEGRAM_WEBHOOK_SECRET`
- `allowed_updates`: `message`, `callback_query`, `channel_post`

سپس `getWebhookInfo` را بررسی کنید. در نهایت در تلگرام `/start` بفرستید.

## مهاجرت اطلاعات قبلی

این بسته ساختار دیتابیس جدید را ایجاد می‌کند، اما فایل ZIP اولیه حاوی Export اطلاعات MySQL نبود. بنابراین کاربران، نقش‌ها، کانال‌ها، منوها و نتایج قدیمی به‌طور خودکار کپی نشده‌اند. برای انتقال آن‌ها باید از phpMyAdmin جدول‌های `tg_users`، `tg_required_channels`، `tg_channel_groups`، `tg_menu_items`، `tg_result_exams`، `tg_result_submissions` و `tg_bot_state` را Export کنیم و سپس داده‌ها را به PostgreSQL تبدیل و Import کنیم. تا قبل از آن، دیتابیس جدید خالی است.

## نکات مهم عملیاتی

- ربات باید در کانال مادر و کانال‌های مقصد ادمین باشد.
- برای عضویت اجباری، ربات باید امکان بررسی اعضای کانال را داشته باشد.
- Bot API تاریخچه پست‌های قبل از نصب را ارائه نمی‌کند؛ فقط پست‌های جدید کانال مادر فوروارد می‌شوند.
- Neon Free به سقف مصرف و خواب خودکار پس از بی‌کاری مجهز است؛ اولین درخواست پس از خواب ممکن است کمی کندتر شود. سقف‌های جاری را در مستندات Neon بررسی کنید.
- این پروژه Webhook است و پردازش را هنگام دریافت Update اجرا می‌کند؛ Worker دائمی یا Polling دائمی اجرا نمی‌کند.
- برای بررسی خطاها در Netlify به `Functions > telegram-webhook > Logs` یا Function logs بروید.

## عیب‌یابی سریع

- `configuration_required`: یک یا چند متغیر محیطی تنظیم نشده است.
- `secret_mismatch`: Secret تنظیم‌شده در Netlify با Secret ثبت‌شده در Telegram یکی نیست.
- `processing_error`: لاگ Function را ببینید؛ معمولاً خطای اتصال دیتابیس یا Query است.
- `telegram_api_error`: پاسخ منفی Bot API در لاگ ثبت می‌شود.
- اگر GET سالم است ولی Update دریافت نمی‌شود، `getWebhookInfo` را بررسی کنید و مطمئن شوید URL دقیقاً آدرس Function است.
