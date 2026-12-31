import { randomBytes } from 'node:crypto';

/** Twilio-shaped ids for mock providers ("SM" + 32 hex chars). */
export const mockSid = (prefix: 'SM' | 'CA' | 'VC') => `${prefix}${randomBytes(16).toString('hex')}`;
