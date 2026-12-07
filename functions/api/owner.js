// Pixel Purchase · POST /api/owner
// Owner-only actions. Every request must come from:
//   1. a signed-in account with is_admin = true, AND
//   2. a passcode unlock that's still valid (the 8-hour token from the owner sign-in box).
// Both are checked HERE on the server every single time, so a faked screen can't do anything.
//
// Actions:
//   list      → orders waiting for approval (with pictures, captions, buyer), recent decisions, totals
//   approve   → charges the card (only for the spots you keep) and puts those spots live
//   decline   → releases the card hold (never charged), frees the spots, deletes the pictures
//   takedown  → removes a live spot that breaks the rules (no refund), frees it, deletes its picture
//   delcomment→ deletes a comment (and any reports on it)
//   dismiss   → clears a report ("keep it")
//   ban       → blocks or unblocks an account: no likes, comments, follows, reports or purchases; comments hidden
//   verify    → adds or removes the verified badge on a profile
//   place     → puts spots on the wall for FREE, live right away (for your channel's sponsors).
//               Optional "Sponsor" label, optional @handle to give the spots to someone's profile.

const PRICES = { 1: 149, 2: 500, 5: 2900, 10: 11000 }; // cents. Must match PRICES in index.html.
const WALL = 1000;
const MAX_PLACE = 25;
const MAX_IMG = 512 * 1024;
const MAX_IMG_TOTAL = 3 * 1024 * 1024;

const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const readJson = async r => { try { return await r.json(); } catch (e) { return null; } };
const sb = (env, path, init = {}) =>
  fetch(env.SUPABASE_URL + path, { ...init, headers: { apikey: env.SUPABASE_SECRET_KEY, ...(init.headers || {}) } });
const stripe = (env, path, init = {}) =>
  fetch('https://api.stripe.com/v1' + path, { ...init, headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(init.headers || {}) } });
const nowIso = () => new Date().toISOString();
const isUuid = s => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);

async function getUser(env, request) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(env.SUPABASE_URL + '/auth/v1/user', { headers: { apikey: env.SUPABASE_SECRET_KEY, authorization: auth } });
  if (!r.ok) return null;
  const u = await readJson(r);
  return u && u.id ? u : null;
}

async function isUnlockedOwner(env, userId, token) {
  if (!isUuid(userId) || !isUuid(token)) return false;
  const admin = await readJson(await sb(env, `/rest/v1/account_private?user_id=eq.${userId}&is_admin=is.true&select=user_id`));
  if (!Array.isArray(admin) || !admin.length) return false;
  const sess = await readJson(await sb(env,
    `/rest/v1/owner_sessions?token=eq.${token}&user_id=eq.${userId}&expires_at=gt.${encodeURIComponent(nowIso())}&select=token`));
  return Array.isArray(sess) && sess.length > 0;
}

async function deletePictures(env, paths) {
  const list = paths.filter(Boolean);
  if (!list.length) return;
  await sb(env, '/storage/v1/object/pixels', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: list }) });
}

async function getOrder(env, orderId) {
  const rows = await readJson(await sb(env,
    `/rest/v1/orders?id=eq.${orderId}&select=id,status,amount_cents,stripe_payment_intent_id,spots(id,size,status,image_path)`));
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

function decodeBase64(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Free placement for sponsors. Same checks as a paid checkout, minus the payment.
async function place(env, me, body) {
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) return json({ error: 'Pick a spot first.' }, 400);
  if (items.length > MAX_PLACE) return json({ error: `Place up to ${MAX_PLACE} spots at a time.` }, 400);

  // Whose profile the spots go on: yours, or the @handle you typed.
  let owner = me;
  const handle = typeof body.handle === 'string' ? body.handle.trim().replace(/^@/, '').toLowerCase() : '';
  if (handle) {
    if (!/^[a-z0-9-]{3,20}$/.test(handle)) return json({ error: 'That @handle doesn’t look right.' }, 400);
    const p = await readJson(await sb(env, `/rest/v1/profiles?handle=eq.${handle}&select=id`));
    if (!Array.isArray(p) || !p[0]) return json({ error: `No one goes by @${handle}.` }, 404);
    owner = p[0].id;
  }

  let imgBytes = 0;
  const clean = [], uploads = [];
  for (const it of items) {
    const x = Number(it.x), y = Number(it.y), size = Number(it.size);
    if (!Number.isInteger(x) || !Number.isInteger(y) || !PRICES[size] || x < 0 || y < 0 || x + size > WALL || y + size > WALL)
      return json({ error: 'That spot doesn’t fit on the wall.' }, 400);
    const row = { x, y, size, kind: it.kind, caption: typeof it.caption === 'string' ? it.caption.trim().slice(0, 40) : '' };
    if (it.kind === 'color') {
      if (!/^#[0-9a-fA-F]{6}$/.test(it.color || '')) return json({ error: 'Pick a color.' }, 400);
      row.color = it.color;
    } else if (it.kind === 'draw' || it.kind === 'image') {
      const m = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(it.image || '');
      if (!m) return json({ error: 'The picture couldn’t be read. Try a JPG or PNG.' }, 400);
      const bytes = decodeBase64(m[3]);
      imgBytes += bytes.length;
      if (bytes.length > MAX_IMG || imgBytes > MAX_IMG_TOTAL) return json({ error: 'That picture is too big.' }, 400);
      const path = `${owner}/${crypto.randomUUID()}.${m[2] === 'jpeg' ? 'jpg' : m[2]}`;
      uploads.push({ path, bytes, type: m[1] });
      row.image_path = path;
    } else {
      return json({ error: 'The spot is missing its design.' }, 400);
    }
    clean.push(row);
  }

  const saved = [];
  for (const u of uploads) {
    const r = await sb(env, `/storage/v1/object/pixels/${u.path}`, {
      method: 'POST', headers: { 'content-type': u.type, 'x-upsert': 'false', 'cache-control': '31536000' }, body: u.bytes,
    });
    if (!r.ok) { await deletePictures(env, saved); return json({ error: 'The picture couldn’t be saved. Try again.' }, 502); }
    saved.push(u.path);
  }

  const r = await sb(env, '/rest/v1/rpc/pp_owner_place', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ p_owner: owner, p_items: clean, p_sponsor: body.sponsor === true }),
  });
  if (!r.ok) {
    await deletePictures(env, saved);
    const t = await r.text();
    if (/no_double_sell|exclusion|23P01/i.test(t)) return json({ error: 'That spot is already taken.', code: 'taken' }, 409);
    if (/pp_text_ok|check constraint|23514/i.test(t)) return json({ error: 'That caption can’t be used. Try different words.' }, 400);
    return json({ error: 'Couldn’t place it. Try again.' }, 502);
  }
  const ids = await readJson(r);
  return json({ ok: true, ids: Array.isArray(ids) ? ids : [], placed: clean.length });
}

async function profiles(env, ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const ps = await readJson(await sb(env, `/rest/v1/profiles?id=in.(${ids.slice(i, i + 100).join(',')})&select=id,handle,name,verified`));
    if (Array.isArray(ps)) out.push(...ps);
  }
  return out;
}

async function list(env) {
  const pending = await readJson(await sb(env,
    '/rest/v1/orders?status=eq.pending&order=paid_at.asc&limit=200' +
    '&select=id,buyer_id,amount_cents,paid_at,created_at,spots(id,x,y,size,kind,color,image_path,caption,founding,status)'));
  const recent = await readJson(await sb(env,
    '/rest/v1/orders?status=in.(approved,declined,expired)&order=decided_at.desc.nullslast&limit=40' +
    '&select=id,buyer_id,status,amount_cents,paid_at,decided_at,created_at'));
  const approved = await readJson(await sb(env, '/rest/v1/orders?status=eq.approved&select=amount_cents'));
  const live = await readJson(await sb(env, '/rest/v1/spots?status=eq.live&select=size'));

  const arr = x => (Array.isArray(x) ? x : []);
  const orders = arr(pending);
  const done = arr(recent);
  const reports = arr(await readJson(await sb(env,
    '/rest/v1/reports?order=created_at.desc&limit=100&select=id,reason,created_at,reporter,spot_id,comment_id' +
    ',spot:spots(id,x,y,size,kind,color,image_path,caption,owner_id,status),comment:comments(id,body,user_id,spot_id,created_at)')));
  const comments = arr(await readJson(await sb(env,
    '/rest/v1/comments?order=created_at.desc&limit=100&select=id,spot_id,user_id,body,created_at,spot:spots(id,x,y,size,caption)')));
  const banned = arr(await readJson(await sb(env, '/rest/v1/account_private?banned=is.true&select=user_id'))).map(r => r.user_id);
  const buyerIds = [...new Set([...orders, ...done].map(o => o.buyer_id).filter(isUuid))];
  const otherIds = [...new Set([
    ...comments.map(c => c.user_id), ...banned,
    ...reports.map(r => (r.comment && r.comment.user_id) || (r.spot && r.spot.owner_id)),
  ].filter(id => isUuid(id) && !buyerIds.includes(id)))];
  const people = {};
  if (buyerIds.length) {
    (await profiles(env, buyerIds)).forEach(p => { people[p.id] = { handle: p.handle, name: p.name, verified: p.verified }; });
    // Buyer emails (private; only you see them here).
    await Promise.all(buyerIds.slice(0, 50).map(async id => {
      const u = await readJson(await sb(env, `/auth/v1/admin/users/${id}`));
      if (u && u.email) people[id] = { ...(people[id] || {}), email: u.email };
    }));
  }
  if (otherIds.length)
    (await profiles(env, otherIds)).forEach(p => { people[p.id] = { handle: p.handle, name: p.name, verified: p.verified }; });
  return {
    reports,
    comments,
    banned,
    pending: orders.map(o => ({ ...o, spots: (o.spots || []).filter(s => s.status === 'pending') })),
    recent: done,
    people,
    totals: {
      charged_cents: (Array.isArray(approved) ? approved : []).reduce((a, o) => a + (o.amount_cents || 0), 0),
      pixels_live: (Array.isArray(live) ? live : []).reduce((a, s) => a + s.size * s.size, 0),
    },
  };
}

async function approve(env, orderId, removeIds) {
  const o = await getOrder(env, orderId);
  if (!o) return json({ error: 'Order not found.' }, 404);
  if (o.status !== 'pending') return json({ error: `This order is already ${o.status}.` }, 409);
  if (!o.stripe_payment_intent_id) return json({ error: 'This order has no card hold.' }, 409);
  const spots = (o.spots || []).filter(s => s.status === 'pending');
  const remove = new Set((Array.isArray(removeIds) ? removeIds : []).map(Number));
  const keep = spots.filter(s => !remove.has(s.id));
  const drop = spots.filter(s => remove.has(s.id));
  if (!keep.length) return decline(env, orderId);

  const amount = keep.reduce((a, s) => a + PRICES[s.size], 0);
  const f = new URLSearchParams();
  if (amount < o.amount_cents) f.set('amount_to_capture', String(amount));
  const r = await stripe(env, `/payment_intents/${encodeURIComponent(o.stripe_payment_intent_id)}/capture`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': `pp-capture-${orderId}-${amount}` },
    body: f,
  });
  const pi = await readJson(r);
  if (!r.ok || !pi || pi.status !== 'succeeded') {
    const msg = pi && pi.error && pi.error.code === 'payment_intent_unexpected_state'
      ? 'The card hold has expired or was canceled, so it can’t be charged. Decline this order.'
      : 'Stripe couldn’t charge the card. Try again in a minute.';
    return json({ error: msg }, 502);
  }

  const t = nowIso();
  await sb(env, `/rest/v1/spots?id=in.(${keep.map(s => s.id).join(',')})&status=eq.pending`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify({ status: 'live', live_at: t }),
  });
  if (drop.length) {
    await sb(env, `/rest/v1/spots?id=in.(${drop.map(s => s.id).join(',')})`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
    await deletePictures(env, drop.map(s => s.image_path));
  }
  await sb(env, `/rest/v1/orders?id=eq.${orderId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=minimal' },
    body: JSON.stringify({ status: 'approved', decided_at: t, amount_cents: amount }),
  });
  return json({ ok: true, charged_cents: amount, live: keep.length, removed: drop.length });
}

async function decline(env, orderId) {
  const o = await getOrder(env, orderId);
  if (!o) return json({ error: 'Order not found.' }, 404);
  if (o.status !== 'pending' && o.status !== 'checkout') return json({ error: `This order is already ${o.status}.` }, 409);
  if (o.stripe_payment_intent_id) {
    const r = await stripe(env, `/payment_intents/${encodeURIComponent(o.stripe_payment_intent_id)}/cancel`, { method: 'POST' });
    const pi = await readJson(r);
    if (!r.ok && !(pi && pi.error && pi.error.code === 'payment_intent_unexpected_state'))
      return json({ error: 'Stripe couldn’t release the card hold. Try again in a minute.' }, 502);
  }
  const spots = (o.spots || []).filter(s => s.status === 'pending' || s.status === 'held');
  if (spots.length)
    await sb(env, `/rest/v1/spots?id=in.(${spots.map(s => s.id).join(',')})`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
  await sb(env, `/rest/v1/orders?id=eq.${orderId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=minimal' },
    body: JSON.stringify({ status: 'declined', decided_at: nowIso() }),
  });
  await deletePictures(env, spots.map(s => s.image_path));
  return json({ ok: true });
}

async function takedown(env, spotId) {
  const rows = await readJson(await sb(env, `/rest/v1/spots?id=eq.${spotId}&status=eq.live&select=id,image_path`));
  const s = Array.isArray(rows) && rows[0];
  if (!s) return json({ error: 'That spot isn’t live.' }, 404);
  await sb(env, `/rest/v1/spots?id=eq.${spotId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify({ status: 'removed', image_path: null, kind: 'color', color: '#000000', caption: null }),
  });
  await sb(env, `/rest/v1/reports?spot_id=eq.${spotId}`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
  await deletePictures(env, [s.image_path]);
  return json({ ok: true });
}

async function delComment(env, id) {
  const r = await sb(env, `/rest/v1/comments?id=eq.${id}`, { method: 'DELETE', headers: { prefer: 'return=representation' } });
  const rows = await readJson(r);
  if (!r.ok) return json({ error: 'Couldn’t delete that comment. Try again.' }, 502);
  if (!Array.isArray(rows) || !rows.length) return json({ error: 'That comment is already gone.' }, 404);
  return json({ ok: true });
}

async function dismiss(env, id) {
  const r = await sb(env, `/rest/v1/reports?id=eq.${id}`, { method: 'DELETE', headers: { prefer: 'return=minimal' } });
  if (!r.ok) return json({ error: 'Couldn’t clear that report. Try again.' }, 502);
  return json({ ok: true });
}

async function ban(env, me, userId, on) {
  if (!isUuid(userId)) return json({ error: 'Bad request.' }, 400);
  if (userId === me) return json({ error: 'You can’t block yourself.' }, 400);
  const r = await sb(env, '/rest/v1/rpc/pp_set_banned', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p_user: userId, p_on: on === true }),
  });
  if (!r.ok) return json({ error: 'Couldn’t change that account. Try again.' }, 502);
  return json({ ok: true, banned: on === true });
}

async function verify(env, userId, on) {
  if (!isUuid(userId)) return json({ error: 'Bad request.' }, 400);
  const r = await sb(env, `/rest/v1/profiles?id=eq.${userId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', prefer: 'return=minimal' }, body: JSON.stringify({ verified: on === true }),
  });
  if (!r.ok) return json({ error: 'Couldn’t change that profile. Try again.' }, 502);
  return json({ ok: true, verified: on === true });
}

export async function onRequestPost({ request, env }) {
  try {
    const user = await getUser(env, request);
    if (!user) return json({ error: 'Please sign in again.', code: 'locked' }, 401);
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'Bad request.' }, 400); }
    if (!(await isUnlockedOwner(env, user.id, body.token)))
      return json({ error: 'The owner panel is locked. Unlock it again.', code: 'locked' }, 403);

    if (body.action === 'list') return json(await list(env));
    if (body.action === 'ban') return ban(env, user.id, body.user, body.on);
    if (body.action === 'verify') return verify(env, body.user, body.on);
    if (body.action === 'place') return place(env, user.id, body);
    const id = Number(body.order ?? body.spot ?? body.comment ?? body.report);
    if (!Number.isInteger(id) || id <= 0) return json({ error: 'Bad request.' }, 400);
    if (body.action === 'approve') return approve(env, id, body.remove);
    if (body.action === 'decline') return decline(env, id);
    if (body.action === 'takedown') return takedown(env, id);
    if (body.action === 'delcomment') return delComment(env, id);
    if (body.action === 'dismiss') return dismiss(env, id);
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    return json({ error: 'Something went wrong. Try again.' }, 500);
  }
}
