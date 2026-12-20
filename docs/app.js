import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getFirestore, doc, collection, onSnapshot, query, where, orderBy, limit, setDoc, addDoc, updateDoc, deleteDoc, serverTimestamp, Timestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js?v=1.54";
import * as V from "./views.js?v=1.54";

const db = getFirestore(initializeApp(firebaseConfig));
const iso = (v) => (v instanceof Timestamp ? v.toDate().toISOString() : v);
const norm = (o) => Array.isArray(o) ? o.map(norm) : o && typeof o === "object" && !(o instanceof Timestamp)
  ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, norm(v)])) : iso(o);

let raf = 0;
const S = { league: null, rosters: {}, rosterPicks: {}, months: {}, injuries: [], picks: [], feed: [], pool: null, upcoming: null, results: null, meta: null, standings: null, form: null, lineups: null, bob: null, bpaid: {}, tips: [], live: null };
const store = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const keep = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const U = { me: store("fnhl-me"), month: null, tab: "tabulka", openT: new Set(), openM: new Set(), q: {}, sel: {}, slotOpen: null, pickOpen: null, sortK: "pts", onlyFree: false, openInj: new Set(), sortG: "w", allG: false, stat: "hr", stdV: "div", formN: 5, formFree: false, volPos: "F", volSort: "s" };
const TABS = ["tabulka", "den", "news", "bobovka", "tymy", "zraneni", "nhl", "vyuctovani"];
const h = (location.hash || "").slice(1); if (TABS.includes(h)) U.tab = h;

// --- živá data ---
const loaded = new Set(), T0 = Date.now();
const one = (path, key) => onSnapshot(doc(db, path), (d) => { S[key] = d.exists() ? norm(d.data()) : null; loaded.add(key); if (key === "league") S.err = null; render(); }, err);
const map = (col, key) => onSnapshot(collection(db, col), (q) => { S[key] = Object.fromEntries(q.docs.map((d) => [d.id, norm(d.data())])); render(); }, err);
const list = (qq, key) => onSnapshot(qq, (q) => { S[key] = q.docs.map((d) => ({ ...norm(d.data()), id: d.id })); render(); }, err);
function err(e) { console.error(e); S.err = e.code || e.message || "neznámá chyba"; render(); }
// když se data dlouho nenačítají (typicky po probuzení telefonu), zkusíme jednou automaticky obnovit stránku
setInterval(() => { if (!S.league && document.visibilityState === "visible" && Date.now() - T0 > 12e3) {
  let n = 0; try { n = +sessionStorage.getItem("fnhl-reload") || 0; } catch {}
  if (n < 1) { try { sessionStorage.setItem("fnhl-reload", String(n + 1)); } catch {} location.reload(); }
  else render(); } }, 4e3);
setTimeout(() => { if (S.league) try { sessionStorage.removeItem("fnhl-reload"); } catch {} }, 20e3);
one("config/league", "league"); one("public/pool", "pool"); one("public/upcoming", "upcoming"); one("public/results", "results"); one("meta/state", "meta"); one("public/standings", "standings"); one("public/form", "form"); one("public/lineups", "lineups"); one("bobovka/state", "bob"); one("public/news", "news"); map("bobovkaPaid", "bpaid");
fetch("contracts.json?v=1.54").then((r) => r.json()).then((j) => { S.contracts = j.players || {}; render(); }).catch(() => {});
list(query(collection(db, "tips"), where("start", ">=", new Date(Date.now() - 4 * 864e5).toISOString())), "tips");
map("rosters", "rosters"); map("rosterPicks", "rosterPicks"); map("months", "months");
list(collection(db, "injuries"), "injuries"); // všechna – aktivní i ukončená (kvůli kontrole zápasů)
list(query(collection(db, "picks"), where("status", "==", "pending")), "picks");
list(query(collection(db, "feed"), orderBy("ts", "desc"), limit(40)), "feed");

// --- vykreslení ---
function render() { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); }
function draw() {
  const owners = S.league?.owners || [];
  const sel = document.getElementById("meSel");
  if (owners.length && sel.options.length !== owners.length) sel.innerHTML = owners.map((o) => `<option>${V.esc(o)}</option>`).join("");
  if (owners.length && (!U.me || !owners.includes(U.me))) showWho(owners); else document.getElementById("whoOv").hidden = true;
  if (U.me) sel.value = U.me;
  const keys = monthKeys(), cur = V.nyDate().slice(0, 7);
  if (!U.month || !keys.includes(U.month)) U.month = keys.includes(cur) ? cur : keys[keys.length - 1] || cur;
  const i = keys.indexOf(U.month);
  document.getElementById("mLabel").textContent = V.monthLabel(U.month);
  document.getElementById("mSub").textContent = S.months[U.month]?.locked ? "uzavřeno" : U.month === cur ? "průběžně" : "";
  document.getElementById("prevM").disabled = i <= 0; document.getElementById("nextM").disabled = i < 0 || i >= keys.length - 1;
  document.querySelectorAll("nav button[data-tab]").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === U.tab));
  document.getElementById("moreBtn").classList.toggle("on", !!document.querySelector(`#extra [data-tab="${U.tab}"]`));
  // odznak: nepřečtená oznámení od poslední návštěvy záložky Zranění; červeně, když musím vybrat náhradníka
  const bd = document.getElementById("injBadge");
  if (U.tab === "zraneni") { U.seen = new Date().toISOString(); keep("fnhl-seen-" + U.me, U.seen); }
  else U.seen = store("fnhl-seen-" + U.me) || "";
  const ld = document.getElementById("liveDot"); if (ld) ld.hidden = !V.liveGames(S).some((g) => g.gameState === "LIVE" || g.gameState === "CRIT");
  // odznak News: nové zprávy o našich hráčích od poslední návštěvy
  const nb = document.getElementById("newsBadge");
  if (nb) { if (U.tab === "news") keep("fnhl-news-" + U.me, new Date().toISOString());
    const seenN = store("fnhl-news-" + U.me) || ""; const n = V.newsTagged(S).filter((x) => x.hits.length && x.ts > seenN).length; nb.textContent = U.tab === "news" ? "" : n || ""; }
  const mine = S.injuries.filter((x) => x.active && x.owner === U.me && x.needPick).length;
  const unread = S.feed.filter((f) => f.ts > U.seen).length;
  bd.textContent = mine || unread || ""; bd.classList.toggle("hot", mine > 0);
  const md = document.getElementById("moreDot"); md.textContent = bd.textContent; md.classList.toggle("hot", mine > 0);
  // zachovat fokus ve vyhledávání
  const f = document.activeElement, fid = f?.id, pos = f?.selectionStart;
  const view = { tabulka: V.vTabulka, den: V.vDen, news: V.vNews, bobovka: V.vBobovka, tymy: V.vTymy, zraneni: V.vZraneni, nhl: V.vNhl, vyuctovani: V.vVyuct }[U.tab];
  const again = `<div style="margin-top:12px"><button class="btn pri" onclick="location.reload()">Obnovit</button></div>`;
  const sTop = document.querySelector(".sheet")?.scrollTop || 0, dsx = document.querySelector(".dstrip")?.scrollLeft;
  document.getElementById("view").innerHTML = S.league ? view(S, U)
    : S.err ? `<div class="panel empty">Data se nepodařilo načíst (${V.esc(S.err)}). Zkus to za chvíli znovu.${again}</div>`
    : !loaded.has("league") ? `<div class="panel empty">Načítám data…${Date.now() - T0 > 8e3 ? `<div class="tname" style="margin-top:8px">Trvá to nějak dlouho – zkus stránku obnovit.</div>${again}` : ""}</div>`
    : `<div class="panel empty">Liga ještě není založená – spusť na GitHubu workflow „NHL data“ v režimu seed.</div>`;
  // v1.54: při obnovení (živé výsledky každých 30 s) zachovat posun detailu a pásu dnů
  const sh = document.querySelector(".sheet"); if (sh) sh.scrollTop = sTop; document.body.classList.toggle("noscroll", !!sh);
  const ds = document.querySelector(".dstrip"); if (ds) { if (dsx != null && !U.gdayJump) ds.scrollLeft = dsx; else ds.querySelector(".on")?.scrollIntoView({ inline: "center", block: "nearest" }); U.gdayJump = false; }
  if (fid) { const n = document.getElementById(fid); if (n) { n.focus(); try { n.setSelectionRange(pos, pos); } catch {} } }
  document.getElementById("pcardOv").innerHTML = U.card ? V.vCard(S, U.card) : "";
  document.getElementById("upd").textContent = S.meta?.lastRun ? `Data z NHL aktualizována ${new Date(S.meta.lastRun).toLocaleString("cs-CZ")}` : "";
}
function showWho(owners) {
  const ov = document.getElementById("whoOv"); ov.hidden = false;
  document.getElementById("whoGrid").innerHTML = owners.map((o) => `<button class="btn" data-who="${V.esc(o)}">${V.esc(o)}</button>`).join("");
}
document.getElementById("whoGrid").addEventListener("click", (e) => { const b = e.target.closest("[data-who]"); if (b) setMe(b.dataset.who); });
document.getElementById("meSel").onchange = (e) => setMe(e.target.value);
function setMe(o) { U.me = o; keep("fnhl-me", o); U.tipDraft = {}; U.slotOpen = null; U.pickOpen = null; render(); }
// měsíce s daty + aktuální měsíc podle času NHL (i když v něm ještě nikdo nebodoval)
function monthKeys() { const cur = V.nyDate().slice(0, 7); const k = new Set(Object.keys(S.months)); if (S.league) k.add(cur); return [...k].sort(); }
document.getElementById("prevM").onclick = () => { const k = monthKeys(); U.month = k[k.indexOf(U.month) - 1] || U.month; render(); };
document.getElementById("nextM").onclick = () => { const k = monthKeys(); U.month = k[k.indexOf(U.month) + 1] || U.month; render(); };
document.querySelectorAll("nav button[data-tab]").forEach((b) => b.onclick = () => { navOpen(false); go(b.dataset.tab); });
// v1.46: mobilní spodní lišta – „Více“ rozbalí zbylé záložky
const navOpen = (on) => { document.getElementById("nav").classList.toggle("open", on); document.getElementById("moreBtn").setAttribute("aria-expanded", on); };
document.getElementById("moreBtn").onclick = (e) => { e.stopPropagation(); navOpen(!document.getElementById("nav").classList.contains("open")); };
document.addEventListener("click", (e) => { if (!e.target.closest("#nav")) navOpen(false); });
function go(t) { U.tab = t; try { history.replaceState(null, "", "#" + t); } catch {} render(); scrollTo(0, 0); }

// --- akce ---
const findPlayer = (id) => {
  for (const pos of ["F", "D", "G"]) { const p = V.poolList(S, pos).find((x) => x.id === id); if (p) return p; }
  return null;
};
async function saveRoster(players, status) {
  const data = { owner: U.me, players, status, updatedAt: serverTimestamp() };
  if (status === "pending") data.confirmedAt = serverTimestamp();
  try { await setDoc(doc(db, "rosterPicks", U.me), data); } catch (e) { alert2(`Uložení se nepovedlo: ${e.message}`); }
}
function alert2(msg) { const v = document.getElementById("view"); v.insertAdjacentHTML("afterbegin", `<div class="status bad" style="margin-bottom:10px">${V.esc(msg)}</div>`); }

document.getElementById("view").addEventListener("click", async (e) => {
  const t = e.target.closest("[data-act]"); if (!t) return;
  const a = t.dataset.act;
  if (a === "tab") return go(t.dataset.tab);
  if (a === "toggleT") { const o = t.dataset.o; U.openT.has(o) ? U.openT.delete(o) : U.openT.add(o); }
  else if (a === "mopen") { if (e.target.closest('[data-act="paid"]')) return; const k = t.dataset.m; U.openM.has(k) ? U.openM.delete(k) : U.openM.add(k); }
  else if (a === "paid") { e.stopPropagation(); const k = t.dataset.m; try { await updateDoc(doc(db, "months", k), { paid: !S.months[k].paid }); } catch (er) { alert2(er.message); } return; }
  else if (a === "sort") U.sortK = t.dataset.k;
  else if (a === "injdet") { e.stopPropagation(); const k = t.dataset.id; U.openInj.has(k) ? U.openInj.delete(k) : U.openInj.add(k); }
  else if (a === "games") U.games = t.dataset.k;
  else if (a === "sortg") U.sortG = t.dataset.k;
  else if (a === "allg") U.allG = !U.allG;
  else if (a === "stat") U.stat = t.dataset.k;
  else if (a === "vyuk") U.vyuK = t.dataset.k;
  else if (a === "bsub") U.bsub = t.dataset.k;
  else if (a === "newsf") U.newsF = t.dataset.k;
  else if (a === "tipdel") {
    const gid = t.dataset.id, me = U.me;
    if (t.dataset.start <= new Date().toISOString()) { alert2("Zápas už začal, tip nejde smazat."); return; }
    try {
      // tip uložený před v1.33 nemá čas začátku (sm) – nejdřív ho doplníme, jinak by ho pravidla nedovolila smazat
      const my = S.tips.find((x) => String(x.gameId) === String(gid) && x.owner === me);
      if (my && typeof my.sm !== "number") await setDoc(doc(db, "tips", `${gid}_${me}`), { gameId: Number(gid), owner: me, a: my.a, h: my.h, start: t.dataset.start, sm: Date.parse(t.dataset.start), ts: serverTimestamp() });
      await deleteDoc(doc(db, "tips", `${gid}_${me}`)); delete U.tipDraft?.[`${me}|${gid}`];
    } catch (er) { alert2(`Tip se nesmazal: ${er.message}`); }
    render(); return;
  }
  else if (a === "bmonth") U.bmonth = t.dataset.k;
  else if (a === "bpaid") { const k = t.dataset.m; try { await setDoc(doc(db, "bobovkaPaid", k), { paid: !S.bpaid?.[k]?.paid }); } catch (er) { alert2(er.message); } return; }
  else if (a === "pcard") { e.stopPropagation(); U.card = +t.dataset.id; }
  else if (a === "nat") U.nat = t.dataset.k;
  else if (a === "rook") U.rook = t.checked;
  else if (a === "natsel") return;
  else if (a === "gopen") { if (e.target.closest("a")) return; (U.openG ||= new Set()); const k = t.dataset.id; U.openG.has(k) ? U.openG.delete(k) : U.openG.add(k); }
  else if (a === "gonight") { U.gday = t.dataset.k; U.gmore = null; U.gdayJump = true; go("den"); return; }
  else if (a === "gday") { U.gday = t.dataset.k; U.gmore = null; U.gdayJump = true; }
  else if (a === "gsheet") { if (e.target.closest("a,[data-act=pcard]")) return; U.sheet = t.dataset.id; U.stab = null; }
  else if (a === "stab") U.stab = t.dataset.k;
  else if (a === "sclose") { U.sheet = null; }
  else if (a === "snone") return;
  else if (a === "gmore") U.gmore = U.gmore === t.dataset.k ? null : t.dataset.k;
  else if (a === "lut") { (U.luT ||= {})[t.dataset.id] = t.dataset.k; }
  else if (a === "oopen") { (U.openO ||= new Set()); const k = t.dataset.k; U.openO.has(k) ? U.openO.delete(k) : U.openO.add(k); }
  else if (a === "stdv") U.stdV = t.dataset.k;
  else if (a === "formn") U.formN = +t.dataset.k;
  else if (a === "formfree") U.formFree = t.checked;
  else if (a === "volpos") U.volPos = t.dataset.k;
  else if (a === "volsort") U.volSort = t.dataset.k;
  else if (a === "bestfree") { U.stat = "vol"; U.volPos = t.dataset.pos; U.volSort = "f"; return go("nhl"); }
  else if (a === "free") U.onlyFree = t.checked;
  else if (a === "sel") U.sel[t.dataset.ctx] = +t.dataset.id;
  else if (a === "slot") { U.slotOpen = U.slotOpen === t.dataset.k ? null : t.dataset.k; }
  else if (a === "slotok") {
    const k = t.dataset.k, p = findPlayer(U.sel["slot-" + k]); if (!p) return;
    const players = { ...(S.rosterPicks[U.me]?.players || {}), [k]: { id: p.id, name: p.name, team: p.team, pos: p.pos } };
    U.slotOpen = null; delete U.sel["slot-" + k];
    await saveRoster(players, "draft"); return;
  }
  else if (a === "confirm") { await saveRoster(S.rosterPicks[U.me]?.players || {}, "pending"); return; }
  else if (a === "unconfirm") { await saveRoster(S.rosterPicks[U.me]?.players || {}, "draft"); return; }
  else if (a === "pickopen") U.pickOpen = U.pickOpen === t.dataset.id ? null : t.dataset.id;
  else if (a === "pickok") {
    const inj = S.injuries.find((i) => i.id === t.dataset.id), p = findPlayer(U.sel["inj-" + inj.id]);
    if (!inj || !p || inj.owner !== U.me) return;
    try { await addDoc(collection(db, "picks"), { injuryId: inj.id, owner: U.me, playerId: p.id, name: p.name, team: p.team, pos: p.pos, createdAt: serverTimestamp(), status: "pending" }); }
    catch (er) { alert2(`Výběr se nepovedl: ${er.message}`); }
    U.pickOpen = null; return;
  }
  else return;
  render();
});
document.getElementById("view").addEventListener("change", (e) => { const t = e.target; if (t.dataset.act === "natsel") { U.nat = t.value; render(); } if (t.classList.contains("tipin")) saveTip(t); });
// Bobovka – uložení tipu, když jsou vyplněná obě čísla
async function saveTip(inp) {
  const box = inp.closest("[data-gid]"); if (!box || !U.me) return;
  const [a, h] = [...box.querySelectorAll(".tipin")].map((x) => x.value.trim());
  if (a === "" || h === "") return;
  const A = Number(a), H = Number(h);
  if (!Number.isInteger(A) || !Number.isInteger(H) || A < 0 || H < 0 || A > 20 || H > 20) { alert2("Tip musí být celá čísla 0–20."); return; }
  if (box.dataset.start <= new Date().toISOString()) { alert2("Zápas už začal, tip nejde uložit."); return; }
  const gid = Number(box.dataset.gid);
  const me = U.me;
  try { await setDoc(doc(db, "tips", `${gid}_${me}`), { gameId: gid, owner: me, a: A, h: H, start: box.dataset.start, sm: Date.parse(box.dataset.start), ts: serverTimestamp() }); delete U.tipDraft?.[`${me}|${gid}`]; render(); }
  catch (er) { alert2(`Tip se neuložil: ${er.message}`); }
}
document.getElementById("pcardOv").addEventListener("click", (e) => {
  const t = e.target.closest("[data-act]");
  if (e.target.id === "pcardOv" || t?.dataset.act === "pclose") { U.card = null; render(); }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && U.card) { U.card = null; render(); } else if (e.key === "Escape" && U.sheet) { U.sheet = null; render(); } });
// v1.54: detail zápasu zespodu – zavření stažením dolů (za úchyt nebo hlavičku, nebo když je obsah nahoře)
let sy = null;
document.getElementById("view").addEventListener("touchstart", (e) => { const sh = e.target.closest(".sheet"); sy = sh && (e.target.closest(".sgrab,.shd") || sh.scrollTop <= 0) ? e.touches[0].clientY : null; }, { passive: true });
document.getElementById("view").addEventListener("touchmove", (e) => { if (sy == null) return; const sh = e.target.closest(".sheet"); const dy = e.touches[0].clientY - sy; if (sh && dy > 0) sh.style.transform = `translateY(${dy}px)`; }, { passive: true });
document.getElementById("view").addEventListener("touchend", (e) => { if (sy == null) return; const sh = document.querySelector(".sheet"); const dy = (e.changedTouches[0]?.clientY || sy) - sy; sy = null;
  if (dy > 90) { U.sheet = null; render(); } else if (sh) sh.style.transform = ""; });
document.getElementById("view").addEventListener("input", (e) => { const t = e.target;
  if (t.classList.contains("tipin")) { const gid = t.closest("[data-gid]")?.dataset.gid; ((U.tipDraft ||= {})[`${U.me}|${gid}`] ||= {})[t.dataset.s] = t.value; return; } if (t.classList.contains("srch")) { U.q[t.dataset.ctx] = t.value; render(); } });
render();

// --- živé výsledky přes Cloudflare Worker ---
const LIVE_URL = "https://nhl-live.janhrdlicka241.workers.dev";
let liveTimer = 0;
function liveSoon() { // hraje se teď, nebo zápas začal v posledních 5 hodinách / začne do 10 minut
  const now = Date.now();
  if ((S.live?.games || []).some((g) => g.gameState === "LIVE" || g.gameState === "CRIT")) return true;
  return (S.upcoming?.games || []).some((g) => { const t = Date.parse(g.start); return t <= now + 10 * 6e4 && t >= now - 5 * 36e5; })
    || Object.values(S.results?.days || {}).flat().some((g) => { const t = Date.parse(g.start); return t >= now - 5 * 36e5 && !S.meta?.doneGames?.[String(g.id)]; });
}
async function pollLive() {
  clearTimeout(liveTimer);
  if (document.visibilityState === "visible") {
    try {
      const r = await fetch(`${LIVE_URL}/score/now`, { cache: "no-store" });
      if (r.ok) { const j = await r.json(); if (Array.isArray(j.games)) { S.live = { games: j.games, at: Date.now() }; render(); } }
    } catch (e) { console.warn("Živé výsledky nedostupné:", e.message); }
  }
  liveTimer = setTimeout(pollLive, liveSoon() ? 30e3 : 5 * 60e3);
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pollLive(); });
pollLive();
