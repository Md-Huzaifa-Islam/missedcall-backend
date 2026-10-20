/**
 * `pnpm smoke`: plays a caller against a running stack through the public simulator API
 * (the same path as the web simulator: API → Redis queue → worker → agent) and prints the
 * measured time to each SMS. Exits non-zero if the booking doesn't complete.
 *
 *   API_URL=http://localhost:4040 pnpm smoke
 */
const API = process.env.API_URL ?? 'http://localhost:4040';
const PHONE = `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;

async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: init?.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok)
    throw new Error(`${init?.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

type Thread = {
  messages: { direction: 'IN' | 'OUT'; body: string }[];
  internals: { conversation: { status: string } | null } | null;
};

async function waitForOutbound(
  businessId: string,
  count: number,
  timeoutMs = 15_000,
): Promise<Thread> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const t = await api<Thread>(
      `/api/simulator/thread?businessId=${businessId}&phone=${encodeURIComponent(PHONE)}`,
    );
    if (t.messages.filter((m) => m.direction === 'OUT').length >= count) return t;
    if (Date.now() > until) throw new Error('timed out waiting for a reply');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function main() {
  const { businesses } = await api<{ businesses: { id: string; name: string }[] }>(
    '/api/simulator/businesses',
  );
  const biz = businesses.find((b) => b.name.startsWith('Glow')) ?? businesses[0];
  if (!biz) throw new Error('No businesses: run the seed first');
  console.log(`Caller ${PHONE} → ${biz.name}`);

  let out = 0;
  let t0 = performance.now();
  await api('/api/simulator/call', { method: 'POST', body: { businessId: biz.id, phone: PHONE } });
  let thread = await waitForOutbound(biz.id, ++out);
  const timings: number[] = [];
  console.log(
    `[${Math.round(performance.now() - t0)} ms] greeting: ${thread.messages.at(-1)!.body}`,
  );

  for (const text of ['Can I book a haircut tomorrow after 2?', '1', 'Alex Kim', 'yes']) {
    t0 = performance.now();
    await api('/api/simulator/sms', {
      method: 'POST',
      body: { businessId: biz.id, phone: PHONE, body: text },
    });
    thread = await waitForOutbound(biz.id, ++out);
    const ms = Math.round(performance.now() - t0);
    timings.push(ms);
    console.log(`> ${text}\n[${ms} ms] ${thread.messages.at(-1)!.body.replace(/\n/g, ' | ')}`);
  }
  const status = thread.internals?.conversation?.status;
  console.log(`Conversation status: ${status}; agent reply times: ${timings.join(', ')} ms`);
  if (status !== 'BOOKED') process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
