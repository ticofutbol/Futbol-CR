// Descarga los datos de ESPN, los guarda en data/data.json y genera public/index.html.
// Cada sección se descarga por separado: si una falla, se reutiliza la versión guardada.
import { readFile, writeFile, rename, mkdir, readdir } from 'node:fs/promises';
import { render } from './render.mjs';
import { phaseOf, seasonYear, currentTournament, buildPlayoffs, accumulatedTable } from './fase-final.mjs';

const ROOT = new URL('../', import.meta.url);
const DATA_FILE = new URL('data/data.json', ROOT);
const GOALS_CACHE = new URL('data/goals-cache.json', ROOT);
const CORRECTIONS = new URL('data/corrections.json', ROOT);
const ARCHIVE_DIR = new URL('data/archivo/', ROOT);
const CHAMPIONS = new URL('data/campeones.json', ROOT);
const HISTORY = new URL('data/history.json', ROOT);

const LEAGUE = 'crc.1';
const SITE = `https://site.api.espn.com/apis/site/v2/sports/soccer/${LEAGUE}`;
const STANDINGS_URL = `https://site.api.espn.com/apis/v2/sports/soccer/${LEAGUE}/standings`;
const RECENT_COUNT = 10;    // 2 jornadas de 5 partidos (10 equipos)
const UPCOMING_COUNT = 10;
const UPCOMING_DAYS = 45;   // también define cuántos días a futuro cubre el calendario .ics
const SEASON_TYPE = { Apertura: 1, Clausura: 6 }; // ids de ESPN para pedir la tabla de cada torneo

async function getJson(url, tries = 2) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
      return await res.json();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise(r => setTimeout(r, 1000 * i));
    }
  }
}

// Ejecuta fn sobre items con un máximo de `limit` peticiones simultáneas.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

async function readJson(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}

async function writeJson(url, value) {
  const tmp = new URL(url.href + '.tmp');
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await rename(tmp, url);
}

const statValue = (stats, name) => stats.find(s => s.name === name)?.value ?? 0;
const scoreOf = s => (s && typeof s === 'object' ? (s.displayValue ?? s.value) : s) ?? null;

function team(t) {
  return {
    id: t.id,
    name: t.displayName,
    short: t.shortDisplayName ?? t.displayName,
    abbr: t.abbreviation,
    logo: t.logo ?? t.logos?.[0]?.href ?? null,
  };
}

function match(ev) {
  const c = ev.competitions[0];
  const side = homeAway => {
    const x = c.competitors.find(k => k.homeAway === homeAway);
    return { ...team(x.team), score: scoreOf(x.score) };
  };
  const status = c.status?.type ?? ev.status?.type ?? {};
  return {
    id: ev.id,
    date: ev.date,
    state: status.state,                // pre | in | post
    completed: !!status.completed,
    statusText: status.shortDetail ?? status.description ?? '',
    venue: c.venue?.fullName ?? null,
    home: side('home'),
    away: side('away'),
    ...phaseOf(ev.season?.slug ?? ev.seasonType?.name ?? ev.season?.name ?? ''),
    leg: c.leg?.value ?? null,
    seriesWinner: c.series?.competitors?.find(x => x.winner)?.id ?? null,
  };
}

// La tabla de ESPN tarda (a veces más de una hora) en sumar un partido recién terminado, y a veces llega
// una copia vieja. Si un equipo tiene más partidos jugados en los resultados que en la tabla, se suman
// a mano sus partidos más recientes que faltan (solo cuando faltan para los dos equipos).
function catchUpTable(rows, matches) {
  const done = matches.filter(m => m.completed && m.stage === 'regular').sort((x, y) => y.date.localeCompare(x.date));
  const byId = new Map(rows.map(r => [r.id, { ...r }]));
  const missing = new Map();
  for (const r of byId.values()) {
    const mine = done.filter(m => m.home.id === r.id || m.away.id === r.id);
    missing.set(r.id, new Set(mine.slice(0, Math.max(0, mine.length - r.pj)).map(m => m.id)));
  }
  let added = 0;
  for (const m of done) {
    if (!missing.get(m.home.id)?.has(m.id) || !missing.get(m.away.id)?.has(m.id)) continue;
    const hs = Number(m.home.score), as = Number(m.away.score);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    for (const [id, f, c] of [[m.home.id, hs, as], [m.away.id, as, hs]]) {
      const r = byId.get(id);
      r.pj++; r.gf += f; r.gc += c; r.dg = r.gf - r.gc;
      if (f > c) { r.g++; r.pts += 3; } else if (f === c) { r.e++; r.pts++; } else r.p++;
    }
    added++;
  }
  if (!added) return rows;
  console.log(`Tabla: se sumaron ${added} partido(s) que ESPN todavía no tenía.`);
  return [...byId.values()].sort((x, y) => y.pts - x.pts || y.dg - x.dg || y.gf - x.gf).map((r, i) => ({ ...r, rank: i + 1 }));
}

async function fetchStandings(tournament) {
  const json = await getJson(`${STANDINGS_URL}?season=${seasonYear()}&seasontype=${SEASON_TYPE[tournament]}`);
  const group = json.children?.[0];
  if (!group?.standings?.entries?.length) return null; // torneo que todavía no empieza
  const rows = group.standings.entries.map(e => ({
    ...team(e.team),
    rank: statValue(e.stats, 'rank'),
    pj: statValue(e.stats, 'gamesPlayed'),
    g: statValue(e.stats, 'wins'),
    e: statValue(e.stats, 'ties'),
    p: statValue(e.stats, 'losses'),
    gf: statValue(e.stats, 'pointsFor'),
    gc: statValue(e.stats, 'pointsAgainst'),
    dg: statValue(e.stats, 'pointDifferential'),
    pts: statValue(e.stats, 'points'),
  })).sort((a, b) => a.rank - b.rank || b.pts - a.pts || b.dg - a.dg || b.gf - a.gf);
  return {
    league: json.name,
    season: group.standings.seasonDisplayName,
    tournament: group.name,
    rows,
  };
}

// Partidos jugados de la temporada: se juntan los calendarios de cada equipo.
async function fetchPlayedMatches(teamIds) {
  const schedules = await mapLimit(teamIds, 5, id => getJson(`${SITE}/teams/${id}/schedule?season=${seasonYear()}`));
  // El calendario de cada equipo tarda casi una hora en sumar un partido recién terminado;
  // el scoreboard de ayer y hoy lo trae apenas suena el pitazo.
  const today = Date.now() - 6 * 3600e3; // hora de Costa Rica
  const boards = await mapLimit([today - 864e5, today], 2, t => getJson(`${SITE}/scoreboard?dates=${new Date(t).toISOString().slice(0, 10).replace(/-/g, '')}`));
  const byId = new Map();
  for (const ev of [...schedules, ...boards].flatMap(s => s.events ?? [])) {
    const m = match(ev);
    if (m.completed && [m.home.id, m.away.id].every(id => teamIds.includes(id))) byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => b.date.localeCompare(a.date));
}

// Racha: últimos 5 resultados de cada equipo, del más reciente al más viejo (G/E/P).
function teamForm(played, teamIds) {
  const form = Object.fromEntries(teamIds.map(id => [id, []]));
  for (const m of played) { // ya viene ordenado del más reciente al más viejo
    const h = Number(m.home.score), a = Number(m.away.score);
    for (const [me, gf, gc] of [[m.home.id, h, a], [m.away.id, a, h]]) {
      if (form[me] && form[me].length < 5) form[me].push(gf > gc ? 'G' : gf === gc ? 'E' : 'P');
    }
  }
  return form;
}

// Cifras del torneo para las tarjetas destacadas.
function seasonStats(played) {
  const goals = played.reduce((s, m) => s + Number(m.home.score) + Number(m.away.score), 0);
  const biggest = [...played].sort((x, y) =>
    Math.abs(y.home.score - y.away.score) - Math.abs(x.home.score - x.away.score)
    || (Number(y.home.score) + Number(y.away.score)) - (Number(x.home.score) + Number(x.away.score)))[0] ?? null;
  return { matches: played.length, goals, biggest };
}

// ESPN no acepta rangos de fechas en el scoreboard de esta liga: se consulta día por día.
async function fetchUpcomingMatches() {
  const days = [];
  const d = new Date();
  d.setUTCHours(d.getUTCHours() - 6); // incluye partidos de "hoy" en hora de Costa Rica
  for (let i = 0; i < UPCOMING_DAYS; i++) {
    days.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const boards = await mapLimit(days, 6, day => getJson(`${SITE}/scoreboard?dates=${day}`));
  const byId = new Map();
  for (const b of boards) for (const ev of b.events ?? []) {
    const m = match(ev);
    if (!m.completed) byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Goleadores: ESPN no publica la tabla, así que se suman los goles del resumen de cada partido.
// Los partidos terminados no cambian, por eso sus goles se guardan en data/goals-cache.json.
async function fetchScorers(played) {
  const cache = await readJson(GOALS_CACHE, {});
  // Entradas sin playerId o minute vienen de una versión anterior: se vuelven a descargar una vez.
  // Los partidos de las últimas 36 horas también: justo después del pitazo ESPN puede no tener todos los goles cargados.
  const recent = m => Date.now() - new Date(m.date) < 36 * 3600e3;
  const missing = played.filter(m => !cache[m.id] || recent(m) || cache[m.id].some(g => !('playerId' in g) || !('minute' in g)));
  const failed = [];
  await mapLimit(missing, 6, async m => {
    try {
      const s = await getJson(`${SITE}/summary?event=${m.id}`);
      cache[m.id] = (s.keyEvents ?? [])
        .filter(k => k.scoringPlay)
        .map(k => ({
          minute: k.clock?.displayValue ?? null,
          playerId: k.participants?.[0]?.athlete?.id ?? null,
          player: k.participants?.[0]?.athlete?.displayName ?? 'Desconocido',
          team: k.team?.displayName ?? '',
          type: k.type?.text ?? 'Goal',
        }));
    } catch (err) {
      failed.push(m.id);
    }
  });
  await writeJson(GOALS_CACHE, cache);
  if (failed.length) throw new Error(`No se pudo leer el resumen de ${failed.length} partido(s)`);

  // Correcciones manuales (data/corrections.json) sobre una copia: el caché guarda lo que dice ESPN.
  const { goals: fixes = [] } = await readJson(CORRECTIONS, {});
  const goalsOf = id => (cache[id] ?? []).map(g => {
    const fix = fixes.find(f => f.event === id && f.minute === g.minute && f.from.id === g.playerId);
    return fix ? { ...g, playerId: fix.to.id, player: fix.to.name, corrected: true } : g;
  });
  for (const f of fixes) {
    if (played.some(m => m.id === f.event) && !goalsOf(f.event).some(g => g.corrected && g.minute === f.minute))
      console.warn(`  (corrección sin aplicar: ${f.match} ${f.minute}; puede que ESPN ya la haya arreglado)`);
  }

  const tally = new Map();
  let total = 0;
  for (const m of played) for (const g of goalsOf(m.id)) {
    total++;
    if (/own/i.test(g.type)) continue; // los autogoles no cuentan para el goleador
    const key = g.playerId ?? `${g.player}|${g.team}`;
    const row = tally.get(key) ?? { playerId: g.playerId, player: g.player, team: g.team, goals: 0, penalties: 0 };
    row.goals++;
    if (/penalty/i.test(g.type)) row.penalties++;
    tally.set(key, row);
  }
  const rows = [...tally.values()].sort((a, b) => b.goals - a.goals || a.penalties - b.penalties || a.player.localeCompare(b.player));
  const cut = rows[9]?.goals ?? 0; // incluye empatados con el décimo
  return {
    matchesCounted: played.length,
    goalsCounted: total,
    corrections: played.reduce((n, m) => n + goalsOf(m.id).filter(g => g.corrected).length, 0),
    rows: rows.filter((r, i) => i < 10 || r.goals === cut).slice(0, 15),
    all: rows, // para cruzar con las plantillas
    byMatch: Object.fromEntries(played.map(m => [m.id, goalsOf(m.id)])), // se pasa a cada partido y se borra en main()
  };
}

const POSITIONS = { G: 'Porteros', D: 'Defensas', M: 'Mediocampistas', F: 'Delanteros' };

// Plantillas: dorsal, posición, edad y nacionalidad vienen del roster de cada equipo;
// los goles se cruzan con los calculados en fetchScorers (por id de jugador).
async function fetchSquads(teams, scorers) {
  const manual = await readJson(new URL('data/dorsales.json', ROOT), {});
  const goalsById = new Map((scorers?.all ?? []).filter(r => r.playerId).map(r => [r.playerId, r]));
  const rosters = await mapLimit(teams, 5, t => getJson(`${SITE}/teams/${t.id}/roster`));
  return {
    teams: teams.map((t, i) => {
      const players = (rosters[i].athletes ?? []).map(a => {
        const g = goalsById.get(a.id);
        const pos = a.position?.abbreviation;
        return {
          id: a.id,
          jersey: a.jersey ?? null,
          name: a.displayName,
          position: POSITIONS[pos] ? pos : 'F',
          age: a.age ?? null,
          country: a.citizenship ?? a.flag?.alt ?? null,
          flag: a.flag?.href ?? null,
          goals: g?.goals ?? 0,
          penalties: g?.penalties ?? 0,
        };
      });
      applyManualSquad(players, manual.teams?.[t.name], scorers, t.name);
      const order = Object.keys(POSITIONS);
      players.sort((a, b) => order.indexOf(a.position) - order.indexOf(b.position)
        || (Number(a.jersey) || 999) - (Number(b.jersey) || 999) || a.name.localeCompare(b.name));
      return { id: t.id, name: t.name, short: t.short, logo: t.logo, players };
    }),
  };
}

// Banderas de ESPN por país (nombres en español, como vienen de Transfermarkt).
const FLAG_CODE = {
  'Costa Rica': 'crc', Nicaragua: 'nca', Honduras: 'hon', 'México': 'mex', 'Panamá': 'pan', Argentina: 'arg',
  Italia: 'ita', Colombia: 'col', Uruguay: 'uru', Venezuela: 'ven', Cuba: 'cub', Chile: 'chi', Paraguay: 'par',
  Bolivia: 'bol', 'El Salvador': 'slv', 'Estados Unidos': 'usa', 'España': 'esp', Brasil: 'bra', Jamaica: 'jam',
  Guatemala: 'gua', 'Perú': 'per', Ecuador: 'ecu', 'República Dominicana': 'dom', 'Haití': 'hai', 'Canadá': 'can',
  'Trinidad y Tobago': 'tri', Inglaterra: 'eng', 'Hungría': 'hun',
  'Países Bajos': 'ned', 'Irán': 'irn',
};
const flagUrl = c => FLAG_CODE[c] ? `https://a.espncdn.com/i/teamlogos/countries/500/${FLAG_CODE[c]}.png` : null;
const normName = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

// Completa la plantilla de ESPN con data/dorsales.json: dorsal, posición y nacionalidad de la lista manual;
// los jugadores que ESPN no tiene se agregan. Empareja por nombre (o por "espn" si el nombre difiere).
function applyManualSquad(players, manualTeam, scorers, teamName) {
  // Jugadores de ESPN que no deben aparecer (lista "excluir" del equipo en data/dorsales.json).
  const excluded = new Set((manualTeam?.excluir ?? []).map(normName));
  for (let i = players.length - 1; i >= 0; i--) if (excluded.has(normName(players[i].name))) players.splice(i, 1);
  if (!manualTeam?.players?.length) return;
  const goalsByName = new Map((scorers?.all ?? []).filter(r => r.team === teamName).map(r => [normName(r.player), r]));
  const used = new Set();
  const findEspn = m => {
    const target = normName(m.espn ?? m.name);
    const exact = players.find(p => !used.has(p) && normName(p.name) === target);
    if (exact) return exact;
    const words = target.split(' '), first = words[0], last = words.at(-1);
    const loose = players.filter(p => !used.has(p) && normName(p.name).split(' ').includes(first) && normName(p.name).split(' ').includes(last));
    return loose.length === 1 ? loose[0] : null; // si hay más de uno parecido, no se adivina
  };
  for (const m of manualTeam.players) {
    const country = m.countries?.[0] ?? null;
    let p = findEspn(m);
    if (p) {
      used.add(p);
      p.name = m.name; // ESPN suele traer el nombre completo con apellidos; se muestra el conocido
      if (m.jersey != null) p.jersey = String(m.jersey);
      if (m.position) p.position = m.position;
      if (country) { p.country = country; p.flag = flagUrl(country) ?? p.flag; }
      p.age ??= m.age;
    } else {
      const g = goalsByName.get(normName(m.name));
      used.add(players[players.push({
        id: `tm-${normName(m.name).replace(/[^a-z0-9]+/g, '-')}`, jersey: m.jersey != null ? String(m.jersey) : null, name: m.name,
        position: m.position ?? 'F', age: m.age, country, flag: flagUrl(country),
        goals: g?.goals ?? 0, penalties: g?.penalties ?? 0, added: true,
      }) - 1]);
    }
  }
  // La lista de Transfermarkt manda: los de ESPN que no están en ella (casi siempre juveniles)
  // solo se quedan si ya anotaron en el torneo.
  // Nombre y primer apellido, como en Transfermarkt ("Wilson Alberto Hernández González" → "Wilson Hernández").
  for (let i = players.length - 1; i >= 0; i--) {
    const p = players[i];
    if (used.has(p)) continue;
    if (!p.goals) { players.splice(i, 1); continue; }
    const w = p.name.split(' ');
    if (w.length >= 4) p.name = `${w[0]} ${w[2]}`;
  }
}

// Nombres de ESPN que en la lista de títulos aparecen distinto.
const HISTORY_NAMES = { 'AD San Carlos': 'San Carlos' };
const historyName = name => HISTORY_NAMES[name] ?? name;

// "Juan Pérez y Ana Mora (8)": el goleador del torneo, con los empatados.
function topScorerText(rows = []) {
  const top = rows.filter(r => r.goals === rows[0]?.goals).map(r => r.player);
  if (!top.length) return null;
  return `${top.length > 1 ? `${top.slice(0, -1).join(', ')} y ${top.at(-1)}` : top[0]} (${rows[0].goals})`;
}

// Cuando hay campeón (final o Gran Final), el torneo se guarda completo en data/archivo/. La primera vez, además,
// su campeón se agrega a data/campeones.json y suma un título en data/history.json.
async function archiveTournament({ name, standings, playoffs, scorers, assists, matches }) {
  const decider = playoffs.grandFinal ?? playoffs.final; // la Gran Final, si se jugó
  const champion = decider.teams.find(t => t.id === playoffs.champion);
  const runnerUp = decider.teams.find(t => t.id !== playoffs.champion);
  const file = new URL(`${name.toLowerCase().replace(/\s+/g, '-')}.json`, ARCHIVE_DIR);
  const isNew = !(await readJson(file, null));
  await mkdir(ARCHIVE_DIR, { recursive: true });
  await writeJson(file, {
    torneo: name,
    guardado: new Date().toISOString(),
    campeon: champion,
    subcampeon: runnerUp,
    playoffs,
    tabla: standings?.rows ?? [],
    goleadores: scorers?.rows ?? [],
    asistencias: assists?.rows ?? [],
    partidos: matches.map(m => ({
      date: m.date, round: m.round ?? null, stage: m.stage, leg: m.leg,
      home: { name: m.home.name, abbr: m.home.abbr, score: m.home.score },
      away: { name: m.away.name, abbr: m.away.abbr, score: m.away.score },
      goals: m.goals ?? [], ...(m.note && { note: m.note }),
    })),
  });
  if (!isNew) return;
  console.log(`🏆 ${name}: campeón ${champion.name} (guardado en data/archivo/)`);
  const champs = await readJson(CHAMPIONS, { campeones: [] });
  if (!champs.campeones.some(c => c.torneo === name)) {
    champs.campeones.push({ torneo: name, campeon: historyName(champion.name), subcampeon: historyName(runnerUp.name), goleador: topScorerText(scorers?.rows) });
    await writeJson(CHAMPIONS, champs);
    const history = await readJson(HISTORY, { clubs: [] });
    const club = history.clubs.find(c => c.club === historyName(champion.name));
    if (club) club.titles++; else history.clubs.push({ club: historyName(champion.name), titles: 1 });
    history.clubs.sort((a, b) => b.titles - a.titles);
    await writeJson(HISTORY, history);
  }
}

async function readArchives() {
  let files = [];
  try { files = (await readdir(ARCHIVE_DIR)).filter(n => n.endsWith('.json')); } catch { return []; }
  const all = await Promise.all(files.map(n => readJson(new URL(n, ARCHIVE_DIR), null)));
  return all.filter(Boolean).sort((a, b) => (b.partidos.at(-1)?.date ?? '').localeCompare(a.partidos.at(-1)?.date ?? ''));
}

async function section(name, prev, fn, warnings) {
  try {
    const data = await fn();
    console.log(`✓ ${name}`);
    return { ...data, updatedAt: new Date().toISOString(), stale: false };
  } catch (err) {
    console.warn(`✗ ${name}: ${err.message}`);
    if (prev) {
      warnings.push(`${name}: la fuente falló, se muestran los datos guardados.`);
      return { ...prev, stale: true };
    }
    warnings.push(`${name}: la fuente falló y no hay datos guardados.`);
    return null;
  }
}

async function main() {
  await mkdir(new URL('data/', ROOT), { recursive: true });
  const prev = await readJson(DATA_FILE, {});
  const warnings = [];

  // Tablas oficiales de los dos torneos de la temporada (la del Clausura viene vacía hasta enero).
  const tables = await section('Tabla de posiciones', prev.tables, async () => {
    const [apertura, clausura] = await Promise.all([fetchStandings('Apertura'), fetchStandings('Clausura')]);
    if (!apertura) throw new Error('Tabla vacía');
    return { Apertura: apertura, Clausura: clausura };
  }, warnings);
  const teamIds = tables?.Apertura.rows.map(r => r.id) ?? [];

  const upcoming = await section('Próximos partidos', prev.upcoming, async () => {
    const all = await fetchUpcomingMatches();
    return { matches: all.slice(0, UPCOMING_COUNT), all };
  }, warnings);

  let played = null;
  const results = await section('Últimos resultados', prev.results, async () => {
    if (!teamIds.length) throw new Error('Sin lista de equipos');
    const seasonPlayed = await fetchPlayedMatches(teamIds);
    const tournament = currentTournament(seasonPlayed, upcoming?.all ?? []);
    played = seasonPlayed.filter(m => m.tournament === tournament);
    // `all` alimenta el calendario .ics y las jornadas.
    return { tournament, matches: played.slice(0, RECENT_COUNT), all: played, form: teamForm(played, teamIds), stats: seasonStats(played) };
  }, warnings);

  const tournament = results?.tournament ?? 'Apertura';
  if (tables?.[tournament] && played) tables[tournament].rows = catchUpTable(tables[tournament].rows, played);
  const standings = tables && { ...(tables[tournament] ?? tables.Apertura), updatedAt: tables.updatedAt, stale: tables.stale };

  const scorers = await section('Goleadores', prev.scorers, async () => {
    if (!played) throw new Error('Sin lista de partidos jugados');
    return fetchScorers(played);
  }, warnings);

  const squads = await section('Plantillas', prev.squads, async () => {
    if (!standings?.rows?.length) throw new Error('Sin lista de equipos');
    return fetchSquads(standings.rows, scorers);
  }, warnings);

  // Goleadores con el mismo nombre que en las plantillas (el de Transfermarkt, no el completo de ESPN).
  const nameById = new Map((squads?.teams ?? []).flatMap(t => t.players.map(p => [p.id, p.name])));
  for (const r of [...(scorers?.rows ?? []), ...(scorers?.all ?? [])]) if (nameById.has(r.playerId)) r.player = nameById.get(r.playerId);

  // Jornadas: ESPN no las numera. Se deducen en orden de fecha: cada equipo juega una vez por jornada.
  const allMatches = [...(results?.all ?? []), ...(upcoming?.all ?? [])]
    .filter(m => m.tournament === tournament && m.stage === 'regular').sort((a, b) => a.date.localeCompare(b.date));
  const nextRound = {};
  for (const m of allMatches) {
    m.round = Math.max(nextRound[m.home.id] ?? 1, nextRound[m.away.id] ?? 1);
    nextRound[m.home.id] = nextRound[m.away.id] = m.round + 1;
  }
  // Goles de cada partido (con las correcciones y los nombres de las plantillas) y notas como "ganado en la mesa".
  const goalsByMatch = scorers?.byMatch;
  if (scorers) delete scorers.byMatch;
  const { notes = {} } = await readJson(CORRECTIONS, {});
  for (const m of results?.all ?? []) {
    if (goalsByMatch?.[m.id]) m.goals = goalsByMatch[m.id].map(g => ({
      minute: g.minute, player: nameById.get(g.playerId) ?? g.player, side: g.team === m.home.name ? 'home' : 'away',
      ...(/own/i.test(g.type) && { og: true }), ...(/penalty/i.test(g.type) && { pen: true }),
    }));
    if (notes[m.id]) m.note = notes[m.id];
  }

  // Asistencias: ESPN no las trae; se copian a mano de Transfermarkt (data/asistencias.json).
  const assistsFile = await readJson(new URL('data/asistencias.json', ROOT), null);
  let assists = null;
  if (assistsFile?.teams) {
    const all = Object.entries(assistsFile.teams).flatMap(([team, players]) => Object.entries(players).map(([player, n]) => ({ player, team, assists: n })))
      .filter(r => r.assists > 0).sort((a, b) => b.assists - a.assists || a.player.localeCompare(b.player, 'es'));
    const cut = all[9]?.assists ?? 0;
    assists = { updated: assistsFile.updated, source: assistsFile.source, total: all.reduce((n, r) => n + r.assists, 0), rows: all.filter(r => r.assists >= cut).slice(0, 15) };
    for (const t of squads?.teams ?? []) {
      const byName = new Map(Object.entries(assistsFile.teams[t.name] ?? {}).map(([n, a]) => [normName(n), a]));
      for (const p of t.players) p.assists = byName.get(normName(p.name)) ?? 0;
    }
  }

  // Lesionados (data/lesionados.json, a mano): desde la fecha de regreso estimada dejan de mostrarse.
  const today = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10); // fecha en Costa Rica
  const injured = (await readJson(new URL('data/lesionados.json', ROOT), { jugadores: [] })).jugadores
    .filter(l => !l.regreso || l.regreso > today);
  for (const t of squads?.teams ?? []) for (const p of t.players) {
    const l = injured.find(l => l.equipo === t.name && normName(l.nombre) === normName(p.name));
    if (l) p.injury = { lesion: l.lesion, desde: l.desde ?? null, regreso: l.regreso ?? null };
    else delete p.injury;
  }

  // Fase final del torneo en curso (proyectada con la tabla mientras se juega la fase regular).
  const playoffs = buildPlayoffs([...(results?.all ?? []), ...(upcoming?.all ?? [])].filter(m => m.tournament === tournament), standings?.rows);
  // Tabla acumulada: solo tiene sentido cuando ya empezó el Clausura (antes es igual a la del Apertura).
  const accumulated = tables?.Clausura ? { rows: accumulatedTable(tables.Apertura.rows, tables.Clausura.rows), year: seasonYear() } : null;

  if (playoffs?.champion) {
    const year = tournament === 'Clausura' ? seasonYear() + 1 : seasonYear();
    const all = [...(results?.all ?? [])].sort((a, b) => a.date.localeCompare(b.date));
    await archiveTournament({ name: `${tournament} ${year}`, standings, playoffs, scorers, assists, matches: all });
  }
  const history = await readJson(HISTORY, { clubs: [] });
  const coaches = await readJson(new URL('data/entrenadores.json', ROOT), null);
  const champions = (await readJson(CHAMPIONS, { campeones: [] })).campeones;
  const archives = await readArchives();
  // Torneos viejos (solo resultados), descargados una vez con scripts/historico.mjs; los ya archivados no se repiten.
  const oldTournaments = (await readJson(new URL('public/historico/indice.json', ROOT), { torneos: [] })).torneos
    .filter(t => !archives.some(a => a.torneo === t.torneo));

  const data = {
    source: 'ESPN (site.api.espn.com, liga crc.1)',
    generatedAt: new Date().toISOString(),
    lastSuccessAt: [tables, results, upcoming, scorers, squads].some(s => s && !s.stale)
      ? new Date().toISOString()
      : prev.lastSuccessAt ?? null,
    warnings,
    standings,
    tables,
    playoffs,
    accumulated,
    results,
    upcoming,
    scorers,
    assists,
    squads,
    coaches,
    history,
    champions,
    archives,
    oldTournaments,
  };

  await writeJson(DATA_FILE, data);
  console.log('→ data/data.json');
  await render(data);
  console.log('→ public/index.html');
  if (warnings.length) console.warn(`\n${warnings.length} aviso(s):\n- ${warnings.join('\n- ')}`);
}

main().catch(err => {
  console.error('Error inesperado:', err);
  process.exitCode = 1;
});
