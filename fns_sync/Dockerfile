FROM python:3.13-slim
RUN groupadd -g 10001 app && useradd -u 10001 -g 10001 -M -s /usr/sbin/nologin app \
    && mkdir -p /app && chown -R 10001:10001 /app
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=10001:10001 fns_sync ./fns_sync
USER 10001:10001
# db/init/06_fns.sql is mounted at /app/schema.sql (see docker-compose.yml).
CMD ["python", "-m", "fns_sync", "daemon"]
