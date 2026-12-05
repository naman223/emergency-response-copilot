import base64
import binascii
import time

class AudioBudget:
    """16 kHz mono PCM16. Bound frames and permit only two seconds of burst."""
    def __init__(self, clock=time.monotonic):
        self.clock=clock
        self.started=clock()
        self.bytes=0
        self.frames=0

    def decode(self, encoded):
        if not isinstance(encoded,str) or len(encoded)>8540:
            raise ValueError('Audio frame exceeds 200 ms.')
        try:data=base64.b64decode(encoded,validate=True)
        except (binascii.Error,ValueError):raise ValueError('Invalid PCM audio.') from None
        if not data or len(data)>6400 or len(data)%2:
            raise ValueError('Invalid PCM audio size.')
        self.bytes+=len(data)
        self.frames+=1
        elapsed=self.clock()-self.started
        if self.bytes>32000*(elapsed+2) or self.frames>60*(elapsed+2):
            raise ValueError('Audio rate exceeded. End the call and retry.')
        return data

class Transcripts:
    def __init__(self):self.partial={'user':'','agent':''}
    def feed(self,speaker,text,partial):
        if speaker not in self.partial or not isinstance(text,str):raise ValueError('Invalid transcript.')
        if partial:
            self.partial[speaker]+=text
            if len(self.partial[speaker])>2000:raise ValueError('Speech turn too long. Use shorter reports.')
            return None
        value=text.strip() or self.partial[speaker].strip()
        self.partial[speaker]=''
        if len(value)>2000:raise ValueError('Speech turn too long. Use shorter reports.')
        return value or None
