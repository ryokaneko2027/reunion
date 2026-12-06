// Reunion API v3 — ハートメーター（記憶シンクロ率）/ パーツ連動クイズ手動承認 / クイズ付き投稿
// セキュリティ方針:
//  - 全エンドポイント JWT 必須。DB アクセスは service role 経由のみ（RLS は全面遮断）
//  - クイズ解答は文字列照合せず、本人が目視で承認する。答え自体は保存しない
//  - bio は grant 100、アバター鮮明版は grant 60 以上でのみ返す。レター/解答の差出人は承認まで匿名
//  - 解答・レター送信は1日（24時間）3回まで
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const norm = (s: unknown) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
function matchName(u: { name: string; kana: string }, q: string) {
  q = norm(q); if (!q) return true;
  const t = norm(u.name + u.kana); if (t.includes(q)) return true;
  if (q.length < 2) return false;
  return [...new Set(q)].filter(ch => t.includes(ch)).length >= Math.ceil(q.length * .6);
}
const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]);
const svc = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

async function getRel(me: string, other: string) {
  const [a, b] = pair(me, other);
  const { data } = await svc.from('relationships').select('*')
    .eq('user_a', a).eq('user_b', b).maybeSingle();
  return data ?? null;
}
async function grantRel(me: string, other: string, grant: number) {
  const cur = await getRel(me, other);
  const next = Math.max(cur?.grant_level ?? 0, grant); // 格上げのみ
  const [a, b] = pair(me, other);
  const level = next >= 100 ? 'best' : next >= 60 ? 'friend' : 'acq';
  await svc.from('relationships').upsert(
    { user_a: a, user_b: b, level, grant_level: next, updated_at: new Date().toISOString() },
    { onConflict: 'user_a,user_b' });
  return next;
}
// ハートメーター: 承認grantを50点満点換算し、相手のクイズ付き投稿1件=1点で分母が増える
// 例: grant100で未解答クイズ投稿1件 → 50/51 ≒ 98%
async function meterOf(me: string, other: string, rel: any): Promise<{ meter: number | null; pendingQuizPosts: string[] }> {
  if (!rel) return { meter: null, pendingQuizPosts: [] };
  const { data: qp } = await svc.from('posts').select('id')
    .eq('author_id', other).not('quiz_question', 'is', null);
  const total = qp?.length ?? 0;
  let approved = 0; const pending: string[] = [];
  if (total) {
    const { data: ans } = await svc.from('post_quiz_answers').select('post_id,status')
      .eq('user_id', me).in('post_id', qp!.map(p => p.id));
    const byPost = new Map((ans ?? []).map(a => [a.post_id, a.status]));
    for (const p of qp!) {
      if (byPost.get(p.id) === 'approved') approved++;
      else if (!byPost.has(p.id)) pending.push(p.id);
    }
  }
  const earned = (rel.grant_level / 100) * 50 + approved;
  return { meter: Math.round(100 * earned / (50 + total)), pendingQuizPosts: pending };
}
async function signedUrl(path: string | null): Promise<string | null> {
  if (!path) return null;
  const { data } = await svc.storage.from('media').createSignedUrl(path, 3600);
  return data?.signedUrl ?? null;
}
const THR_DEFAULT: Record<string, number> = { avatar: 60, bio: 100, links: 100, album: 60 };
async function maskUser(me: string, p: any, rel: any, letterSent = false) {
  const grant = rel?.grant_level ?? null;
  const thr = { ...THR_DEFAULT, ...(p.part_thresholds ?? {}) };
  const open = (part: string) => grant !== null && grant >= (thr[part] ?? 100);
  const { meter, pendingQuizPosts } = await meterOf(me, p.id, rel);
  let album: string[] | null = null;
  if (open('album')) {
    const { data: photos } = await svc.from('album_photos').select('path')
      .eq('owner_id', p.id).order('created_at', { ascending: false }).limit(12);
    album = [];
    for (const ph of photos ?? []) { const u = await signedUrl(ph.path); if (u) album.push(u); }
  }
  return {
    id: p.id, name: p.name, hue: p.hue, hometown: p.hometown,
    birth_year: p.birth_year, school: p.school, tags: p.tags,
    bio: open('bio') ? p.bio : null,
    links: open('links') ? (p.links ?? '') : null,
    album,
    avatar_url: await signedUrl(open('avatar') ? p.avatar_path : p.avatar_blur_path),
    connected: !!rel, grant, meter, pending_quiz_posts: pendingQuizPosts,
    letter_sent: letterSent,
  };
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/^data:[^,]+,/, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function uploadImage(path: string, b64: string): Promise<boolean> {
  if (!b64 || b64.length > 2000000) return false;
  const { error } = await svc.storage.from('media')
    .upload(path, b64ToBytes(b64), { contentType: 'image/jpeg', upsert: true });
  if (error) console.error('upload', path, error);
  return !error;
}
async function letterSent(me: string, to: string): Promise<boolean> {
  const { data } = await svc.from('letters').select('id')
    .eq('from_id', me).eq('to_id', to).maybeSingle();
  return !!data;
}
// 解答・レター送信 1日3回まで（直近24時間の合計）
async function rateLimited(me: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const counts = await Promise.all([
    svc.from('quiz_submissions').select('*', { count: 'exact', head: true }).eq('from_id', me).gte('created_at', since),
    svc.from('letters').select('*', { count: 'exact', head: true }).eq('from_id', me).gte('created_at', since),
    svc.from('post_quiz_answers').select('*', { count: 'exact', head: true }).eq('user_id', me).gte('created_at', since),
  ]);
  return counts.reduce((s, c) => s + (c.count ?? 0), 0) >= 3;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const seg0 = new URL(req.url).pathname.split('/').filter(Boolean);
    const route0 = seg0.slice(seg0.indexOf('api') + 1).join('/');
    if (req.method === 'POST' && route0 === 'deletion-request') {
      const b = await req.json().catch(() => ({}));
      const contact = String(b.contact ?? '').trim().slice(0, 200);
      const detail = String(b.detail ?? '').trim().slice(0, 1000);
      if (!contact || detail.length < 10) return json({ error: 'incomplete' }, 400);
      const { error } = await svc.from('deletion_requests').insert({ contact, detail });
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ ok: true });
    }
    const authClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    });
    const { data: { user } } = await authClient.auth.getUser();
    if (!user) return json({ error: 'unauthorized' }, 401);
    const me = user.id;
    const seg = new URL(req.url).pathname.split('/').filter(Boolean);
    const route = seg.slice(seg.indexOf('api') + 1).join('/');
    const body = ['POST', 'PUT'].includes(req.method) ? await req.json().catch(() => ({})) : {};

    if (req.method === 'GET' && route === 'me') {
      const { data: profile } = await svc.from('profiles').select('*').eq('id', me).maybeSingle();
      if (!profile) return json({ profile: null, counts: { total: 0, full: 0 }, friends: [] });
      const { data: rels } = await svc.from('relationships').select('*')
        .or(`user_a.eq.${me},user_b.eq.${me}`);
      const friends = [];
      for (const r of rels ?? []) {
        const otherId = r.user_a === me ? r.user_b : r.user_a;
        const { data: p } = await svc.from('profiles').select('*').eq('id', otherId).maybeSingle();
        if (p) friends.push(await maskUser(me, p, r));
      }
      friends.sort((x, y) => (y.meter ?? 0) - (x.meter ?? 0));
      return json({
        profile: { ...profile, avatar_url: await signedUrl(profile.avatar_path),
          album: await (async () => {
            const { data: photos } = await svc.from('album_photos').select('id,path')
              .eq('owner_id', me).order('created_at', { ascending: false }).limit(12);
            const out = [];
            for (const ph of photos ?? []) out.push({ id: ph.id, url: await signedUrl(ph.path) });
            return out;
          })() },
        counts: { total: friends.length, full: friends.filter(f => f.meter === 100).length },
        friends,
      });
    }

    if (req.method === 'POST' && route === 'profile') {
      const name = String(body.name ?? '').trim();
      if (!name) return json({ error: 'name_required' }, 400);
      const row = {
        id: me, name,
        kana: String(body.kana ?? '').trim(),
        hometown: String(body.hometown ?? '').trim(),
        birth_year: body.birth_year ? Number(body.birth_year) : null,
        school: String(body.school ?? '').trim(),
        tags: Array.isArray(body.tags) ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean).slice(0, 10) : [],
        bio: String(body.bio ?? '').trim().slice(0, 500),
        links: String(body.links ?? '').trim().slice(0, 500),
        part_thresholds: Object.fromEntries(['avatar','bio','links','album'].map(k =>
          [k, [30,60,100].includes(Number(body.part_thresholds?.[k])) ? Number(body.part_thresholds[k]) : THR_DEFAULT[k]])),
        hue: Math.min(360, Math.max(0, Number(body.hue ?? 210) || 210)),
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await svc.from('profiles').upsert(row).select().single();
      if (error) { console.error('profile save', error); return json({ error: 'save_failed', detail: error.message, code: error.code }, 500); }
      return json({ profile: data });
    }

    if (req.method === 'POST' && route === 'search') {
      const f = {
        name: String(body.name ?? ''), hometown: String(body.hometown ?? ''),
        birth: String(body.birth ?? ''), school: String(body.school ?? ''),
        hobby: String(body.hobby ?? ''),
      };
      if (!Object.values(f).some(v => v.trim())) return json({ results: [] });
      const { data: all } = await svc.from('profiles').select('*')
        .neq('id', me).order('created_at').limit(500);
      const out = [];
      for (const p of all ?? []) {
        if (!matchName(p, f.name)) continue;
        if (f.hometown && !norm(p.hometown).includes(norm(f.hometown))) continue;
        if (f.birth && (p.birth_year == null || Math.abs(p.birth_year - Number(f.birth)) > 1)) continue;
        if (f.school && !norm(p.school).includes(norm(f.school))) continue;
        if (f.hobby && !p.tags.some((t: string) => norm(t).includes(norm(f.hobby)))) continue;
        const rel = await getRel(me, p.id);
        const masked = await maskUser(me, p, rel, await letterSent(me, p.id));
        if (masked.meter === 100) continue; // 100%シンクロ済みは検索に出さない
        out.push(masked);
      }
      return json({ results: out });
    }

    // GET /quiz/:userId（パーツ問題をまとめて返す）
    const quizGet = route.match(/^quiz\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && quizGet) {
      const target = quizGet[1];
      if (target === me) return json({ error: 'self' }, 400);
      const { data: p } = await svc.from('profiles').select('*').eq('id', target).maybeSingle();
      if (!p) return json({ error: 'not_found' }, 404);
      const rel = await getRel(me, target);
      const { data: qs } = await svc.from('profile_quizzes').select('part,question').eq('owner_id', target);
      const { data: pending } = await svc.from('quiz_submissions').select('id')
        .eq('from_id', me).eq('to_id', target).eq('status', 'pending').maybeSingle();
      const { data: lastSub } = await svc.from('quiz_submissions').select('hint')
        .eq('from_id', me).eq('to_id', target).eq('status', 'skipped')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      const { data: lastLetter } = await svc.from('letters').select('hint')
        .eq('from_id', me).eq('to_id', target).eq('status', 'skipped').maybeSingle();
      return json({
        user: await maskUser(me, p, rel, await letterSent(me, target)),
        questions: qs ?? [], submitted: !!pending,
        hint: lastSub?.hint ?? lastLetter?.hint ?? null,
      });
    }

    // POST /quiz/:userId/submit（全問の解答をまとめて送信。本人が目視承認）
    const quizSubmit = route.match(/^quiz\/([0-9a-f-]{36})\/submit$/);
    if (req.method === 'POST' && quizSubmit) {
      const target = quizSubmit[1];
      if (target === me) return json({ error: 'self' }, 400);
      if (await rateLimited(me)) return json({ error: 'rate_limited' }, 429);
      const { data: qs } = await svc.from('profile_quizzes').select('part,question').eq('owner_id', target);
      if (!qs?.length) return json({ error: 'quiz_not_set' }, 409);
      const given = Array.isArray(body.answers) ? body.answers : [];
      const answers = qs.map(q => ({
        part: q.part, question: q.question,
        answer: String(given.find((g: any) => g.part === q.part)?.answer ?? '').trim().slice(0, 200),
      }));
      if (answers.some(a => !a.answer)) return json({ error: 'incomplete' }, 400);
      const { data: pending } = await svc.from('quiz_submissions').select('id')
        .eq('from_id', me).eq('to_id', target).eq('status', 'pending').maybeSingle();
      if (pending) return json({ error: 'already_pending' }, 409);
      const { error } = await svc.from('quiz_submissions')
        .insert({ from_id: me, to_id: target, answers });
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ ok: true });
    }

    if (req.method === 'POST' && route === 'letters') {
      const to = String(body.to_id ?? '');
      const text = String(body.body ?? '').trim();
      if (to === me) return json({ error: 'self' }, 400);
      if (text.length < 10 || text.length > 400) return json({ error: 'length' }, 400);
      if (await rateLimited(me)) return json({ error: 'rate_limited' }, 429);
      const { data: p } = await svc.from('profiles').select('id').eq('id', to).maybeSingle();
      if (!p) return json({ error: 'not_found' }, 404);
      const { error } = await svc.from('letters').insert({ from_id: me, to_id: to, body: text });
      if (error) return json({ error: error.code === '23505' ? 'already_sent' : 'save_failed' },
        error.code === '23505' ? 409 : 500);
      return json({ ok: true });
    }

    // GET /inbox（レター＋クイズ解答＋クイズ投稿への解答。差出人は承認まで匿名）
    if (req.method === 'GET' && route === 'inbox') {
      const senderOf = async (fromId: string, approved: boolean) => {
        if (!approved) return null;
        const { data: p } = await svc.from('profiles').select('*').eq('id', fromId).maybeSingle();
        return p ? await maskUser(me, p, await getRel(me, fromId)) : null;
      };
      const { data: lrows } = await svc.from('letters').select('*')
        .eq('to_id', me).order('created_at', { ascending: false });
      const letters = [];
      for (const l of lrows ?? []) {
        letters.push({
          id: l.id, body: l.body, status: l.status, created_at: l.created_at,
          from: await senderOf(l.from_id, l.status === 'approved'),
        });
      }
      const { data: srows } = await svc.from('quiz_submissions').select('*')
        .eq('to_id', me).order('created_at', { ascending: false });
      const submissions = [];
      for (const s of srows ?? []) {
        submissions.push({
          id: s.id, answers: s.answers, status: s.status, grant_level: s.grant_level,
          created_at: s.created_at, from: await senderOf(s.from_id, s.status === 'approved'),
        });
      }
      const { data: myQuizPosts } = await svc.from('posts').select('id,quiz_question')
        .eq('author_id', me).not('quiz_question', 'is', null);
      const postAnswers = [];
      if (myQuizPosts?.length) {
        const { data: arows } = await svc.from('post_quiz_answers').select('*')
          .in('post_id', myQuizPosts.map(p => p.id)).order('created_at', { ascending: false });
        for (const a of arows ?? []) {
          const { data: p } = await svc.from('profiles').select('*').eq('id', a.user_id).maybeSingle();
          postAnswers.push({
            id: a.id, answer: a.answer, status: a.status, created_at: a.created_at,
            question: myQuizPosts.find(x => x.id === a.post_id)?.quiz_question ?? '',
            from: p ? await maskUser(me, p, await getRel(me, a.user_id)) : null,
          });
        }
      }
      const pending = letters.filter(l => l.status === 'pending').length
        + submissions.filter(s => s.status === 'pending').length
        + postAnswers.filter(a => a.status === 'pending').length;
      return json({ letters, submissions, post_answers: postAnswers, pending_count: pending });
    }

    const grantAction = (v: unknown) => [30, 60, 100].includes(Number(v)) ? Number(v) : null;

    const letterRespond = route.match(/^letters\/([0-9a-f-]{36})\/respond$/);
    if (req.method === 'POST' && letterRespond) {
      const grant = grantAction(body.grant);
      if (body.action !== 'skip' && grant === null) return json({ error: 'bad_action' }, 400);
      const { data: l } = await svc.from('letters').select('*').eq('id', letterRespond[1]).maybeSingle();
      if (!l || l.to_id !== me) return json({ error: 'not_found' }, 404);
      if (l.status !== 'pending') return json({ error: 'already_done' }, 409);
      if (body.action === 'skip') {
        await svc.from('letters').update({ status: 'skipped', hint: String(body.hint ?? '').trim().slice(0, 200) || null }).eq('id', l.id);
        return json({ status: 'skipped' });
      }
      await svc.from('letters').update({ status: 'approved', approved_level: String(grant) }).eq('id', l.id);
      return json({ status: 'approved', grant: await grantRel(me, l.from_id, grant!) });
    }

    const subRespond = route.match(/^submissions\/([0-9a-f-]{36})\/respond$/);
    if (req.method === 'POST' && subRespond) {
      const grant = grantAction(body.grant);
      if (body.action !== 'skip' && grant === null) return json({ error: 'bad_action' }, 400);
      const { data: s } = await svc.from('quiz_submissions').select('*').eq('id', subRespond[1]).maybeSingle();
      if (!s || s.to_id !== me) return json({ error: 'not_found' }, 404);
      if (s.status !== 'pending') return json({ error: 'already_done' }, 409);
      if (body.action === 'skip') {
        await svc.from('quiz_submissions').update({ status: 'skipped', hint: String(body.hint ?? '').trim().slice(0, 200) || null }).eq('id', s.id);
        return json({ status: 'skipped' });
      }
      await svc.from('quiz_submissions').update({ status: 'approved', grant_level: grant }).eq('id', s.id);
      return json({ status: 'approved', grant: await grantRel(me, s.from_id, grant!) });
    }

    const paRespond = route.match(/^post-answers\/([0-9a-f-]{36})\/respond$/);
    if (req.method === 'POST' && paRespond) {
      if (!['approve', 'reject'].includes(body.action)) return json({ error: 'bad_action' }, 400);
      const { data: a } = await svc.from('post_quiz_answers').select('*').eq('id', paRespond[1]).maybeSingle();
      if (!a) return json({ error: 'not_found' }, 404);
      const { data: post } = await svc.from('posts').select('author_id').eq('id', a.post_id).maybeSingle();
      if (!post || post.author_id !== me) return json({ error: 'not_found' }, 404);
      if (a.status !== 'pending') return json({ error: 'already_done' }, 409);
      await svc.from('post_quiz_answers')
        .update({ status: body.action === 'approve' ? 'approved' : 'rejected' }).eq('id', a.id);
      return json({ status: body.action === 'approve' ? 'approved' : 'rejected' });
    }

    // 自分のパーツ問題（質問文のみ。答えは保存しない）
    if (req.method === 'GET' && route === 'my-quiz') {
      const { data: rows } = await svc.from('profile_quizzes').select('*').eq('owner_id', me);
      const items = ['avatar', 'bio', 'links', 'album'].map(part => ({
        part, q: (rows ?? []).find(r => r.part === part)?.question ?? '',
      }));
      return json({ items });
    }
    if (req.method === 'PUT' && route === 'my-quiz') {
      const items = Array.isArray(body.items) ? body.items : [];
      for (const part of ['avatar', 'bio', 'links', 'album']) {
        const q = String(items.find((i: any) => i.part === part)?.q ?? '').trim().slice(0, 200);
        if (q) {
          const { error } = await svc.from('profile_quizzes')
            .upsert({ owner_id: me, part, question: q }, { onConflict: 'owner_id,part' });
          if (error) return json({ error: 'save_failed' }, 500);
        } else {
          await svc.from('profile_quizzes').delete().eq('owner_id', me).eq('part', part);
        }
      }
      return json({ ok: true });
    }

    if (req.method === 'POST' && route === 'album') {
      const { count } = await svc.from('album_photos')
        .select('*', { count: 'exact', head: true }).eq('owner_id', me);
      if ((count ?? 0) >= 12) return json({ error: 'album_full' }, 409);
      const path = `album/${me}/${crypto.randomUUID()}.jpg`;
      if (!await uploadImage(path, String(body.image ?? ''))) return json({ error: 'upload_failed' }, 500);
      const { data: photo, error } = await svc.from('album_photos')
        .insert({ owner_id: me, path }).select().single();
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ photo: { id: photo.id, url: await signedUrl(path) } });
    }
    const albumDel = route.match(/^album\/([0-9a-f-]{36})$/);
    if (req.method === 'DELETE' && albumDel) {
      const { data: photo } = await svc.from('album_photos').select('*')
        .eq('id', albumDel[1]).eq('owner_id', me).maybeSingle();
      if (!photo) return json({ error: 'not_found' }, 404);
      await svc.from('album_photos').delete().eq('id', photo.id);
      await svc.storage.from('media').remove([photo.path]);
      return json({ ok: true });
    }
    if (req.method === 'POST' && route === 'reports') {
      const targetType = String(body.target_type ?? '');
      const targetId = String(body.target_id ?? '').slice(0, 100);
      if (!['post', 'profile'].includes(targetType) || !targetId) return json({ error: 'bad_request' }, 400);
      const { error } = await svc.from('reports').insert({
        reporter_id: me, target_type: targetType, target_id: targetId,
        reason: String(body.reason ?? '').trim().slice(0, 500),
      });
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ ok: true });
    }

    if (req.method === 'POST' && route === 'avatar') {
      const clearPath = `avatars/${me}.jpg`, blurPath = `avatars/${me}_blur.jpg`;
      if (!await uploadImage(clearPath, String(body.clear ?? ''))) return json({ error: 'upload_failed' }, 500);
      if (!await uploadImage(blurPath, String(body.blur ?? ''))) return json({ error: 'upload_failed' }, 500);
      const { error } = await svc.from('profiles')
        .update({ avatar_path: clearPath, avatar_blur_path: blurPath }).eq('id', me);
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ avatar_url: await signedUrl(clearPath) });
    }

    // ===== メモリー（タイムライン） =====
    const serializePost = async (post: any) => {
      const { data: author } = await svc.from('profiles').select('*').eq('id', post.author_id).maybeSingle();
      const rel = post.author_id === me ? null : await getRel(me, post.author_id);
      const mine = post.author_id === me;
      let quiz: any = null, locked = false;
      if (post.quiz_question) {
        if (mine) {
          const { count } = await svc.from('post_quiz_answers')
            .select('*', { count: 'exact', head: true }).eq('post_id', post.id).eq('status', 'pending');
          quiz = { question: post.quiz_question, pending_answers: count ?? 0 };
        } else {
          const { data: myAns } = await svc.from('post_quiz_answers').select('status')
            .eq('post_id', post.id).eq('user_id', me).maybeSingle();
          locked = myAns?.status !== 'approved';
          quiz = { question: post.quiz_question, my_status: myAns?.status ?? null };
        }
      }
      const { count: likeCount } = await svc.from('post_likes')
        .select('*', { count: 'exact', head: true }).eq('post_id', post.id);
      const { data: myLike } = await svc.from('post_likes').select('post_id')
        .eq('post_id', post.id).eq('user_id', me).maybeSingle();
      const { count: replyCount } = await svc.from('post_replies')
        .select('*', { count: 'exact', head: true }).eq('post_id', post.id);
      return {
        id: post.id, created_at: post.created_at, mine, quiz, locked,
        body: locked ? null : post.body,
        image_url: locked ? null : await signedUrl(post.image_path),
        author: author ? (mine
          ? { id: author.id, name: author.name, hue: author.hue, avatar_url: await signedUrl(author.avatar_path), connected: true, grant: 100, meter: null }
          : await maskUser(me, author, rel)) : null,
        like_count: likeCount ?? 0, liked: !!myLike, reply_count: replyCount ?? 0,
      };
    };
    const canViewAuthor = async (authorId: string) =>
      authorId === me || (await getRel(me, authorId)) !== null;

    if (req.method === 'GET' && route === 'timeline') {
      const { data: rels } = await svc.from('relationships').select('*')
        .or(`user_a.eq.${me},user_b.eq.${me}`);
      const authors = [me, ...(rels ?? []).map(r => r.user_a === me ? r.user_b : r.user_a)];
      const { data: posts } = await svc.from('posts').select('*')
        .in('author_id', authors).order('created_at', { ascending: false }).limit(50);
      const out = [];
      for (const p of posts ?? []) out.push(await serializePost(p));
      return json({ posts: out });
    }

    if (req.method === 'POST' && route === 'posts') {
      const text = String(body.body ?? '').trim().slice(0, 280);
      const quizQuestion = String(body.quiz_question ?? '').trim().slice(0, 200) || null;
      let imagePath: string | null = null;
      if (body.image) {
        imagePath = `posts/${me}/${crypto.randomUUID()}.jpg`;
        if (!await uploadImage(imagePath, String(body.image))) return json({ error: 'upload_failed' }, 500);
      }
      if (!text && !imagePath) return json({ error: 'empty' }, 400);
      const { data: post, error } = await svc.from('posts')
        .insert({ author_id: me, body: text, image_path: imagePath, quiz_question: quizQuestion })
        .select().single();
      if (error) return json({ error: 'save_failed' }, 500);
      return json({ post: await serializePost(post) });
    }

    const postRoute = route.match(/^posts\/([0-9a-f-]{36})(\/(like|replies|quiz-answer))?$/);
    if (postRoute) {
      const postId = postRoute[1], sub = postRoute[3];
      const { data: post } = await svc.from('posts').select('*').eq('id', postId).maybeSingle();
      if (!post || !await canViewAuthor(post.author_id)) return json({ error: 'not_found' }, 404);

      if (req.method === 'DELETE' && !sub) {
        if (post.author_id !== me) return json({ error: 'forbidden' }, 403);
        await svc.from('posts').delete().eq('id', postId);
        if (post.image_path) await svc.storage.from('media').remove([post.image_path]);
        return json({ ok: true });
      }
      if (req.method === 'POST' && sub === 'quiz-answer') {
        if (!post.quiz_question || post.author_id === me) return json({ error: 'bad_request' }, 400);
        const answer = String(body.answer ?? '').trim().slice(0, 200);
        if (!answer) return json({ error: 'empty' }, 400);
        if (await rateLimited(me)) return json({ error: 'rate_limited' }, 429);
        const { error } = await svc.from('post_quiz_answers')
          .upsert({ post_id: postId, user_id: me, answer, status: 'pending' },
            { onConflict: 'post_id,user_id' });
        if (error) return json({ error: 'save_failed' }, 500);
        return json({ ok: true, status: 'pending' });
      }
      if (req.method === 'POST' && sub === 'like') {
        const { data: existing } = await svc.from('post_likes').select('post_id')
          .eq('post_id', postId).eq('user_id', me).maybeSingle();
        if (existing) await svc.from('post_likes').delete().eq('post_id', postId).eq('user_id', me);
        else await svc.from('post_likes').insert({ post_id: postId, user_id: me });
        const { count } = await svc.from('post_likes')
          .select('*', { count: 'exact', head: true }).eq('post_id', postId);
        return json({ liked: !existing, like_count: count ?? 0 });
      }
      if (req.method === 'GET' && sub === 'replies') {
        const { data: rows } = await svc.from('post_replies').select('*')
          .eq('post_id', postId).order('created_at').limit(100);
        const replies = [];
        for (const r of rows ?? []) {
          const { data: author } = await svc.from('profiles').select('*').eq('id', r.author_id).maybeSingle();
          replies.push({
            id: r.id, body: r.body, created_at: r.created_at, mine: r.author_id === me,
            author: author ? (r.author_id === me
              ? { id: author.id, name: author.name, hue: author.hue, avatar_url: await signedUrl(author.avatar_path), connected: true, grant: 100, meter: null }
              : await maskUser(me, author, await getRel(me, r.author_id))) : null,
          });
        }
        return json({ replies });
      }
      if (req.method === 'POST' && sub === 'replies') {
        const text = String(body.body ?? '').trim().slice(0, 280);
        if (!text) return json({ error: 'empty' }, 400);
        const { data: reply, error } = await svc.from('post_replies')
          .insert({ post_id: postId, author_id: me, body: text }).select().single();
        if (error) return json({ error: 'save_failed' }, 500);
        const { data: author } = await svc.from('profiles').select('*').eq('id', me).maybeSingle();
        return json({ reply: {
          id: reply.id, body: reply.body, created_at: reply.created_at, mine: true,
          author: author ? { id: author.id, name: author.name, hue: author.hue, avatar_url: await signedUrl(author.avatar_path), connected: true, grant: 100, meter: null } : null,
        } });
      }
    }

    return json({ error: 'not_found' }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: 'internal' }, 500);
  }
});
