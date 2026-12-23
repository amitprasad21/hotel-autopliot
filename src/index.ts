import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { call, ApiError } from './api.ts';
import { type Triage, commentNeeds, noticePlan, triage } from './ai.ts';
import { type Block, type Booking, type Hold, type HotelEvent, type Needs, type Plan, type Room, RANK, hhmm, toMin } from './types.ts';

const bookings = new Map<string, Booking>();
const changedAt = new Map<string, number>();   // last event time per booking: beats an older hourly report
const needs = new Map<string, { comment: string; n: Needs }>();
const seen = new Set<string>();
const dirtySince = new Map<number, number>();
const cleaning = new Map<number, number>();    // room -> time requested
const repairs: { room: number; urgent: boolean; at: number }[] = [];
const replies: { id: string; booking: string; text: string; at: number; triage?: Triage; tries?: number }[] = [];
const repairedAt = new Map<number, number>();
const early = new Map<string, HotelEvent[]>(); // events that came before their booking
const cool = new Map<string, number>();       // refused action -> time we may try it again
let repairing: { room: number; at: number } | null = null;
const plan: Plan = { blocks: [] };
let after = 0, now = 360, rooms: Room[] = [], reportHour = -1;

const log = (...a: unknown[]) => console.log(hhmm(now), ...a);

/** Raw copy of everything the hotel told us, to study after the day. */
mkdirSync('logs', { recursive: true });
const RAW = `logs/raw-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
const raw = (kind: string, data: unknown) => { try { appendFileSync(RAW, JSON.stringify({ real: Date.now(), hotel: hhmm(now), kind, data }) + '\n'); } catch { /* optional */ } };

async function loadBookings() {
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const r = await call(`/bookings?page=${page}`);
    raw('bookings', r);
    pages = r.pages ?? 1;
    const reportTime = toMin(r.report_time) ?? now;
    for (const b of r.bookings as Booking[]) {
      const old = bookings.get(b.booking_id);
      if (old && (['cancelled', 'gone'].includes(old.status) || (changedAt.get(b.booking_id) ?? -1) >= reportTime)) continue;
      bookings.set(b.booking_id, { ...old, ...b, room: b.room ?? old?.room ?? null });
      for (const x of early.get(b.booking_id) ?? []) if ((toMin(x.occurred_at) ?? now) >= reportTime) { seen.delete(x.event_id); await onEvent(x); }
      early.delete(b.booking_id);
    }
  }
  reportHour = Math.floor(now / 60);
}

async function onEvent(e: HotelEvent) {
  if (seen.has(e.event_id)) return; // the system sometimes repeats events
  seen.add(e.event_id);
  raw('event', e);
  const d = e.data, at = toMin(e.occurred_at) ?? now;
  const b = d.booking_id ? bookings.get(d.booking_id) : undefined;
  if (d.booking_id) changedAt.set(d.booking_id, Math.max(at, changedAt.get(d.booking_id) ?? 0));
  // Events can come in the wrong order (a cancellation before its booking), so remember early ones.
  if (d.booking_id && !b && /^(booking\.(changed|cancelled)|guest\.)/.test(e.type)) early.set(d.booking_id, [...(early.get(d.booking_id) ?? []), e]);
  switch (e.type) {
    case 'booking.created': {
      if (b) break; // already known from the report, which is newer
      bookings.set(d.booking_id, { status: 'expected', room: null, ...d });
      for (const x of early.get(d.booking_id) ?? []) { seen.delete(x.event_id); await onEvent(x); }
      early.delete(d.booking_id);
      break;
    }
    case 'booking.changed': if (b) Object.assign(b, d.changes ?? d); break;
    case 'booking.cancelled': if (b) b.status = 'cancelled'; break;
    case 'guest.arrived': if (b) b.status = 'arrived'; else { changedAt.delete(d.booking_id); reportHour = -1; } break;
    case 'guest.checked_out': if (b) b.status = 'gone'; dirtySince.set(d.room, at); break;
    case 'cleaning.finished': cleaning.delete(d.room); dirtySince.delete(d.room); break;
    case 'repair.finished': repairing = null; if (d.room) repairedAt.set(d.room, at); break;
    case 'message.received': replies.push({ id: d.message_id, booking: d.booking_id, text: d.text, at }); break;
    case 'notice': {
      console.log('\x07\n========== NOTICE ==========\n' + d.text);
      const p = await noticePlan(d.text, now);
      plan.blocks.push(...p.blocks);
      for (const h of p.holds ?? []) pickHold(h);
      if (p.cleaners !== undefined) Object.assign(plan, { cleaners: p.cleaners, cleanersFrom: p.cleanersFrom, cleanersUntil: p.cleanersUntil });
      if (p.repairOffUntil) Object.assign(plan, { repairOffFrom: p.repairOffFrom, repairOffUntil: p.repairOffUntil });
      console.log('Understood as:', JSON.stringify(p), '\nIf this is wrong, create overrides.json now.\n');
      break;
    }
  }
}

/** Choose which rooms to keep for a group: right size first, then empty ones, not the scarce step-free floor. */
function pickHold(h: Hold) {
  const used = new Set(plan.blocks.flatMap((b) => b.rooms));
  const planned = new Set([...bookings.values()].filter((b) => b.status === 'expected' || b.status === 'arrived').map((b) => b.room));
  const cost = (r: Room) => (r.occupied_by ? 100 : 0) + (planned.has(r.room) ? 20 : 0) + (RANK[r.type] - RANK[h.type]) * 10 + (r.floor === 1 ? 5 : 0) + (r.clean ? 0 : 1);
  const chosen = rooms.filter((r) => RANK[r.type] >= RANK[h.type] && (!h.floor || r.floor === h.floor) && !used.has(r.room))
    .sort((a, b) => cost(a) - cost(b)).slice(0, h.count).map((r) => r.room);
  plan.blocks.push({ rooms: chosen, from: h.from, until: h.until });
  console.log(`Keeping rooms ${chosen.join(', ')} for this notice.`);
}

/** Manual corrections, re-read every cycle, so you can steer a running day. */
function overrides(): Plan {
  if (!existsSync('overrides.json')) return plan;
  try {
    const o = JSON.parse(readFileSync('overrides.json', 'utf8'));
    return {
      ...plan,
      blocks: o.blocks ? o.blocks.map((b: any) => ({ rooms: b.rooms, from: toMin(b.from)!, until: toMin(b.until)! })) : plan.blocks,
      cleaners: o.cleaners ?? plan.cleaners,
      repairOffUntil: o.repairOffUntil ? toMin(o.repairOffUntil) : plan.repairOffUntil,
    };
  } catch (e) { log('overrides.json is not valid JSON'); return plan; }
}

const blockFor = (room: number, blocks: Block[]) => blocks.find((k) => k.rooms.includes(room) && now < k.until);

function fits(r: Room, b: Booking, n: Needs, soft = true) {
  if (RANK[r.type] < RANK[b.room_type]) return false;
  if (b.step_free && r.floor !== 1) return false;
  if (!soft) return true;
  if (n.minType && RANK[r.type] < RANK[n.minType]) return false;
  if (n.stepFree && r.floor !== 1) return false;
  if (n.minFloor && r.floor < n.minFloor) return false;
  if (n.maxFloor && r.floor > n.maxFloor) return false;
  return true;
}

async function needsOf(b: Booking): Promise<Needs> {
  const c = b.comment?.trim() ?? '';
  if (!c) return {};
  if (needs.get(b.booking_id)?.comment !== c) await readComments();
  return needs.get(b.booking_id)?.n ?? {};
}

/** Understand every new or changed comment, many per AI request. */
async function readComments() {
  const todo = [...bookings.values()].filter((b) => {
    const c = b.comment?.trim();
    return c && !['cancelled', 'gone'].includes(b.status) && needs.get(b.booking_id)?.comment !== c;
  });
  for (let i = 0; i < todo.length; i += 12) {
    const part = todo.slice(i, i + 12);
    const found = await commentNeeds(part.map((b) => b.comment!.trim()));
    part.forEach((b, k) => {
      needs.set(b.booking_id, { comment: b.comment!.trim(), n: found[k] });
      log(`comment ${b.booking_id}: "${b.comment}" ->`, JSON.stringify(found[k]));
    });
  }
}

const cooling = (path: string, body: object) => (cool.get(path + JSON.stringify(body)) ?? -1) > now;

async function act(label: string, path: string, body: object): Promise<boolean> {
  try { await call(path, body); log(label); return true; }
  catch (e) {
    log('FAILED', label, e instanceof ApiError ? e.message : String(e));
    cool.set(path + JSON.stringify(body), now + 5); // do not hammer a refused request
    return false;
  }
}

async function assignRooms(p: Plan) {
  const live = [...bookings.values()].filter((b) => b.status === 'expected' || b.status === 'arrived' || b.status === 'in_house');
  const inRoom = new Set(rooms.map((r) => r.occupied_by).filter(Boolean));
  const waiting = live.filter((b) => !inRoom.has(b.booking_id) && b.status !== 'in_house');
  // Hardest guests first among those due soon, so step-free and special requests keep their options.
  const eta = (b: Booking) => (b.status === 'arrived' ? now : toMin(b.arrival_time) ?? 1320);
  const due = waiting.filter((b) => eta(b) - now <= 120);
  due.sort((a, b) => Number(b.status === 'arrived') - Number(a.status === 'arrived') || Number(b.step_free) - Number(a.step_free) || eta(a) - eta(b));
  const taken = new Set<number>();
  for (const b of due) {
    const n = await needsOf(b);
    const usable = (r: Room, soft: boolean) => {
      const k = blockFor(r.room, p.blocks);
      // A blocked room is only usable if the guest arrives after the block ends.
      return !r.occupied_by && !taken.has(r.room) && !cooling('/assign', { booking_id: b.booking_id, room: r.room }) && !(k && eta(b) < k.until) && fits(r, b, n, soft);
    };
    let options = rooms.filter((r) => usable(r, true));
    const urgent = eta(b) - now <= 15;
    if (!options.length && urgent) options = rooms.filter((r) => usable(r, false));
    const score = (r: Room) =>
      (r.clean ? 0 : urgent ? 100 : 10) + (RANK[r.type] - RANK[b.room_type]) * 5 +
      (!b.step_free && !n.stepFree && r.floor === 1 ? 4 : 0) + (r.room === b.room ? -3 : 0);
    options.sort((x, y) => score(x) - score(y));
    const best = options[0];
    if (!best) { if (urgent) log(`NO ROOM for ${b.booking_id} (${b.room_type}${b.step_free ? ', step free' : ''})`); continue; }
    taken.add(best.room);
    if (b.room !== best.room && (await act(`assign ${b.booking_id} -> ${best.room}`, '/assign', { booking_id: b.booking_id, room: best.room }))) b.room = best.room;
  }
  return { taken, eta, due };
}

/** Move guests out of rooms that a notice needs empty, early enough to clean them afterwards. */
async function evacuate(p: Plan, taken: Set<number>) {
  for (const r of rooms) {
    const k = blockFor(r.room, p.blocks);
    if (!k || !r.occupied_by || now < k.from - 180) continue;
    const b = bookings.get(r.occupied_by);
    if (!b) { reportHour = -1; continue; }
    const out = toMin(b.checkout_due);
    if (out !== undefined && out <= k.from - 15) continue; // leaves in time anyway
    const n = await needsOf(b);
    const free = rooms.filter((x) => !x.occupied_by && x.clean && !taken.has(x.room) && !blockFor(x.room, p.blocks));
    const options = free.filter((x) => fits(x, b, n)).concat(free.filter((x) => fits(x, b, n, false)));
    // Same scoring idea as arrivals: smallest room that fits, and keep floor 1 for step-free guests.
    const cost = (x: Room) => (fits(x, b, n) ? 0 : 100) + (RANK[x.type] - RANK[b.room_type]) * 5 + (!b.step_free && !n.stepFree && x.floor === 1 ? 8 : 0);
    options.sort((x, y) => cost(x) - cost(y));
    const to = options[0];
    if (to && (await act(`move ${b.booking_id} ${r.room} -> ${to.room} (notice)`, '/assign', { booking_id: b.booking_id, room: to.room }))) {
      taken.add(to.room); b.room = to.room; dirtySince.set(r.room, now); r.occupied_by = null; r.clean = false;
    }
  }
}

async function cleanRooms(p: Plan, arrivals: Booking[], eta: (b: Booking) => number) {
  const short = p.cleaners !== undefined && now >= (p.cleanersFrom ?? 0) && now < (p.cleanersUntil ?? 1440);
  const limit = short ? p.cleaners! : 2;
  for (const [room, at] of cleaning) if (now - at > 45 || rooms.find((r) => r.room === room)?.clean) cleaning.delete(room);
  let busy = new Set([...cleaning.keys(), ...rooms.filter((r) => r.cleaner_inside).map((r) => r.room)]).size;
  const priority = (r: Room) => {
    const k = blockFor(r.room, p.blocks);
    if (k && now < k.from) return k.from - 1000;
    const guest = arrivals.find((b) => b.room === r.room);
    return guest ? eta(guest) - 500 : (dirtySince.get(r.room) ?? 360) + 240;
  };
  const dirty = rooms.filter((r) => {
    const k = blockFor(r.room, p.blocks);
    return !r.clean && !r.occupied_by && !r.cleaner_inside && !cleaning.has(r.room) && !(k && now + 30 > k.from) && !cooling('/clean', { room: r.room });
  }).sort((a, b) => priority(a) - priority(b));
  for (const r of dirty) {
    if (busy >= limit) break;
    if (await act(`clean ${r.room}`, '/clean', { room: r.room })) { cleaning.set(r.room, now); busy++; }
  }
}

async function handleMessages() {
  await Promise.all(replies.map(async (m) => { m.triage ??= await triage(m.text); }));
  for (const m of [...replies]) {
    const t = m.triage!;
    const room = rooms.find((r) => r.occupied_by === m.booking)?.room ?? bookings.get(m.booking)?.room;
    if (t.repair && room && !m.tries && !repairs.some((x) => x.room === room) && repairing?.room !== room && (repairedAt.get(room) ?? -1) < m.at) repairs.push({ room, urgent: t.danger, at: m.at });
    const ok = await act(`reply ${m.id} [${t.topics}]${t.escalate ? ' ESCALATE' : ''}: ${m.text}`,
      '/reply', { message_id: m.id, text: t.reply, topics: t.topics, escalate: t.escalate });
    m.tries = (m.tries ?? 0) + 1;
    if (ok || m.tries >= 5 || now - m.at > 130) replies.splice(replies.indexOf(m), 1);
  }
}

async function doRepairs(p: Plan) {
  if (repairing && now - repairing.at > 55) repairing = null;
  if (repairing || !repairs.length || (p.repairOffUntil && now >= (p.repairOffFrom ?? 0) && now < p.repairOffUntil)) return;
  repairs.sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.at - b.at);
  const next = repairs.find((x) => !cooling('/repair', { room: x.room }));
  if (!next) return;
  if (await act(`repair ${next.room}`, '/repair', { room: next.room })) { repairs.splice(repairs.indexOf(next), 1); repairing = { room: next.room, at: now }; }
}

async function cycle(): Promise<boolean> {
  const status = await call('/status');
  if (status.finished) return false;
  now = toMin(status.hotel_time) ?? now;
  if (!bookings.size) { log('Day is running.', JSON.stringify(status)); await loadBookings(); } // events change bookings, so load those first
  for (let i = 0; i < 10; i++) {
    const r = await call(`/events?after=${after}`);
    for (const e of r.events as HotelEvent[]) await onEvent(e);
    after = r.next ?? after;
    if ((r.events?.length ?? 0) < 50) break;
  }
  rooms = (await call('/rooms')).rooms;
  raw('rooms', rooms);
  if (reportHour !== Math.floor(now / 60)) await loadBookings();
  for (const r of rooms) if (!r.clean && !dirtySince.has(r.room)) dirtySince.set(r.room, now);
  const p = overrides();
  await readComments();
  await handleMessages(); // first: safety messages have the shortest deadline
  await doRepairs(p);
  const { taken, eta, due } = await assignRooms(p);
  await evacuate(p, taken);
  await cleanRooms(p, due, eta);
  return true;
}

async function main() {
  if (!process.env.HOTEL_KEY || !process.env.HOTEL_URL) throw new Error('Set HOTEL_URL and HOTEL_KEY in .env');
  console.log(`AI: ${process.env.LLM_API_KEY ? process.env.LLM_MODEL : 'off (keyword rules)'}. Waiting for a hotel day...`);
  let started = false;
  for (;;) {
    try {
      // Before Start is clicked, the hotel still reports the previous day as finished: keep waiting.
      if (await cycle()) started = true;
      else if (started) { log('Day finished.'); return; }
    } catch (e) {
      if (!(e instanceof ApiError && (e.status === 409 || e.status === 410))) log('error, will retry:', String(e));
      else if (started) { log('Day is over.'); return; }
    }
    await new Promise((r) => setTimeout(r, 700));
  }
}
void main();
