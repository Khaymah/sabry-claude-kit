export type Stage = 'new' | 'contacted' | 'visit' | 'quoted' | 'approved' | 'closed' | 'cancelled';
export type Channel = 'website' | 'app' | 'phone' | 'email' | 'social' | 'walkin';
export type Priority = 'low' | 'normal' | 'high';
export type EventKey = 'created' | 'assigned' | 'called' | 'noAnswer' | 'visitSet' | 'visitDone' | 'visitMissed' | 'quoted' | 'approved' | 'edited' | 'comment' | 'closed' | 'cancelled';

export interface RequestEvent { at: number; who: string; key: EventKey; note?: string }
export interface Quote { id: string; at: number; by: string; items: Array<{ label: string; count: number; price: number }>; discount: number; file?: string }

export interface ServiceRequest {
  id: string;
  name: string;
  phone: string;
  channel: Channel;
  stage: Stage;
  owner: string | null;
  city: string;
  services: string[];
  priority: Priority;
  score: number;
  budget: number | null;
  deposit: number | null;
  created: number;
  due: number | null;
  last: number | null;
  missed: number;
  events: RequestEvent[];
  notes: Array<{ at: number; text: string }>;
  quotes: Quote[];
}

export const STAGES: Stage[] = ['new', 'contacted', 'visit', 'quoted', 'approved', 'closed', 'cancelled'];
export const CHANNELS: Channel[] = ['website', 'app', 'phone', 'email', 'social', 'walkin'];
export const ONLINE: Channel[] = ['website', 'app'];
export const PRIORITIES: Priority[] = ['high', 'normal', 'low'];
export const CITIES = ['cairo', 'giza', 'alexandria', 'mansoura', 'tanta', 'aswan'];
export const SERVICES = ['cooling', 'electricity', 'plumbing', 'painting', 'carpentry', 'cleaning'];
export const TIERS = ['strong', 'good', 'medium', 'weak'] as const;
export type TierId = (typeof TIERS)[number];
export const tierOf = (score: number): TierId => (score >= 80 ? 'strong' : score >= 55 ? 'good' : score >= 30 ? 'medium' : 'weak');
