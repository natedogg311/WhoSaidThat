import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const BASE = "https://natedogg311.github.io/WhoSaidThat/";
const NUDGE_HOURS = 20;

let ready = false;
async function setup() {
  if (ready) return;
  const { data } = await db.from("worduel_config").select("key,value");
  const k = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));
  webpush.setVapidDetails("mailto:nateandsteph@gmail.com", k.vapid_public, k.vapid_private);
  ready = true;
}

async function push(g: string, pids: string[], title: string, body: string, tag: string) {
  if (!pids.length) return 0;
  const { data: subs } = await db.from("wst_subs").select("endpoint,sub,pid").eq("group_code", g).in("pid", pids);
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(s.sub, JSON.stringify({ title, body, tag, url: BASE + "?g=" + g }), { TTL: 172800, urgency: "normal" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db.from("wst_subs").delete().eq("endpoint", s.endpoint);
      console.error("push failed", code, String(e));
    }
  }
  return sent;
}

// deterministic shuffle so everyone sees the same order
function shuffle<T>(arr: T[], seed: number) {
  const a = [...arr];
  let x = seed * 9301 + 49297;
  for (let i = a.length - 1; i > 0; i--) {
    x = (x * 9301 + 49297) % 233280;
    const j = Math.floor((x / 233280) * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function load(g: string) {
  const { data: group } = await db.from("wst_groups").select("*").eq("code", g).maybeSingle();
  if (!group) return null;
  const { data: players } = await db.from("wst_players").select("pid,name,color").eq("group_code", g).order("pid");
  return { group, players: players ?? [] };
}

async function latestRound(g: string) {
  const { data } = await db.from("wst_rounds").select("*").eq("group_code", g)
    .order("season", { ascending: false }).order("idx", { ascending: false }).limit(1).maybeSingle();
  return data;
}

async function openRound(g: string, season: number, idx: number) {
  const { data: q } = await db.from("wst_deck").select("text").eq("group_code", g).eq("season", season).eq("idx", idx).maybeSingle();
  if (!q) return null;
  const { data, error } = await db.from("wst_rounds").insert({ group_code: g, season, idx, text: q.text }).select().maybeSingle();
  if (error) return null; // someone else opened it
  return data;
}

async function seasonLength(g: string, season: number) {
  const { count } = await db.from("wst_deck").select("idx", { count: "exact", head: true }).eq("group_code", g).eq("season", season);
  return count ?? 0;
}

// Make sure there is a current round. Returns events to announce.
async function advance(g: string, nPlayers: number, allPids: string[]) {
  const { data: group } = await db.from("wst_groups").select("season").eq("code", g).single();
  let r = await latestRound(g);
  if (!r) {
    await openRound(g, group!.season, 1);
    return;
  }
  // answering -> guessing
  if (!r.guessing_at) {
    const { count } = await db.from("wst_answers").select("pid", { count: "exact", head: true }).eq("round_id", r.id);
    if ((count ?? 0) >= nPlayers) {
      const { data: upd } = await db.from("wst_rounds").update({ guessing_at: new Date().toISOString() }).eq("id", r.id).is("guessing_at", null).select("id");
      if (upd?.length) await push(g, allPids, "Everyone's answered", "Time to guess who said what.", `g${r.id}`);
    }
    return;
  }
  // guessing -> done
  if (!r.done_at) {
    const { count } = await db.from("wst_guesses").select("pid", { count: "exact", head: true }).eq("round_id", r.id);
    if ((count ?? 0) < nPlayers) return;
    const { data: upd } = await db.from("wst_rounds").update({ done_at: new Date().toISOString() }).eq("id", r.id).is("done_at", null).select("id");
    if (!upd?.length) return;
    r = { ...r, done_at: new Date().toISOString() };
    const len = await seasonLength(g, r.season);
    if (r.idx < len) {
      const nr = await openRound(g, r.season, r.idx + 1);
      if (nr) await push(g, allPids, "Results are in", "See who said what. The next question is up too.", `n${nr.id}`);
    } else {
      await push(g, allPids, `Season ${r.season} is done`, "See the recap and vote on whether to keep going.", `s${r.season}`);
    }
    return;
  }
  // season over: check votes
  const len = await seasonLength(g, r.season);
  if (r.idx >= len) {
    const { data: votes } = await db.from("wst_votes").select("yes").eq("group_code", g).eq("season", r.season);
    if ((votes ?? []).length >= nPlayers && votes!.every((v) => v.yes)) {
      const next = r.season + 1;
      if (await seasonLength(g, next)) {
        await db.from("wst_groups").update({ season: next }).eq("code", g).eq("season", r.season);
        const nr = await openRound(g, next, 1);
        if (nr) await push(g, allPids, `Season ${next} is open`, "Everyone voted to keep going. The first question is up.", `n${nr.id}`);
      }
    }
  }
}

async function roundDetail(r: any, players: any[]) {
  const { data: answers } = await db.from("wst_answers").select("id,pid,text").eq("round_id", r.id);
  const { data: guesses } = await db.from("wst_guesses").select("pid,guesses,funny").eq("round_id", r.id);
  return { answers: answers ?? [], guesses: guesses ?? [] };
}

function results(r: any, answers: any[], guesses: any[], players: any[]) {
  const list = shuffle(answers, r.id).map((a) => {
    const knew = guesses.filter((g) => g.pid !== a.pid && g.guesses?.[a.id] === a.pid).map((g) => g.pid);
    const funny = guesses.filter((g) => g.funny === a.id).length;
    return { pid: a.pid, text: a.text, knew, funny };
  });
  const scores = Object.fromEntries(guesses.map((g) => [g.pid,
    answers.filter((a) => a.pid !== g.pid && g.guesses?.[a.id] === a.pid).length]));
  return { id: r.id, season: r.season, idx: r.idx, text: r.text, answers: list, scores };
}

async function state(g: string, me: string) {
  const L = await load(g);
  if (!L) return json({ error: "no group" }, 404);
  const { group, players } = L;
  const pids = players.map((p) => p.pid);
  await advance(g, pids.length, pids);
  const { data: grp } = await db.from("wst_groups").select("*").eq("code", g).single();
  const r = await latestRound(g);
  const out: any = { group: { name: grp.name, season: grp.season }, players, me };
  if (!r) return json({ ...out, stage: "empty" });
  out.seasonLength = await seasonLength(g, r.season);
  const { answers, guesses } = await roundDetail(r, players);
  const now = Date.now();
  const cd = (t: string | null) => (t ? new Date(t).getTime() + NUDGE_HOURS * 3600e3 : 0);
  out.round = { id: r.id, season: r.season, idx: r.idx, text: r.text };
  if (!r.guessing_at) {
    const mine = answers.find((a) => a.pid === me);
    out.stage = "answer";
    out.myAnswer = mine?.text ?? null;
    out.done = answers.length;
    out.total = pids.length;
    out.nudgeReadyAt = cd(r.nudge_answer_at) > now ? cd(r.nudge_answer_at) : 0;
  } else if (!r.done_at) {
    out.stage = "guess";
    out.answers = shuffle(answers, r.id).map((a) => ({ id: a.id, text: a.text, mine: a.pid === me }));
    const mg = guesses.find((x) => x.pid === me);
    out.myGuess = mg ? { guesses: mg.guesses, funny: mg.funny } : null;
    out.done = guesses.length;
    out.total = pids.length;
    out.nudgeReadyAt = cd(r.nudge_guess_at) > now ? cd(r.nudge_guess_at) : 0;
  } else {
    out.stage = "seasonEnd";
    const { data: votes } = await db.from("wst_votes").select("pid,yes").eq("group_code", g).eq("season", r.season);
    out.myVote = votes?.find((v) => v.pid === me)?.yes ?? null;
    out.votesIn = votes?.length ?? 0;
    out.votesYes = votes?.filter((v) => v.yes).length ?? 0;
    out.total = pids.length;
    out.nextSeasonReady = (await seasonLength(g, r.season + 1)) > 0;
  }
  // history: all finished rounds, newest first
  const { data: doneRounds } = await db.from("wst_rounds").select("*").eq("group_code", g).not("done_at", "is", null)
    .order("season", { ascending: false }).order("idx", { ascending: false });
  const hist = [];
  for (const dr of doneRounds ?? []) {
    const d = await roundDetail(dr, players);
    hist.push(results(dr, d.answers, d.guesses, players));
  }
  out.history = hist;
  return json(out);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    await setup();
    const b = await req.json();
    const g = String(b.g || "");
    const me = String(b.me || "");
    const L = await load(g);
    if (!L) return json({ error: "no group" }, 404);
    const pids = L.players.map((p) => p.pid);
    if (b.action !== "players" && !pids.includes(me)) return json({ error: "who are you" }, 400);

    if (b.action === "players") return json({ group: { name: L.group.name }, players: L.players });
    if (b.action === "state") return await state(g, me);

    if (b.action === "answer") {
      const text = String(b.text || "").trim().slice(0, 280);
      if (!text) return json({ error: "empty" }, 400);
      const r = await latestRound(g);
      if (!r || r.guessing_at) return json({ error: "closed" }, 409);
      await db.from("wst_answers").upsert({ round_id: r.id, pid: me, text }, { onConflict: "round_id,pid" });
      return await state(g, me);
    }

    if (b.action === "guess") {
      const r = await latestRound(g);
      if (!r || !r.guessing_at || r.done_at) return json({ error: "closed" }, 409);
      const { data: answers } = await db.from("wst_answers").select("id,pid").eq("round_id", r.id);
      const others = (answers ?? []).filter((a) => a.pid !== me);
      const gs = b.guesses || {};
      const picked = others.map((a) => gs[a.id]);
      const valid = picked.every((p) => pids.includes(p) && p !== me) && new Set(picked).size === others.length;
      if (!valid) return json({ error: "bad guesses" }, 400);
      const clean = Object.fromEntries(others.map((a) => [a.id, gs[a.id]]));
      const funny = others.some((a) => a.id === b.funny) ? b.funny : null;
      await db.from("wst_guesses").upsert({ round_id: r.id, pid: me, guesses: clean, funny }, { onConflict: "round_id,pid" });
      return await state(g, me);
    }

    if (b.action === "nudge") {
      const r = await latestRound(g);
      if (!r || r.done_at) return json({ sent: 0 });
      const stage = r.guessing_at ? "guess" : "answer";
      const col = stage === "guess" ? "nudge_guess_at" : "nudge_answer_at";
      const last = r[col] ? new Date(r[col]).getTime() : 0;
      if (Date.now() - last < NUDGE_HOURS * 3600e3) return json({ sent: 0, cooldown: true });
      const tbl = stage === "guess" ? "wst_guesses" : "wst_answers";
      const { data: doneRows } = await db.from(tbl).select("pid").eq("round_id", r.id);
      const done = new Set((doneRows ?? []).map((x) => x.pid));
      if (!done.has(me)) return json({ error: "finish yours first" }, 400);
      const waiting = pids.filter((p) => !done.has(p));
      let q = db.from("wst_rounds").update({ [col]: new Date().toISOString() }).eq("id", r.id);
      q = r[col] ? q.eq(col, r[col]) : q.is(col, null);
      const { data: upd } = await q.select("id");
      if (!upd?.length) return json({ sent: 0, cooldown: true });
      const body = stage === "guess"
        ? "The group is waiting on your guesses. It only takes a minute when you get a chance."
        : "The group is waiting on your answer. It only takes a few seconds when you get a chance.";
      const sent = await push(g, waiting, "Who Said That?", body, `nudge${r.id}${stage}`);
      return json({ sent, ok: true });
    }

    if (b.action === "vote") {
      const r = await latestRound(g);
      if (!r?.done_at) return json({ error: "not yet" }, 409);
      await db.from("wst_votes").upsert({ group_code: g, season: r.season, pid: me, yes: !!b.yes }, { onConflict: "group_code,season,pid" });
      return await state(g, me);
    }

    if (b.action === "sub") {
      if (!b.sub?.endpoint) return json({ error: "bad" }, 400);
      await db.from("wst_subs").upsert({ endpoint: b.sub.endpoint, group_code: g, pid: me, sub: b.sub });
      return json({ ok: true });
    }
    if (b.action === "test") {
      return json({ sent: await push(g, [me], "Alerts are on", "You'll get a ping when there's a new question or it's time to guess.", "test") });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
