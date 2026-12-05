import asyncio
import base64
import unittest
from copilot_voice.protocol import AudioBudget, Transcripts
from copilot_voice.tools import CaseTools

class ProtocolTests(unittest.TestCase):
    def test_audio_rejects_oversized_invalid_and_flooded_frames(self):
        b=AudioBudget(clock=lambda:0)
        self.assertEqual(b.decode(base64.b64encode(b'\0'*640).decode()),b'\0'*640)
        for text in ('!!!',base64.b64encode(b'\0'*6402).decode()):
            with self.assertRaises(ValueError): b.decode(text)
        with self.assertRaises(ValueError):
            for _ in range(100): b.decode(base64.b64encode(b'\0'*6400).decode())

    def test_transcripts_do_not_duplicate_merged_finals_or_expose_reasoning(self):
        t=Transcripts()
        self.assertIsNone(t.feed('user','Loading ',True))
        self.assertIsNone(t.feed('user','bay 3.',True))
        self.assertEqual(t.feed('user','Loading bay 3.',False),'Loading bay 3.')
        self.assertEqual(t.feed('user','Correction: bay 4.',False),'Correction: bay 4.')
        with self.assertRaises(ValueError):t.feed('user','x'*2001,False)

class ToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_empty_save_does_not_claim_unfinalized_speech_was_saved(self):
        class Backend:
            async def post(self,*args):raise AssertionError('No finalized source should be written.')
        async def emit(value):pass
        t=CaseTools(Backend(),'case','lease',emit)
        self.assertFalse((await t.save_report())['saved'])

    async def test_tools_use_only_captured_speech_and_retry_same_id(self):
        calls=[]
        class Backend:
            async def post(self,path,body):
                calls.append((path,body))
                if len(calls)==1:raise RuntimeError('network')
                return {'id':'case','revision':2}
        async def emit(value):pass
        tools=CaseTools(Backend(),'case','lease',emit)
        tools.pending.append({'turnId':'stable','text':'Correction: bay 4.'})
        with self.assertRaises(RuntimeError):await tools.save_report()
        await tools.save_report()
        self.assertEqual(calls[0],calls[1])
        self.assertEqual(calls[-1][1]['text'],'Correction: bay 4.')
        self.assertEqual(tools.pending,[])
        self.assertFalse(hasattr(tools,'approve'))

    async def test_model_review_suggestion_does_not_pause_or_start_assessment(self):
        events=[]
        class Backend:
            async def post(self,*args):raise AssertionError('Model suggestion must not start an assessment.')
        async def emit(value):events.append(value)
        t=CaseTools(Backend(),'case','lease',emit)
        result=await t.prepare_review()
        self.assertFalse(t.review_requested.is_set())
        self.assertEqual(result['status'],'awaiting_reporter_confirmation')
        self.assertEqual(events,[{'type':'review_available'}])

    async def test_prepare_keeps_captures_serial_and_never_notifies(self):
        calls=[]
        class Backend:
            async def post(self,path,body):calls.append(path);return {'incident':{'id':'case','analysisState':'ready'}}
            async def prepare(self,path,body,on_stage):return await self.post(path,body)
        async def emit(value):pass
        t=CaseTools(Backend(),'case','lease',emit)
        t.pending.append({'turnId':'one','text':'One reported injury.'})
        await t.prepare_review()
        self.assertEqual(calls,[])
        self.assertFalse(t.review_requested.is_set())
        await t.request_review()
        self.assertTrue(t.review_requested.is_set())
        t.pending.append({'turnId':'two','text':'Correction: bay 4.'})
        await t.finalize_review()
        self.assertEqual(len(calls),3)
        self.assertTrue(calls[0].endswith('/transcript'))
        self.assertTrue(calls[-1].endswith('/prepare'))

class LateSourceTests(unittest.IsolatedAsyncioTestCase):
    async def test_speech_finalized_during_assessment_is_saved_before_any_readiness(self):
        events=[]
        class Backend:
            count=0
            async def post(self,path,body):
                events.append({'type':'capture','text':body['text']})
                return {'id':'case','analysisState':'pending'}
            async def prepare(self,path,body,on_stage):
                self.count+=1
                if self.count==1:
                    tools.pending.append({'turnId':'late','text':'Correction: loading bay 4.'})
                    await asyncio.sleep(0)
                return {'incident':{'id':'case','analysisState':'ready','voiceTurnCount':self.count}}
        async def emit(value):events.append(value)
        tools=CaseTools(Backend(),'case','lease',emit)
        tools.pending.append({'turnId':'first','text':'Loading bay 3.'})
        await tools.request_review()
        result=await tools.finalize_review()
        self.assertFalse(any(e['type']=='prepared' for e in events))
        self.assertTrue(any(e.get('text')=='Correction: loading bay 4.' for e in events))
        self.assertEqual(result['status'],'needs_review')
        self.assertFalse(tools.review_requested.is_set())
        self.assertEqual(tools.pending,[])
        await tools.request_review()
        await tools.finalize_review()
        self.assertEqual(len([e for e in events if e['type']=='prepared']),1)

if __name__=='__main__':unittest.main()
