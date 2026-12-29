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

# Mode production : Express ne montre jamais le détail technique d'une erreur aux visiteurs
ENV NODE_ENV=production

# npm ci installe EXACTEMENT les versions du package-lock.json (et refuse si le lock et package.json divergent) :
# les correctifs de sécurité verrouillés dans le lock sont donc toujours appliqués, sans mise à jour surprise.
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 3000

CMD ["npm", "start"]