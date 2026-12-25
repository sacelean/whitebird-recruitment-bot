const PROFILE_ENDPOINT = 'https://raider.io/api/v1/characters/profile';
const RAID_ENDPOINT = 'https://raider.io/api/v1/raiding/static-data';
const calendarCache = new Map();
const CALENDAR_TTL_MS = 60 * 60 * 1000;
const difficulties = ['normal', 'heroic', 'mythic'];

export function wowRealmSlug(realm) {
  return realm
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function displayRaidName(raid) {
  return String(raid || '')
    .replace(/^tier-[^-]+-/, '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return null;
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

async function fetchCalendar(expansionId) {
  const url = new URL(RAID_ENDPOINT);
  url.searchParams.set('expansion_id', expansionId);
  const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { raids } = await response.json();
  if (!Array.isArray(raids) || !raids.length) throw new Error('Calendario de bandas vacío');
  return raids;
}

function raidCalendar(expansionId) {
  const cached = calendarCache.get(expansionId);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  // Share the calendar, never a character's data or cancellation signal.
  const request = fetchCalendar(expansionId).catch((error) => {
    calendarCache.delete(expansionId);
    throw error;
  });
  calendarCache.set(expansionId, { request, expiresAt: Date.now() + CALENDAR_TTL_MS });
  return request;
}

async function loadCalendars(progression) {
  const ids = new Set(Object.values(progression ?? {}).map(raid => raid?.expansion_id).filter(Number.isInteger));
  try {
    return (await Promise.all([...ids].map(raidCalendar))).flat();
  } catch (error) {
    console.warn(`Calendario de bandas de Raider.IO no disponible: ${error.message}`);
    return [];
  }
}

function activeRaids(profile) {
  // Recheck the EU reset even when using a cached calendar. The profile also lists future tiers.
  const now = Date.now();
  return (profile?.raidCalendar ?? [])
    .filter(raid => raid?.slug && Date.parse(raid.starts?.eu) <= now && now < Date.parse(raid.ends?.eu))
    .map(({ slug, name }) => ({ name: name || displayRaidName(slug), raid: profile.raid_progression?.[slug] }))
    .sort((a, b) => (b.raid?.total_bosses ?? 0) - (a.raid?.total_bosses ?? 0) || a.name.localeCompare(b.name));
}

function hasKillCounts(raid) {
  return difficulties.every(difficulty => {
    const count = raid?.[`${difficulty}_bosses_killed`];
    return Number.isInteger(count) && count >= 0;
  });
}

function currentRaidProgress(raids) {
  if (!raids.length) return 'No disponible';
  return raids.map(({ name, raid }) => {
    if (!raid?.summary && (!hasKillCounts(raid) || !raid.total_bosses)) return `**${name}:** No disponible`;
    const summary = raid.summary || [
      raid.normal_bosses_killed ? `${raid.normal_bosses_killed}/${raid.total_bosses} N` : '',
      raid.heroic_bosses_killed ? `${raid.heroic_bosses_killed}/${raid.total_bosses} H` : '',
      raid.mythic_bosses_killed ? `${raid.mythic_bosses_killed}/${raid.total_bosses} M` : ''
    ].filter(Boolean).join(' · ') || 'Sin progreso';
    return `**${name}:** ${summary}`;
  }).join('\n');
}

function currentBossKills(raids) {
  if (!raids.length || raids.some(({ raid }) => !hasKillCounts(raid))) return 'No disponible';
  const totals = difficulties.map((difficulty) =>
    raids.reduce((sum, { raid }) => sum + raid[`${difficulty}_bosses_killed`], 0)
  );
  return `**N:** ${totals[0]} · **H:** ${totals[1]} · **M:** ${totals[2]}`;
}

export function makeRaiderIoFields(profile, character, realm, { pending = false } = {}) {
  const unavailable = pending ? 'Consultando Raider.IO…' : 'No disponible';
  const raids = activeRaids(profile);
  const gearLevel = profile?.gear?.item_level_equipped;
  const season = profile?.mythic_plus_scores_by_season?.[0];
  const bestRun = profile?.mythic_plus_best_runs?.[0];
  const dungeon = bestRun
    ? `**+${bestRun.mythic_level ?? '?'}** - ${bestRun.short_name || bestRun.dungeon || 'M+'}${formatDuration(bestRun.clear_time_ms) ? ` - *${formatDuration(bestRun.clear_time_ms)}*` : ''}`
    : 'No disponible';
  const characterUrl = `https://worldofwarcraft.blizzard.com/es-es/worldsoul/eu/armory/character/${encodeURIComponent(wowRealmSlug(realm))}/${encodeURIComponent(character.trim().toLowerCase())}/`;
  return [
    { name: 'Nivel de objeto', value: gearLevel ? `[**${Math.round(gearLevel)} ilvl**](${characterUrl})` : `[Ver personaje](${characterUrl})`, inline: true },
    { name: 'Recent Raid Progression', value: profile ? currentRaidProgress(raids) : unavailable, inline: false },
    { name: 'Boss Kills', value: profile ? currentBossKills(raids) : unavailable, inline: true },
    { name: 'M+ Score', value: Number.isFinite(season?.scores?.all) ? String(Math.round(season.scores.all)) : unavailable, inline: true },
    { name: 'Best M+ Dungeon', value: profile ? dungeon : unavailable, inline: true },
    { name: 'Achievement Points', value: Number.isFinite(profile?.achievement_points) ? String(profile.achievement_points) : unavailable, inline: true }
  ];
}

export async function fetchRaiderIoProfile(character, realm, { signal } = {}) {
  const url = new URL(PROFILE_ENDPOINT);
  url.search = new URLSearchParams({
    region: 'eu',
    realm: wowRealmSlug(realm),
    name: character,
    fields: 'gear,raid_progression,mythic_plus_scores_by_season:current,mythic_plus_best_runs'
  }).toString();
  try {
    const timeoutSignal = AbortSignal.timeout(30000);
    const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: requestSignal });
    if (!response.ok) {
      console.warn(`Raider.IO no devolvió datos para ${character}-${realm} (HTTP ${response.status}).`);
      return null;
    }
    const profile = await response.json();
    if (signal?.aborted || !profile) return null;
    const raidCalendar = await loadCalendars(profile.raid_progression);
    return signal?.aborted ? null : { ...profile, raidCalendar };
  } catch (error) {
    if (signal?.aborted) return null;
    console.warn(`No se pudieron consultar datos de Raider.IO para ${character}-${realm}: ${error.message}`);
    return null;
  }
}
