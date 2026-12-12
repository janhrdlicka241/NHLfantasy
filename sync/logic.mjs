// Čistá herní logika – bez sítě a databáze, aby šla testovat.
export const SLOTS = [
  { key: "F1", pos: "F" }, { key: "F2", pos: "F" }, { key: "F3", pos: "F" },
  { key: "D1", pos: "D" }, { key: "G1", pos: "G" },
];
export const MAX_GAMES = 84; // sezóna 2026/27 má 84 zápasů
export const DEADLINE_H = 48;
export const MISS_LIMIT = { F: 2, D: 2, G: 3 }; // brankáři sedí častěji, proto 3

export const fantasyPos = (code) => (code === "D" ? "D" : code === "G" ? "G" : "F");
export function points(pos, g, a, so) {
  if (pos === "F") return 2 * g + a;
  if (pos === "D") return 3 * g + a;
  return a + 5 * so;
}
// datum zápasu podle NHL (Amerika); zářijové zápasy na začátku sezóny patří do října
export const monthKey = (nhlDate) => (nhlDate.slice(5, 7) === "09" ? nhlDate.slice(0, 4) + "-10" : nhlDate.slice(0, 7));

let idSeq = 0;
const genId = () => `${Date.now().toString(36)}${(idSeq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function newState(base) {
  return {
    league: base.league, rosters: base.rosters || {}, rosterPicks: base.rosterPicks || {},
    picks: base.picks || [], injuries: base.injuries || [], months: base.months || {},
    meta: base.meta || {}, feed: [], dirty: new Set(), log: [],
  };
}
const mark = (st, path) => st.dirty.add(path);
const feed = (st, ts, kind, txt, owner = null) => st.feed.push({ ts, kind, txt, owner });

// --- vlastnictví ---
export function ownedIds(st, exceptOwner = null) {
  const s = new Set();
  for (const [o, r] of Object.entries(st.rosters)) {
    if (o === exceptOwner || !r.slots) continue;
    for (const sl of r.slots) { if (sl.base?.id) s.add(sl.base.id); if (sl.sub?.id) s.add(sl.sub.id); }
  }
  return s;
}
export const openInjury = (st, owner, slotKey) => st.injuries.find((i) => i.active && i.owner === owner && i.slot === slotKey);

// --- pool: { skaters:[[id,name,team,posCode,gp,g,a]], goalies:[[id,name,team,gp,w,l,ot,gaa,sv,so]] } ---
// Doplní do poolu hráče ze soupisek, kteří ještě nemají statistiky; u ostatních aktualizuje tým
export function mergeRosters(pool, roster) {
  const sk = new Map(pool.skaters.map((r) => [r[0], r])), go = new Map(pool.goalies.map((r) => [r[0], r]));
  let added = 0;
  for (const p of roster) {
    if (!p.id || !p.name) continue;
    if (p.pos === "G") {
      if (go.has(p.id)) go.get(p.id)[2] = p.team;
      else { const r = [p.id, p.name, p.team, 0, 0, 0, 0, null, null, 0]; pool.goalies.push(r); go.set(p.id, r); added++; }
    } else {
      if (sk.has(p.id)) sk.get(p.id)[2] = p.team;
      else { const r = [p.id, p.name, p.team, p.pos, 0, 0, 0]; pool.skaters.push(r); sk.set(p.id, r); added++; }
    }
  }
  return added;
}
// Pro uložení do Firestore: řádky jako objekty (pole v poli Firestore neumí)
export function encodePool(pool) {
  return {
    skaters: pool.skaters.map(([i, n, t, p, gp, g, a, c, r]) => ({ i, n, t, p, gp, g, a, ...(c ? { c } : {}), ...(r ? { r: 1 } : {}) })),
    goalies: pool.goalies.map(([i, n, t, gp, w, l, ot, gaa, sv, so, c]) => ({ i, n, t, gp, w, l, ot, gaa, sv, so, ...(c ? { c } : {}) })),
  };
}
export function poolIndex(pool) {
  const m = new Map();
  for (const r of pool.skaters) m.set(r[0], { id: r[0], name: r[1], team: r[2], pos: fantasyPos(r[3]), score: r[5] + r[6] });
  for (const r of pool.goalies) m.set(r[0], { id: r[0], name: r[1], team: r[2], pos: "G", score: r[9] * 100 + r[4] });
  return m;
}
export function bestFree(st, idx, pos) {
  const owned = ownedIds(st);
  let best = null;
  for (const p of idx.values()) if (p.pos === pos && !owned.has(p.id) && (!best || p.score > best.score)) best = p;
  return best;
}

// Aktualizace týmů NHL (výměny hráčů mezi kluby)
export function refreshTeams(st, idx) {
  for (const [o, r] of Object.entries(st.rosters)) for (const sl of r.slots || []) {
    for (const k of ["base", "sub"]) {
      const p = sl[k] && idx.get(sl[k].id);
      if (p && p.team && p.team !== sl[k].team) { sl[k].team = p.team; mark(st, `rosters/${o}`); }
    }
  }
}

// --- 1) potvrzení základních sestav ---
export function applyRosterPicks(st, idx, teamGP, now) {
  const pending = Object.values(st.rosterPicks).filter((p) => p.status === "pending" && p.confirmedAt)
    .sort((a, b) => a.confirmedAt.localeCompare(b.confirmedAt));
  for (const rp of pending) {
    const owner = rp.owner, roster = st.rosters[owner];
    if (!roster || roster.locked) { rp.status = "rejected"; rp.reason = "Sestava už je potvrzená."; mark(st, `rosterPicks/${owner}`); continue; }
    const owned = ownedIds(st, owner), seen = new Set(), errs = [], slots = [];
    for (const s of SLOTS) {
      const pid = rp.players?.[s.key]?.id, p = pid && idx.get(pid);
      if (!p) { errs.push(`${s.key}: chybí hráč`); continue; }
      if (p.pos !== s.pos) { errs.push(`${p.name} nehraje na pozici ${s.pos}`); continue; }
      if (owned.has(p.id) || seen.has(p.id)) { errs.push(`${p.name} už má někdo jiný`); continue; }
      seen.add(p.id);
      slots.push({ key: s.key, pos: s.pos, base: { id: p.id, name: p.name, team: p.team }, sub: null,
        games: Math.min(teamGP[p.team] || 0, MAX_GAMES), activeFrom: now, baseMissed: 0, subMissed: 0 });
    }
    if (errs.length) {
      rp.status = "rejected"; rp.reason = errs.join(" · ");
      feed(st, now, "warn", `${owner}: sestavu nešlo potvrdit – ${rp.reason}. Uprav ji a potvrď znovu.`, owner);
    } else {
      roster.slots = slots; roster.locked = true; roster.lockedAt = now;
      rp.status = "ok";
      feed(st, now, "ok", `${owner} potvrdil sestavu: ${slots.map((s) => s.base.name).join(", ")}.`, owner);
      mark(st, `rosters/${owner}`);
    }
    mark(st, `rosterPicks/${owner}`);
  }
}

// --- 2) výběry náhradníků ---
function assignSub(st, inj, p, now, how) {
  const roster = st.rosters[inj.owner], slot = roster.slots.find((s) => s.key === inj.slot);
  slot.sub = { id: p.id, name: p.name, team: p.team, since: now }; slot.subMissed = 0;
  inj.needPick = false; inj.sub = { id: p.id, name: p.name, team: p.team };
  mark(st, `rosters/${inj.owner}`); mark(st, `injuries/${inj.id}`);
  feed(st, now, "ok", how === "auto"
    ? `${inj.owner}: lhůta vypršela, automaticky nasazen ${p.name} (${p.team}) za ${inj.player.name}.`
    : `${inj.owner}: ${p.name} (${p.team}) nastupuje za ${inj.player.name} od dalšího zápasu.`, inj.owner);
}
export function applyPicks(st, idx, now) {
  for (const pk of [...st.picks].filter((p) => p.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const inj = st.injuries.find((i) => i.id === pk.injuryId && i.active);
    const p = idx.get(pk.playerId);
    let reason = null;
    if (!inj) reason = "Zranění už není aktivní.";
    else if (inj.owner !== pk.owner) reason = "Náhradníka vybírá jen majitel týmu.";
    else if (!inj.needPick) reason = "Náhradník už je vybraný.";
    else if (!p) reason = "Hráč nenalezen.";
    else if (p.pos !== inj.pos) reason = `${p.name} nehraje na správné pozici.`;
    else if (ownedIds(st).has(p.id)) reason = `${p.name} už má někdo jiný.`;
    if (reason) {
      pk.status = "rejected"; pk.reason = reason;
      if (inj) feed(st, now, "warn", `${pk.owner}: výběr ${pk.name} neprošel – ${reason}`, pk.owner);
    } else { pk.status = "ok"; assignSub(st, inj, p, now, "pick"); }
    mark(st, `picks/${pk.id}`);
  }
}
export function applyDeadlines(st, idx, now) {
  for (const inj of st.injuries) {
    if (!inj.active || !inj.needPick || inj.deadline > now) continue;
    const p = bestFree(st, idx, inj.pos);
    if (p) assignSub(st, inj, p, now, "auto");
  }
}

// --- 3) zpracování odehraného zápasu ---
// game: {id, date:"YYYY-MM-DD" (NHL), start: ISO, away, home}
// box: odpověď /gamecenter/{id}/boxscore, landing: /gamecenter/{id}/landing
export function parseGame(box, landing) {
  const lineup = new Set(), so = new Set(), ga = new Map();
  const pbs = box.playerByGameStats || {};
  for (const side of ["awayTeam", "homeTeam"]) {
    const t = pbs[side] || {};
    for (const p of [...(t.forwards || []), ...(t.defense || [])]) lineup.add(p.playerId);
    const played = [];
    for (const g of t.goalies || []) {
      lineup.add(g.playerId);
      if (g.toi && g.toi !== "00:00") played.push(g);
    }
    if (played.length === 1 && (played[0].goalsAgainst ?? 1) === 0) so.add(played[0].playerId);
  }
  const ga2 = new Map(); // id -> {g,a}
  const add = (id, k) => { const r = ga2.get(id) || { g: 0, a: 0 }; r[k]++; ga2.set(id, r); };
  for (const per of landing?.summary?.scoring || []) {
    if (per.periodDescriptor?.periodType === "SO") continue;
    for (const goal of per.goals || []) {
      if (goal.playerId) add(goal.playerId, "g");
      for (const as of goal.assists || []) if (as.playerId) add(as.playerId, "a");
    }
  }
  return { lineup, so, stats: ga2 };
}

// Góly zápasu pro záložku Zápasy: [{p (třetina, 4+ = prodl.), t, team, s:{id,n}, a:[{id,n}], k: PP|SH|EN}]
export function parseGoals(landing) {
  const nm = (o) => o?.lastName?.default || o?.name?.default || "";
  const out = [];
  for (const per of landing?.summary?.scoring || []) {
    if (per.periodDescriptor?.periodType === "SO") continue;
    const p = per.periodDescriptor?.number || 0;
    for (const g of per.goals || []) {
      const st = (g.strength || "").toLowerCase();
      const k = g.goalModifier === "empty-net" ? "EN" : st === "pp" ? "PP" : st === "sh" ? "SH" : null;
      out.push({ p, t: g.timeInPeriod || "", team: g.teamAbbrev?.default || g.teamAbbrev || "",
        s: { id: g.playerId, n: nm(g) }, a: (g.assists || []).map((x) => ({ id: x.playerId, n: nm(x) })), ...(k ? { k } : {}),
        ...(g.highlightClipSharingUrl ? { v: g.highlightClipSharingUrl } : {}) });
    }
  }
  return out;
}

// Kdo z našich hráčů v zápase nastoupil a kolik by dostal bodů (jen pro zobrazení v záložce Zápasy)
export function appearances(st, game, parsed) {
  const { lineup, so, stats } = parsed, out = [];
  for (const [owner, roster] of Object.entries(st.rosters)) {
    if (!roster.locked) continue;
    for (const slot of roster.slots) {
      if (game.start <= slot.activeFrom) continue;
      const cand = slot.sub && game.start > slot.sub.since && lineup.has(slot.sub.id) ? slot.sub : lineup.has(slot.base.id) ? slot.base : null;
      if (!cand) continue;
      const s = stats.get(cand.id) || { g: 0, a: 0 };
      const shut = slot.pos === "G" && so.has(cand.id) ? 1 : 0, g = slot.pos === "G" ? 0 : s.g;
      out.push({ owner, id: cand.id, name: cand.name, team: cand.team, pos: slot.pos, g, a: s.a, so: shut, pts: points(slot.pos, g, s.a, shut) });
    }
  }
  return out;
}

// Body z Excelu: aplikace nepočítá body hráče u majitele za zápasy před zadaným časem (manual.excelUntil)
const blocked = (st, owner, id, start) => (st.noPts || []).some((b) => b.owner === owner && b.id === id && start < b.until);
function addMonth(st, date, owner, who, slot, role, g, a, so, pts, start) {
  if (start && blocked(st, owner, who.id, start)) return false;
  const key = monthKey(date);
  const m = st.months[key] ||= { key, owners: {}, paid: false };
  if (m.locked) return false; // uzavřený měsíc (říjen z Excelu)
  const o = m.owners[owner] ||= { pts: 0, players: {} };
  const p = o.players[who.id] ||= { name: who.name, team: who.team, pos: slot.pos, slot: slot.key, role, gp: 0, g: 0, a: 0, so: 0, pts: 0 };
  p.gp++; p.g += g; p.a += a; p.so += so; p.pts += pts; p.team = who.team; o.pts += pts;
  mark(st, `months/${key}`);
  return true;
}

// Zpětné započítání: sestavy potvrzené do konce října se počítají od začátku sezóny.
// retro = { fromIso, untilIso, month }  → vrací množinu majitelů, které je potřeba přepočítat
export function prepareRetro(st, retro) {
  const owners = new Set();
  // říjen z Excelu se nahrazuje skutečnými body ze sestav
  if (st.months[retro.month]?.locked) { st.months[retro.month] = { key: retro.month, owners: {}, paid: false }; mark(st, `months/${retro.month}`); }
  for (const [owner, roster] of Object.entries(st.rosters)) {
    if (!roster.locked || roster.retroDone === retro.version || !(roster.lockedAt < retro.untilIso)) continue;
    for (const sl of roster.slots) { sl.activeFrom = retro.fromIso; sl.games = 0; sl.baseMissed = 0; sl.subMissed = 0; sl.basePlayed = 0; sl.missBuf = []; }
    for (const inj of st.injuries) if (inj.active && inj.owner === owner) {
      inj.missedList = []; inj.subList = [];
      if (!inj.since) inj.since = inj.openedAt; // staré zranění platí od zjištění, ne od začátku sezóny
      mark(st, `injuries/${inj.id}`);
    }
    roster.retroDone = retro.version;
    const m = st.months[retro.month];
    if (m?.owners?.[owner]) { delete m.owners[owner]; mark(st, `months/${retro.month}`); }
    owners.add(owner); mark(st, `rosters/${owner}`);
  }
  return owners;
}

// Ruční úpravy (seed/manual.json):
//  points: pevné body připsané do měsíce (říjnoví náhradníci z Excelu)
//  subs:   náhradník nasazený ručně za základního hráče od teď
export function applyManual(st, manual, idx, now) {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  for (const m of manual.points || []) {
    const mon = st.months[m.month] ||= { key: m.month, owners: {}, paid: false };
    const o = mon.owners[m.owner] ||= { pts: 0, players: {} };
    const key = "rucne-" + norm(m.name).replace(/[^a-z0-9]+/g, "-");
    const pts = points(m.pos, m.g || 0, m.a || 0, m.so || 0);
    const old = o.players[key];
    if (old && old.pts === pts && old.g === (m.g || 0) && old.a === (m.a || 0)) continue;
    if (old) o.pts -= old.pts;
    o.players[key] = { name: m.name, team: m.team || "", pos: m.pos, role: "sub", manual: true, gp: null, g: m.g || 0, a: m.a || 0, so: m.so || 0, pts };
    o.pts += pts; mark(st, `months/${m.month}`);
  }
  for (const s of manual.subs || []) {
    if (s.afterBaseGames != null || s.missFrom || s.slotRedo) continue; // řeší applyManualPre / prepareSlotRedo
    const key = `${s.owner}|${s.replaces}|${s.sub}|${s.subGames ?? ""}`;
    if ((st.meta.manualDone || []).includes(key)) continue;
    const roster = st.rosters[s.owner];
    if (!roster?.locked) { st.log.push({ warn: `Ruční náhradník ${s.sub}: ${s.owner} ještě nemá potvrzenou sestavu.` }); continue; }
    let slot;
    if (s.replaces === "auto" && now >= "2026-11-01T04:00:00Z") { (st.meta.manualDone ||= []).push(key); continue; } // jen pro říjen
    if (s.replaces === "auto") {
      // za toho hráče na stejné pozici, který teď nehraje (nejvíc vynechaných zápasů v řadě)
      const free = roster.slots.filter((x) => x.pos === s.pos && !x.sub && x.baseMissed > 0).sort((a, b) => b.baseMissed - a.baseMissed);
      slot = free[0];
      if (!slot) { st.log.push({ info: `Ruční náhradník ${s.sub} (${s.owner}): všichni hráči na pozici ${s.pos} teď hrají – náhradník není potřeba.` }); continue; }
    } else slot = roster.slots.find((x) => norm(x.base.name).endsWith(norm(s.replaces)));
    if (!slot) { st.log.push({ warn: `Ruční náhradník: ${s.owner} nemá v sestavě ${s.replaces}.` }); (st.meta.manualDone ||= []).push(key); continue; }
    const cands = [...idx.values()].filter((p) => p.pos === slot.pos && norm(p.name).endsWith(norm(s.sub)));
    const p = cands.find((x) => !s.team || x.team === s.team) || cands[0];
    if (!p) { st.log.push({ warn: `Ruční náhradník ${s.sub} nenalezen.` }); continue; }
    const ownOther = roster.slots.some((x) => x !== slot && (x.base.id === p.id || x.sub?.id === p.id));
    if (ownedIds(st, s.owner).has(p.id) || ownOther) { st.log.push({ warn: `Ruční náhradník ${p.name} už má někdo jiný.` }); (st.meta.manualDone ||= []).push(key); continue; }
    let inj = openInjury(st, s.owner, slot.key);
    if (!inj) {
      inj = { id: genId(), owner: s.owner, slot: slot.key, pos: slot.pos, player: { ...slot.base }, needPick: false, sub: null, missedList: [...(slot.missBuf || [])],
        openedAt: now, since: now, deadline: now, missed: slot.baseMissed, status: "", ret: "", active: true };
      st.injuries.push(inj);
    }
    slot.sub = { id: p.id, name: p.name, team: p.team, since: now }; slot.subMissed = 0;
    inj.needPick = false; inj.sub = { id: p.id, name: p.name, team: p.team };
    if (s.subGames != null) {
      // banka hned: kolik zápasů základní hráč vynechal mínus kolik jich náhradník už odehrál
      slot.bank = Math.max(0, (s.baseMissed ?? slot.baseMissed ?? 0) - s.subGames);
      slot.bankInit = true; slot.bankMode = true; inj.bankMode = true; inj.bank = slot.bank; inj.baseBack = false;
      st.log.push({ info: `${s.owner}: ${slot.base.name} vynechal ${s.baseMissed ?? slot.baseMissed} zápasů, ${p.name} jich odehrál ${s.subGames} → v bance ${slot.bank}.` });
    }
    mark(st, `rosters/${s.owner}`); mark(st, `injuries/${inj.id}`);
    feed(st, now, "ok", `${s.owner}: ${p.name} (${p.team}) hraje za ${slot.base.name}, který vynechal posledních ${slot.baseMissed} zápasů (zadáno ručně).`, s.owner);
    (st.meta.manualDone ||= []).push(key);
  }
}

// Ruční náhradník „po N zápasech základního hráče“ (např. Barkov odehrál 2, pak Eichel):
// nastaví se před přepočtem a nasadí se v okamžiku prvního zápasu po N odehraných.
function installPending(st, owner, slot, game, now) {
  const p = slot.pendingSub;
  const since = new Date(Date.parse(game.start) - 1000).toISOString();
  const inj = { id: genId(), owner, slot: slot.key, pos: slot.pos, player: { ...slot.base }, needPick: false,
    sub: { id: p.id, name: p.name, team: p.team }, openedAt: since, since, deadline: since, missed: 0,
    status: "", ret: "", active: true, bankMode: true, bank: 0, manual: true };
  st.injuries.push(inj);
  const subSince = p.subFrom ? pragueMidnight(p.subFrom) : since; // náhradník hraje od půlnoci daného dne našeho času
  slot.sub = { id: p.id, name: p.name, team: p.team, since: subSince, ...(p.pointsFrom ? { pointsFrom: p.pointsFrom } : {}) }; slot.subMissed = 0;
  slot.bankMode = true; slot.bankInit = true; slot.bank = 0;
  p.installed = true;
  mark(st, `injuries/${inj.id}`); mark(st, `rosters/${owner}`);
}
export function applyManualPre(st, manual, idx, retroOwners, now) {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  st.noPts = [];
  for (const e of manual.excelUntil || []) {
    const roster = st.rosters[e.owner];
    const ids = new Set();
    for (const sl of roster?.slots || []) for (const p of [sl.base, sl.sub, sl.pendingSub]) if (p && norm(p.name).endsWith(norm(e.name))) ids.add(p.id);
    for (const p of idx.values()) if (norm(p.name).endsWith(norm(e.name)) && (!e.team || p.team === e.team)) ids.add(p.id);
    for (const id of ids) st.noPts.push({ owner: e.owner, id, until: e.until });
  }
  for (const s of manual.subs || []) {
    if ((s.afterBaseGames == null && !s.missFrom) || s.slotRedo || !retroOwners.has(s.owner)) continue;
    const roster = st.rosters[s.owner];
    const slot = roster?.slots?.find((x) => norm(x.base.name).endsWith(norm(s.replaces)));
    if (!slot) { st.log.push({ warn: `Ruční náhradník: ${s.owner} nemá v sestavě ${s.replaces}.` }); continue; }
    const p = [...idx.values()].find((x) => x.pos === slot.pos && norm(x.name).endsWith(norm(s.sub)) && (!s.team || x.team === s.team));
    if (!p) { st.log.push({ warn: `Ruční náhradník ${s.sub} nenalezen.` }); continue; }
    // dřívější ruční nasazení téhož náhradníka zrušit – přepočet ho nastaví znovu správně
    for (const inj of st.injuries) if (inj.active && inj.owner === s.owner && inj.slot === slot.key) { inj.active = false; inj.closedAt = now; mark(st, `injuries/${inj.id}`); }
    slot.sub = null; slot.bank = 0; slot.bankMode = false; slot.bankInit = false; slot.basePlayed = 0;
    slot.pendingSub = { id: p.id, name: p.name, team: p.team, after: s.afterBaseGames ?? 0,
      ...(s.missFrom ? { missFrom: s.missFrom } : {}), ...(s.subFrom ? { subFrom: s.subFrom } : {}), ...(s.pointsFrom ? { pointsFrom: s.pointsFrom } : {}) };
    mark(st, `rosters/${s.owner}`);
    st.log.push({ info: s.missFrom ? `${s.owner}: ${slot.base.name} chybí od ${s.missFrom}, ${p.name} za něj hraje od ${s.subFrom || s.missFrom}.` : `${s.owner}: ${p.name} nastoupí za ${slot.base.name} po jeho ${s.afterBaseGames}. zápase.` });
  }
}

export const pragueDate = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });
export function pragueMidnight(date) {
  // UTC okamžik půlnoci v Praze pro dané datum (zohlední letní/zimní čas)
  const guess = Date.parse(`${date}T00:00:00Z`);
  const h = +new Date(guess).toLocaleString("en-US", { timeZone: "Europe/Prague", hour: "numeric", hour12: false });
  return new Date(guess - (h % 24) * 3600e3).toISOString();
}

// Přepočet jednoho místa v sestavě od začátku sezóny (např. Luukkonen za Gustavssona u Šrámy).
// Vrací Map(majitel -> Set(místa)) pro zpracování zápasů.
export function prepareSlotRedo(st, manual, idx, fromIso, now) {
  const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const out = new Map();
  st.meta.slotRedoDone ||= [];
  for (const s of manual.subs || []) {
    if (!s.slotRedo) continue;
    const key = `${s.owner}|${s.replaces}|${s.sub}|${s.slotRedo}`;
    if (st.meta.slotRedoDone.includes(key)) continue;
    const roster = st.rosters[s.owner];
    if (!roster?.locked) { st.log.push({ warn: `Přepočet místa: ${s.owner} nemá potvrzenou sestavu.` }); continue; }
    const slot = roster.slots.find((x) => norm(x.base.name).endsWith(norm(s.replaces)));
    if (!slot) { st.log.push({ warn: `Přepočet místa: ${s.owner} nemá v sestavě ${s.replaces}.` }); st.meta.slotRedoDone.push(key); continue; }
    const p = [...idx.values()].find((x) => x.pos === slot.pos && norm(x.name).endsWith(norm(s.sub)) && (!s.team || x.team === s.team));
    if (!p) { st.log.push({ warn: `Přepočet místa: ${s.sub} nenalezen.` }); continue; }
    const own = ownedIds(st, s.owner);
    if (own.has(p.id)) { st.log.push({ warn: `Přepočet místa: ${p.name} už má někdo jiný.` }); st.meta.slotRedoDone.push(key); continue; }
    // výměna základního hráče (např. Wallstedt → Gustavsson); hráč na IR nemusí být v seznamu NHL, pak použijeme zadané ID
    let removedBase = null;
    if (s.newBase) {
      const nb = [...idx.values()].find((x) => x.pos === slot.pos && norm(x.name).endsWith(norm(s.newBase.name)) && (!s.newBase.team || x.team === s.newBase.team))
        || (s.newBase.id ? { id: s.newBase.id, name: s.newBase.fullName || s.newBase.name, team: s.newBase.team } : null);
      if (!nb) { st.log.push({ warn: `Přepočet místa: ${s.newBase.name} nenalezen.` }); continue; }
      if (own.has(nb.id)) { st.log.push({ warn: `Přepočet místa: ${nb.name} už má někdo jiný.` }); st.meta.slotRedoDone.push(key); continue; }
      removedBase = slot.base;
      slot.base = { id: nb.id, name: nb.name, team: nb.team };
    }
    // zrušit dosavadní zranění a body tohoto místa
    for (const inj of st.injuries) if (inj.active && inj.owner === s.owner && inj.slot === slot.key) { inj.active = false; inj.closedAt = now; inj.replaced = true; mark(st, `injuries/${inj.id}`); }
    for (const [mk, m] of Object.entries(st.months)) {
      const o = m.owners?.[s.owner]; if (!o || m.locked) continue;
      for (const [pid, pl] of Object.entries(o.players || {})) if (pl.slot === slot.key || Number(pid) === p.id || (removedBase && Number(pid) === removedBase.id)) { o.pts -= pl.pts || 0; delete o.players[pid]; mark(st, `months/${mk}`); }
    }
    Object.assign(slot, { activeFrom: fromIso, games: 0, baseMissed: 0, subMissed: 0, basePlayed: 0, missBuf: [], sub: null, bank: 0, bankMode: false, bankInit: false,
      pendingSub: { id: p.id, name: p.name, team: p.team, after: 0, missFrom: s.missFrom, subFrom: s.subFrom || s.missFrom } });
    mark(st, `rosters/${s.owner}`);
    if (!out.has(s.owner)) out.set(s.owner, new Set());
    out.get(s.owner).add(slot.key);
    st.meta.slotRedoDone.push(key);
    st.log.push({ info: `${s.owner}: místo ${slot.key} se přepočítá – ${removedBase ? `${removedBase.name} odebrán, základní ${slot.base.name}, ` : ""}${p.name} za ${slot.base.name} od ${s.missFrom}.` });
  }
  return out;
}

// opts.only = jen tito majitelé (zpětný přepočet), opts.quiet = neotvírat zranění (staré zápasy)
// --- Od listopadu: banka vynechaných zápasů ---
// Každý vynechaný zápas základního hráče (brankáře jen když není na soupisce zápasu) přidá 1 do banky,
// náhradník banku odehraje. Po návratu základního hráče náhradník dohraje zbytek banky a končí.
export const BANK_FROM = "2026-11-01";

// --- Kontrolní seznamy zápasů u zranění: co základní hráč vynechal a co náhradník odehrál ---
const oppOf = (game, team) => (game.away === team ? game.home : game.away);
const pushOnce = (arr, e) => { if (!arr.some((x) => x.id === e.id)) arr.push(e); };
function recMiss(st, slot, inj, game) {
  const e = { id: game.id, d: game.date, opp: oppOf(game, slot.base.team) };
  slot.missBuf ||= []; pushOnce(slot.missBuf, e); if (slot.missBuf.length > 30) slot.missBuf.shift();
  if (inj) { inj.missedList ||= []; for (const x of slot.missBuf) pushOnce(inj.missedList, x); inj.missedList.sort((a, b) => a.d.localeCompare(b.d)); mark(st, `injuries/${inj.id}`); }
}
function recPlay(st, inj, game, who, r) {
  if (!inj) return;
  inj.subList ||= [];
  pushOnce(inj.subList, { id: game.id, d: game.date, opp: oppOf(game, who.team), name: who.name, g: r.g, a: r.a, so: r.so, pts: r.pts, ...(r.excel ? { excel: true } : {}) });
  inj.subList.sort((a, b) => a.d.localeCompare(b.d)); mark(st, `injuries/${inj.id}`);
}
function credit(st, game, parsed, owner, who, slot, role) {
  if (slot.games >= MAX_GAMES) return null;
  slot.games++;
  const { so, stats } = parsed, s = stats.get(who.id) || { g: 0, a: 0 };
  const shut = slot.pos === "G" && so.has(who.id) ? 1 : 0, g = slot.pos === "G" ? 0 : s.g;
  const pts = points(slot.pos, g, s.a, shut);
  if ((role === "sub" && slot.sub?.pointsFrom && game.start < slot.sub.pointsFrom) || blocked(st, owner, who.id, game.start))
    return { g, a: s.a, so: shut, pts, excel: true }; // body za tyto zápasy jsou z Excelu
  if (addMonth(st, game.date, owner, who, slot, role, g, s.a, shut, pts, game.start))
    st.log.push({ date: game.date, gameId: game.id, owner, id: who.id, name: who.name, team: who.team, pos: slot.pos, g, a: s.a, so: shut, pts });
  return { g, a: s.a, so: shut, pts };
}
function bankSlot(st, game, parsed, now, owner, slot, opts) {
  const teams = [game.away, game.home], { lineup } = parsed;
  if (!slot.bankInit) { slot.bank = 0; slot.bankInit = true; } // banka začíná 1. 11. na nule – říjen už je započítaný
  slot.bank ||= 0;
  let inj = openInjury(st, owner, slot.key);
  if (inj?.since && game.start <= inj.since) inj = null;
  const dl = () => new Date(Date.parse(now) + DEADLINE_H * 3600e3).toISOString();
  if (teams.includes(slot.base.team)) {
    mark(st, `rosters/${owner}`);
    if (lineup.has(slot.base.id)) {
      slot.baseMissed = 0; slot.basePlayed = (slot.basePlayed || 0) + 1; slot.missBuf = [];
      if (inj && !inj.baseBack) {
        inj.baseBack = true; mark(st, `injuries/${inj.id}`);
        // od v1.43: při návratu se zápasy vyrovnají – co náhradník odehrál navíc, se odečte od konce i s body
        if (slot.bank < 0 && slot.sub) { trimSub(st, inj, owner, -slot.bank, now); slot.games = Math.max(0, (slot.games || 0) + slot.bank); slot.bank = 0; inj.bank = 0; }
        if (slot.bank > 0 && slot.sub) feed(st, now, "back", `${slot.base.name} (${owner}) se vrátil – ${slot.sub.name} dohraje ještě ${slot.bank} ${slot.bank === 1 ? "zápas" : slot.bank < 5 ? "zápasy" : "zápasů"}.`, owner);
      }
      credit(st, game, parsed, owner, slot.base, slot, "base");
    } else {
      slot.baseMissed++; slot.bank++;
      if (!inj) {
        inj = { id: genId(), owner, slot: slot.key, pos: slot.pos, player: { ...slot.base }, needPick: true, sub: null,
          openedAt: now, deadline: dl(), missed: 1, status: "", ret: "", active: true, bankMode: true };
        st.injuries.push(inj);
        feed(st, now, "warn", `${slot.base.name} (${owner}) vynechal zápas – vyber náhradníka.`, owner);
      } else { inj.baseBack = false; inj.missed = (inj.missed || 0) + 1; }
      recMiss(st, slot, inj, game);
      inj.bank = slot.bank; mark(st, `injuries/${inj.id}`);
    }
  }
  if (inj && slot.sub && game.start > slot.sub.since && teams.includes(slot.sub.team)) {
    // od v1.38: dokud se základní hráč nevrátil, počítá se každý zápas náhradníka (banka může jít do minusu);
    // po návratu náhradník dohraje jen kladný zbytek banky
    const canUse = slot.bank > 0 || !inj.baseBack;
    if (canUse) {
      mark(st, `rosters/${owner}`);
      if (lineup.has(slot.sub.id)) { slot.subMissed = 0; slot.bank--; const r = credit(st, game, parsed, owner, slot.sub, slot, "sub"); if (r) recPlay(st, inj, game, slot.sub, r); }
      else if (++slot.subMissed >= MISS_LIMIT[slot.pos]) {
        feed(st, now, "warn", `Náhradník ${slot.sub.name} (${owner}) vynechal ${slot.subMissed} zápasy – vyber dalšího náhradníka za ${slot.base.name}.`, owner);
        inj.needPick = true; inj.sub = null; inj.deadline = dl(); slot.sub = null;
      }
      inj.bank = slot.bank; mark(st, `injuries/${inj.id}`);
    }
  }
  if (inj && inj.baseBack && slot.bank <= 0) {
    inj.active = false; inj.closedAt = now; inj.bank = 0; mark(st, `injuries/${inj.id}`); mark(st, `rosters/${owner}`);
    feed(st, now, "back", slot.sub ? `${slot.sub.name} (${owner}) odehrál zápasy za ${slot.base.name} a končí – je znovu volný.` : `${slot.base.name} (${owner}) je zpátky v sestavě.`, owner);
    slot.sub = null; slot.bank = 0;
  }
}

export function processGame(st, game, parsed, now, opts = {}) {
  const teams = [game.away, game.home];
  const { lineup, so, stats } = parsed;
  for (const [owner, roster] of Object.entries(st.rosters)) {
    if (!roster.locked) continue;
    if (opts.only && !opts.only.has(owner)) continue;
    for (const slot of roster.slots) {
      if (opts.slots && !opts.slots.get(owner)?.has(slot.key)) continue;
      if (game.start <= slot.activeFrom) continue; // zápas před potvrzením sestavy
      const ps = slot.pendingSub;
      // data ručního náhradníka jsou v našem čase (Praha), ne podle kalendáře NHL
      if (ps && !ps.installed && [game.away, game.home].includes(slot.base.team)
        && (ps.missFrom ? pragueDate(game.start) >= ps.missFrom : (slot.basePlayed || 0) >= ps.after)) {
        installPending(st, owner, slot, game, now);
      }
      if (game.date >= BANK_FROM || slot.bankMode) { bankSlot(st, game, parsed, now, owner, slot, opts); continue; }
      let touched = false;
      let inj = openInjury(st, owner, slot.key);
      if (inj?.since && game.start <= inj.since) inj = null; // ručně zadané zranění platí až od zadání
      // základní hráč: návrat / vynechání
      if (teams.includes(slot.base.team)) {
        touched = true;
        if (lineup.has(slot.base.id)) {
          slot.baseMissed = 0; slot.basePlayed = (slot.basePlayed || 0) + 1; slot.missBuf = [];
          if (inj) {
            inj.active = false; inj.closedAt = now; mark(st, `injuries/${inj.id}`);
            feed(st, now, "back", `${slot.base.name} (${owner}) se vrátil do sestavy${slot.sub ? ` – ${slot.sub.name} končí a je znovu volný` : ""}.`, owner);
            slot.sub = null; inj = null;
          }
        } else {
          slot.baseMissed++;
          recMiss(st, slot, null, game);
          if (!inj && !opts.quiet && slot.baseMissed >= MISS_LIMIT[slot.pos]) {
            inj = { id: genId(), owner, slot: slot.key, pos: slot.pos, player: { ...slot.base }, needPick: true, sub: null,
              openedAt: now, deadline: new Date(Date.parse(now) + DEADLINE_H * 3600e3).toISOString(),
              missed: slot.baseMissed, status: "", ret: "", active: true };
            st.injuries.push(inj); mark(st, `injuries/${inj.id}`);
            feed(st, now, "warn", `${slot.base.name} (${owner}) vynechal ${slot.baseMissed} zápasy – vyber náhradníka do 48 h.`, owner);
          } else if (inj) { inj.missed = slot.baseMissed; mark(st, `injuries/${inj.id}`); }
          if (inj) recMiss(st, slot, inj, game);
        }
      }
      // náhradník: vynechání
      const subLive = slot.sub && game.start > slot.sub.since;
      if (subLive && teams.includes(slot.sub.team)) {
        touched = true;
        if (lineup.has(slot.sub.id)) slot.subMissed = 0;
        else if (++slot.subMissed >= MISS_LIMIT[slot.pos] && inj) {
          feed(st, now, "warn", `Náhradník ${slot.sub.name} (${owner}) vynechal ${slot.subMissed} zápasy – vyber dalšího náhradníka za ${slot.base.name} do 48 h.`, owner);
          inj.needPick = true; inj.sub = null; inj.deadline = new Date(Date.parse(now) + DEADLINE_H * 3600e3).toISOString();
          mark(st, `injuries/${inj.id}`); slot.sub = null;
        }
      }
      // kdo za místo hraje a čí zápasy se počítají
      const active = inj ? (slot.sub && game.start > slot.sub.since ? slot.sub : null) : slot.base;
      const countTeam = active ? active.team : slot.base.team;
      if (touched) mark(st, `rosters/${owner}`);
      if (!teams.includes(countTeam) || slot.games >= MAX_GAMES) continue;
      slot.games++; mark(st, `rosters/${owner}`);
      if (active && lineup.has(active.id)) {
        const s = stats.get(active.id) || { g: 0, a: 0 };
        const shut = slot.pos === "G" && so.has(active.id) ? 1 : 0;
        const g = slot.pos === "G" ? 0 : s.g; // gól brankáře zatím nebodujeme
        const pts = points(slot.pos, g, s.a, shut);
        const added = addMonth(st, game.date, owner, active, slot, active === slot.base ? "base" : "sub", g, s.a, shut, pts, game.start);
        if (inj && active !== slot.base) recPlay(st, inj, game, active, { g, a: s.a, so: shut, pts, excel: blocked(st, owner, active.id, game.start) });
        if (added) st.log.push({ date: game.date, gameId: game.id, owner, id: active.id, name: active.name, team: active.team, pos: slot.pos, g, a: s.a, so: shut, pts });
      }
    }
  }
}

// ESPN: doplnění důvodu a odhadu návratu ke zraněním
export function enrichInjuries(st, espnList) {
  const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const map = new Map(espnList.map((e) => [norm(e.name), e]));
  for (const inj of st.injuries) {
    if (!inj.active) continue;
    const e = map.get(norm(inj.player.name));
    if (e && (e.status !== inj.status || e.ret !== inj.ret)) { inj.status = e.status; inj.ret = e.ret; mark(st, `injuries/${inj.id}`); }
  }
}

// --- Forma: posledních 10 zápasů každého hráče (z boxscore) ---
// Uloženo jako { p: { "idHráče": "20261104.g.a.so 20261102.g.a.so …" (nejnovější první) }, games: { "idZápasu": "datum" } }
export function boxForm(box) {
  const out = [];
  for (const side of ["awayTeam", "homeTeam"]) {
    const t = box?.playerByGameStats?.[side] || {};
    for (const p of [...(t.forwards || []), ...(t.defense || [])]) out.push({ id: p.playerId, g: p.goals || 0, a: p.assists || 0, so: 0 });
    const played = (t.goalies || []).filter((g) => g.toi && g.toi !== "00:00");
    for (const g of played) out.push({ id: g.playerId, g: 0, a: g.assists || 0, so: played.length === 1 && (g.goalsAgainst ?? 1) === 0 ? 1 : 0 });
  }
  return out;
}
export function addForm(form, game, rows, keep = 10) {
  form.p ||= {}; form.games ||= {};
  const d = game.date.replaceAll("-", "");
  for (const r of rows) {
    const k = String(r.id);
    const list = (form.p[k] || "").split(" ").filter((x) => x && !x.startsWith(d + "."));
    list.push(`${d}.${r.g}.${r.a}.${r.so}`);
    form.p[k] = list.sort().reverse().slice(0, keep).join(" ");
  }
  form.games[String(game.id)] = game.date;
}
// Forma týmů z výsledků: { TOR: "WLOWW…" } (nejstarší vlevo, max 10) – W výhra, L prohra, O prohra v prodloužení/nájezdech
export function teamForm(finals) {
  const out = {};
  for (const g of [...finals].sort((a, b) => a.start.localeCompare(b.start))) {
    if (g.as == null || g.hs == null) continue;
    const ot = g.last && g.last !== "REG";
    const r = (mine, theirs) => (mine > theirs ? "W" : ot ? "O" : "L");
    out[g.away] = ((out[g.away] || "") + r(g.as, g.hs)).slice(-10);
    out[g.home] = ((out[g.home] || "") + r(g.hs, g.as)).slice(-10);
  }
  return out;
}

// --- Sestavy a formace z boxscore + střídání ---
// Výstup pro tým: { p: ["id|jméno|F|g|a|+/-|toi"], g: ["id|jméno|zás/střel|%|toi"], f: ["id,id,id|sekund"], d: ["id,id|sekund"] }
const toSec = (s) => { const [m, x] = String(s || "0:0").split(":").map(Number); return (m || 0) * 60 + (x || 0); };
export function pairOverlap(a, b) { // a, b: [[od, do], …] seřazené
  let i = 0, j = 0, t = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]), hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) t += hi - lo;
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return t;
}
// skupiny po k hráčích, kteří spolu byli nejvíc na ledě (hladově)
export function groupLines(ids, iv, k, max) {
  const ov = (x, y) => pairOverlap(iv.get(x) || [], iv.get(y) || []);
  const left = new Set(ids), out = [];
  while (left.size >= k && out.length < max) {
    const L = [...left]; let best = null, bv = -1;
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) { const v = ov(L[i], L[j]); if (v > bv) { bv = v; best = [L[i], L[j]]; } }
    const grp = [...best];
    while (grp.length < k) {
      let c = null, cv = -1;
      for (const x of left) if (!grp.includes(x)) { const v = grp.reduce((t, y) => t + ov(x, y), 0); if (v > cv) { cv = v; c = x; } }
      grp.push(c);
    }
    grp.forEach((x) => left.delete(x));
    let sum = 0, n = 0; for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) { sum += ov(grp[i], grp[j]); n++; }
    out.push({ ids: grp, sec: Math.round(sum / n) });
  }
  return out.sort((a, b) => b.sec - a.sec);
}
export function lineups(box, shifts) {
  const iv = new Map();
  for (const s of shifts?.data || []) {
    if (s.typeCode != null && s.typeCode !== 517) continue;
    if (!s.startTime || !s.endTime) continue;
    const base = ((s.period || 1) - 1) * 1200, a = base + toSec(s.startTime), b = base + toSec(s.endTime);
    if (b > a) (iv.get(s.playerId) || iv.set(s.playerId, []).get(s.playerId)).push([a, b]);
  }
  for (const v of iv.values()) v.sort((x, y) => x[0] - y[0]);
  const out = {}, has = iv.size > 0;
  for (const side of ["awayTeam", "homeTeam"]) {
    const abbr = box?.[side]?.abbrev, t = box?.playerByGameStats?.[side] || {};
    if (!abbr) continue;
    const nm = (p) => String(p.name?.default || "").replace(/\|/g, "");
    const F = t.forwards || [], D = t.defense || [];
    const toiS = (p) => toSec(p.toi);
    const o = {
      p: [...F.map((p) => [p, "F"]), ...D.map((p) => [p, "D"])].map(([p, pos]) => `${p.playerId}|${nm(p)}|${pos}|${p.goals || 0}|${p.assists || 0}|${p.plusMinus ?? 0}|${p.toi || ""}`),
      g: (t.goalies || []).filter((g) => g.toi && g.toi !== "00:00").map((g) => `${g.playerId}|${nm(g)}|${g.saveShotsAgainst || ""}|${g.savePctg ?? ""}|${g.toi || ""}`),
      f: [], d: [],
    };
    if (has) {
      o.f = groupLines(F.filter((p) => toiS(p) > 0).map((p) => p.playerId), iv, 3, 4).map((x) => `${x.ids.join(",")}|${x.sec}`);
      o.d = groupLines(D.filter((p) => toiS(p) > 0).map((p) => p.playerId), iv, 2, 3).map((x) => `${x.ids.join(",")}|${x.sec}`);
    }
    out[abbr] = o;
  }
  return out;
}
// výsledky celé sezóny jako text (kvůli vzájemným zápasům a sériím): "20261012|MIN|BUF|3|2|REG"
export const seasonGames = (finals) => [...finals].sort((a, b) => a.start.localeCompare(b.start))
  .filter((g) => g.as != null && g.hs != null).map((g) => `${g.date.replaceAll("-", "")}|${g.away}|${g.home}|${g.as}|${g.hs}|${g.last || "REG"}`);

// --- Statistiky zápasu (right-rail) a 3 hvězdy (landing) ---
// { sog: "34|27", sbp: "12-10-12|8-9-10", pp: "1/3|0/2", fo: "0.54|0.46", pim, hits, blk, gv, tk }
export function gameStats(rr) {
  const out = {}, K = { sog: "sog", powerPlay: "pp", faceoffWinningPctg: "fo", pim: "pim", hits: "hits", blockedShots: "blk", giveaways: "gv", takeaways: "tk" };
  for (const x of rr?.teamGameStats || []) { const k = K[x.category]; if (k) out[k] = `${x.awayValue ?? ""}|${x.homeValue ?? ""}`; }
  const sp = (rr?.shotsByPeriod || []).filter((p) => (p.periodDescriptor?.periodType || "REG") !== "SO");
  if (sp.length) out.sbp = `${sp.map((p) => p.away ?? 0).join("-")}|${sp.map((p) => p.home ?? 0).join("-")}`;
  return out;
}
export function threeStars(land) {
  return (land?.summary?.threeStars || []).sort((a, b) => (a.star || 0) - (b.star || 0)).slice(0, 3)
    .map((s) => ({ id: s.playerId, n: s.name?.default || s.name || s.lastName?.default || "", t: s.teamAbbrev?.default || s.teamAbbrev || "" }));
}

// --- Bobovka: tipovačka na přesný výsledek po 60 minutách, 10 Kč za tip, nevyhrané banky do jackpotu ---
export const BOB_STAKE = 10;
// výsledek po 60 minutách: po prodloužení / nájezdech je to remíza na skóre poraženého
export function regScore(g) {
  if (g.as == null || g.hs == null) return null;
  return g.last && g.last !== "REG" ? [Math.min(g.as, g.hs), Math.min(g.as, g.hs)] : [g.as, g.hs];
}
const bobMonth = (date) => { const k = date.slice(0, 7); return k.endsWith("-09") ? k.slice(0, 5) + "10" : k; };
// prev: dosavadní stav (games = vyhodnocené zápasy s tipy), tips: tipy z Firestore, finals: odehrané zápasy
export function settleBobovka(prev, tips, finals) {
  const games = { ...(prev?.games || {}) };
  const byGame = new Map();
  for (const t of tips) {
    if (!t.owner || !Number.isInteger(t.a) || !Number.isInteger(t.h)) continue;
    (byGame.get(String(t.gameId)) || byGame.set(String(t.gameId), []).get(String(t.gameId))).push(t);
  }
  for (const g of finals) {
    const id = String(g.id), list = byGame.get(id);
    if (games[id] || !list) continue;
    const r = regScore(g); if (!r) continue;
    const valid = list.filter((t) => !t.ts || t.ts < g.start); // tip musí přijít před začátkem
    if (!valid.length) continue;
    games[id] = { d: g.date, s: g.start, m: `${g.away}-${g.home}`, r: `${r[0]}:${r[1]}`,
      ...(g.last && g.last !== "REG" ? { f: `${g.as}:${g.hs} ${g.last === "OT" ? "pp" : "sn"}` } : {}),
      t: Object.fromEntries(valid.map((t) => [t.owner, `${t.a}:${t.h}`])) };
  }
  // účetnictví přes všechny zápasy v pořadí podle začátku
  let jp = {}; // jackpot: majitel -> Kč, které tam vložil
  const months = {}, M = (k, o) => ((months[k] ||= { owners: {} }).owners[o] ||= { tips: 0, hits: 0, staked: 0, won: 0 });
  for (const [id, g] of Object.entries(games).sort((a, b) => a[1].s.localeCompare(b[1].s) || a[0].localeCompare(b[0]))) {
    const mk = bobMonth(g.d), owners = Object.keys(g.t), hit = owners.filter((o) => g.t[o] === g.r);
    owners.forEach((o) => { M(mk, o).tips++; });
    g.bank = owners.length * BOB_STAKE; g.hit = hit; delete g.w; delete g.jp; delete g.toJp;
    if (!hit.length) { owners.forEach((o) => { jp[o] = (jp[o] || 0) + BOB_STAKE; }); g.toJp = g.bank; continue; }
    const jpSum = Object.values(jp).reduce((t, x) => t + x, 0), pot = g.bank + jpSum;
    const share = Math.floor((pot / hit.length) * 100) / 100;
    // náklady se naúčtují až teď, kdy peníze někdo vyhrál
    owners.forEach((o) => { M(mk, o).staked += BOB_STAKE; });
    for (const [o, x] of Object.entries(jp)) M(mk, o).staked += x;
    // výhra se dělí rovným dílem, haléřový zbytek dostane poslední výherce
    hit.forEach((o, i) => { const m = M(mk, o); m.hits++; m.won += i < hit.length - 1 ? share : Math.round((pot - share * (hit.length - 1)) * 100) / 100; });
    g.w = share; if (jpSum) g.jp = jpSum;
    jp = {};
  }
  for (const m of Object.values(months)) for (const x of Object.values(m.owners)) { x.won = Math.round(x.won * 100) / 100; x.staked = Math.round(x.staked * 100) / 100; }
  const jackpot = Object.values(jp).reduce((t, x) => t + x, 0);
  return { games, months, jackpot, jpBy: jp };
}

// --- v1.38: zpětné doplnění zápasů náhradníků, které staré pravidlo banky zablokovalo ---
// jen u zranění, kde se základní hráč ještě nevrátil (všechny dosavadní zápasy jsou tedy „během zranění“)
export function subCatchUp(st, finals) {
  const out = [];
  for (const inj of st.injuries) {
    if (!inj.active || !inj.bankMode || inj.baseBack) continue;
    const slot = st.rosters[inj.owner]?.slots?.find((x) => x.key === inj.slot);
    if (!slot?.sub) continue;
    const have = new Set((inj.subList || []).map((x) => String(x.id)));
    for (const g of finals) {
      if (g.date < BANK_FROM || g.start <= slot.sub.since || (inj.since && g.start <= inj.since)) continue;
      if (![g.away, g.home].includes(slot.sub.team) || have.has(String(g.id))) continue;
      out.push({ owner: inj.owner, slot, inj, game: g });
    }
  }
  return out.sort((a, b) => a.game.start.localeCompare(b.game.start));
}
export function applyCatchUp(st, c, parsed) {
  const { owner, slot, inj, game } = c;
  if (!parsed.lineup.has(slot.sub.id)) return null; // náhradník nehrál – nic
  slot.bank = (slot.bank || 0) - 1;
  const r = credit(st, game, parsed, owner, slot.sub, slot, "sub");
  if (r) recPlay(st, inj, game, slot.sub, r);
  inj.bank = slot.bank; mark(st, `injuries/${inj.id}`); mark(st, `rosters/${owner}`);
  return r;
}

// ruční doplnění řádků do seznamu odehraných zápasů náhradníka (např. říjnové zápasy z Excelu) – body se nemění
export function addSubEntries(st, fixes, finals) {
  for (const f of fixes || []) {
    const inj = st.injuries.find((i) => i.owner === f.owner && (i.player?.name || "").includes(f.base));
    if (!inj) { st.log.push({ warn: `Doplnění: zranění ${f.owner}/${f.base} nenalezeno.` }); continue; }
    const slot = st.rosters[inj.owner]?.slots?.find((x) => x.key === inj.slot);
    for (const e of f.games || []) {
      const g = finals.find((x) => x.date === e.date && [x.away, x.home].includes(f.team));
      if (!g) { st.log.push({ warn: `Doplnění: zápas ${f.team} ${e.date} nenalezen.` }); continue; }
      inj.subList ||= [];
      if (inj.subList.some((x) => x.id === g.id)) continue;
      inj.subList.push({ id: g.id, d: g.date, opp: g.away === f.team ? g.home : g.away, name: f.sub, g: e.g || 0, a: e.a || 0, so: 0, pts: 0, excel: true });
      inj.subList.sort((a, b) => a.d.localeCompare(b.d));
      if (slot) { slot.games = (slot.games || 0) + 1; mark(st, `rosters/${inj.owner}`); }
      mark(st, `injuries/${inj.id}`);
      st.log.push({ info: `Doplněn řádek ${f.sub} ${g.date} (${f.owner}, Excel).` });
    }
  }
}

// v1.43: odečtení zápasů náhradníka navíc (od posledního), i s body v měsíci; zápasy zůstanou v seznamu přeškrtnuté
export function trimSub(st, inj, owner, n, now) {
  const live = (inj.subList || []).filter((x) => !x.cut && !x.excel).sort((a, b) => b.d.localeCompare(a.d));
  const cut = live.slice(0, n), names = [];
  for (const x of cut) {
    x.cut = true;
    const m = st.months[monthKey(x.d)];
    if (m && !m.locked && x.pts) {
      const o = m.owners[owner];
      const p = o && Object.values(o.players || {}).find((q) => q.name === x.name);
      if (p) { p.pts -= x.pts; p.g -= x.g || 0; p.a -= x.a || 0; p.so -= x.so || 0; p.gp = Math.max(0, p.gp - 1); o.pts -= x.pts; mark(st, `months/${m.key}`); }
    } else if (m && !m.locked) { const o = m.owners[owner]; const p = o && Object.values(o.players || {}).find((q) => q.name === x.name); if (p) { p.gp = Math.max(0, p.gp - 1); mark(st, `months/${m.key}`); } }
    names.push(`${x.d.slice(8, 10)}.${x.d.slice(5, 7)}. ${x.opp}${x.pts ? ` (−${x.pts})` : ""}`);
  }
  if (cut.length) {
    mark(st, `injuries/${inj.id}`);
    const pts = cut.reduce((t, x) => t + (x.pts || 0), 0), who = cut[0].name;
    feed(st, now, "info", `${inj.player.name} (${owner}) se vrátil – ${who} odehrál o ${cut.length} ${cut.length === 1 ? "zápas" : "zápasy"} víc, odečteno: ${names.join(", ")}${pts ? ` · −${pts} b.` : ""}.`, owner);
    st.log.push({ info: `Vyrovnání ${owner}/${inj.player.name}: odečteno ${names.join(", ")}.` });
  }
  return cut.length;
}
// jednorázově pro už uzavřená zranění (seed/manual.json → trimSub)
export function trimClosed(st, list, now) {
  for (const f of list || []) {
    const inj = st.injuries.find((i) => i.owner === f.owner && (i.player?.name || "").includes(f.base));
    if (!inj || inj.active) continue;
    const played = (inj.subList || []).filter((x) => !x.cut).length, missed = (inj.missedList || []).length;
    if (played > missed) {
      const n = trimSub(st, inj, f.owner, played - missed, now);
      const slot = st.rosters[f.owner]?.slots?.find((x) => x.key === inj.slot);
      if (slot && n) { slot.games = Math.max(0, (slot.games || 0) - n); mark(st, `rosters/${f.owner}`); }
    }
  }
}

// ruční výjimka: náhradník platí už od dřívějšího času (seed/manual.json → subSince); doplnění zápasů pak udělá subCatchUp
export function applySubSince(st, list) {
  for (const f of list || []) {
    const inj = st.injuries.find((i) => i.active && i.owner === f.owner && (i.player?.name || "").includes(f.base));
    const slot = inj && st.rosters[f.owner]?.slots?.find((x) => x.key === inj.slot);
    if (!slot?.sub || !slot.sub.name.includes(f.sub) || slot.sub.since <= f.since) continue;
    slot.sub.since = f.since; mark(st, `rosters/${f.owner}`);
    st.log.push({ info: `${f.sub} (${f.owner}) platí jako náhradník už od ${f.since}.` });
  }
}

// v1.46: pořadí na začátku dne → šipky pohybu v Tabulce (porovnání se začátkem včerejška)
export function rankSnap(st, today) {
  const m = st.months[monthKey(today)]; if (!m || m.locked) return;
  const rows = Object.entries(m.owners || {}).map(([o, x]) => [o, x.pts || 0]).sort((a, b) => b[1] - a[1]);
  const ranks = {}; rows.forEach(([o, p], i) => { ranks[o] = i && p === rows[i - 1][1] ? ranks[rows[i - 1][0]] : i + 1; });
  const rk = m.rk || {};
  if (rk.d === today) return;
  m.rk = { d: today, start: ranks, prev: rk.d ? rk.start : null };
  st.dirty.add(`months/${m.key}`);
}
