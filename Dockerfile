FROM node:20-bookworm-slim

# Le reste de tes instructions apt-get fonctionnera à nouveau normalement
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    beets \
    ffmpeg \
    libchromaprint-tools \
 && rm -rf /var/lib/apt/lists/*

# Installation des extensions Python nécessaires à Beets
RUN pip3 install --no-cache-dir --break-system-packages requests pillow pyacoustid

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .

EXPOSE 3000

CMD ["npm", "start"]