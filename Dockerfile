# The board is static files. The signer is NOT in this image: it holds the key, so it
# stays on your computer on 127.0.0.1.
FROM python:3.12-slim
WORKDIR /app
COPY board.html board.js ./
RUN cp board.html index.html
EXPOSE 8080
CMD ["python3", "-m", "http.server", "8080", "--bind", "0.0.0.0"]
