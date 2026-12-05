# Live voice prototype

The Build with Gemini extension adds native microphone/audio interaction through
Google ADK and Gemini Live. It is opt-in. The original recorded-audio/text workflow
and human review screen remain available. Real emergency services are never contacted.

## Local setup

Use Python 3.13, Node 22, Java 21 and the existing local Firebase prerequisites.
From the repository root:

```sh
python3 -m venv apps/voice/.venv
apps/voice/.venv/bin/pip install -r apps/voice/requirements.txt
```

Add these names to the existing ignored `.env.live`. Use your own values:

```dotenv
GEMINI_PROJECT_ID=your-inference-project
GEMINI_MODEL=your-supported-assessment-model
GEMINI_LIVE_MODEL=your-supported-native-audio-live-model
GEMINI_LIVE_LOCATION=your-supported-live-region
VOICE_PYTHON=apps/voice/.venv/bin/python
```

The assessment model and Live model are separate. There is no automatic downgrade
or text-to-speech substitution. Authenticate locally with Application Default
Credentials; do not put keys or credentials in the repository. The inference
project needs billing, model availability and the relevant Google Cloud permissions.

```sh
npm run dev:voice
```

Open the local app, start a demo session and choose **Start a live voice report**.
On the incident screen choose **Start live voice** and allow the microphone.
The gateway runs on loopback port 8183 behind Vite's `/voice` WebSocket proxy.
The API and Firebase data remain local; model inference uses Google Cloud and
can incur charges. Standard `npm run dev` does not start the voice gateway.

## Demonstration

1. Report a fictional warehouse collision and an injury, at loading bay 3.
2. Interrupt and say, "Correction: loading bay 4." Confirm both source statements
   remain in the incident history. Device GPS remains distinct from spoken location.
3. Answer only known essentials. English, Hindi and Hinglish are intended test cases;
   language/noise accuracy needs live speaker validation.
4. Choose **Finish voice and review**. The microphone pauses while the existing
   model/evidence pipeline prepares the structured assessment. The panel streams
   actual drafting, evidence-checking, optional repair and saving stages, with
   elapsed time. These are process statuses, not private model reasoning or a
   completion-time guarantee. Final drafting uses concise instructions; the full
   source history, independent consistency review and bounded repair remain.
   This can take longer than conversational spoken acknowledgements.
5. Inspect location, urgency, unknowns and suggested services. Use the existing
   human approval button to record simulated notifications. The voice agent has no
   approval or dispatch tool. While the voice connection remains open it can read
   the resulting sandbox receipt aloud through `get_case_status`.
6. End the call. Reconnect to continue from saved source history. After a network
   failure check the transcript: unfinished/unacknowledged speech may need repeating.

## Boundaries and controls

- Firebase token sent in the first WebSocket message, never in a URL.
- Exact allowed Origin; ownership/admission checks precede any model connection.
- One call per authenticated demo session, at most three globally; existing hourly
  inference quotas also apply to call admission. A call ends after three minutes.
  The coordinator aims for five essential questions and is instructed to wait for
  each answer. Its review suggestion keeps the microphone open; only the reporter's
  **Finish voice and review** control starts assessment. Speech fragments are not
  counted as questions. The existing transcript storage budget still applies.
- 16 kHz mono PCM input, bounded frame sizes/rates and output playback backlog.
- Final input transcripts, not model paraphrases, become case source records.
  Repeated capture IDs are idempotent; conflicting reuse fails.
- New speech invalidates the previous review context. Prepared assessments still
  pass through the existing evidence/consistency checks. A final transcript arriving
  during assessment is saved and requires another review pass before approval.
  Live speech is provisional. Empty voice reports can fall back to a first typed
  message if microphone access fails.
- `save_report`, `prepare_review`, `get_case_status` are the only model tools.
  `prepare_review` only offers review; it cannot pause intake or start assessment.
  None can approve, select an arbitrary incident, or contact external responders.
- Transcripts/case changes persist through the existing database layer. Raw live
  audio and partial captions are ephemeral. Disconnects close queues and model clients.
- Visible first-audio timing is measured from the finalized input transcript, not
  from physical speech onset. Token totals are diagnostic counts, not a billing quote.

## Verification

```sh
npm test
npm run typecheck
npm run build
PYTHONPATH=apps/voice apps/voice/.venv/bin/python -m unittest discover -s apps/voice/tests
```

Gateway tests use an injected fake engine and backend; they make no paid model calls.
They verify authentication ordering, source persistence, client configuration,
audio limits, forbidden controls and cleanup. Passing them does not establish actual
Gemini Live latency, multilingual recognition, physical microphone quality or tool
ordering on a supported live model. Record these separately before submission.

The Python gateway has its own Dockerfile and restricted build context. Build from
repository root with `docker build --platform linux/amd64 -f apps/voice/Dockerfile .`.
For cloud hosting, set `VITE_VOICE_ORIGIN` in ignored browser configuration to the
voice gateway's HTTPS Cloud Run origin. Leave it empty locally to use Vite's proxy.
Configure the gateway with `COPILOT_API_ORIGIN` pointing to the API, and
`ALLOWED_ORIGIN` set to the exact hosted website origin. Use a keyless runtime
identity with Vertex AI access. The API still verifies the forwarded Firebase token
and owns all persistence; the gateway needs no direct database or bucket access.
Cloud Run's request timeout must exceed the application's three-minute voice limit.
Public transport access is required for the browser connection; application auth,
Origin checks and admission quotas remain mandatory. Keep all actual project IDs,
service identities and deployment addresses in ignored operator configuration.

References: [ADK custom server](https://adk.dev/live/custom-server/),
[ADK live events](https://adk.dev/live/events/),
[Gemini Live](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/live-api).
