FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium curl dbus && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY board.html board.js signer.py start.sh ./
RUN chmod +x start.sh
EXPOSE 8787
CMD ["./start.sh"]