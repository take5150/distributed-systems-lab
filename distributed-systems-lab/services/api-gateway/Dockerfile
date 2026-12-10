FROM python:3.12.11-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/lab:/lab/proto/generated:/lab/services/api-gateway
WORKDIR /lab
COPY services/api-gateway/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && pip check
COPY proto proto
COPY scripts scripts
RUN sh scripts/proto.sh
COPY infrastructure/localstack/ infra/
COPY shared shared
COPY services services
COPY tests tests
