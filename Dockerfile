FROM node:22.23.2-bookworm-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    npm_config_update_notifier=false

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY requirements.txt ./
RUN python3 -m pip install --no-cache-dir --break-system-packages -r requirements.txt

COPY . .
RUN npm run build

RUN mkdir -p /var/lib/sub-convert /run/secrets \
  && chown -R node:node /app /var/lib/sub-convert /run/secrets

USER node
ENV NODE_ENV=production \
    ONBOARDING_HOST=0.0.0.0 \
    ONBOARDING_PORT=4400 \
    ONBOARDING_OUTPUT_ROOT=/var/lib/sub-convert \
    SUB_CONVERT_OAUTH_LOCK_ROOT=/var/lib/sub-convert/oauth-refresh-locks \
    TOSUB2_PYTHON=python3

EXPOSE 4400

CMD ["node", "src/console-server.mjs", "--production"]
