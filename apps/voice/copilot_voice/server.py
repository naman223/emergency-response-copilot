import asyncio
import base64
import contextlib
import json
import os
import time
import uuid
from urllib.parse import urlparse
import httpx
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from .protocol import AudioBudget, Transcripts
from .tools import CaseTools

class Backend:
    def __init__(self,token):
        base=os.environ.get('COPILOT_API_ORIGIN','http://127.0.0.1:8181')
        parsed=urlparse(base)
        if parsed.scheme!='https' and not(parsed.scheme=='http' and parsed.hostname in ('127.0.0.1','localhost')):
            raise ValueError('Backend must use HTTPS or loopback.')
        self.client=httpx.AsyncClient(base_url=base+'/api',headers={'Authorization':'Bearer '+token},timeout=105,follow_redirects=False)
    async def request(self,method,path,body=None):
        response=await self.client.request(method,path,json=body)
        response.raise_for_status()
        return response.json()
    async def prepare(self,path,body,on_stage):
        # Only status labels cross the voice channel. No draft is publishable.
        completed=None;received=0
        async with self.client.stream('POST',path,json=body,headers={'Accept':'application/x-ndjson'}) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                received+=len(line.encode('utf-8'))
                if received>2*1024*1024:raise RuntimeError('Preparation response exceeded its limit.')
                if not line.strip():continue
                event=json.loads(line)
                if event.get('type')=='status':await on_stage(event.get('stage'))
                elif event.get('type')=='failure':raise RuntimeError('Assessment failed.')
                elif event.get('type')=='completed':
                    if completed is not None:raise RuntimeError('Duplicate completion.')
                    completed=event.get('snapshot')
        if not isinstance(completed,dict) or 'incident' not in completed:raise RuntimeError('Preparation response was interrupted.')
        return completed

    async def get(self,path):return await self.request('GET',path)
    async def post(self,path,body):return await self.request('POST',path,body)
    async def close(self):await self.client.aclose()

def create_app(engine_factory=None,backend_factory=Backend):
    app=FastAPI(docs_url=None,redoc_url=None,openapi_url=None)
    active=set()
    @app.get('/voice/health')
    async def health():return {'ok':True,'enabled':os.environ.get('LIVE_VOICE_ENABLED')=='true'}

    @app.websocket('/voice/{incident_id}')
    async def voice(ws:WebSocket,incident_id:str):
        if os.environ.get('LIVE_VOICE_ENABLED')!='true' or ws.headers.get('origin')!=os.environ.get('ALLOWED_ORIGIN','http://127.0.0.1:5173'):
            await ws.close(code=1008);return
        try:uuid.UUID(incident_id)
        except ValueError:await ws.close(code=1008);return
        if len(active)>=3:await ws.close(code=1013);return
        await ws.accept()
        marker=object();active.add(marker)
        backend=engine=None
        lease=None
        tasks=[]
        lock=asyncio.Lock()
        started=time.monotonic()
        async def emit(value):
            async with lock:await ws.send_json(value)
        try:
            raw=await asyncio.wait_for(ws.receive_text(),5)
            if len(raw)>8192:raise ValueError('Authentication frame too large.')
            auth=json.loads(raw)
            if set(auth)!={'type','token','connectionId'} or auth['type']!='auth' or not isinstance(auth['token'],str) or not auth['token'] or len(auth['token'])>7000:
                raise ValueError('Authentication required.')
            uuid.UUID(auth['connectionId'])
            backend=backend_factory(auth['token'])
            path=f'/incidents/{incident_id}/live'
            lease=await backend.post(path+'/admit',{'connectionId':str(uuid.uuid4())})
            context=await backend.get(path)
            tools=CaseTools(backend,incident_id,lease['leaseId'],emit)
            if engine_factory is None:
                from .engine import AdkEngine
                engine=AdkEngine(tools)
            else:engine=engine_factory(tools)
            await emit({'type':'ready','maxSeconds':180,'nativeAudio':True})
            transcripts=Transcripts();budget=AudioBudget();first_audio=None;last_user_at=None
            paused=asyncio.Event();last_caption=time.monotonic();model_seen=False
            async def drain():
                deadline=time.monotonic()+5
                while time.monotonic()-last_caption<.6 or transcripts.partial['user']:
                    if time.monotonic()>deadline:raise ValueError('Unfinished transcription; repeat unsaved speech.')
                    await asyncio.sleep(.1)
                async with tools.lock:await tools._flush()
            async def upstream():
                while True:
                    raw=await ws.receive_text()
                    if len(raw)>10000:raise ValueError('Frame limit exceeded.')
                    message=json.loads(raw)
                    kind=message.get('type')
                    if kind=='audio':engine.audio(budget.decode(message.get('data')))
                    elif kind=='mute':engine.end_audio()
                    elif kind=='end':
                        engine.end_audio()
                        await asyncio.sleep(.8)
                        await drain()
                        await emit({'type':'ended','message':'Saved transcript retained. Check any speech without a final caption before review.'})
                        return
                    elif kind=='paused':paused.set();engine.end_audio()
                    elif kind=='prepare':
                        await tools.request_review()
                    elif kind=='status':engine.text('Read get_case_status and speak the actual simulated outcome, if any. Make no changes.')
                    else:raise ValueError('Unsupported voice control.')
            async def downstream():
                nonlocal first_audio,last_user_at,last_caption,model_seen
                async for event in engine.events(json.dumps(context,ensure_ascii=False)[:45000]):
                    if not model_seen:await emit({'type':'connected'})
                    model_seen=True
                    if getattr(event,'error_code',None):raise RuntimeError('Live model failed.')
                    if getattr(event,'interrupted',False):await emit({'type':'interrupted'})
                    for speaker,field in (('user','input_transcription'),('agent','output_transcription')):
                        trans=getattr(event,field,None)
                        if trans and getattr(trans,'text',None):
                            last_caption=time.monotonic()
                            partial=bool(getattr(event,'partial',False)) and not getattr(trans,'finished',False)
                            final=transcripts.feed(speaker,trans.text,partial)
                            if final and speaker=='user':
                                tools.pending.append({'turnId':str(uuid.uuid4()),'text':final})
                            await emit({'type':'transcript','speaker':speaker,'text':trans.text,'partial':partial})
                            if final and speaker=='user':
                                last_user_at=time.monotonic();first_audio=None
                                await tools.save_report()
                    content=getattr(event,'content',None)
                    for part in (getattr(content,'parts',None) or []):
                        audio=getattr(part,'inline_data',None)
                        if audio and audio.data and str(audio.mime_type).startswith('audio/pcm'):
                            if len(audio.data)>262144:raise ValueError('Output audio frame too large.')
                            await emit({'type':'audio','data':base64.b64encode(audio.data).decode(),'mimeType':audio.mime_type})
                            if first_audio is None:
                                first_audio=time.monotonic()
                                await emit({'type':'latency','firstAudioMs':round(1000*(first_audio-(last_user_at or started)))})
                        # Never forward part.text: it can contain model thought content.
                    usage=getattr(event,'usage_metadata',None)
                    if usage:await emit({'type':'usage','totalTokens':getattr(usage,'total_token_count',None)})
                    if getattr(event,'turn_complete',False):await emit({'type':'turn_complete'})
            async def review_worker():
                while True:
                    await tools.review_requested.wait()
                    await asyncio.wait_for(paused.wait(),5)
                    paused.clear()
                    await asyncio.sleep(.8)
                    await drain()
                    await tools.finalize_review()
            async def heartbeat():
                while True:
                    await asyncio.sleep(10)
                    if not model_seen and time.monotonic()-started>25:raise TimeoutError('No model response.')
                    await backend.post(path+'/validate',{'leaseId':lease['leaseId']}) # Recheck ownership and the actual lease.
                    await emit({'type':'heartbeat'})
            async with asyncio.timeout(180):
                tasks=[asyncio.create_task(upstream()),asyncio.create_task(downstream()),asyncio.create_task(heartbeat()),asyncio.create_task(review_worker())]
                done,_=await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
                for task in done:task.result()
        except WebSocketDisconnect:pass
        except TimeoutError:
            with contextlib.suppress(Exception):await emit({'type':'error','message':'Voice session reached its time limit. Saved speech remains available; reconnect or review it.'})
        except Exception:
            with contextlib.suppress(Exception):await emit({'type':'error','message':'Live voice could not continue. Your saved report is available. Reconnect or use text/manual review.'})
        finally:
            for task in tasks:task.cancel()
            await asyncio.gather(*tasks,return_exceptions=True)
            if engine:
                with contextlib.suppress(Exception):await asyncio.wait_for(engine.close(),5)
            if backend:
                if lease:
                    with contextlib.suppress(Exception):await asyncio.wait_for(backend.post(f'/incidents/{incident_id}/live/release',{'leaseId':lease['leaseId']}),5)
                await backend.close()
            active.discard(marker)
            with contextlib.suppress(Exception):await ws.close()
    return app

app=create_app()
