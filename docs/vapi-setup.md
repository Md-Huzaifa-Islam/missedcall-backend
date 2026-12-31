# Voice agent: connect a real phone number with Vapi

MissedCall AI can answer calls itself. [Vapi](https://vapi.ai) runs the phone line, speech-to-text and text-to-speech, and
uses this backend as its **custom LLM**: every caller turn is answered by the same agent, tools and guardrails as SMS
(availability engine, confirm-before-booking, price and policy checks, handoff to staff). Without Vapi, try it free in the
web app's Phone Simulator → **Voice call**.

Costs: a Vapi account (pay per minute) and a phone number (bought in Vapi, or your Twilio number imported into Vapi).

## 1. Backend settings

```bash
VAPI_SECRET=$(openssl rand -hex 24)      # turns on /api/voice/vapi/*; Vapi sends it as a Bearer token
# VAPI_HMAC_SECRET=...                   # optional: verify server events by HMAC signature instead
# VOICE_GREETING="Thanks for calling {business}. How can I help?"
LLM_PROVIDER=anthropic                   # the mock works too, but only follows scripted phrases
PUBLIC_API_URL=https://api.example.com   # must be public https; Vapi calls it
```

## 2. Credential in Vapi

Dashboard → **Integrations / Provider keys → Custom LLM**: paste the `VAPI_SECRET` value. Vapi then sends
`Authorization: Bearer <VAPI_SECRET>` on every model request.

For server events, add a **Bearer token** credential with the same value (or an **HMAC** credential with
`VAPI_HMAC_SECRET`: header `x-signature`, timestamp header `x-timestamp`, payload `{timestamp}.{body}`, SHA-256, hex) and
select it on the assistant's Server URL. The legacy `X-Vapi-Secret` header (server `secret` field) is accepted too.

## 3. Assistant

Sign in to the web app → **Settings → Integrations → Voice agent** and copy the assistant JSON (or
`GET /api/voice/vapi/assistant` with your token). It looks like this:

```json
{
  "name": "Bright Smile Dental receptionist",
  "firstMessageMode": "assistant-speaks-first-with-model-generated-message",
  "model": {
    "provider": "custom-llm",
    "url": "https://api.example.com/api/voice/vapi/b/<businessId>",
    "model": "missedcall-agent"
  },
  "transcriber": { "provider": "deepgram", "model": "nova-3", "language": "en" },
  "voice": { "provider": "vapi", "voiceId": "Elliot" },
  "server": { "url": "https://api.example.com/api/voice/vapi/events" },
  "serverMessages": ["end-of-call-report", "status-update"],
  "endCallPhrases": ["goodbye"],
  "maxDurationSeconds": 600,
  "metadata": { "businessId": "<businessId>" }
}
```

Create it in Vapi (dashboard or `POST https://api.vapi.ai/assistant`), pick the credentials from step 2, then attach the
assistant to the phone number. Vapi appends `/chat/completions` to the model URL, so the business id in the URL tells the
backend which business the call is for (the called number is the fallback).

## 4. What happens on a call

1. The caller rings the number; Vapi asks the backend for the first line and speaks the greeting.
2. Each thing the caller says is a turn: the agent checks real availability, asks "…, correct?" before booking, and
   answers only from the business's data. Replies are short and written to be spoken.
3. Staff see the call live in the inbox as a **Call** conversation (transcript, tool steps).
4. When the call ends, Vapi's end-of-call report stores the reason, duration, recording link and summary on the call.
   A booking made on the call is confirmed by SMS. A caller who hung up before saying anything gets the usual
   missed-call text, so nobody is lost.

## 5. Check it

- Call the number and book something; the booking appears in the calendar and the confirmation SMS arrives.
- `curl -X POST $PUBLIC_API_URL/api/voice/vapi/chat/completions` without the token returns 401.
