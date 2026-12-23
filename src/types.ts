export type RoomType = 'single' | 'double' | 'family';
export const RANK: Record<RoomType, number> = { single: 1, double: 2, family: 3 };
export interface Room { room: number; floor: number; type: RoomType; occupied_by: string | null; clean: boolean; cleaner_inside: boolean }
export interface Booking {
  booking_id: string; guest?: string; room_type: RoomType; children?: number; step_free: boolean; nights?: number;
  status: string; room: number | null; comment?: string; arrival_time?: string; checkout_due?: string;
}
export interface HotelEvent { event_id: string; type: string; occurred_at: string; data: any }
export interface Needs { minType?: RoomType; stepFree?: boolean; minFloor?: number; maxFloor?: number }
export interface Block { rooms: number[]; from: number; until: number }
/** Rooms to keep ready for someone, when the notice says how many but not which. */
export interface Hold { count: number; type: RoomType; floor?: number; from: number; until: number }
export interface Plan { blocks: Block[]; holds?: Hold[]; cleaners?: number; cleanersFrom?: number; cleanersUntil?: number; repairOffFrom?: number; repairOffUntil?: number }

/** Accepts "13:20" and "7:45pm". Returns minutes after midnight. */
export function toMin(t: string | undefined | null): number | undefined {
  const m = t?.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/i);
  if (!m) return undefined;
  let h = Number(m[1]);
  const ap = m[3]?.toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  return h * 60 + Number(m[2] ?? 0);
}
export const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
