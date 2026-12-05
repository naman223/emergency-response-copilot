import json
import unittest
import httpx
from copilot_voice.server import Backend

class ProgressTests(unittest.IsolatedAsyncioTestCase):
    async def test_preparation_relays_real_stages_and_requires_a_completed_snapshot(self):
        events=[{'type':'status','stage':'drafting_report'}, {'type':'status','stage':'checking_evidence'}, {'type':'completed','snapshot':{'incident':{'id':'case','analysisState':'ready'}}}]
        async def handle(request):
            self.assertEqual(request.headers['accept'],'application/x-ndjson')
            return httpx.Response(200,content=''.join(json.dumps(e)+'\n' for e in events))
        backend=object.__new__(Backend)
        backend.client=httpx.AsyncClient(base_url='http://local/api',transport=httpx.MockTransport(handle))
        stages=[]
        async def stage(value):stages.append(value)
        try:
            result=await backend.prepare('/case/prepare',{},stage)
            self.assertEqual(stages,['drafting_report','checking_evidence'])
            self.assertEqual(result['incident']['analysisState'],'ready')
        finally:await backend.close()

    async def test_truncated_or_failed_preparation_never_returns_ready(self):
        for events in ([{'type':'status','stage':'checking_evidence'}], [{'type':'failure','message':'failed'}]):
            async def handle(request):return httpx.Response(200,content=''.join(json.dumps(e)+'\n' for e in events))
            backend=object.__new__(Backend)
            backend.client=httpx.AsyncClient(base_url='http://local/api',transport=httpx.MockTransport(handle))
            async def stage(value):pass
            try:
                with self.assertRaises(RuntimeError):await backend.prepare('/case/prepare',{},stage)
            finally:await backend.close()
