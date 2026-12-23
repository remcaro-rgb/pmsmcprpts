FROM python:3.13-slim
# Fonts for chart text (SVG -> PNG rendering) and for the pages of attached documents (Liberation and
# Carlito stand in for Arial, Times New Roman and Calibri). LibreOffice, without its windows, opens
# attached files in older Office, LibreOffice and Apple formats (pms_mcp/convert.py).
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fonts-liberation \
        fonts-crosextra-carlito libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-writer-nogui \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 app && useradd -u 10001 -g 10001 -M -s /usr/sbin/nologin app \
    && mkdir -p /app /data /artifacts && chown -R 10001:10001 /app /data /artifacts
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=10001:10001 pms_mcp ./pms_mcp
USER 10001:10001
EXPOSE 7070
CMD ["python", "-m", "pms_mcp", "--transport", "streamable-http", "--host", "0.0.0.0", "--port", "7070"]
