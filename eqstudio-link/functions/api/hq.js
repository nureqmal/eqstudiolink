// Cloudflare Pages Function — /api/hq
// Private Growth HQ backend for eqstudio.link/hq (Eqmal, Marwan, Hafiz).
// Handles:
//  - Individual username + salted SHA-256 password login & HMAC-SHA256 session tokens
//  - Real-time Sprint Scoreboard pulling live referral stats from public.profiles
//  - Shared Outreach CRM with duplicate-studio detection
//  - Dynamic Marketing Material uploads via Supabase Signed Upload URLs (hq-materials bucket)
//  - Voice of Market feedback log & Daily Scorecard habits
//  - Account password change & Founder sprint/reset controls
// Required Pages env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ADMIN_DASHBOARD_KEY

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

function normalizeName(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function sanitizeUsername(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
}

function safeFilename(name) {
  const base = String(name || "file")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 80);
  return base || "material";
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return toHex(digest);
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getSecret(env) {
  return env.ADMIN_DASHBOARD_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "eqstudio-hq-fallback";
}

async function issueSessionToken(username, role, env) {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 30; // 30 days
  const payload = `${username}|${role}|${exp}`;
  const sig = await hmacHex(getSecret(env), "hq-session:" + payload);
  return btoa(payload) + "." + sig;
}

async function verifySessionToken(token, env) {
  if (!token || !token.includes(".")) return null;
  const [b64, sig] = token.split(".");
  if (!b64 || !sig) return null;
  let payload = "";
  try {
    payload = atob(b64);
  } catch {
    return null;
  }
  const parts = payload.split("|");
  if (parts.length !== 3) return null;
  const [username, role, expStr] = parts;
  const exp = Number(expStr);
  if (!username || !exp || Date.now() > exp) return null;
  const expected = await hmacHex(getSecret(env), "hq-session:" + payload);
  if (!constantTimeEqual(sig, expected)) return null;
  return { username, role };
}

async function sbRest(env, path, options = {}) {
  const headers = {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    ...(options.headers || {}),
  };
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body ? (typeof options.body === "string" ? options.body : JSON.stringify(options.body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `Supabase error ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function todayMY() {
  // Malaysia UTC+8 date string YYYY-MM-DD
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function publicMember(m) {
  return {
    username: m.username,
    display_name: m.display_name,
    role: m.role,
    cluster_name: m.cluster_name,
    ref_code: m.ref_code,
    rakan_dashboard_url: m.rakan_dashboard_url,
    must_change_password: !!m.must_change_password,
    daily_outreach_target: m.daily_outreach_target || 6,
    weekly_content_target: m.weekly_content_target || 3,
  };
}

async function computeLiveReferralStats(env, members) {
  const [profiles, bookingLinks, authUsersRes] = await Promise.all([
    sbRest(env, "/profiles?select=*"),
    sbRest(env, "/booking_links?select=owner_id,slug"),
    fetch(`${env.SUPABASE_URL}/auth/v1/admin/users?per_page=1000`, {
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
    }).then((r) => r.json()).catch(() => ({ users: [] })),
  ]);

  const metaById = new Map(((authUsersRes && authUsersRes.users) || []).map((u) => [u.id, u.user_metadata || {}]));
  const activeOwnerIds = new Set((bookingLinks || []).filter((b) => b.slug).map((b) => b.owner_id));
  const byCode = {};
  for (const m of members) {
    if (m.ref_code) {
      byCode[m.ref_code] = { total_signups: 0, active_users: 0, paid_users: 0 };
    }
  }

  let teamTotalSignups = 0;
  let teamActiveUsers = 0;
  let teamPaidUsers = 0;

  for (const p of profiles || []) {
    const meta = metaById.get(p.id) || {};
    const code = sanitizeUsername(p.referred_by || meta.referred_by);
    if (!code || !byCode[code]) continue;
    const biz = String(p.business_name || "").trim();
    const isActive = Boolean(biz && activeOwnerIds.has(p.id));
    const tier = p.tier || "free";
    const isPaid = p.subscription_status === "active" && (tier === "pro" || tier === "lite");
    byCode[code].total_signups += 1;
    if (isActive) byCode[code].active_users += 1;
    if (isPaid) byCode[code].paid_users += 1;
    teamTotalSignups += 1;
    if (isActive) teamActiveUsers += 1;
    if (isPaid) teamPaidUsers += 1;
  }

  return {
    by_code: byCode,
    team_total_signups: teamTotalSignups,
    team_active_users: teamActiveUsers,
    team_paid_users: teamPaidUsers,
  };
}

async function requireAuth(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const sess = await verifySessionToken(token, env);
  if (!sess) return null;
  const rows = await sbRest(env, `/hq_members?username=eq.${encodeURIComponent(sess.username)}&limit=1`);
  if (!rows || !rows.length) return null;
  return rows[0];
}

export async function onRequest(context) {
  const { request, env } = context;

  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ error: "Konfigurasi pelayan Supabase belum lengkap." }, 500);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  try {
    // GET /api/hq?action=bootstrap
    if (request.method === "GET") {
      const me = await requireAuth(request, env);
      if (!me) return json({ error: "Sesi tamat atau tidak sah. Sila log masuk semula." }, 401);

      const today = todayMY();
      const [members, settingsRows, outreach, materials, feedback, dailyLogs] = await Promise.all([
        sbRest(env, "/hq_members?select=*&order=created_at.asc"),
        sbRest(env, "/hq_settings?id=eq.sprint_current&limit=1"),
        sbRest(env, "/hq_outreach?select=*&order=updated_at.desc&limit=300"),
        sbRest(env, "/hq_materials?select=*&order=created_at.desc&limit=200"),
        sbRest(env, "/hq_feedback?select=*&order=created_at.desc&limit=150"),
        sbRest(env, `/hq_daily_logs?log_date=eq.${today}`),
      ]);

      const refStats = await computeLiveReferralStats(env, members || []);
      const sprint = (settingsRows && settingsRows[0]) || {
        id: "sprint_current",
        sprint_title: "Sprint 1 — 7 Hari Pertama",
        target_signups: 10,
        sprint_start: today,
        sprint_end: today,
        announcement: "",
      };

      return json({
        me: publicMember(me),
        today,
        members: (members || []).map(publicMember),
        sprint,
        ref_stats: refStats,
        outreach: outreach || [],
        materials: materials || [],
        feedback: feedback || [],
        daily_logs: dailyLogs || [],
      });
    }

    if (request.method !== "POST") {
      return json({ error: "Kaedah HTTP tidak disokong." }, 405);
    }

    const body = await request.json().catch(() => ({}));
    const action = String(body.action || "");

    // ── PUBLIC ACTION: LOGIN ──
    if (action === "login") {
      const username = sanitizeUsername(body.username);
      const password = String(body.password || "");
      if (!username || !password) {
        return json({ error: "Sila masukkan username dan kata laluan." }, 400);
      }

      const rows = await sbRest(env, `/hq_members?username=eq.${encodeURIComponent(username)}&limit=1`);
      if (!rows || !rows.length) {
        return json({ error: "Username atau kata laluan tidak tepat." }, 401);
      }

      const member = rows[0];
      const computed = await sha256Hex(`${member.password_salt}:${password}`);
      if (!constantTimeEqual(computed, member.password_hash)) {
        return json({ error: "Username atau kata laluan tidak tepat." }, 401);
      }

      const token = await issueSessionToken(member.username, member.role, env);
      return json({ token, me: publicMember(member) });
    }

    // ── ALL OTHER ACTIONS REQUIRE AUTH ──
    const me = await requireAuth(request, env);
    if (!me) return json({ error: "Sesi tamat atau tidak sah. Sila log masuk semula." }, 401);

    // 1. Change Own Password
    if (action === "change_password") {
      const currentPw = String(body.current_password || "");
      const newPw = String(body.new_password || "");
      if (newPw.length < 6) return json({ error: "Kata laluan baharu mesti sekurang-kurangnya 6 aksara." }, 400);

      const curHash = await sha256Hex(`${me.password_salt}:${currentPw}`);
      if (!constantTimeEqual(curHash, me.password_hash)) {
        return json({ error: "Kata laluan semasa tidak tepat." }, 400);
      }

      const randBytes = new Uint8Array(8);
      crypto.getRandomValues(randBytes);
      const newSalt = `${me.username}-${toHex(randBytes)}`;
      const newHash = await sha256Hex(`${newSalt}:${newPw}`);

      await sbRest(env, `/hq_members?username=eq.${encodeURIComponent(me.username)}`, {
        method: "PATCH",
        body: { password_salt: newSalt, password_hash: newHash, must_change_password: false },
      });

      return json({ ok: true });
    }

    // 2. Founder Reset Member Password
    if (action === "founder_reset_password") {
      if (me.role !== "founder") return json({ error: "Hanya Founder dibenarkan." }, 403);
      const targetUser = sanitizeUsername(body.target_username);
      const newPw = String(body.new_password || "");
      if (!targetUser || newPw.length < 6) return json({ error: "Maklumat reset tidak lengkap (min 6 aksara)." }, 400);

      const randBytes = new Uint8Array(8);
      crypto.getRandomValues(randBytes);
      const newSalt = `${targetUser}-${toHex(randBytes)}`;
      const newHash = await sha256Hex(`${newSalt}:${newPw}`);

      await sbRest(env, `/hq_members?username=eq.${encodeURIComponent(targetUser)}`, {
        method: "PATCH",
        body: { password_salt: newSalt, password_hash: newHash, must_change_password: true },
      });

      return json({ ok: true });
    }

    // 3. Update Cluster / Role Focus
    if (action === "update_cluster") {
      const targetUser = me.role === "founder" && body.username ? sanitizeUsername(body.username) : me.username;
      const clusterName = String(body.cluster_name || "").trim().slice(0, 80);
      if (!clusterName) return json({ error: "Sila isi nama kluster." }, 400);

      await sbRest(env, `/hq_members?username=eq.${encodeURIComponent(targetUser)}`, {
        method: "PATCH",
        body: { cluster_name: clusterName },
      });
      return json({ ok: true });
    }

    // 4. Update Sprint Settings (Founder Only)
    if (action === "update_sprint") {
      if (me.role !== "founder") return json({ error: "Hanya Founder dibenarkan mengemas kini sasaran Sprint." }, 403);
      const patch = {
        sprint_title: String(body.sprint_title || "Sprint 1 — 7 Hari Pertama").trim().slice(0, 80),
        target_signups: Math.max(1, Math.min(1000, Number(body.target_signups) || 10)),
        sprint_start: String(body.sprint_start || todayMY()),
        sprint_end: String(body.sprint_end || todayMY()),
        announcement: String(body.announcement || "").trim().slice(0, 400),
        updated_at: new Date().toISOString(),
      };
      await sbRest(env, "/hq_settings?id=eq.sprint_current", { method: "PATCH", body: patch });
      return json({ ok: true, sprint: patch });
    }

    // 5. Toggle Daily Scorecard Habit
    if (action === "toggle_daily") {
      const field = body.field;
      if (!["done_outreach", "done_content", "done_crm"].includes(field)) {
        return json({ error: "Medan scorecard tidak sah." }, 400);
      }
      const today = todayMY();
      const existing = await sbRest(env, `/hq_daily_logs?username=eq.${encodeURIComponent(me.username)}&log_date=eq.${today}&limit=1`);
      if (existing && existing.length) {
        const nextVal = !existing[0][field];
        await sbRest(env, `/hq_daily_logs?id=eq.${existing[0].id}`, {
          method: "PATCH",
          body: { [field]: nextVal, updated_at: new Date().toISOString() },
        });
      } else {
        await sbRest(env, "/hq_daily_logs", {
          method: "POST",
          body: { username: me.username, log_date: today, [field]: true },
        });
      }
      return json({ ok: true });
    }

    // 6. Add Outreach Lead (with Duplicate Studio Check!)
    if (action === "add_outreach") {
      const studioName = String(body.studio_name || "").trim().slice(0, 100);
      if (!studioName) return json({ error: "Sila masukkan nama studio / bisnes." }, 400);
      const norm = normalizeName(studioName);

      if (!body.force_duplicate) {
        const dup = await sbRest(env, `/hq_outreach?studio_name_norm=eq.${encodeURIComponent(norm)}&limit=1`);
        if (dup && dup.length) {
          return json({
            duplicate: true,
            existing: dup[0],
            error: `"${dup[0].studio_name}" sudah direkodkan oleh ${dup[0].owner_username} (Status: ${dup[0].status}).`,
          }, 409);
        }
      }

      const row = {
        studio_name: studioName,
        studio_name_norm: norm,
        niche: String(body.niche || "Nail / Lash / Hair").trim().slice(0, 60),
        channel: String(body.channel || "IG DM").trim().slice(0, 40),
        contact_link: String(body.contact_link || "").trim().slice(0, 180) || null,
        owner_username: me.username,
        status: ["dihubungi", "balas", "berminat", "daftar", "kiv"].includes(body.status) ? body.status : "dihubungi",
        notes: String(body.notes || "").trim().slice(0, 400) || null,
      };
      const created = await sbRest(env, "/hq_outreach", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: row,
      });
      return json({ ok: true, item: created && created[0] });
    }

    // 7. Update Outreach Status / Notes
    if (action === "update_outreach") {
      const id = String(body.id || "").trim();
      if (!id) return json({ error: "ID rekod tidak sah." }, 400);
      const patch = { updated_at: new Date().toISOString() };
      if (["dihubungi", "balas", "berminat", "daftar", "kiv"].includes(body.status)) {
        patch.status = body.status;
      }
      if (typeof body.notes === "string") {
        patch.notes = body.notes.trim().slice(0, 400) || null;
      }
      await sbRest(env, `/hq_outreach?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", body: patch });
      return json({ ok: true });
    }

    // 8. Delete Outreach Row
    if (action === "delete_outreach") {
      const id = String(body.id || "").trim();
      if (!id) return json({ error: "ID tidak sah." }, 400);
      const existing = await sbRest(env, `/hq_outreach?id=eq.${encodeURIComponent(id)}&limit=1`);
      if (!existing || !existing.length) return json({ error: "Rekod tidak dijumpai." }, 404);
      if (me.role !== "founder" && existing[0].owner_username !== me.username) {
        return json({ error: "Anda hanya boleh padam rekod sendiri." }, 403);
      }
      await sbRest(env, `/hq_outreach?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
      return json({ ok: true });
    }

    // 9. Create Signed Upload URL for Dynamic Team Material Vault (Images / Videos / PDFs up to 25MB)
    if (action === "create_upload_url") {
      const filename = safeFilename(body.filename);
      const fileSize = Number(body.file_size || 0);
      if (fileSize > 26214400) {
        return json({ error: "Saiz fail maksimum ialah 25 MB." }, 400);
      }
      const storagePath = `${me.username}/${Date.now()}-${filename}`;

      const signRes = await fetch(`${env.SUPABASE_URL}/storage/v1/object/upload/sign/hq-materials/${storagePath}`, {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });
      const signData = await signRes.json().catch(() => ({}));
      if (!signRes.ok || !signData.url) {
        throw new Error(signData.message || signData.error || "Gagal menjana pautan muat naik Storage. Pastikan migration Fasa 55 sudah dijalankan.");
      }

      const uploadUrl = signData.url.startsWith("http")
        ? signData.url
        : `${env.SUPABASE_URL}/storage/v1${signData.url.startsWith("/") ? "" : "/"}${signData.url}`;
      const publicUrl = `${env.SUPABASE_URL}/storage/v1/object/public/hq-materials/${storagePath}`;

      return json({ ok: true, upload_url: uploadUrl, token: signData.token || null, storage_path: storagePath, public_url: publicUrl });
    }

    // 10. Register Uploaded Material Metadata
    if (action === "register_material") {
      const title = String(body.title || "").trim().slice(0, 120);
      const fileUrl = String(body.file_url || "").trim();
      const storagePath = String(body.storage_path || "").trim();
      if (!title || !fileUrl || !storagePath) {
        return json({ error: "Maklumat bahan tidak lengkap." }, 400);
      }
      const category = ["video", "poster", "skrip", "dokumen"].includes(body.category) ? body.category : "poster";
      const created = await sbRest(env, "/hq_materials", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: {
          title,
          category,
          description: String(body.description || "").trim().slice(0, 300) || null,
          file_url: fileUrl,
          storage_path: storagePath,
          mime_type: String(body.mime_type || "").slice(0, 100) || null,
          file_size: Number(body.file_size || 0) || null,
          uploaded_by: me.username,
        },
      });
      return json({ ok: true, item: created && created[0] });
    }

    // 11. Delete Uploaded Material (Uploader or Founder)
    if (action === "delete_material") {
      const id = String(body.id || "").trim();
      if (!id) return json({ error: "ID tidak sah." }, 400);
      const rows = await sbRest(env, `/hq_materials?id=eq.${encodeURIComponent(id)}&limit=1`);
      if (!rows || !rows.length) return json({ error: "Bahan tidak dijumpai." }, 404);
      const mat = rows[0];
      if (me.role !== "founder" && mat.uploaded_by !== me.username) {
        return json({ error: "Anda hanya boleh padam bahan yang anda muat naik sendiri." }, 403);
      }

      // Remove from Storage (best-effort)
      if (mat.storage_path) {
        await fetch(`${env.SUPABASE_URL}/storage/v1/object/hq-materials/${mat.storage_path}`, {
          method: "DELETE",
          headers: {
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
          },
        }).catch(() => {});
      }
      await sbRest(env, `/hq_materials?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
      return json({ ok: true });
    }

    // 12. Voice of Market Feedback Log
    if (action === "add_feedback") {
      const content = String(body.content || "").trim().slice(0, 600);
      if (!content) return json({ error: "Sila tulis nota maklum balas." }, 400);
      const tag = ["bantahan", "soalan", "idea", "kemenangan"].includes(body.tag) ? body.tag : "bantahan";
      const created = await sbRest(env, "/hq_feedback", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: { author_username: me.username, tag, content },
      });
      return json({ ok: true, item: created && created[0] });
    }

    if (action === "toggle_feedback_resolved") {
      const id = String(body.id || "").trim();
      if (!id) return json({ error: "ID tidak sah." }, 400);
      const rows = await sbRest(env, `/hq_feedback?id=eq.${encodeURIComponent(id)}&limit=1`);
      if (!rows || !rows.length) return json({ error: "Nota tidak dijumpai." }, 404);
      await sbRest(env, `/hq_feedback?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: { resolved: !rows[0].resolved },
      });
      return json({ ok: true });
    }

    if (action === "delete_feedback") {
      const id = String(body.id || "").trim();
      if (!id) return json({ error: "ID tidak sah." }, 400);
      const rows = await sbRest(env, `/hq_feedback?id=eq.${encodeURIComponent(id)}&limit=1`);
      if (!rows || !rows.length) return json({ error: "Nota tidak dijumpai." }, 404);
      if (me.role !== "founder" && rows[0].author_username !== me.username) {
        return json({ error: "Anda hanya boleh padam nota sendiri." }, 403);
      }
      await sbRest(env, `/hq_feedback?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
      return json({ ok: true });
    }

    return json({ error: "Tindakan API tidak dikenali." }, 400);
  } catch (err) {
    return json({ error: err.message || "Ralat pelayan HQ." }, 500);
  }
}
