import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRaiderIoProfile, makeRaiderIoFields } from '../src/raiderio.js';

const seasonStart = '2026-08-19T04:00:00Z';
const reset = '2027-02-24T04:00:00Z';
const duringSeason = Date.parse('2026-12-25T18:00:00Z');

function calendarEntry(slug, name, start = seasonStart, end = reset) {
  return { slug, name, starts: { eu: start }, ends: { eu: end } };
}

function stats(total, normal = 0, heroic = 0, mythic = 0, summary = '') {
  return {
    expansion_id: 11, total_bosses: total, summary,
    normal_bosses_killed: normal, heroic_bosses_killed: heroic, mythic_bosses_killed: mythic
  };
}

function fields(profile) {
  return Object.fromEntries(makeRaiderIoFields(profile, 'Ejemplo', 'Sanguino').map(f => [f.name, f.value]));
}

test('selecciona todas las bandas EU vigentes aunque Raider.IO anteponga las del PTR', async t => {
  t.mock.method(Date, 'now', () => duringSeason);
  const raid_progression = {
    'the-gearhold': stats(1),
    'the-worldcore': stats(8),
    'the-unbinding-of-kithix': stats(1, 1, 1, 0, '1/1 H'),
    'the-tidebound-grotto': stats(1, 1, 1, 1, '1/1 M'),
    'the-venomous-abyss': stats(8, 8, 8, 6, '6/8 M'),
    sporefall: stats(1, 1, 1, 1),
    'tier-mn-1': stats(9, 9, 9, 9)
  };
  const raids = [
    calendarEntry('tier-mn-1', 'Tier 1', '2026-03-18T04:00:00Z', seasonStart),
    calendarEntry('sporefall', 'Sporefall', '2026-06-17T04:00:00Z', seasonStart),
    calendarEntry('the-gearhold', 'The Gearhold', reset, '2030-01-01T00:00:00Z'),
    calendarEntry('the-tidebound-grotto', 'The Tidebound Grotto'),
    calendarEntry('the-unbinding-of-kithix', "The Unbinding of Kith'ix", '2026-10-14T04:00:00Z'),
    calendarEntry('the-venomous-abyss', 'The Venomous Abyss'),
    calendarEntry('the-worldcore', 'The Worldcore', reset, '2030-01-01T00:00:00Z')
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url.href);
    if (url.pathname === '/api/v1/characters/profile') {
      return Response.json({ raid_progression, gear: { item_level_equipped: 330 } });
    }
    return Response.json({ raids });
  });
  const result = fields(await fetchRaiderIoProfile('Ejemplo', 'Sanguino'));
  assert.equal(requests.length, 2);
  assert.equal(requests[1], 'https://raider.io/api/v1/raiding/static-data?expansion_id=11');
  assert.equal(result['Recent Raid Progression'], [
    '**The Venomous Abyss:** 6/8 M',
    '**The Tidebound Grotto:** 1/1 M',
    "**The Unbinding of Kith'ix:** 1/1 H"
  ].join('\n'));
  assert.equal(result['Boss Kills'], '**N:** 10 · **H:** 10 · **M:** 7');
  assert.equal(result['Nivel de objeto'], '[**330 ilvl**](https://worldofwarcraft.blizzard.com/es-es/worldsoul/eu/armory/character/sanguino/ejemplo/)');
});

test('comparte el calendario entre perfiles y cambia justo al reset EU aunque EE. UU. ya haya abierto', async t => {
  let now = Date.parse(reset) - 1;
  t.mock.method(Date, 'now', () => now);
  const old = calendarEntry('old', 'Anterior');
  const next = calendarEntry('next', 'Nueva', reset, '2030-01-01T00:00:00Z');
  next.starts.us = '2027-02-23T15:00:00Z';
  let calendarCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/profile')) {
      const raid = { ...stats(1, 1), expansion_id: 12 };
      return Response.json({ raid_progression: { old: raid, next: { ...stats(1), expansion_id: 12 } } });
    }
    calendarCalls++;
    return Response.json({ raids: [next, old] });
  });
  const load = async () => fields(await fetchRaiderIoProfile('Prueba', 'Sanguino'));
  assert.equal((await load())['Recent Raid Progression'], '**Anterior:** 1/1 N');
  now++;
  const result = await load();
  assert.equal(result['Recent Raid Progression'], '**Nueva:** Sin progreso');
  assert.equal(result['Boss Kills'], '**N:** 0 · **H:** 0 · **M:** 0');
  assert.equal(calendarCalls, 1);
  now += 3600000;
  await load();
  assert.equal(calendarCalls, 2);
});

test('no impone un máximo de tres bandas ni incluye entradas sin fechas EU válidas', t => {
  t.mock.method(Date, 'now', () => duringSeason);
  const slugs = ['a', 'b', 'c', 'd'];
  const result = fields({
    raidCalendar: [
      ...slugs.map(slug => calendarEntry(slug, slug)),
      { slug: 'other', starts: { us: seasonStart }, ends: { eu: reset } },
      calendarEntry('invalid', 'Invalid', seasonStart, 'unknown')
    ],
    raid_progression: Object.fromEntries([...slugs, 'other', 'invalid'].map(slug => [slug, stats(1, 1)]))
  });
  assert.equal(result['Recent Raid Progression'].split('\n').length, 4);
  assert.equal(result['Boss Kills'], '**N:** 4 · **H:** 0 · **M:** 0');
});

test('si faltan datos de una banda activa evita presentar totales parciales o ceros ficticios', t => {
  t.mock.method(Date, 'now', () => duringSeason);
  const profile = {
    raidCalendar: [calendarEntry('a', 'A'), calendarEntry('b', 'B')],
    raid_progression: { a: stats(8, 7) }
  };
  for (const missing of [undefined, {}, { ...stats(1), mythic_bosses_killed: null }]) {
    profile.raid_progression.b = missing;
    const result = fields(profile);
    assert.equal(result['Recent Raid Progression'], '**A:** 7/8 N\n**B:** No disponible');
    assert.equal(result['Boss Kills'], 'No disponible');
  }
});

test('si falla el calendario no usa el PTR, conserva el resto de la ficha y reintenta', async t => {
  t.mock.method(Date, 'now', () => duringSeason);
  t.mock.method(console, 'warn', () => {});
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/profile')) return Response.json({
      gear: { item_level_equipped: 320 }, achievement_points: 1500,
      mythic_plus_scores_by_season: [{ scores: { all: 2000 } }],
      raid_progression: { a: { ...stats(1, 1), expansion_id: 13 } }
    });
    if (++attempt === 1) return new Response(null, { status: 429 });
    return Response.json({ raids: [calendarEntry('a', 'Activa')] });
  });
  const load = async () => fields(await fetchRaiderIoProfile('Prueba', 'Sanguino'));
  const first = await load();
  assert.equal(first['Recent Raid Progression'], 'No disponible');
  assert.equal(first['Boss Kills'], 'No disponible');
  assert.equal(first['M+ Score'], '2000');
  assert.equal(first['Achievement Points'], '1500');
  assert.match(first['Nivel de objeto'], /320 ilvl/);
  assert.equal((await load())['Recent Raid Progression'], '**Activa:** 1/1 N');
});

test('enlaza la Armería EU incluso al crear la ficha o si no se encuentra el personaje', () => {
  for (const pending of [true, false]) {
    const [item, progress] = makeRaiderIoFields(null, ' Árbol ', 'Zul’jin', { pending });
    assert.equal(item.value, '[Ver personaje](https://worldofwarcraft.blizzard.com/es-es/worldsoul/eu/armory/character/zuljin/%C3%A1rbol/)');
    assert.equal(progress.value, pending ? 'Consultando Raider.IO…' : 'No disponible');
  }
});
