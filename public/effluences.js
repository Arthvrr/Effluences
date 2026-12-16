// Moteur d'effluences, entièrement dans le navigateur.
// Il interroge l'API (non officielle) de réservation Affluences pour toutes les biblis
// sélectionnées et calcule les plages libres. Aucun backend nécessaire.
// Si Affluences bloque un jour les appels depuis d'autres sites, il suffit de faire pointer
// API vers un petit proxy (ex. un Cloudflare Worker) qui relaie les mêmes URL.

const API = 'https://reservation.affluences.com/api';
const MAX_PARALLEL = 6;
const INFOS_TTL = 60 * 60 * 1000; // salles d'une biblio : 1 h (gardé dans localStorage)
const SLOTS_TTL = 3 * 60 * 1000;  // créneaux : 3 min (en mémoire)

// ---------- requêtes : limite de parallélisme + cache ----------
let active = 0;
const queue = [];
function limited(fn) {
  return new Promise((resolve, reject) => {
    const run = () => { active++; fn().then(resolve, reject).finally(() => { active--; queue.shift()?.(); }); };
    active < MAX_PARALLEL ? run() : queue.push(run);
  });
}
// Affluences traduit les noms de salles selon Accept-Language : anglais en mode EN,
// italien d'origine sinon (en français, l'API mélange italien et anglais).
const ACCEPT = { en: 'en-GB,en;q=0.9', fr: 'it-IT,it;q=0.9', it: 'it-IT,it;q=0.9' };
async function getJson(url, lang = 'fr') {
  return limited(async () => {
    const res = await fetch(url, { headers: { Accept: 'application/json', 'Accept-Language': ACCEPT[lang] || ACCEPT.fr }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

const memo = new Map(); // key -> { expires, promise }
function cached(key, ttl, fn, persist = false) {
  const hit = memo.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  if (persist) {
    try {
      const stored = JSON.parse(localStorage.getItem(`eff:${key}`) || 'null');
      if (stored && stored.expires > Date.now()) {
        const promise = Promise.resolve(stored.data);
        memo.set(key, { expires: stored.expires, promise });
        return promise;
      }
    } catch { /* stockage indisponible */ }
  }
  const expires = Date.now() + ttl;
  const promise = fn().then((data) => {
    if (persist) try { localStorage.setItem(`eff:${key}`, JSON.stringify({ expires, data })); } catch { /* plein */ }
    return data;
  }).catch((e) => { memo.delete(key); throw e; });
  memo.set(key, { expires, promise });
  return promise;
}

// ---------- catégories de salles ----------
export function categorize(name = '', sub = '') {
  const n = (name || '').toLowerCase().trim();
  const t = `${n} ${sub || ''}`.toLowerCase();
  // L'API renvoie les noms dans la langue du navigateur (it/en/fr…) : on reconnaît plusieurs langues.
  if (/^front office$|segreteria|sportello|parcheggio|parking|sala eventi|event room|salle d'événement/.test(n)) return 'other';
  if (/docent|dottorand|academic staff|ricercator|researcher|phd|doctorant|chercheur|personale di ricerca|riservat[ao] a studenti del dip|reserved to/.test(t)) return 'staff';
  if (/disabilit|accessib|handicap/.test(t)) return 'accessible';
  if (/^ospiti|^guest|^invités?/.test(n)) return 'guest';
  if (/grupp|group|groupe|coworking/.test(t)) return 'group';
  if (/postazion\w* (pc|informatic)|pc portatile|settore pc|sala pc|postazione pc|computer workstation|poste informatique|postes informatiques|^pc\b/.test(t)) return 'pc';
  return 'seat';
}

const infosFor = (lib, lang) =>
  cached(`infos:${lang}:${lib.uuid}`, INFOS_TTL, () => getJson(`${API}/sites/${lib.uuid}/infos`, lang), true);

export async function libraryTypes(lib, lang = 'fr') {
  // Le classement se fait toujours sur les noms italiens d'origine (les traductions anglaises
  // sont moins précises : « COMPUTERS », « GREEN Room »…). La langue ne sert qu'à l'affichage.
  const [orig, shown] = await Promise.all([infosFor(lib, 'fr'), lang === 'en' ? infosFor(lib, 'en') : null]);
  const display = new Map((shown?.types || []).map((t) => [t.resource_type, t]));
  return (orig.types || []).map((t) => {
    const d = display.get(t.resource_type) || t;
    return {
      id: t.resource_type,
      name: (d.localized_description || '').trim(),
      sub: (d.localized_subdescription || '').trim(),
      category: categorize(t.localized_description, t.localized_subdescription),
    };
  });
}

// ---------- calcul des plages libres ----------
const toMin = (hhmm) => (hhmm === '23:59' ? 1440 : +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5));
const toHHMM = (min) => (min >= 1439 ? '23:59' : `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`);

// Plages libres continues d'un poste, coupées à [from, to[
function freeWindows(resource, from, to, people, minDuration) {
  const windows = [];
  let cur = null;
  for (const h of resource.hours || []) {
    const start = toMin(h.hour);
    const end = start + (h.granularity || resource.granularity || 30);
    const free = h.state === 'available' && (h.places_available ?? 0) >= people;
    const s = Math.max(start, from), e = Math.min(end, to);
    if (free && e > s) {
      if (cur && cur.end === s) cur.end = e; else { if (cur) windows.push(cur); cur = { start: s, end: e }; }
    } else if (cur) { windows.push(cur); cur = null; }
  }
  if (cur) windows.push(cur);
  return windows
    .filter((w) => w.end - w.start >= minDuration)
    .map((w) => ({ start: toHHMM(w.start), end: toHHMM(w.end), minutes: w.end - w.start }));
}

/**
 * Lance la recherche. onUpdate(snapshot) est appelé à chaque biblio terminée,
 * pour un affichage progressif. Renvoie le résultat final.
 * opts: { dates: string[], from: 'HH:MM', to: 'HH:MM', people, minDuration (min), libs: lib[], categories: Set, lang: 'fr'|'en' }
 */
export async function search(opts, onUpdate = () => {}) {
  const from = toMin(opts.from), to = toMin(opts.to);
  const t0 = Date.now();
  const results = [], errors = [];
  let done = 0;
  const snapshot = () => ({ results, errors, progress: { done, total: opts.libs.length }, stats: { ms: Date.now() - t0 } });

  await Promise.all(opts.libs.map(async (lib) => {
    try {
      const types = (await libraryTypes(lib, opts.lang)).filter((t) => opts.categories.has(t.category));
      await Promise.all(types.flatMap((type) => opts.dates.map(async (date) => {
        try {
          const resources = await cached(`slots:${opts.lang}:${lib.uuid}:${type.id}:${date}`, SLOTS_TTL,
            () => getJson(`${API}/resources/${lib.uuid}/available?date=${date}&type=${type.id}`, opts.lang));
          const seats = [];
          for (const r of resources || []) {
            const windows = freeWindows(r, from, to, opts.people, opts.minDuration);
            if (windows.length) seats.push({
              id: r.resource_id, name: r.resource_name, capacity: r.capacity, windows,
              // durée max d'une réservation (ex. 8 × 30 min = 4 h), pour construire un lien valide
              maxMinutes: r.time_slot_count && r.granularity ? r.time_slot_count * r.granularity : null,
              granularity: r.granularity || 30,
            });
          }
          if (seats.length) results.push({
            date, library: lib.name, slug: lib.slug, uuid: lib.uuid, address: lib.address,
            typeId: type.id, typeName: type.name, typeSub: type.sub, category: type.category, seats,
          });
        } catch (e) { errors.push(`${lib.name} / ${type.name} (${date}) : ${e.message}`); }
      })));
    } catch (e) { errors.push(`${lib.name} : ${e.message}`); }
    done++;
    onUpdate(snapshot());
  }));
  return snapshot();
}

// ---------- affluence en direct et horaires (widget officiel Affluences) ----------
// La bibliothèque de l'université publie sur ses pages le widget « WebAPI » d'Affluences,
// avec un token public par biblio. Ce widget est fait pour être intégré sur d'autres sites
// (CORS ouvert) : il donne le taux d'occupation mesuré en direct et les horaires d'ouverture.
const WEBAPI = 'https://webapi.affluences.com/api';
const LIVE_TTL = 90 * 1000;         // taux d'occupation : 1 min 30
const TIMETABLE_TTL = 60 * 60 * 1000; // horaires : 1 h

async function webapi(path) {
  return limited(async () => {
    const res = await fetch(`${WEBAPI}/${path}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

// Horaires d'une semaine (0 = semaine en cours, 1 = la suivante…), du lundi au dimanche
function timetableWeek(lib, lang, offset) {
  return cached(`tt:${lang}:${lib.uuid}:${offset}`, TIMETABLE_TTL,
    () => webapi(`timetable?token=${lib.token}&offset=${offset}&index=0&days_number=7&lang=${lang}`));
}
const mondayOf = (d) => { const x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };

/**
 * Horaires réels d'une biblio pour un jour donné (YYYY-MM-DD), tels que saisis par la biblio
 * sur Affluences (fermetures exceptionnelles comprises) :
 * ['09:00','18:00'] ou ['10:00','13:30','14:30','18:00'] si ouvert, null si fermé, undefined si inconnu.
 */
export async function dayHours(lib, date, lang = 'fr') {
  if (!lib.token) return undefined;
  const target = new Date(`${date}T12:00`);
  const offset = Math.round((mondayOf(target) - mondayOf(new Date())) / (7 * 864e5));
  if (offset < 0) return undefined;
  try {
    const tt = await timetableWeek(lib, lang, offset);
    if (!Array.isArray(tt?.times)) return undefined;
    const times = tt.times[(target.getDay() + 6) % 7];
    return times && times.length ? times : null;
  } catch { return undefined; }
}

// ---------- fermetures exceptionnelles ----------
// On compare chaque jour des semaines à venir aux horaires « habituels » de ce jour de la semaine
// (les plus fréquents sur 5 semaines). Fermé alors que d'habitude ouvert = fermeture exceptionnelle ;
// ouvert moins longtemps = horaires réduits.
const EXC_WEEKS = 5;
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const openMinutes = (times) => {
  if (!times) return 0;
  let m = 0;
  for (let i = 0; i + 1 < times.length; i += 2) {
    const [ah, am] = times[i].split(':').map(Number), [bh, bm] = times[i + 1].split(':').map(Number);
    m += (bh * 60 + bm) - (ah * 60 + am);
  }
  return m;
};
/**
 * { days: [{ date: 'YYYY-MM-DD', kind: 'closed' | 'reduced', times, usual }], usualOpenDows: [0-6] } pour les semaines à venir
 * (usualOpenDows : jours de la semaine habituellement ouverts, 0 = lundi ; sert à regrouper les périodes).
 */
export async function upcomingExceptions(lib, lang = 'fr') {
  const none = { days: [], usualOpenDows: [] };
  if (!lib.token) return none;
  const weeks = await Promise.all(Array.from({ length: EXC_WEEKS }, (_, o) => timetableWeek(lib, lang, o).catch(() => null)));
  const monday = mondayOf(new Date());
  const days = [];
  weeks.forEach((tt, o) => (tt?.times || []).forEach((times, i) => {
    const d = new Date(monday); d.setDate(d.getDate() + o * 7 + i);
    days.push({ date: isoDay(d), dow: i, times: times && times.length ? times : null });
  }));
  if (!days.length) return none;
  const usual = {};
  for (let dow = 0; dow < 7; dow++) {
    const counts = new Map();
    days.filter((d) => d.dow === dow).forEach((d) => { const k = JSON.stringify(d.times); counts.set(k, (counts.get(k) || 0) + 1); });
    // le plus fréquent ; à égalité, le plus large (les fêtes ferment, elles n'élargissent pas)
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || openMinutes(JSON.parse(b[0])) - openMinutes(JSON.parse(a[0])))[0];
    usual[dow] = best ? JSON.parse(best[0]) : null;
  }
  const today = isoDay(new Date());
  const list = days.filter((d) => d.date >= today).flatMap((d) => {
    const u = usual[d.dow];
    if (!u) return []; // fermé d'habitude ce jour-là (ex. dimanche) : rien d'exceptionnel
    if (!d.times) return [{ date: d.date, kind: 'closed', times: null, usual: u }];
    if (openMinutes(d.times) < openMinutes(u)) return [{ date: d.date, kind: 'reduced', times: d.times, usual: u }];
    return [];
  });
  return { days: list, usualOpenDows: Object.keys(usual).filter((k) => usual[k]).map(Number) };
}

/**
 * Données en direct d'une biblio : { occupancy: 0-100 | null, forecast: [{ time, value }], state: { code, label } | null,
 * week: [{ day, times: ['09:00','13:00',...] | null, today }] | null, updatedAt }.
 */
export async function liveData(lib, lang = 'fr', { fresh = false } = {}) {
  if (!lib.token) return { occupancy: null, state: null, week: null, updatedAt: Date.now() };
  const key = `${lang}:${lib.uuid}`;
  if (fresh) memo.delete(`fill:${key}`);
  const [fill, tt] = await Promise.all([
    lib.occupancy ? cached(`fill:${key}`, LIVE_TTL, () => webapi(`fillRate?token=${lib.token}&previsions_count=5&lang=${lang}`)).catch(() => null) : null,
    timetableWeek(lib, lang, 0).catch(() => null),
  ]);
  let week = null;
  if (tt && Array.isArray(tt.times)) {
    const todayIdx = (new Date(`${tt.today}T12:00`).getDay() + 6) % 7; // semaine du lundi au dimanche
    week = tt.times.map((times, i) => ({ day: (tt.localized_short_days || [])[i] || '', times: times && times.length ? times : null, today: i === todayIdx }));
  }
  const cs = fill?.current_state;
  // prévisions d'affluence par demi-heure : ["13h00|45", …] -> [{ time: '13:00', value: 45 }]
  const forecast = (fill?.previsions?.value || []).map((v) => {
    const [time, value] = String(v).split('|');
    return { time: (time || '').replace('h', ':'), value: Number(value) };
  }).filter((x) => /^\d{2}:\d{2}$/.test(x.time) && Number.isFinite(x.value));
  return {
    forecast,
    occupancy: typeof fill?.progress === 'number' ? fill.progress : null,
    state: cs ? { code: cs.state, label: cs.localized_state || '' } : null,
    week,
    updatedAt: Date.now(),
  };
}
