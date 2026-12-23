// Turns the logs of one run into the data inside web/index.html, which the dashboard replays.
// Usage: node web/build-replay.mjs logs/raw-<time>.jsonl logs/final.log
import { readFileSync, writeFileSync } from 'node:fs';
const [rawFile, logFile] = process.argv.slice(2);
const min = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const raw = readFileSync(rawFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const guest = {}, from = {};
for (const r of raw) {
  if (r.kind === 'bookings') for (const b of r.data.bookings) guest[b.booking_id] = b.guest;
  if (r.kind === 'event' && r.data.data.guest) guest[r.data.data.booking_id] = r.data.data.guest;
  if (r.kind === 'event' && r.data.type === 'message.received') from[r.data.data.message_id] = r.data.data.booking_id;
}
const name = (id) => guest[id] ?? id;

// Rooms: keep a snapshot only when something changed.
const frames = [];
let last = '';
for (const r of raw.filter((x) => x.kind === 'rooms')) {
  const rooms = Object.fromEntries(r.data.map((x) => [x.room, x.occupied_by ? ['guest', name(x.occupied_by)] : x.cleaner_inside ? ['cleaning', ''] : x.clean ? ['free', ''] : ['dirty', '']]));
  const s = JSON.stringify(rooms);
  if (s !== last) frames.push([min(r.hotel), rooms]);
  last = s;
}

const steps = [];
for (const r of raw) {
  if (r.kind !== 'event') continue;
  const t = min(r.hotel), d = r.data.data;
  if (r.data.type === 'guest.arrived') steps.push([t, 'guest', `${name(d.booking_id)} arrived`, '']);
  if (r.data.type === 'guest.checked_out') steps.push([t, 'guest', `${name(d.booking_id)} checked out of ${d.room}`, '']);
  if (r.data.type === 'booking.cancelled') steps.push([t, 'guest', `${name(d.booking_id)} cancelled`, '']);
  if (r.data.type === 'notice') steps.push([t, 'notice', 'Notice received', d.text]);
}
for (const l of readFileSync(logFile, 'utf8').split('\n')) {
  const m = l.match(/^(\d\d:\d\d) (.*)$/);
  if (!m) {
    const u = l.match(/^Understood as: (\{.*\})/);
    if (u) for (const b of JSON.parse(u[1]).blocks) steps.push([steps.find((s) => s[1] === 'notice')[0], 'notice', `Rooms to empty: ${b.rooms.join(', ')}`, 'Worked out from the notice']);
    continue;
  }
  const t = min(m[1]), x = m[2];
  let k;
  if ((k = x.match(/^clean (\d+)/))) steps.push([t, 'clean', `Cleaner sent to ${k[1]}`, '']);
  else if ((k = x.match(/^repair (\d+)/))) steps.push([t, 'repair', `Repair person sent to ${k[1]}`, '']);
  else if ((k = x.match(/^assign (\S+) -> (\d+)/))) steps.push([t, 'room', `${name(k[1])} gets room ${k[2]}`, '']);
  else if ((k = x.match(/^move (\S+) (\d+) -> (\d+)/))) steps.push([t, 'notice', `${name(k[1])} moved from ${k[2]} to ${k[3]}`, 'Because of the notice']);
  else if ((k = x.match(/^reply (\S+) \[(.*?)\]( ESCALATE)?: (.*)$/))) steps.push([t, k[3] ? 'urgent' : 'message', `Replied to ${name(from[k[1]])}${k[3] ? ', flagged for a manager' : ''}`, k[4]]);
  else if ((k = x.match(/^comment (\S+): "(.*)" -> (\{.*\})/))) {
    const n = JSON.parse(k[3]);
    const need = [n.stepFree && 'floor 1', n.minType && `${n.minType} or bigger`, n.minFloor && `floor ${n.minFloor} or higher`, n.maxFloor && `floor ${n.maxFloor} or lower`].filter(Boolean).join(', ');
    steps.push([t, 'room', `${name(k[1])}: ${need ? 'needs ' + need : 'no special room needed'}`, k[2]]);
  }
}
steps.sort((a, b) => a[0] - b[0]);
const data = JSON.stringify({ frames, steps }).replace(/</g, '\\u003c');
const page = readFileSync('web/index.html', 'utf8');
writeFileSync('web/index.html', page.replace(/(<script id="run-data">)[^]*?(<\/script>)/, (_, a, b) => `${a}window.RUN = ${data};${b}`));
console.log(`${frames.length} room snapshots, ${steps.length} steps, ${frames[0][0]}-${frames.at(-1)[0]}`);
