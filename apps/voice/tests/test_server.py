import asyncio
import os
import types
import unittest
import uuid
from unittest.mock import patch
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from copilot_voice.server import create_app

CASE=str(uuid.uuid4())
ORIGIN='http://127.0.0.1:5173'
class Backend:
    calls=[]
    deny=False
    def __init__(self,token):self.token=token
    async def get(self,path):return {'incident':{'id':CASE,'reviewState':'pending','simulationState':'not_started'}}
    async def post(self,path,body):
        self.calls.append((path,body))
        if self.deny:raise RuntimeError('unauthorized')
        if path.endswith('/admit'):return {'leaseId':str(uuid.uuid4())}
        if path.endswith('/transcript'):return {'id':CASE,'revision':2}
        if path.endswith('/prepare'):return {'incident':{'id':CASE,'analysisState':'ready'}}
        return {}
    async def prepare(self,path,body,on_stage):
        await on_stage('drafting_report')
        await on_stage('checking_evidence')
        return await self.post(path,body)
    async def close(self):pass
class Engine:
    created=0
    closed=0
    def __init__(self,tools):Engine.created+=1
    def audio(self,data):pass
    def text(self,text):pass
    def end_audio(self):pass
    async def events(self,context):
        yield types.SimpleNamespace(input_transcription=types.SimpleNamespace(text='Loading bay 4.',finished=True),partial=False,content=None)
        # A private text part must never be forwarded as a caption.
        yield types.SimpleNamespace(content=types.SimpleNamespace(parts=[types.SimpleNamespace(text='PRIVATE REASONING',inline_data=None)]))
        await asyncio.Event().wait()
    async def close(self):Engine.closed+=1

class ServerTests(unittest.TestCase):
    def setUp(self):
        Backend.calls=[];Backend.deny=False;Engine.created=0;Engine.closed=0
        self.env=patch.dict(os.environ,{'LIVE_VOICE_ENABLED':'true','ALLOWED_ORIGIN':ORIGIN});self.env.start()
    def tearDown(self):self.env.stop()
    def test_origin_and_auth_checked_before_model_is_created(self):
        with TestClient(create_app(Engine,Backend)) as client:
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect('/voice/'+CASE,headers={'origin':'https://attacker.example'}):pass
            self.assertEqual(Engine.created,0)
            Backend.deny=True
            with client.websocket_connect('/voice/'+CASE,headers={'origin':ORIGIN}) as ws:
                ws.send_json({'type':'auth','token':'test-token','connectionId':str(uuid.uuid4())})
                self.assertEqual(ws.receive_json()['type'],'error')
            self.assertEqual(Engine.created,0)
    def test_captures_before_emitting_saved_and_closes_upstream(self):
        with TestClient(create_app(Engine,Backend)) as client:
            with client.websocket_connect('/voice/'+CASE,headers={'origin':ORIGIN}) as ws:
                ws.send_json({'type':'auth','token':'test-token','connectionId':str(uuid.uuid4())})
                self.assertEqual(ws.receive_json()['type'],'ready')
                events=[ws.receive_json() for _ in range(4)]
                self.assertIn('saved',[e['type'] for e in events])
                self.assertNotIn('PRIVATE REASONING',str(events))
                ws.send_json({'type':'end'})
                while ws.receive_json()['type']!='ended':pass
                with self.assertRaises(WebSocketDisconnect):ws.receive_json()
            self.assertEqual(Engine.closed,1)
            self.assertTrue(any(path.endswith('/release') for path,_ in Backend.calls))
            speech=[body for path,body in Backend.calls if path.endswith('/transcript')]
            self.assertEqual(speech[0]['text'],'Loading bay 4.')
    def test_bad_control_is_rejected_and_cleans_up(self):
        with TestClient(create_app(Engine,Backend)) as client:
            with client.websocket_connect('/voice/'+CASE,headers={'origin':ORIGIN}) as ws:
                ws.send_json({'type':'auth','token':'test-token','connectionId':str(uuid.uuid4())})
                for _ in range(5):ws.receive_json()
                ws.send_json({'type':'approve','dispatch':True})
                while ws.receive_json()['type']!='error':pass
            self.assertEqual(Engine.closed,1)
    def test_prepare_request_waits_for_late_final_transcription(self):
        class LateEngine(Engine):
            def __init__(self,tools):super().__init__(tools);self.tools=tools
            async def events(self,context):
                await self.tools.request_review()
                yield types.SimpleNamespace(input_transcription=types.SimpleNamespace(text='Correction: ',finished=False),partial=True,content=None)
                await asyncio.sleep(.1)
                yield types.SimpleNamespace(input_transcription=types.SimpleNamespace(text='Correction: bay 4.',finished=True),partial=False,content=None)
                await asyncio.Event().wait()
        with TestClient(create_app(LateEngine,Backend)) as client:
            with client.websocket_connect('/voice/'+CASE,headers={'origin':ORIGIN}) as ws:
                ws.send_json({'type':'auth','token':'test-token','connectionId':str(uuid.uuid4())})
                self.assertEqual(ws.receive_json()['type'],'ready')
                message=ws.receive_json()
                self.assertEqual(message.get('state'),'finishing')
                ws.send_json({'type':'paused'})
                while ws.receive_json()['type']!='prepared':pass
                paths=[path for path,_ in Backend.calls]
                self.assertLess(next(i for i,p in enumerate(paths) if p.endswith('/transcript')),next(i for i,p in enumerate(paths) if p.endswith('/prepare')))
                ws.send_json({'type':'end'})
                while ws.receive_json()['type']!='ended':pass

class IntakeWaitingTests(unittest.TestCase):
    setUp=ServerTests.setUp
    tearDown=ServerTests.tearDown
    def test_model_offer_and_many_asr_fragments_keep_intake_open_until_reporter_finishes(self):
        class FragmentEngine(Engine):
            def __init__(self,tools):super().__init__(tools);self.tools=tools
            async def events(self,context):
                for n in range(12):
                    if n==2:await self.tools.prepare_review()
                    yield types.SimpleNamespace(input_transcription=types.SimpleNamespace(text=f'Answer fragment {n}.',finished=True),partial=False,content=None)
                yield types.SimpleNamespace(turn_complete=True,content=None)
                await asyncio.Event().wait()
        with TestClient(create_app(FragmentEngine,Backend)) as client:
            with client.websocket_connect('/voice/'+CASE,headers={'origin':ORIGIN}) as ws:
                ws.send_json({'type':'auth','token':'test-token','connectionId':str(uuid.uuid4())})
                events=[]
                while True:
                    message=ws.receive_json();events.append(message)
                    if message['type']=='turn_complete':break
                self.assertTrue(any(e['type']=='review_available' for e in events))
                self.assertFalse(any(e.get('state') in ('finishing','preparing') for e in events))
                self.assertEqual(len([p for p,_ in Backend.calls if p.endswith('/transcript')]),12)
                self.assertFalse(any(p.endswith('/prepare') for p,_ in Backend.calls))
                ws.send_json({'type':'prepare'})
                while ws.receive_json().get('state')!='finishing':pass
                ws.send_json({'type':'paused'})
                while ws.receive_json()['type']!='prepared':pass
                self.assertEqual(len([p for p,_ in Backend.calls if p.endswith('/prepare')]),1)
                ws.send_json({'type':'end'})
                while ws.receive_json()['type']!='ended':pass

if __name__=='__main__':unittest.main()
