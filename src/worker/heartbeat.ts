import os from 'node:os';

export const HEARTBEAT_TTL_S = 30;
export const heartbeatKey = (host = os.hostname()) => `mc:worker:heartbeat:${host}`;
