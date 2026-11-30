// Cloudflare Pages Function — GET /api/invoice-pdf?customer_id=<id>
// Owner-triggered on-demand invoice PDF (same layout as the one attached to reminder emails).
// Required Pages environment variables/secrets: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

async function getUserFromToken(env, accessToken) {
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  return res.json();
}

async function sbAdmin(env, path) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${path} failed: ${res.status}`);
  return res.json();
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
  // Strip characters outside WinAnsi / ASCII range to prevent WinAnsi encode error in standard PDF fonts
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

async function buildInvoicePdf(customer, profile) {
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

  return doc.save();
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const customerId = url.searchParams.get("customer_id");
  const token = url.searchParams.get("token"); // access token passed as query param since this is a direct download link

  if (!customerId || !token) return new Response("Missing params", { status: 400 });

  try {
    const user = await getUserFromToken(env, token);
    if (!user?.id) return new Response("Unauthorized", { status: 401 });

    const customers = await sbAdmin(env, `/customers?id=eq.${customerId}&owner_id=eq.${user.id}&select=*`);
    const customer = customers[0];
    if (!customer) return new Response("Not found", { status: 404 });

    const profiles = await sbAdmin(env, `/profiles?id=eq.${user.id}&select=*`);
    const profile = profiles[0] || {};

    const pdfBytes = await buildInvoicePdf(customer, profile);

    return new Response(pdfBytes, {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="invois-${(customer.name || "customer").replace(/[^a-z0-9]/gi, "-")}.pdf"`,
      },
    });
  } catch (err) {
    return new Response(`Ralat pelayan: ${err.message}`, { status: 500 });
  }
}
