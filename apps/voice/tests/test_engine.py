import os
import unittest
from unittest.mock import patch
from google.auth.credentials import AnonymousCredentials
from google.genai import Client
from copilot_voice.engine import AdkEngine

class Tools:
    async def save_report(self)->dict:return {}
    async def prepare_review(self)->dict:return {}
    async def get_case_status(self)->dict:return {}

class EngineTests(unittest.IsolatedAsyncioTestCase):
    async def test_cloud_client_is_explicit_and_shared_with_adk(self):
        c=Client(vertexai=True,project='test-project',location='us-central1',credentials=AnonymousCredentials())
        with patch.dict(os.environ,{'GEMINI_LIVE_MODEL':'live-test','GEMINI_PROJECT_ID':'test-project','GEMINI_LIVE_LOCATION':'us-central1'}):
            e=AdkEngine(Tools(),client=c)
            self.assertIs(e.runner.agent.model.client,e.client)
            await e.close()
    async def test_missing_live_model_fails_without_silent_fallback(self):
        with patch.dict(os.environ,{},clear=True),self.assertRaises(ValueError):AdkEngine(Tools())
