FROM python:3.13-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8080
COPY apps/voice/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt && useradd --create-home --uid 10001 copilot
COPY apps/voice/copilot_voice ./copilot_voice
USER copilot
CMD ["sh", "-c", "exec uvicorn copilot_voice.server:app --host 0.0.0.0 --port ${PORT} --ws-max-size 16384 --ws-max-queue 8 --no-access-log"]
