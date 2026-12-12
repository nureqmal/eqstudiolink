// Cloudflare Pages Function — GET /api/partner-stats
// Two modes:
//   1) Admin link signer: GET /api/partner-stats?sign=1&code=<ref>  (Header: x-admin-key)
//      Returns signed private dashboard URL for the partner.
//   2) Partner live dashboard data: GET /api/partner-stats?code=<ref>&k=<hmac16>
//      Returns PDPA-safe live referral stats, tier progress, and masked referral list.
// Required Pages env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_DASHBOARD_KEY

function sanitizeCode(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
}

async function computePartnerToken(code, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(secret || "eqstudio-partner-fallback")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("partner:" + code));
  const bytes = new Uint8Array(sig);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex; // 16 hex chars (64-bit HMAC)
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function maskEmail(email) {
  if (!email || !email.includes("@")) return "—";
  const [local, domain] = email.split("@");
  if (!local) return "—";
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

async function sbAdmin(env, path) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!res.ok) throw new Error(`Supabase ${path} failed: ${res.status}`);
  return res.json();
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const code = sanitizeCode(url.searchParams.get("code") || url.searchParams.get("ref"));
  const signMode = url.searchParams.get("sign") === "1";

  if (!code) return json({ error: "Kod perujuk tidak sah." }, 400);

  const hmacSecret = env.ADMIN_DASHBOARD_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  if (!hmacSecret) return json({ error: "Konfigurasi pelayan tidak lengkap." }, 500);

  const expectedToken = await computePartnerToken(code, hmacSecret);

  // Mode 1: Admin requests a signed private partner dashboard link
  if (signMode) {
    const adminKey = request.headers.get("x-admin-key");
    if (!adminKey || adminKey !== env.ADMIN_DASHBOARD_KEY) {
      return json({ error: "Unauthorized" }, 401);
    }
    const origin = url.origin;
    return json({
      code,
      token: expectedToken,
      dashboard_url: `${origin}/rakan.html?code=${encodeURIComponent(code)}&k=${expectedToken}`,
      ref_kenali_url: `${origin}/kenali?ref=${encodeURIComponent(code)}`,
      ref_home_url: `${origin}/?ref=${encodeURIComponent(code)}`,
    });
  }

  // Mode 2: Partner loads their private live dashboard
  const providedToken = String(url.searchParams.get("k") || "").trim().toLowerCase();
  if (!providedToken || !constantTimeEqual(providedToken, expectedToken)) {
    return json({ error: "Pautan dashboard rakan tidak sah atau telah luput. Sila minta pautan rasmi daripada admin." }, 403);
  }

  try {
    const [profiles, bookingLinks, authUsersRes] = await Promise.all([
      sbAdmin(env, "/profiles?select=*"),
      sbAdmin(env, "/booking_links?select=owner_id,slug"),
      fetch(`${env.SUPABASE_URL}/auth/v1/admin/users?per_page=1000`, {
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
      }).then(r => r.json()),
    ]);

    const emailById = new Map((authUsersRes.users || []).map(u => [u.id, u.email]));
    const metaById = new Map((authUsersRes.users || []).map(u => [u.id, u.user_metadata || {}]));
    const slugsByOwner = new Map();
    for (const l of bookingLinks) {
      if (!l.slug) continue;
      if (!slugsByOwner.has(l.owner_id)) slugsByOwner.set(l.owner_id, []);
      slugsByOwner.get(l.owner_id).push(l.slug);
    }

    const referredProfiles = profiles.filter(p => {
      const meta = metaById.get(p.id) || {};
      const ref = sanitizeCode(p.referred_by || meta.referred_by);
      return ref === code;
    });

    let activeCount = 0;
    let paidLite = 0;
    let paidPro = 0;

    const rawItems = referredProfiles.map(p => {
      const biz = (p.business_name || "").trim();
      const hasSlug = (slugsByOwner.get(p.id) || []).length > 0;
      const isActive = !!biz && hasSlug;
      if (isActive) activeCount++;

      const tier = p.tier || "free";
      const isPaidActive = p.subscription_status === "active" && (tier === "lite" || tier === "pro");
      if (isPaidActive && tier === "pro") paidPro++;
      else if (isPaidActive && tier === "lite") paidLite++;

      return {
        business_name: biz || "Perniagaan Baharu (Belum Setup)",
        masked_email: maskEmail(emailById.get(p.id)),
        created_at: p.created_at,
        is_active: isActive,
        tier: isPaidActive ? tier : "free",
        is_paid: isPaidActive,
        plan_price_rm: isPaidActive ? (tier === "pro" ? 59 : 39) : 0,
      };
    }).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

    const rate = activeCount >= 25 ? 0.40 : activeCount >= 10 ? 0.35 : 0.30;
    const tierName = activeCount >= 25
      ? "Founding Partner (40%)"
      : activeCount >= 10
        ? "Rakan Aktif (35% + Studio Pro Percuma)"
        : "Rakan Permulaan (30%)";
    const nextTarget = activeCount >= 25 ? null : activeCount >= 10 ? 25 : 10;

    const referrals = rawItems.map(item => ({
      ...item,
      monthly_commission_rm: Number((item.plan_price_rm * rate).toFixed(2)),
    }));

    const monthlyCommissionRm = Number((((paidLite * 39) + (paidPro * 59)) * rate).toFixed(2));

    return json({
      code,
      tier_name: tierName,
      commission_rate: rate,
      commission_pct: Math.round(rate * 100),
      total_signups: referrals.length,
      active_users: activeCount,
      paid_lite: paidLite,
      paid_pro: paidPro,
      paid_total: paidLite + paidPro,
      monthly_commission_rm: monthlyCommissionRm,
      next_tier_target: nextTarget,
      remaining_to_next_tier: nextTarget ? Math.max(0, nextTarget - activeCount) : 0,
      pro_free_unlocked: activeCount >= 10,
      referrals,
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    return json({ error: "Ralat pelayan: " + err.message }, 500);
  }
}
