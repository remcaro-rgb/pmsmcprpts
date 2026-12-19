FROM python:3.13-slim
RUN groupadd -g 10001 app && useradd -u 10001 -g 10001 -M -s /usr/sbin/nologin app \
    && mkdir -p /app /data /artifacts && chown -R 10001:10001 /app /data /artifacts
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=10001:10001 pms_agent ./pms_agent
USER 10001:10001
EXPOSE 7001
CMD ["python", "-m", "pms_agent", "--host", "0.0.0.0", "--port", "7001"]
