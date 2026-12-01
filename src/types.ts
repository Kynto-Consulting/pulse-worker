export interface PulseFeatureFlags {
  presence?: boolean;
  presenceSync?: boolean;
  selfEcho?: boolean;
}

export interface PulseMetadata {
  [key: string]: unknown;
}

/** `read`: receive room messages. `write`: publish to the room. */
export type PulseScope = 'read' | 'write';

export interface PulseTokenPayload {
  roomId: string;
  userId: string;
  features?: PulseFeatureFlags;
  metadata?: PulseMetadata;
  scopes?: string[];
}

export interface SessionData {
  roomId: string;
  userId: string;
  scopes: PulseScope[];
  features: PulseFeatureFlags;
  metadata?: PulseMetadata;
}

export interface PresenceMember {
  userId: string;
  metadata?: PulseMetadata;
}

export interface BroadcastPayload {
  event: string;
  payload: unknown;
}
