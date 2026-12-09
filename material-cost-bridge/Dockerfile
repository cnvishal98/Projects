# The whole app (screens + backend) in one package, for a server such as Render.
# The screens are already built into backend/app/web, so no Node.js is needed here.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    MCB_HOSTED=1 MCB_NO_DEMO=1 MCB_NO_UPDATE=1 MCB_NO_OPEN=1 \
    MCB_WORKSPACE=/srv/workspace

WORKDIR /srv/backend
COPY backend/pyproject.toml ./
COPY backend/app ./app
COPY backend/engine ./engine
RUN pip install --no-cache-dir -e ".[postgres]"
COPY samples/beverages /srv/samples/beverages

RUN useradd --create-home appuser && mkdir -p /srv/workspace && chown appuser /srv/workspace
USER appuser

# Render (and most hosts) tell the app which port to use in $PORT.
EXPOSE 8000
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --proxy-headers --forwarded-allow-ips='*'"]
