// eqstudio.link — daily reminder Worker
// Triggered by Cloudflare Cron Trigger (see wrangler.toml).
// Required secrets (set via `wrangler secret put <NAME>`):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, RESEND_FROM_EMAIL
//   MANUAL_TRIGGER_KEY, PUBLIC_SITE_URL

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

// Shared visual shell used by every outgoing email type (reminder, billing
// reminder, digest, receipt) so they all feel like the same product, not four
// different templates. Callers supply the body rows (as <tr> HTML) and a
// footer line; the branded top bar + logo/name header + card frame stay fixed.
function emailShell({ brandColor, logoBlock, bodyHtml, footerText, iconEmoji, headerTitle, headerSubtitle }) {
  return `
<!doctype html>
<html>
<body style="margin:0; padding:0; background:#EDEDF2; font-family:Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EDEDF2; padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:440px; background:#ffffff; border-radius:14px; overflow:hidden; border-collapse:collapse;" cellpadding="0" cellspacing="0">
        <tr><td style="background-color:${brandColor}; background-image:linear-gradient(135deg, ${brandColor}, ${brandColor}); padding:28px 28px 24px; text-align:center;">
          ${iconEmoji ? `<div style="width:40px; height:40px; border-radius:10px; background:rgba(255,255,255,0.18); display:inline-block; line-height:40px; text-align:center; margin-bottom:10px;"><span style="font-size:18px;">${iconEmoji}</span></div>` : ""}
          ${logoBlock}
          ${headerTitle ? `<div style="color:#ffffff; font-size:19px; font-weight:700; font-family:Helvetica,Arial,sans-serif; margin-top:4px;">${headerTitle}</div>` : ""}
          ${headerSubtitle ? `<div style="color:rgba(255,255,255,0.75); font-size:13px; margin-top:4px; font-family:Helvetica,Arial,sans-serif;">${headerSubtitle}</div>` : ""}
        </td></tr>
        ${bodyHtml}
        <tr><td style="padding:18px 28px; background:#FAFAFC; border-top:1px solid #ECECF0; text-align:center;">
          <p style="color:#B0B0B8; font-size:11px; margin:0;">${footerText}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function buildLogoBlock(bizName, logoUrl) {
  return logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(bizName)}" style="max-height:36px; max-width:180px; display:block; margin:0 auto; border-radius:6px;" />`
    : "";
}

// Info card row — label:value pair inside a bordered card block, replacing
// long paragraph text with structured, scannable data (Clean SaaS Receipt style).
function infoCardRow(label, value, { mono = false, isLast = false } = {}) {
  return `<tr><td style="padding:14px 16px; ${isLast ? "" : "border-bottom:1px solid #ECECF0;"}">
    <div style="font-size:11px; color:#9A9AA5; font-family:Helvetica,Arial,sans-serif; text-transform:uppercase; letter-spacing:0.04em;">${label}</div>
    <div style="font-size:14px; color:#1B1B22; font-weight:600; font-family:${mono ? "'SF Mono',Consolas,monospace" : "Helvetica,Arial,sans-serif"}; margin-top:2px;">${value}</div>
  </td></tr>`;
}

function infoCard(rowsHtml) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FAFAFC; border:1px solid #ECECF0; border-radius:10px; border-collapse:collapse;">${rowsHtml}</table>`;
}

// Status badge pill — green (confirmed/paid), orange (pending/overdue), red (cancelled/rejected)
function statusBadge(label, tone) {
  const colors = {
    green: { bg: "#DCFCE7", fg: "#15803D" },
    orange: { bg: "#FEF3C7", fg: "#B45309" },
    red: { bg: "#FEE2E2", fg: "#DC2626" },
    purple: { bg: "#F3E8FF", fg: "#7C3AED" },
  }[tone] || { bg: "#F3E8FF", fg: "#7C3AED" };
  return `<span style="display:inline-block; background:${colors.bg}; color:${colors.fg}; font-size:12px; font-weight:700; padding:3px 10px; border-radius:999px; font-family:Helvetica,Arial,sans-serif;">${label}</span>`;
}

// Primary/secondary CTA buttons
function emailButton(label, url, variant = "primary", brandColor = "#4A098F") {
  return variant === "primary"
    ? `<a href="${url}" style="display:block; text-align:center; background:${brandColor}; color:#ffffff; text-decoration:none; font-weight:700; font-size:13px; padding:11px 18px; border-radius:9px; font-family:Helvetica,Arial,sans-serif;">${label}</a>`
    : `<a href="${url}" style="display:block; text-align:center; background:#ffffff; color:${brandColor}; text-decoration:none; font-weight:700; font-size:13px; padding:11px 18px; border-radius:9px; border:1.5px solid ${brandColor}; font-family:Helvetica,Arial,sans-serif;">${label}</a>`;
}

// A "+ Tambah ke Kalendar" link — no attachment/MIME complexity, works in one
// click for the vast majority of customers (Google Calendar; also opens fine
// via browser for most other calendar apps that support the same URL scheme).
function buildGoogleCalendarLink({ title, description, dueDateISO }) {
  const start = dueDateISO.replace(/-/g, "");
  const endDate = new Date(dueDateISO + "T00:00:00Z");
  endDate.setUTCDate(endDate.getUTCDate() + 1);
  const end = endDate.toISOString().slice(0, 10).replace(/-/g, "");
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    dates: `${start}/${end}`,
    details: description,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

// Sends via Resend. Throws on failure — callers catch + log via logEmailAttempt().

// ── Multi-language customer-facing strings (Fasa 24) ──
// Note: zh/ta translations are AI-generated from general training knowledge —
// recommend a native-speaker review before relying on them for tone/formality.
const I18N = {
  ms: {
    greeting: (n) => `Salam ${n},`,
    reminderEarly: (d) => `Sekadar peringatan mesra — bayaran anda due dalam <strong>${d} hari</strong>.`,
    reminderToday: `Bayaran anda due <strong>HARI INI</strong>.`,
    reminderOverdue: `Bayaran anda telah <strong>melepasi tarikh due</strong>.`,
    subtextEarly: "Tiada tindakan segera diperlukan, cuma nak pastikan anda tak terlepas pandang.",
    subtextToday: "Boleh selesaikan bayaran sekarang menggunakan butang di bawah.",
    subtextOverdue: "Sila selesaikan secepat mungkin untuk elak sebarang gangguan pada perkhidmatan.",
    amount: "Jumlah", due: "Tarikh Due",
    payBtn: (a) => `Bayar Sekarang — RM ${a}`,
    waBtn: "Ada Soalan? WhatsApp Kami",
    calBtn: "📅 Tambah ke Kalendar",
    bankLabel: "Atau bank transfer terus",
    qrLabel: "🇲🇾 Scan QR DuitNow",
    qrNote: "Serasi semua bank & e-wallet (TnG, Boost, GrabPay, dll)",
    viewStatus: "Lihat status bayaran",
    stages: ["Peringatan Awal", "Hari-Ini", "Tertunggak"],
    tagLabel: "PERINGATAN BAYARAN",
    footer: (biz) => `Dihantar automatik melalui eqstudio.link untuk ${biz}`,
    subjectEarly: (d) => `Peringatan bayaran — due dalam ${d} hari`,
    subjectToday: "Peringatan bayaran — due HARI INI",
    subjectOverdue: "Bayaran telah tertunggak",
    apptSubject: (biz) => `Peringatan: Appointment anda esok dengan ${biz}`,
    apptGreeting: (n) => `Salam ${n},`,
    apptBody: (biz) => `Sekadar peringatan mesra, anda ada appointment dengan <strong>${biz}</strong> esok.`,
    apptFooter: "Kami tak sabar nak jumpa anda!",
  },
  en: {
    greeting: (n) => `Hi ${n},`,
    reminderEarly: (d) => `Just a friendly reminder — your payment is due in <strong>${d} days</strong>.`,
    reminderToday: `Your payment is due <strong>TODAY</strong>.`,
    reminderOverdue: `Your payment is <strong>past the due date</strong>.`,
    subtextEarly: "No urgent action needed, just don't want you to miss it.",
    subtextToday: "You can settle it now using the button below.",
    subtextOverdue: "Please settle as soon as possible to avoid any service disruption.",
    amount: "Amount", due: "Due Date",
    payBtn: (a) => `Pay Now — RM ${a}`,
    waBtn: "Questions? WhatsApp Us",
    calBtn: "📅 Add to Calendar",
    bankLabel: "Or bank transfer directly",
    qrLabel: "🇲🇾 Scan DuitNow QR",
    qrNote: "Works with all banks & e-wallets (TnG, Boost, GrabPay, etc.)",
    viewStatus: "View payment status",
    stages: ["Early Reminder", "Due Today", "Overdue"],
    tagLabel: "PAYMENT REMINDER",
    footer: (biz) => `Sent automatically via eqstudio.link for ${biz}`,
    subjectEarly: (d) => `Payment reminder — due in ${d} days`,
    subjectToday: "Payment reminder — due TODAY",
    subjectOverdue: "Payment is overdue",
    apptSubject: (biz) => `Reminder: Your appointment tomorrow with ${biz}`,
    apptGreeting: (n) => `Hi ${n},`,
    apptBody: (biz) => `Just a friendly reminder, you have an appointment with <strong>${biz}</strong> tomorrow.`,
    apptFooter: "We look forward to seeing you!",
  },
  zh: {
    greeting: (n) => `${n}，您好，`,
    reminderEarly: (d) => `友情提醒 — 您的付款将在 <strong>${d} 天后</strong>到期。`,
    reminderToday: `您的付款<strong>今天到期</strong>。`,
    reminderOverdue: `您的付款<strong>已逾期</strong>。`,
    subtextEarly: "无需立即处理，只是提醒您别错过。",
    subtextToday: "您可以点击下方按钮立即完成付款。",
    subtextOverdue: "请尽快完成付款，以免影响服务。",
    amount: "金额", due: "到期日",
    payBtn: (a) => `立即付款 — RM ${a}`,
    waBtn: "有疑问？WhatsApp 联系我们",
    calBtn: "📅 添加到日历",
    bankLabel: "或直接银行转账",
    qrLabel: "🇲🇾 扫描 DuitNow QR",
    qrNote: "适用于所有银行和电子钱包（TnG、Boost、GrabPay 等）",
    viewStatus: "查看付款状态",
    stages: ["提前提醒", "今日到期", "逾期"],
    tagLabel: "付款提醒",
    footer: (biz) => `由 eqstudio.link 为 ${biz} 自动发送`,
    subjectEarly: (d) => `付款提醒 — ${d} 天后到期`,
    subjectToday: "付款提醒 — 今天到期",
    subjectOverdue: "付款已逾期",
    apptSubject: (biz) => `提醒：您明天与 ${biz} 的预约`,
    apptGreeting: (n) => `${n}，您好，`,
    apptBody: (biz) => `友情提醒，您明天与 <strong>${biz}</strong> 有预约。`,
    apptFooter: "我们期待与您见面！",
  },
  ta: {
    greeting: (n) => `வணக்கம் ${n},`,
    reminderEarly: (d) => `நட்பான நினைவூட்டல் — உங்கள் கட்டணம் <strong>${d} நாட்களில்</strong> செலுத்த வேண்டும்.`,
    reminderToday: `உங்கள் கட்டணம் <strong>இன்று</strong> செலுத்த வேண்டும்.`,
    reminderOverdue: `உங்கள் கட்டணம் <strong>தவணை தேதியைத் தாண்டியுள்ளது</strong>.`,
    subtextEarly: "உடனடி நடவடிக்கை தேவையில்லை, தவறவிடக் கூடாது என்பதற்காக மட்டும்.",
    subtextToday: "கீழே உள்ள பொத்தானைப் பயன்படுத்தி இப்போது செலுத்தலாம்.",
    subtextOverdue: "சேவை தடங்கலைத் தவிர்க்க விரைவில் செலுத்தவும்.",
    amount: "தொகை", due: "தவணை தேதி",
    payBtn: (a) => `இப்போது செலுத்துங்கள் — RM ${a}`,
    waBtn: "கேள்விகளா? WhatsApp மூலம் தொடர்பு கொள்ளுங்கள்",
    calBtn: "📅 காலெண்டரில் சேர்க்கவும்",
    bankLabel: "அல்லது நேரடி வங்கி பரிமாற்றம்",
    qrLabel: "🇲🇾 DuitNow QR ஸ்கேன் செய்யுங்கள்",
    qrNote: "அனைத்து வங்கிகள் & இ-வாலட்களுடன் இணக்கமானது (TnG, Boost, GrabPay, முதலியன)",
    viewStatus: "கட்டண நிலையைப் பார்க்கவும்",
    stages: ["முன் நினைவூட்டல்", "இன்று தவணை", "தாமதம்"],
    tagLabel: "கட்டண நினைவூட்டல்",
    footer: (biz) => `${biz} க்காக eqstudio.link மூலம் தானாக அனுப்பப்பட்டது`,
    subjectEarly: (d) => `கட்டண நினைவூட்டல் — ${d} நாட்களில் தவணை`,
    subjectToday: "கட்டண நினைவூட்டல் — இன்று தவணை",
    subjectOverdue: "கட்டணம் தாமதமானது",
    apptSubject: (biz) => `நினைவூட்டல்: நாளை ${biz} உடன் உங்கள் சந்திப்பு`,
    apptGreeting: (n) => `வணக்கம் ${n},`,
    apptBody: (biz) => `நட்பான நினைவூட்டல், நாளை <strong>${biz}</strong> உடன் உங்களுக்கு சந்திப்பு உள்ளது.`,
    apptFooter: "உங்களை சந்திக்க காத்திருக்கிறோம்!",
  },
};
function t(lang) { return I18N[lang] || I18N.ms; }

async function sendEmail(env, { to, replyTo, subject, html, attachment }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.RESEND_FROM_EMAIL,
      to,
      reply_to: replyTo || undefined,
      subject,
      html,
      attachments: attachment ? [{ filename: attachment.filename, content: attachment.contentBase64 }] : undefined,
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Resend send failed (${res.status}): ${detail.slice(0, 400)}`);
  }
  const data = await res.json().catch(() => ({}));
  return data.id || null; // Resend's email id, used later to match webhook delivery events
}

// Records every send attempt (success or failure) so failures are visible in the
// admin dashboard instead of only showing up in `wrangler tail`.
async function logEmailAttempt(env, { ownerId, recipient, subject, emailType, status, errorMessage, resendEmailId }) {
  try {
    await sb(env, "/email_send_log", {
      method: "POST",
      prefer: "return=minimal",
      body: JSON.stringify({
        owner_id: ownerId || null,
        recipient,
        subject: subject?.slice(0, 200) || null,
        email_type: emailType,
        status,
        error_message: errorMessage ? String(errorMessage).slice(0, 1000) : null,
        resend_email_id: resendEmailId || null,
      }),
    });
  } catch (logErr) {
    console.error(`Failed to write email_send_log: ${logErr.message}`); // never let logging itself break the sweep
  }
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function todayISO() {
  // Workers always run in UTC (no local timezone concept). Booking/reminder dates
  // are all Malaysia-time (UTC+8), so shift by 8 hours before taking the date —
  // otherwise "today" is wrong for roughly 8 hours a day (UTC evening = MYT
  // early morning next day), which can throw off H-3/H-1/today reminder matching.
  const mytNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return mytNow.toISOString().slice(0, 10); // YYYY-MM-DD in Malaysia time
}

function daysBetween(dueISO, todayStr) {
  const due = new Date(dueISO + "T00:00:00Z");
  const today = new Date(todayStr + "T00:00:00Z");
  return Math.round((due - today) / (1000 * 60 * 60 * 24));
}

async function sb(env, path, options = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    ...options,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Supabase ${path} failed: ${res.status} ${body}`);
  }
  return res.status === 204 ? null : res.json();
}


function hexToRgb01(hex) {
  const clean = (hex || "#7C3AED").replace("#", "");
  const r = parseInt(clean.substring(0, 2), 16) / 255;
  const g = parseInt(clean.substring(2, 4), 16) / 255;
  const b = parseInt(clean.substring(4, 6), 16) / 255;
  return rgb(isNaN(r) ? 0.48 : r, isNaN(g) ? 0.22 : g, isNaN(b) ? 0.92 : b);
}

function sanitizePdfText(str) {
  if (!str) return "";
  return String(str)
    .replace(/[✓✔]/g, "")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatDateDisplay(dStr) {
  if (!dStr) return "-";
  try {
    const d = new Date(dStr);
    if (isNaN(d.getTime())) return dStr;
    const months = ["Jan", "Feb", "Mac", "Apr", "Mei", "Jun", "Jul", "Ogo", "Sep", "Okt", "Nov", "Dis"];
    return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
  } catch {
    return dStr;
  }
}

async function generateInvoicePdfBase64(customer, profile) {
  const doc = await PDFDocument.create();
  // Standard A4 dimensions (595.28 x 841.89 pt)
  const A4_W = 595.28;
  const A4_H = 841.89;
  const page = doc.addPage([A4_W, A4_H]);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontOblique = await doc.embedFont(StandardFonts.HelveticaOblique);

  // Palettes (Minimalist Executive SaaS)
  const brand = hexToRgb01(profile?.brand_color);
  const ink = rgb(0.09, 0.12, 0.17);          // Slate 900
  const inkBody = rgb(0.25, 0.29, 0.35);      // Slate 700
  const inkSoft = rgb(0.42, 0.47, 0.53);      // Slate 500
  const inkMuted = rgb(0.58, 0.63, 0.69);     // Slate 400
  const borderLight = rgb(0.89, 0.91, 0.93);  // Slate 200
  const bgSubtle = rgb(0.97, 0.98, 0.99);     // Slate 50
  const white = rgb(1, 1, 1);

  const leftX = 45;
  const rightX = 550;
  const contentW = rightX - leftX; // 505 pt

  // 1. Sleek Brand Accent Bar at the top (4pt)
  page.drawRectangle({ x: 0, y: A4_H - 4, width: A4_W, height: 4, color: brand });

  let y = A4_H - 48; // ~793 pt

  // 2. HEADER ROW
  const bizName = sanitizePdfText(profile?.business_name || "eqstudio.link") || "eqstudio.link";
  const initial = (bizName[0] || "E").toUpperCase();

  // Avatar initial box
  page.drawRectangle({
    x: leftX,
    y: y - 28,
    width: 36,
    height: 36,
    color: brand,
  });
  const initialW = fontBold.widthOfTextAtSize(initial, 16);
  page.drawText(initial, {
    x: leftX + (36 - initialW) / 2,
    y: y - 21,
    size: 16,
    font: fontBold,
    color: white,
  });

  // Business Name & SSM
  page.drawText(bizName, { x: leftX + 46, y: y - 2, size: 16, font: fontBold, color: ink });
  let subHeaderY = y - 16;
  if (profile?.ssm_number) {
    const ssmText = sanitizePdfText(`No. Pendaftaran: ${profile.ssm_number}`);
    page.drawText(ssmText, { x: leftX + 46, y: subHeaderY, size: 8.5, font, color: inkSoft });
    subHeaderY -= 12;
  }
  const contactBits = [profile?.contact_phone, profile?.contact_email].filter(Boolean).map(sanitizePdfText).join("  •  ");
  if (contactBits) {
    page.drawText(contactBits, { x: leftX + 46, y: subHeaderY, size: 8, font, color: inkMuted });
  }

  // Right: Status Badge & Invoice #
  const isPaid = customer?.status === "dah_bayar";
  const invYear = new Date().getFullYear();
  const rawId = String(customer?.id || "").replace(/[^a-zA-Z0-9]/g, "");
  const invRef = `#INV-${invYear}-${rawId.slice(-4).toUpperCase() || "0042"}`;

  // Status Badge Pill (Right aligned)
  const statusText = isPaid ? "TELAH DIBAYAR" : "MENUNGGU BAYARAN";
  const statusColor = isPaid ? rgb(0.09, 0.55, 0.32) : rgb(0.72, 0.45, 0.08);
  const statusBg = isPaid ? rgb(0.92, 0.98, 0.95) : rgb(1.0, 0.97, 0.92);
  const statusBorder = isPaid ? rgb(0.65, 0.88, 0.73) : rgb(0.98, 0.84, 0.65);

  const badgeTextW = fontBold.widthOfTextAtSize(statusText, 8);
  const badgeW = badgeTextW + 16;
  const badgeH = 18;
  const badgeX = rightX - badgeW;
  const badgeY = y - 10;

  page.drawRectangle({
    x: badgeX,
    y: badgeY,
    width: badgeW,
    height: badgeH,
    color: statusBg,
    borderColor: statusBorder,
    borderWidth: 0.75,
  });
  page.drawText(statusText, {
    x: badgeX + 8,
    y: badgeY + 5,
    size: 8,
    font: fontBold,
    color: statusColor,
  });

  const invTitle = "INVOIS";
  const invTitleW = fontBold.widthOfTextAtSize(invTitle, 22);
  page.drawText(invTitle, { x: rightX - invTitleW, y: y - 36, size: 22, font: fontBold, color: ink });

  const invRefW = fontBold.widthOfTextAtSize(invRef, 9.5);
  page.drawText(invRef, { x: rightX - invRefW, y: y - 50, size: 9.5, font: fontBold, color: inkSoft });

  // Divider
  y -= 75;
  page.drawLine({ start: { x: leftX, y }, end: { x: rightX, y }, thickness: 0.75, color: borderLight });

  // 3. METADATA SECTION: Bill To vs Invoice Dates
  y -= 22;
  // Left: Bill To
  page.drawText("DITUJUKAN KEPADA (PELANGGAN)", { x: leftX, y, size: 7.5, font: fontBold, color: inkMuted });
  const custName = sanitizePdfText(customer?.name || "Pelanggan");
  page.drawText(custName, { x: leftX, y: y - 16, size: 12, font: fontBold, color: ink });
  let billToSubY = y - 30;
  if (customer?.contact_phone) {
    page.drawText(`Tel: ${sanitizePdfText(customer.contact_phone)}`, { x: leftX, y: billToSubY, size: 8.5, font, color: inkBody });
    billToSubY -= 12;
  }
  if (customer?.contact_email) {
    page.drawText(`Emel: ${sanitizePdfText(customer.contact_email)}`, { x: leftX, y: billToSubY, size: 8.5, font, color: inkBody });
    billToSubY -= 12;
  }

  // Right: Meta dates
  page.drawText("BUTIRAN INVOIS", { x: 370, y, size: 7.5, font: fontBold, color: inkMuted });
  
  const issueDateStr = formatDateDisplay(customer?.created_at || new Date().toISOString());
  const dueDateStr = formatDateDisplay(customer?.due_date);

  page.drawText("Tarikh Dikeluarkan:", { x: 370, y: y - 16, size: 8.5, font, color: inkSoft });
  const issueDateW = fontBold.widthOfTextAtSize(issueDateStr, 8.5);
  page.drawText(issueDateStr, { x: rightX - issueDateW, y: y - 16, size: 8.5, font: fontBold, color: ink });

  page.drawText("Tarikh Cukup Tempoh:", { x: 370, y: y - 30, size: 8.5, font, color: inkSoft });
  const dueDateW = fontBold.widthOfTextAtSize(dueDateStr, 8.5);
  page.drawText(dueDateStr, { x: rightX - dueDateW, y: y - 30, size: 8.5, font: fontBold, color: isPaid ? ink : rgb(0.85, 0.2, 0.2) });

  page.drawText("Kaedah Bayaran:", { x: 370, y: y - 44, size: 8.5, font, color: inkSoft });
  const payMethodStr = "Pindahan Bank / DuitNow";
  const payMethodW = font.widthOfTextAtSize(payMethodStr, 8.5);
  page.drawText(payMethodStr, { x: rightX - payMethodW, y: y - 44, size: 8.5, font, color: inkBody });

  // 4. ITEMIZED SERVICES TABLE
  y -= 70;
  const tableTopY = y;
  const tableH = 26;

  page.drawRectangle({
    x: leftX,
    y: tableTopY - tableH,
    width: contentW,
    height: tableH,
    color: bgSubtle,
    borderColor: borderLight,
    borderWidth: 0.75,
  });

  const colY = tableTopY - 17;
  page.drawText("PERIHAL PERKHIDMATAN / PAKEJ", { x: leftX + 12, y: colY, size: 7.5, font: fontBold, color: inkSoft });
  
  const thQty = "UNIT";
  page.drawText(thQty, { x: 360, y: colY, size: 7.5, font: fontBold, color: inkSoft });

  const thPrice = "HARGA (RM)";
  const thPriceW = fontBold.widthOfTextAtSize(thPrice, 7.5);
  page.drawText(thPrice, { x: 440 - thPriceW, y: colY, size: 7.5, font: fontBold, color: inkSoft });

  const thTotal = "JUMLAH (RM)";
  const thTotalW = fontBold.widthOfTextAtSize(thTotal, 7.5);
  page.drawText(thTotal, { x: rightX - 12 - thTotalW, y: colY, size: 7.5, font: fontBold, color: inkSoft });

  // Table Row
  y = tableTopY - tableH;
  const rowH = 46;
  page.drawRectangle({
    x: leftX,
    y: y - rowH,
    width: contentW,
    height: rowH,
    color: white,
    borderColor: borderLight,
    borderWidth: 0.75,
  });

  const rawNotes = sanitizePdfText(customer?.notes || "Perkhidmatan Tempahan Rasmi");
  let serviceTitle = rawNotes;
  let serviceSub = "Tempahan berjadual melalui eqstudio.link";
  if (rawNotes.includes("(") && rawNotes.endsWith(")")) {
    const pIdx = rawNotes.lastIndexOf("(");
    serviceTitle = rawNotes.substring(0, pIdx).trim();
    serviceSub = rawNotes.substring(pIdx + 1, rawNotes.length - 1).trim();
  }

  const amtNum = Number(customer?.amount || 0);
  const amtStr = amtNum.toFixed(2);

  page.drawText(serviceTitle.slice(0, 48), { x: leftX + 12, y: y - 18, size: 9.5, font: fontBold, color: ink });
  page.drawText(serviceSub.slice(0, 56), { x: leftX + 12, y: y - 32, size: 8, font, color: inkSoft });

  // Qty
  page.drawText("1", { x: 368, y: y - 22, size: 9, font, color: inkBody });

  // Unit Price
  const priceW = font.widthOfTextAtSize(amtStr, 9);
  page.drawText(amtStr, { x: 440 - priceW, y: y - 22, size: 9, font, color: inkBody });

  // Total
  const totalW = fontBold.widthOfTextAtSize(amtStr, 9.5);
  page.drawText(amtStr, { x: rightX - 12 - totalW, y: y - 22, size: 9.5, font: fontBold, color: ink });

  y -= rowH;

  // 5. PAYMENT INSTRUCTIONS (LEFT) & FINANCIAL SUMMARY (RIGHT)
  y -= 25;
  const blockTopY = y;

  // LEFT BOX: Direct Bank Transfer Instructions
  const bankBoxW = 270;
  const bankBoxH = 115;
  page.drawRectangle({
    x: leftX,
    y: blockTopY - bankBoxH,
    width: bankBoxW,
    height: bankBoxH,
    color: bgSubtle,
    borderColor: borderLight,
    borderWidth: 0.75,
  });

  let bankY = blockTopY - 18;
  page.drawText("ARAHAN PEMBAYARAN", { x: leftX + 14, y: bankY, size: 8, font: fontBold, color: brand });
  bankY -= 16;

  const bankNameVal = sanitizePdfText(profile?.bank_name || "Pindahan Perbankan / DuitNow");
  const bankAccVal = sanitizePdfText(profile?.bank_account_number || "-");
  const bankHolderVal = sanitizePdfText(profile?.bank_account_holder || bizName);

  page.drawText("Bank:", { x: leftX + 14, y: bankY, size: 8, font, color: inkSoft });
  page.drawText(bankNameVal, { x: leftX + 65, y: bankY, size: 8.5, font: fontBold, color: ink });
  bankY -= 14;

  page.drawText("No Akaun:", { x: leftX + 14, y: bankY, size: 8, font, color: inkSoft });
  page.drawText(bankAccVal, { x: leftX + 65, y: bankY, size: 9.5, font: fontBold, color: brand });
  bankY -= 14;

  page.drawText("Penerima:", { x: leftX + 14, y: bankY, size: 8, font, color: inkSoft });
  page.drawText(bankHolderVal.slice(0, 32), { x: leftX + 65, y: bankY, size: 8, font: fontBold, color: ink });
  bankY -= 18;

  page.drawText(`Sila masukkan rujukan ${invRef} semasa pemindahan duit.`, {
    x: leftX + 14,
    y: bankY,
    size: 7.5,
    font: fontOblique,
    color: inkSoft,
  });

  // RIGHT BOX: Calculation & Balance Due
  let calcY = blockTopY - 12;

  // Subtotal
  page.drawText("Jumlah Kasar:", { x: 370, y: calcY, size: 8.5, font, color: inkSoft });
  const subtotalStr = `RM ${amtStr}`;
  const subtotalW = font.widthOfTextAtSize(subtotalStr, 8.5);
  page.drawText(subtotalStr, { x: rightX - subtotalW, y: calcY, size: 8.5, font, color: inkBody });
  calcY -= 16;

  // SST 0%
  page.drawText("Cukai Perkhidmatan (0%):", { x: 370, y: calcY, size: 8.5, font, color: inkSoft });
  const sstStr = "RM 0.00";
  const sstW = font.widthOfTextAtSize(sstStr, 8.5);
  page.drawText(sstStr, { x: rightX - sstW, y: calcY, size: 8.5, font, color: inkSoft });
  calcY -= 18;

  // Divider before final total
  page.drawLine({ start: { x: 370, y: calcY + 6 }, end: { x: rightX, y: calcY + 6 }, thickness: 1, color: ink });
  calcY -= 4;

  // Balance Due
  const balanceLabel = isPaid ? "Status Pembayaran:" : "Baki Perlu Dijelaskan:";
  page.drawText(balanceLabel, { x: 370, y: calcY, size: 9, font: fontBold, color: ink });

  const balanceValStr = isPaid ? "RM 0.00 (SELESAI)" : `RM ${amtStr}`;
  const balanceValColor = isPaid ? rgb(0.09, 0.55, 0.32) : brand;
  const balanceValW = fontBold.widthOfTextAtSize(balanceValStr, 12);
  page.drawText(balanceValStr, { x: rightX - balanceValW, y: calcY, size: 12, font: fontBold, color: balanceValColor });

  // 6. OFFICIAL PAID STAMP (If Paid)
  if (isPaid) {
    const stampX = 370;
    const stampY = blockTopY - bankBoxH;
    page.drawRectangle({
      x: stampX,
      y: stampY,
      width: rightX - stampX,
      height: 38,
      color: rgb(0.95, 0.99, 0.96),
      borderColor: rgb(0.12, 0.65, 0.38),
      borderWidth: 1.2,
    });

    const paidDate = formatDateDisplay(customer?.paid_at || new Date().toISOString());
    page.drawText("TELAH DIBAYAR / RESIT SAH", {
      x: stampX + 16,
      y: stampY + 22,
      size: 9,
      font: fontBold,
      color: rgb(0.09, 0.55, 0.32),
    });
    page.drawText(`Tarikh Bayaran: ${paidDate}`, {
      x: stampX + 16,
      y: stampY + 10,
      size: 7.5,
      font,
      color: rgb(0.15, 0.45, 0.28),
    });
  }

  // 7. FOOTER
  const footerY = 48;
  page.drawLine({ start: { x: leftX, y: footerY + 14 }, end: { x: rightX, y: footerY + 14 }, thickness: 0.5, color: borderLight });

  page.drawText("Terima kasih atas sokongan anda. Invois ini dijana secara digital dan sah tanpa tandatangan fizikal.", {
    x: leftX,
    y: footerY,
    size: 7.5,
    font,
    color: inkMuted,
  });

  const verifiedTag = "Disahkan oleh eqstudio.link";
  const verifiedW = fontBold.widthOfTextAtSize(verifiedTag, 7.5);
  page.drawText(verifiedTag, {
    x: rightX - verifiedW,
    y: footerY,
    size: 7.5,
    font: fontBold,
    color: inkSoft,
  });

  const bytes = await doc.save();
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function sendReminderEmail(env, customer, daysOffset, profile, payUrl) {
  const bizName = profile?.business_name?.trim() || "eqstudio.link";
  const brandColor = profile?.brand_color || "#C97A2B";
  const amount = Number(customer.amount).toFixed(2);
  const T = t(customer.preferred_language);

  let subject, headline, subtext, urgencyColor;
  if (daysOffset > 0) {
    subject = `[${bizName}] ${T.subjectEarly(daysOffset)} — RM${amount}`;
    headline = T.reminderEarly(daysOffset);
    subtext = T.subtextEarly;
    urgencyColor = "#E8834E";
  } else if (daysOffset === 0) {
    subject = `[${bizName}] ${T.subjectToday} — RM${amount}`;
    headline = T.reminderToday;
    subtext = T.subtextToday;
    urgencyColor = "#E8834E";
  } else {
    subject = `[${bizName}] ${T.subjectOverdue} — RM${amount}`;
    headline = T.reminderOverdue;
    subtext = T.subtextOverdue;
    urgencyColor = "#E85D5D";
  }

  const contactLines = [];
  if (profile?.contact_phone) contactLines.push(`📞 ${escapeHtml(profile.contact_phone)}`);
  if (profile?.contact_email) contactLines.push(`✉️ ${escapeHtml(profile.contact_email)}`);
  if (profile?.business_address) contactLines.push(`📍 ${escapeHtml(profile.business_address)}`);

  const stageIndex = daysOffset > 0 ? 0 : daysOffset === 0 ? 1 : 2;
  const timelineHtml = T.stages.map((label, i) => {
    const isActive = i === stageIndex;
    const isPast = i < stageIndex;
    const dotColor = isActive ? urgencyColor : isPast ? "#B8C4BE" : "#E8DFCB";
    const textColor = isActive ? "#1F3A34" : "#9AA8A2";
    const dot = `<div style="width:10px; height:10px; border-radius:50%; background:${dotColor}; margin:0 auto 6px; ${isActive ? `box-shadow:0 0 0 3px ${urgencyColor}22;` : ""}"></div>`;
    const line = i < T.stages.length - 1
      ? `<div style="position:absolute; top:5px; left:calc(50% + 10px); width:calc(100% - 10px); height:2px; background:${isPast || isActive ? "#B8C4BE" : "#E8DFCB"};"></div>`
      : "";
    return `<td style="position:relative; text-align:center; width:33%; padding-top:2px;">${line}${dot}<span style="font-size:10px; font-family:Helvetica,Arial,sans-serif; color:${textColor}; font-weight:${isActive ? "700" : "400"};">${label}</span></td>`;
  }).join("");

  const logoBlock = buildLogoBlock(bizName, profile?.logo_url);

  let ownerWaLink = null;
  if (profile?.contact_phone) {
    const digits = profile.contact_phone.replace(/[^0-9]/g, "");
    const withCountryCode = digits.startsWith("0") ? "60" + digits.slice(1) : digits;
    const msg = encodeURIComponent(`Salam, saya nak tanya pasal invois RM${amount} (${customer.name}).`);
    ownerWaLink = `https://wa.me/${withCountryCode}?text=${msg}`;
  }

  const calendarLink = buildGoogleCalendarLink({
    title: `Bayaran ${bizName}: RM${amount}`,
    description: `Bayaran RM${amount} kepada ${bizName}${customer.notes ? " — " + customer.notes : ""}.`,
    dueDateISO: customer.due_date,
  });

  const urgencyBadgeTone = daysOffset > 0 ? "purple" : daysOffset === 0 ? "orange" : "red";

  const bodyHtml = `
        <tr><td style="padding:26px 28px 8px; text-align:center;">
          <p style="color:#3A3A42; font-size:14px; line-height:1.6; margin:0 0 2px;">${T.greeting(escapeHtml(customer.name))}</p>
          <div style="font-size:11px; color:#9A9AA5; text-transform:uppercase; letter-spacing:0.06em; margin:14px 0 4px;">${T.amount}</div>
          <div style="font-size:38px; font-weight:800; color:#1B1B22; font-family:'SF Mono',Consolas,monospace; letter-spacing:-0.02em;">RM ${amount}</div>
          <div style="margin-top:10px;">${statusBadge(T.tagLabel, urgencyBadgeTone)}</div>
        </td></tr>
        <tr><td style="padding:18px 28px 0;">
          ${infoCard(infoCardRow(T.due, escapeHtml(customer.due_date), { mono: true, isLast: true }))}
        </td></tr>
        <tr><td style="padding:16px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${timelineHtml}</tr></table>
        </td></tr>
        ${customer.notes ? `
        <tr><td style="padding:14px 28px 0;">
          <p style="color:#6B6B75; font-size:13px; line-height:1.6; margin:0;"><em>${escapeHtml(customer.notes)}</em></p>
        </td></tr>` : ""}
        <tr><td style="padding:20px 28px 0;">
          <a href="${calendarLink}" style="display:block; text-align:center; background:#ffffff; color:#6B6B75; text-decoration:none; font-weight:600; font-size:12px; padding:9px 20px; border-radius:9px; border:1px dashed #D0D0D6; font-family:Helvetica,Arial,sans-serif;">${T.calBtn}</a>
        </td></tr>
        ${ownerWaLink ? `
        <tr><td style="padding:8px 28px 0;">
          ${emailButton(T.waBtn, ownerWaLink, "secondary", brandColor)}
        </td></tr>` : ""}
        ${(profile?.bank_name && profile?.bank_account_number) || profile?.qr_code_url ? `
        <tr><td style="padding:20px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FAFAFC; border:1px solid #ECECF0; border-radius:10px;">
            <tr><td style="padding:16px 18px; text-align:center;">
              <p style="color:#9A9AA5; font-size:11px; margin:0 0 8px; text-transform:uppercase; letter-spacing:0.05em; text-align:left;">${T.bankLabel}</p>
              ${profile?.bank_name && profile?.bank_account_number ? `
              <p style="color:#1B1B22; font-size:13px; line-height:1.7; margin:0; text-align:left;">
                ${escapeHtml(profile.bank_name)}${profile.bank_account_holder ? " — " + escapeHtml(profile.bank_account_holder) : ""}<br/>
                <strong style="font-family:'SF Mono',Consolas,monospace; font-size:14px;">${escapeHtml(profile.bank_account_number)}</strong>
              </p>` : ""}
              ${profile?.qr_code_url ? `
              <p style="color:#9A9AA5; font-size:10px; margin:${profile.bank_name ? "14px" : "0"} 0 6px; text-transform:uppercase; letter-spacing:0.05em;">${T.qrLabel}</p>
              <img src="${escapeHtml(profile.qr_code_url)}" alt="QR DuitNow" style="max-width:140px; display:block; margin:0 auto; border-radius:8px;" />
              <p style="color:#B0B0B8; font-size:10px; margin:6px 0 0;">${T.qrNote}</p>` : ""}
            </td></tr>
          </table>
        </td></tr>` : ""}
        ${contactLines.length ? `
        <tr><td style="padding:24px 28px 4px; border-top:1px solid #ECECF0; margin-top:20px;">
          <p style="color:#9A9AA5; font-size:12px; margin:16px 0 6px; text-transform:uppercase; letter-spacing:0.05em;">${T.waBtn}</p>
          <p style="color:#3A3A42; font-size:13px; line-height:1.9; margin:0;">${contactLines.join("<br/>")}</p>
        </td></tr>` : ""}
        <tr><td style="padding:8px 28px 0;">
          <a href="${env.PUBLIC_SITE_URL || "https://eqstudio.link"}/portal.html?token=${customer.portal_token}" style="display:block; text-align:center; color:#B0B0B8; font-size:11px; text-decoration:underline;">${T.viewStatus}</a>
        </td></tr>`;

  const html = emailShell({
    brandColor,
    logoBlock,
    bodyHtml,
    footerText: T.footer(escapeHtml(bizName)),
    iconEmoji: "⏰",
    headerTitle: bizName,
  });

  const pdfBase64 = await generateInvoicePdfBase64(customer, profile);

  try {
    const resendEmailId = await sendEmail(env, {
      to: customer.contact_email,
      replyTo: profile?.contact_email || undefined,
      subject,
      html,
      attachment: { filename: `invois-${customer.name.replace(/[^a-z0-9]/gi, "-")}.pdf`, contentBase64: pdfBase64 },
    });
    await logEmailAttempt(env, { ownerId: customer.owner_id, recipient: customer.contact_email, subject, emailType: "reminder", status: "sent", resendEmailId });
    return resendEmailId;
  } catch (err) {
    await logEmailAttempt(env, { ownerId: customer.owner_id, recipient: customer.contact_email, subject, emailType: "reminder", status: "failed", errorMessage: err.message });
    throw new Error(`Resend failed for customer ${customer.id}: ${err.message}`);
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function runReminderSweep(env, { proOnly = false } = {}) {
  const today = todayISO();

  // 1. Fetch every owner's reminder schedule and business profile (for email branding)
  //    — these are bulk O(1) requests regardless of customer count.
  const settings = await sb(env, "/reminder_settings?select=owner_id,days_before");
  const scheduleByOwner = new Map(settings.map(s => [s.owner_id, s.days_before]));

  const profiles = await sb(env, "/profiles?select=id,business_name,contact_phone,contact_email,business_address,logo_url,brand_color,bank_name,bank_account_number,bank_account_holder,qr_code_url,ssm_number,tier");
  const profileByOwner = new Map(profiles.map(p => [p.id, p]));

  const customers = await sb(env, "/customers?select=*&status=neq.dah_bayar");

  // 2. Work out which customers match today's schedule
  const candidates = [];
  for (const c of customers) {
    // Reminder frequency by tier: Pro owners get checked every 2 hours (this sweep
    // running on both the daily AND frequent triggers), Starter owners only get
    // caught by the once-daily trigger. proOnly=true means "this is the frequent
    // trigger — skip anyone who isn't Pro" so Starter reminders aren't duplicated
    // or double-processed outside their once-daily cadence.
    if (proOnly && profileByOwner.get(c.owner_id)?.tier !== "pro") continue;
    const schedule = scheduleByOwner.get(c.owner_id) || [3, 1, 0];
    const offset = daysBetween(c.due_date, today);
    if (schedule.includes(offset)) candidates.push({ customer: c, offset });
  }

  if (candidates.length === 0) {
    console.log("Reminder sweep: no candidates today");
    return { matched: 0, queued: 0 };
  }

  // 3. Bulk-check which (customer, offset) pairs already have a reminders_log entry.
  //    Chunked "in.()" filter — O(candidates/100) requests instead of one per customer.
  //    This matters once customer counts reach the thousands; a per-customer check here
  //    would itself blow past Workers' per-invocation subrequest limit before we even
  //    get to sending anything.
  const alreadySent = new Set();
  for (const idChunk of chunk(candidates.map(x => x.customer.id), 100)) {
    const logs = await sb(env, `/reminders_log?customer_id=in.(${idChunk.join(",")})&select=customer_id,days_offset`);
    for (const l of logs) alreadySent.add(`${l.customer_id}|${l.days_offset}`);
  }

  const toSend = candidates.filter(x => !alreadySent.has(`${x.customer.id}|${x.offset}`));

  // 4. Process directly (no queue — Queues requires Workers Paid plan, staying on
  //    Free for now while volume is small). Fine at small-to-moderate scale; revisit
  //    a queue-based fan-out if daily volume grows into the hundreds (Workers caps
  //    subrequests per invocation: 50 on Free, 1000 on Paid).
  let sent = 0, failed = 0;
  for (const x of toSend) {
    try {
      await processReminderMessage(env, { customer: x.customer, offset: x.offset, profile: profileByOwner.get(x.customer.owner_id) || null });
      sent++;
    } catch (err) {
      console.error(`Reminder failed for customer ${x.customer.id}: ${err.message}`);
      failed++;
    }
  }

  console.log(`Reminder sweep done: matched=${candidates.length} alreadySent=${candidates.length - toSend.length} sent=${sent} failed=${failed}`);
  return { matched: candidates.length, sent, failed };
}

async function processReminderMessage(env, msg) {
  const { customer: c, offset, profile } = msg;

  const resendEmailId = await sendReminderEmail(env, c, offset, profile);

  await sb(env, "/reminders_log", {
    method: "POST",
    prefer: "return=minimal",
    body: JSON.stringify({ customer_id: c.id, owner_id: c.owner_id, days_offset: offset, resend_email_id: resendEmailId }),
  });

  if (c.status === "belum_bayar") {
    await sb(env, `/customers?id=eq.${c.id}`, {
      method: "PATCH",
      prefer: "return=minimal",
      body: JSON.stringify({ status: "reminder_dihantar" }),
    });
  }
}

async function runSingleCustomer(env, customerId) {
  const customers = await sb(env, `/customers?id=eq.${customerId}&select=*`);
  const c = customers[0];
  if (!c) return { sent: false, reason: "not_found" };
  if (c.status === "dah_bayar") return { sent: false, reason: "already_paid" };

  const today = todayISO();
  const offset = daysBetween(c.due_date, today);

  const settings = await sb(env, `/reminder_settings?owner_id=eq.${c.owner_id}&select=days_before`);
  const schedule = settings[0]?.days_before || [3, 1, 0];
  if (!schedule.includes(offset)) return { sent: false, reason: "not_in_schedule", offset };

  const existing = await sb(env, `/reminders_log?customer_id=eq.${c.id}&days_offset=eq.${offset}&select=id`);
  if (existing.length > 0) return { sent: false, reason: "already_sent", offset };

  const profiles = await sb(env, `/profiles?id=eq.${c.owner_id}&select=business_name,contact_phone,contact_email,business_address,logo_url,brand_color,bank_name,bank_account_number,bank_account_holder,qr_code_url`);
  const profile = profiles[0] || null;

  try {
    await processReminderMessage(env, { customer: c, offset, profile });
    return { sent: true, offset };
  } catch (err) {
    console.error(`Instant reminder failed for customer ${c.id}: ${err.message}`);
    return { sent: false, reason: "error", error: err.message };
  }
}

async function getUserEmail(env, ownerId) {
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${ownerId}`, {
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.email || null;
}

const PLAN_PRICING = {
  monthly: { amountCents: "1900", amountRM: 19.0, label: "Langganan bulanan eqstudio.link", days: 30 },
  yearly: { amountCents: "19000", amountRM: 190.0, label: "Langganan tahunan eqstudio.link (2 bulan percuma)", days: 365 },
};

function paymentRefCode(ownerId) {
  return `EQ-${ownerId.slice(0, 6).toUpperCase()}`;
}

async function recordPendingManualBill(env, ownerId, plan) {
  const pricing = PLAN_PRICING[plan] || PLAN_PRICING.monthly;
  await sb(env, "/bills", {
    method: "POST",
    prefer: "return=minimal",
    body: JSON.stringify({ owner_id: ownerId, payment_gateway: "manual_bank_transfer", amount: pricing.amountRM, status: "pending" }),
  });
}

async function sendBillingReminderEmail(env, ownerId, email, daysLeft, plan, profile) {
  const pricing = PLAN_PRICING[plan] || PLAN_PRICING.monthly;
  const bizName = profile?.business_name?.trim() || "eqstudio.link";
  const brandColor = profile?.brand_color || "#E8834E";
  const site = env.PUBLIC_SITE_URL || "https://eqstudio.link";
  const ref = paymentRefCode(ownerId);
  const subject = daysLeft > 0
    ? `Langganan eqstudio.link tamat dalam ${daysLeft} hari — sila bayar`
    : `Langganan eqstudio.link telah tamat — sila bayar untuk sambung akses`;

  const daysLeftBadgeTone = daysLeft > 3 ? "purple" : daysLeft > 0 ? "orange" : "red";
  const daysLeftBadgeLabel = daysLeft > 0 ? `${daysLeft} hari lagi` : "Tamat tempoh";

  const bodyHtml = `
        <tr><td style="padding:26px 28px 8px; text-align:center;">
          <p style="color:#3A3A42; font-size:14px; line-height:1.6; margin:0 0 12px;">
            ${daysLeft > 0 ? `Langganan anda akan tamat dalam <strong>${daysLeft} hari</strong>.` : "Langganan anda telah <strong>tamat</strong>."}
          </p>
          <div style="margin-bottom:14px;">${statusBadge(daysLeftBadgeLabel, daysLeftBadgeTone)}</div>
          <div style="font-size:11px; color:#9A9AA5; text-transform:uppercase; letter-spacing:0.06em; margin:10px 0 4px;">Jumlah Perlu Dibayar</div>
          <div style="font-size:38px; font-weight:800; color:#1B1B22; font-family:'SF Mono',Consolas,monospace; letter-spacing:-0.02em;">RM ${pricing.amountRM.toFixed(2)}</div>
          <p style="color:#6B6B75; font-size:12px; margin:6px 0 0;">Pelan ${plan === "yearly" ? "tahunan" : "bulanan"}</p>
        </td></tr>
        <tr><td style="padding:20px 28px 0; text-align:center;">
          <img src="${site}/assets/payment/duitnow-qr.jpeg" alt="QR DuitNow eqstudio.link" style="max-width:170px; width:100%; border-radius:10px;" />
        </td></tr>
        <tr><td style="padding:16px 28px 0;">
          ${infoCard(
            infoCardRow("Akaun (GXBank)", "8188-018660-6", { mono: true }) +
            infoCardRow("Jumlah", `RM ${pricing.amountRM.toFixed(2)}`, { mono: true }) +
            infoCardRow("Reference", ref, { mono: true, isLast: true })
          )}
        </td></tr>
        <tr><td style="padding:20px 28px 28px;">
          ${emailButton("Pergi ke Billing", `${site}/billing.html`, "primary", brandColor)}
        </td></tr>`;

  const html = emailShell({
    brandColor,
    logoBlock: buildLogoBlock(bizName, profile?.logo_url),
    bodyHtml,
    footerText: "eqstudio.link — automasi reminder bayaran untuk perniagaan anda",
    iconEmoji: "💳",
    headerTitle: "Peringatan Langganan",
  });

  try {
    await sendEmail(env, { to: email, subject, html });
    await logEmailAttempt(env, { ownerId, recipient: email, subject, emailType: "billing_reminder", status: "sent" });
  } catch (err) {
    await logEmailAttempt(env, { ownerId, recipient: email, subject, emailType: "billing_reminder", status: "failed", errorMessage: err.message });
    throw new Error(`Resend billing email failed: ${err.message}`);
  }
}

async function runBillingSweep(env) {
  const now = new Date();
  let billed = 0, pastDue = 0, skipped = 0, failed = 0;

  // 1. Mark anyone whose subscription has already lapsed as past_due
  const lapsed = await sb(env, `/profiles?subscription_status=neq.past_due&subscription_end_date=lt.${now.toISOString()}&select=id`);
  for (const p of lapsed) {
    await sb(env, `/profiles?id=eq.${p.id}`, {
      method: "PATCH",
      prefer: "return=minimal",
      body: JSON.stringify({ subscription_status: "past_due" }),
    });
    pastDue++;
  }

  // 2. For subscriptions ending within 3 days, generate a bill + email (once per cycle)
  const soon = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
  const upcoming = await sb(
    env,
    `/profiles?subscription_status=neq.past_due&subscription_end_date=lte.${soon.toISOString()}&select=id,subscription_end_date,subscription_plan`
  );

  for (const p of upcoming) {
    const existing = await sb(env, `/bills?owner_id=eq.${p.id}&status=eq.pending&order=created_at.desc&limit=1`);
    if (existing.length > 0) {
      const ageMs = now - new Date(existing[0].created_at);
      if (ageMs < 20 * 24 * 60 * 60 * 1000) { skipped++; continue; } // already has a live bill this cycle
    }

    try {
      const email = await getUserEmail(env, p.id);
      if (!email) { skipped++; continue; }
      const plan = p.subscription_plan || "monthly";
      await recordPendingManualBill(env, p.id, plan);
      const daysLeft = Math.ceil((new Date(p.subscription_end_date) - now) / (1000 * 60 * 60 * 24));
      const profRes = await sb(env, `/profiles?id=eq.${p.id}&select=business_name,brand_color,logo_url`);
      await sendBillingReminderEmail(env, p.id, email, daysLeft, plan, profRes[0]);
      billed++;
    } catch (err) {
      console.error(err.message);
      failed++;
    }
  }

  console.log(`Billing sweep done: billed=${billed} pastDue=${pastDue} skipped=${skipped} failed=${failed}`);
  return { billed, pastDue, skipped, failed };
}

async function runRecurringSweep(env) {
  const done = await sb(env, "/customers?is_recurring=eq.true&status=eq.dah_bayar&next_generated=eq.false&select=*");
  let regenerated = 0;

  for (const c of done) {
    const nextDue = new Date(c.due_date + "T00:00:00Z");
    nextDue.setUTCDate(nextDue.getUTCDate() + (c.recurring_days || 30));

    await sb(env, "/customers", {
      method: "POST",
      prefer: "return=minimal",
      body: JSON.stringify({
        owner_id: c.owner_id,
        name: c.name,
        contact_email: c.contact_email,
        contact_phone: c.contact_phone,
        amount: c.amount,
        due_date: nextDue.toISOString().slice(0, 10),
        notes: c.notes,
        is_recurring: true,
        recurring_days: c.recurring_days,
        status: "belum_bayar",
      }),
    });

    await sb(env, `/customers?id=eq.${c.id}`, {
      method: "PATCH",
      prefer: "return=minimal",
      body: JSON.stringify({ next_generated: true }),
    });
    regenerated++;
  }

  console.log(`Recurring sweep done: regenerated=${regenerated}`);
  return { regenerated };
}

async function sendDigestEmail(env, ownerId, ownerEmail, stats, profile) {
  const subject = "Ringkasan Harian — eqstudio.link";
  const bizName = profile?.business_name?.trim() || "eqstudio.link";
  const brandColor = profile?.brand_color || "#E8834E";
  const site = env.PUBLIC_SITE_URL || "https://eqstudio.link";

  const statCard = (num, label, color) => `
    <td style="width:33%; text-align:center; padding:14px 4px; background:#FAFAFC; border:1px solid #ECECF0; border-radius:10px;">
      <div style="font-family:'SF Mono',Consolas,monospace; font-size:22px; font-weight:800; color:${color};">${num}</div>
      <div style="font-size:10px; color:#6B6B75; margin-top:2px;">${label}</div>
    </td>`;

  const bodyHtml = `
        <tr><td style="padding:26px 28px 4px;">
          <p style="color:#3A3A42; font-size:14px; line-height:1.6; margin:0 0 16px; text-align:center;">Ringkasan hari ini untuk perniagaan anda:</p>
        </td></tr>
        <tr><td style="padding:0 28px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="8">
            <tr>
              ${statCard(stats.due, "Due Hari Ini", "#B45309")}
              ${statCard(stats.reminded, "Reminder Dihantar", "#15803D")}
              ${statCard(stats.overdue, "Tertunggak", "#DC2626")}
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:22px 28px 28px;">
          ${emailButton("Semak Dashboard →", `${site}/dashboard.html`, "primary", brandColor)}
        </td></tr>`;

  const html = emailShell({
    brandColor,
    logoBlock: buildLogoBlock(bizName, profile?.logo_url),
    bodyHtml,
    footerText: "Ringkasan automatik ini dihantar sekali sehari — eqstudio.link",
    iconEmoji: "📊",
    headerTitle: "Ringkasan Harian",
  });

  try {
    await sendEmail(env, { to: ownerEmail, subject, html });
    await logEmailAttempt(env, { ownerId, recipient: ownerEmail, subject, emailType: "digest", status: "sent" });
  } catch (err) {
    await logEmailAttempt(env, { ownerId, recipient: ownerEmail, subject, emailType: "digest", status: "failed", errorMessage: err.message });
    throw new Error(`Resend digest email failed: ${err.message}`);
  }
}

async function runDigestSweep(env) {
  const today = todayISO();
  const now = new Date();
  const customers = await sb(env, "/customers?select=owner_id,due_date,status");
  const byOwner = new Map();

  for (const c of customers) {
    if (c.status === "dah_bayar") continue;
    if (!byOwner.has(c.owner_id)) byOwner.set(c.owner_id, { due: 0, reminded: 0, overdue: 0 });
    const stats = byOwner.get(c.owner_id);
    if (c.due_date === today) stats.due++;
    if (c.status === "reminder_dihantar") stats.reminded++;
    if (c.due_date < today) stats.overdue++;
  }

  // Digest cadence by tier: Pro gets a weekly summary, Starter gets monthly.
  // This applies during trial too (whichever tier they're trialing), which
  // also solves the "digest felt too frequent during trial" concern, since
  // nobody gets it daily any more regardless of trial/paid status.
  const CADENCE_DAYS = { pro: 7, starter: 30 };
  const profiles = await sb(env, "/profiles?select=id,tier,last_digest_sent_at");
  const profileByOwner = new Map(profiles.map(p => [p.id, p]));

  let sent = 0, failed = 0, skippedNotDue = 0;
  for (const [ownerId, stats] of byOwner.entries()) {
    if (stats.due === 0 && stats.reminded === 0 && stats.overdue === 0) continue;

    const ownerProfile = profileByOwner.get(ownerId);
    const cadenceDays = CADENCE_DAYS[ownerProfile?.tier] || CADENCE_DAYS.starter;
    const lastSent = ownerProfile?.last_digest_sent_at ? new Date(ownerProfile.last_digest_sent_at) : null;
    const daysSinceLast = lastSent ? (now - lastSent) / (24 * 60 * 60 * 1000) : Infinity;
    if (daysSinceLast < cadenceDays) { skippedNotDue++; continue; }

    try {
      const email = await getUserEmail(env, ownerId);
      if (!email) continue;
      const profRes = await sb(env, `/profiles?id=eq.${ownerId}&select=business_name,brand_color,logo_url`);
      await sendDigestEmail(env, ownerId, email, stats, profRes[0]);
      await sb(env, `/profiles?id=eq.${ownerId}`, { method: "PATCH", prefer: "return=minimal", body: JSON.stringify({ last_digest_sent_at: now.toISOString() }) });
      sent++;
    } catch (err) {
      console.error(err.message);
      failed++;
    }
  }

  console.log(`Digest sweep done: sent=${sent} failed=${failed} skipped_not_due=${skippedNotDue}`);
  return { sent, failed };
}

// ── Appointment-day reminder ("your appointment is tomorrow") — separate from
// the deposit payment reminder, which is about money, not about showing up. ──
async function runAppointmentReminderSweep(env) {
  const now = new Date();
  const myNow = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const tomorrowStart = new Date(Date.UTC(myNow.getUTCFullYear(), myNow.getUTCMonth(), myNow.getUTCDate() + 1) - 8 * 60 * 60 * 1000);
  const tomorrowEnd = new Date(tomorrowStart.getTime() + 24 * 60 * 60 * 1000);

  const bookings = await sb(
    env,
    `/bookings?status=eq.confirmed&appointment_reminder_sent_at=is.null&slot_datetime=gte.${tomorrowStart.toISOString()}&slot_datetime=lt.${tomorrowEnd.toISOString()}&select=*`
  );

  let sent = 0, failed = 0;
  for (const b of bookings) {
    try {
      const profiles = await sb(env, `/profiles?id=eq.${b.owner_id}&select=business_name,brand_color,logo_url`);
      const profile = profiles[0] || {};
      const bizName = profile.business_name?.trim() || "eqstudio.link";
      const brandColor = profile.brand_color || "#E8834E";

      let lang = "ms";
      if (b.customer_id) {
        const customers = await sb(env, `/customers?id=eq.${b.customer_id}&select=preferred_language`);
        if (customers[0]?.preferred_language) lang = customers[0].preferred_language;
      }
      const T = t(lang);

      const slotDate = new Date(b.slot_datetime);
      const myParts = new Date(slotDate.getTime() + 8 * 60 * 60 * 1000);
      const timeLabel = `${String(myParts.getUTCHours()).padStart(2, "0")}:${String(myParts.getUTCMinutes()).padStart(2, "0")}`;

      const bodyHtml = `
        <tr><td style="padding:26px 28px 8px; text-align:center;">
          <p style="color:#3A3A42; font-size:14px; margin:0 0 4px;">${T.apptGreeting(escapeHtml(b.customer_name))}</p>
          <p style="color:#3A3A42; font-size:14px; line-height:1.6; margin:0 0 16px;">${T.apptBody(escapeHtml(bizName))}</p>
        </td></tr>
        <tr><td style="padding:0 28px;">
          ${infoCard(infoCardRow("Waktu Temu Janji", timeLabel, { mono: true, isLast: true }))}
        </td></tr>
        <tr><td style="padding:16px 28px 28px; text-align:center;">
          <p style="color:#9A9AA5; font-size:12px; margin:0;">${T.apptFooter}</p>
        </td></tr>`;

      const html = emailShell({
        brandColor, logoBlock: buildLogoBlock(bizName, profile.logo_url), bodyHtml, footerText: T.footer(escapeHtml(bizName)),
        iconEmoji: "📅", headerTitle: T.apptSubject(bizName),
      });
      const subject = T.apptSubject(bizName);

      await sendEmail(env, { to: b.customer_email, subject, html });
      await logEmailAttempt(env, { ownerId: b.owner_id, recipient: b.customer_email, subject, emailType: "appointment_reminder", status: "sent" });

      await sb(env, `/bookings?id=eq.${b.id}`, {
        method: "PATCH",
        prefer: "return=minimal",
        body: JSON.stringify({ appointment_reminder_sent_at: new Date().toISOString() }),
      });
      sent++;
    } catch (err) {
      console.error(`Appointment reminder failed for booking ${b.id}: ${err.message}`);
      await logEmailAttempt(env, { ownerId: b.owner_id, recipient: b.customer_email, subject: null, emailType: "appointment_reminder", status: "failed", errorMessage: err.message });
      failed++;
    }
  }

  console.log(`Appointment reminder sweep done: matched=${bookings.length} sent=${sent} failed=${failed}`);
  return { matched: bookings.length, sent, failed };
}

// Wraps a sweep so a thrown error doesn't just vanish into Cloudflare's logs unseen —
// emails the founder so a genuine failure (e.g. Supabase blip) doesn't silently mean
// zero reminders went out that day with nobody noticing.
async function safeRun(sweepName, fn, env, opts) {
  try {
    await fn(env, opts);
    try {
      await sb(env, "/cron_runs", { method: "POST", body: JSON.stringify({ sweep_name: sweepName, status: "success" }) });
    } catch { /* logging itself is best-effort */ }
  } catch (err) {
    console.error(`${sweepName} sweep failed:`, err);
    try {
      await sb(env, "/cron_runs", { method: "POST", body: JSON.stringify({ sweep_name: sweepName, status: "failed", error_message: String(err.message || err).slice(0, 500) }) });
    } catch { /* logging itself is best-effort */ }
    try {
      if (env.RESEND_API_KEY && env.FOUNDER_NOTIFY_EMAIL) {
        await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: env.RESEND_FROM_EMAIL,
            to: env.FOUNDER_NOTIFY_EMAIL,
            subject: `⚠️ eqstudio.link — Sweep "${sweepName}" Gagal`,
            html: `<p>Sweep <strong>${escapeHtml(sweepName)}</strong> gagal jalan pada ${new Date().toISOString()}.</p><p>Ralat: ${escapeHtml(String(err.message || err).slice(0, 500))}</p><p>Sila semak Cloudflare Worker logs untuk detail penuh.</p>`,
          }),
        });
      }
    } catch { /* alerting itself is best-effort — must never mask the original failure */ }
  }
}

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === "0 1 * * *") {
      // Once-daily full sweep
      ctx.waitUntil(safeRun("Reminders", runReminderSweep, env));
      ctx.waitUntil(safeRun("Billing", runBillingSweep, env));
      ctx.waitUntil(safeRun("Recurring", runRecurringSweep, env));
      ctx.waitUntil(safeRun("Digest", runDigestSweep, env));
      ctx.waitUntil(safeRun("Appointment Reminder", runAppointmentReminderSweep, env));
    } else {
      // Frequent trigger (every 2 hours) — Pro-tier reminders only. Starter owners
      // are covered once daily by the full sweep above; this is the Pro-exclusive
      // faster-cadence benefit agreed with the founder.
      ctx.waitUntil(safeRun("Reminders (frequent)", runReminderSweep, env, { proOnly: true }));
    }
  },
  // Manual trigger for testing: visit the Worker URL with ?key=<a secret you set>
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.searchParams.get("key") !== env.MANUAL_TRIGGER_KEY) {
      return new Response("Not found", { status: 404 });
    }
    const mode = url.searchParams.get("run") || "reminders";

    if (mode === "single") {
      const customerId = url.searchParams.get("customer_id");
      if (!customerId) return new Response(JSON.stringify({ error: "customer_id required" }), { status: 400, headers: { "content-type": "application/json" } });
      const result = await runSingleCustomer(env, customerId);
      return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
    }

    const runners = { reminders: runReminderSweep, billing: runBillingSweep, recurring: runRecurringSweep, digest: runDigestSweep, appointment: runAppointmentReminderSweep };
    const result = await (runners[mode] || runReminderSweep)(env);
    return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
  },
};
