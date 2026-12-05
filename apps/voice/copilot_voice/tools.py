import asyncio
import uuid

class CaseTools:
    """Tools bind to one authenticated case. The model cannot supply facts or IDs."""
    def __init__(self,backend,incident_id,lease_id,emit):
        self.backend=backend
        self.path=f'/incidents/{incident_id}/live'
        self.lease_id=lease_id
        self.emit=emit
        self.pending=[]
        self.saved_count=0
        self.lock=asyncio.Lock()
        self.prepare_id=None
        self.review_requested=asyncio.Event()

    async def _flush(self):
        while self.pending:
            source=self.pending[0]
            incident=await self.backend.post(self.path+'/transcript',{'leaseId':self.lease_id,**source})
            self.pending.pop(0)
            self.saved_count+=1
            self.prepare_id=None
            await self.emit({'type':'saved','incident':incident})
        return {'saved':self.saved_count>0,'pending':0,'savedTranscriptCount':self.saved_count,'note':'Only finalized reporter speech is persisted.'}

    async def save_report(self)->dict:
        """Persist only finalized reporter speech, including spoken corrections, to the same case."""
        async with self.lock:
            await self.emit({'type':'tool','name':'save_report','state':'running'})
            result=await self._flush()
            await self.emit({'type':'tool','name':'save_report','state':'completed' if result['saved'] else 'waiting for final speech'})
            return result

    async def prepare_review(self)->dict:
        """Offer review without ending intake. The reporter must choose Finish voice and review."""
        if self.review_requested.is_set():
            return {'status':'preparing','note':'The reporter already requested review. Wait for validation; do not claim it has completed.'}
        await self.emit({'type':'review_available'})
        return {'status':'awaiting_reporter_confirmation','note':'The microphone remains on. Do not claim the assessment is running or under review. Wait for the reporter to answer or add details. Only their Finish voice and review button starts validation.'}

    async def request_review(self):
        """Trusted browser control; deliberately excluded from the model tool list."""
        if self.review_requested.is_set():return
        self.review_requested.set()
        await self.emit({'type':'state','state':'finishing'})

    async def finalize_review(self)->dict:
        """Called by the gateway only after microphone pause and transcript drain."""
        await self.emit({'type':'state','state':'preparing'})
        async with self.lock:
            await self._flush()
            if self.prepare_id is None:self.prepare_id=str(uuid.uuid4())
            await self.emit({'type':'tool','name':'prepare_review','state':'running'})
            try:
                async def progress(stage):
                    if stage in ('drafting_report','checking_evidence','repairing_report','updating_context'):
                        await self.emit({'type':'progress','stage':stage})
                result=await self.backend.prepare(self.path+'/prepare',{'leaseId':self.lease_id,'requestId':self.prepare_id},progress)
            except Exception:
                await self.emit({'type':'error','message':'Assessment not completed. Your saved speech remains available. End voice, then retry or review manually.'})
                raise
            self.review_requested.clear()
            # A final ASR source can arrive during the model request. Persist it
            # before readiness: capture invalidates the assessed context in the API.
            if self.pending:
                await self._flush()
                await self.emit({'type':'state','state':'needs_review'})
                return {'status':'needs_review','simulated':True}
            await self.emit({'type':'prepared','incident':result['incident']})
            await self.emit({'type':'tool','name':'prepare_review','state':'completed'})
            return {'status':'awaiting_human_review','simulated':True}

    async def get_case_status(self)->dict:
        """Read current case and actual sandbox receipt status. Never infer a notification."""
        context=await self.backend.get(self.path)
        i=context['incident']
        receipt=i.get('dispatchReceipt')
        return {'reviewState':i['reviewState'],'simulationState':i['simulationState'],
                'location':i.get('reviewDraft',{}).get('locationDescription'),
                'notifications':receipt.get('smsMessages',[]) if receipt else [],'simulated':True}
